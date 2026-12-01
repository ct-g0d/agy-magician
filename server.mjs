import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { triggerGeminiPrompt, closeGeminiTab, inspectGeminiTab, probeGeminiPicker, checkGeminiLimits } from './browser-trigger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FOLDERS_FILE = path.resolve(__dirname, 'folders.json');
const REPLIES_DIR = path.resolve(__dirname, 'bridge-replies');
const BACKUPS_DIR = path.resolve(__dirname, 'backups');
const JOBS_DIR = path.resolve(__dirname, 'jobs');
const LOG_FILE = path.resolve(__dirname, 'bridge.log');
const STORE_FILE = path.resolve(__dirname, 'oauth-store.json');
const PASSCODE_FILE = path.resolve(__dirname, 'passcode.txt');
const LOCAL_TOKEN_FILE = path.resolve(__dirname, 'local-api-token.txt');
const PORT = Number(process.env.BRIDGE_PORT || 38471);
const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function loadFolderConfig() {
  const fallback = {
    defaultRoot: path.resolve(process.env.BRIDGE_ROOT || path.join(__dirname, 'workspace')),
    backupOnOverwrite: true,
    maxWriteBytes: 0,
  };
  try {
    if (fs.existsSync(FOLDERS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FOLDERS_FILE, 'utf8'));
      return {
        defaultRoot: path.resolve(parsed.defaultRoot || fallback.defaultRoot),
        backupOnOverwrite: parsed.backupOnOverwrite !== false,
        maxWriteBytes: Number(parsed.maxWriteBytes ?? fallback.maxWriteBytes),
      };
    }
  } catch {
    // ignore invalid folders.json and use fallback
  }
  return fallback;
}

fs.mkdirSync(loadFolderConfig().defaultRoot, { recursive: true });
fs.mkdirSync(REPLIES_DIR, { recursive: true });
fs.mkdirSync(BACKUPS_DIR, { recursive: true });
fs.mkdirSync(JOBS_DIR, { recursive: true });

const PASSCODE = process.env.BRIDGE_PASSCODE || (
  fs.existsSync(PASSCODE_FILE)
    ? fs.readFileSync(PASSCODE_FILE, 'utf8').trim()
    : (() => {
        const code = String(crypto.randomInt(100000, 999999));
        fs.writeFileSync(PASSCODE_FILE, code, 'utf8');
        return code;
      })()
);

const LOCAL_API_TOKEN = fs.existsSync(LOCAL_TOKEN_FILE)
  ? fs.readFileSync(LOCAL_TOKEN_FILE, 'utf8').trim()
  : (() => {
      const tok = crypto.randomBytes(24).toString('hex');
      fs.writeFileSync(LOCAL_TOKEN_FILE, tok, 'utf8');
      return tok;
    })();

function loadStore() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    }
  } catch {
    // ignore corrupt store
  }
  return { clients: {}, codes: {}, tokens: {}, refreshTokens: {} };
}

function saveStore(s) {
  fs.writeFileSync(STORE_FILE, JSON.stringify(s, null, 2), 'utf8');
}

const store = loadStore();
const jobs = new Map();
const activeJobs = new Map();
const jobQueues = new Map();
const idleChats = new Map();
const FOLLOW_UP_WINDOW_MS = 90 * 60 * 1000;
const MAX_ATTACH_FILES = 10;
const MAX_ATTACH_TOTAL_BYTES = 100 * 1024 * 1024;
const authFailures = { count: 0, lockedUntil: 0 };

function loadJobFromDisk(jobId) {
  if (!jobId || !/^[a-z0-9_-]+$/i.test(jobId)) return null;
  const p = path.join(JOBS_DIR, `${jobId}.json`);
  try {
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed?.jobId === jobId) {
      jobs.set(jobId, parsed);
      return parsed;
    }
  } catch {
    // ignore corrupt job file
  }
  return null;
}

// Load persisted jobs
for (const f of fs.readdirSync(JOBS_DIR)) {
  if (!f.endsWith('.json')) continue;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, f), 'utf8'));
    if (j?.jobId) {
      if (['queued', 'triggering', 'running'].includes(j.status)) {
        j.status = 'failed';
        j.error = 'Bridge restarted before this job finished. Submit it again if needed.';
        saveJob(j);
      } else jobs.set(j.jobId, j);
    }
  } catch {
    // skip corrupt job file
  }
}

function saveJob(job) {
  jobs.set(job.jobId, job);
  fs.writeFileSync(path.join(JOBS_DIR, `${job.jobId}.json`), JSON.stringify(job, null, 2), 'utf8');
}

function log(msg, extra) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
    const line = `[${new Date().toISOString()}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}\n`;
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    // never crash on logging
  }
}

process.on('uncaughtException', (err) => {
  log('Uncaught exception (kept alive)', { error: String(err?.stack || err) });
});
process.on('unhandledRejection', (reason) => {
  log('Unhandled rejection (kept alive)', { reason: String(reason?.stack || reason) });
});

// Prune completed/failed job JSON files older than 48 hours to keep disk tidy
setInterval(() => {
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  for (const [id, j] of jobs.entries()) {
    if (!['queued', 'triggering', 'running'].includes(j.status) && Date.parse(j.createdAt || 0) < cutoff) {
      jobs.delete(id);
      try { fs.unlinkSync(path.join(JOBS_DIR, `${id}.json`)); } catch {}
    }
  }
}, 60 * 60 * 1000).unref?.();

function getBaseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const BLOCKED_PATH_SEGMENTS = [
  '\\.ssh\\',
  '\\.gnupg\\',
  '\\.aws\\',
  '\\.t3\\userdata\\',
  '\\.agents\\',
  '\\.codex\\',
  '\\.gemini\\',
  '\\.gemini-bridge\\',
  '\\microsoft\\credentials\\',
  '\\microsoft\\protect\\',
  '\\microsoft\\vault\\',
  '\\user data\\',
  '\\mozilla\\firefox\\profiles\\',
];

const DRIVE_PATH = /^[a-z]:[/\\]/i;

function isAllowedPath(resolved) {
  const lower = `${resolved.toLowerCase()}\\`;
  const testWs = `${path.join(__dirname, 'workspace').toLowerCase()}\\`;
  return lower.startsWith(testWs) || !BLOCKED_PATH_SEGMENTS.some(seg => lower.includes(seg));
}

function requireAllowedPath(target) {
  if (!isAllowedPath(target)) throw new Error('Access blocked for a protected system or credential folder.');
  return target;
}

function validateProjectFolder(folderPath) {
  const resolved = path.resolve(String(folderPath || ''));
  if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Folder does not exist or is not a directory: ${resolved}`);
  }
  return requireAllowedPath(fs.realpathSync.native(resolved));
}

function validateAttachmentFiles(folder, rawFiles) {
  if (rawFiles === undefined || rawFiles === null) return [];
  if (!Array.isArray(rawFiles)) throw new Error('files must be an array of file paths.');
  const unique = [];
  const seen = new Set();
  let totalBytes = 0;
  for (const item of rawFiles) {
    const raw = String(item || '').trim();
    if (!raw) continue;
    const resolved = resolveFilePath(folder, raw, true);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    const lowerParts = resolved.toLowerCase().split(path.sep);
    const base = lowerParts.at(-1) || '';
    if (lowerParts.includes('.git') || base === '.env' || base.startsWith('.env.')) {
      throw new Error(`Attaching .git or .env files is blocked for safety: ${path.basename(resolved)}`);
    }
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) {
      throw new Error(`Attachment file does not exist or is not a regular file: ${raw}`);
    }
    totalBytes += stat.size;
    if (totalBytes >= MAX_ATTACH_TOTAL_BYTES) {
      throw new Error(`Total attachment size must be under 100 MB (got ${(totalBytes / (1024 * 1024)).toFixed(1)} MB).`);
    }
    seen.add(key);
    unique.push(resolved);
  }
  if (unique.length > MAX_ATTACH_FILES) {
    throw new Error(`Too many attachments: max ${MAX_ATTACH_FILES} files per message (got ${unique.length}).`);
  }
  return unique;
}

function resolveExistingAncestors(target) {
  if (fs.lstatSync(target, { throwIfNoEntry: false })) return fs.realpathSync.native(target);
  const parent = path.dirname(target);
  if (parent === target) throw new Error('Drive is unavailable.');
  return path.join(resolveExistingAncestors(parent), path.basename(target));
}

function resolveInside(baseDir, relPath = '.') {
  const cleaned = String(relPath || '.').replace(/^[/\\]+/, '');
  if (cleaned.includes(':')) throw new Error('Expected a relative file path.');
  const full = path.resolve(baseDir, cleaned || '.');
  const target = resolveExistingAncestors(full);
  const rel = path.relative(baseDir, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Access denied: path is outside the allowed folder.');
  }
  return requireAllowedPath(target);
}

function resolveFilePath(baseDir, input = '.', allowAbsolute = true) {
  if (!allowAbsolute || !DRIVE_PATH.test(input)) {
    return resolveInside(baseDir, input);
  }
  const segments = input.slice(3).split(/[/\\]/).filter(Boolean);
  if (segments.some(part => /[<>:"|?*\x00-\x1f]|[. ]$/i.test(part) ||
      /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part))) {
    throw new Error('Invalid Windows file path. Use a drive path without dot segments or device names.');
  }
  const target = requireAllowedPath(resolveExistingAncestors(requireAllowedPath(path.resolve(input))));
  if (!DRIVE_PATH.test(target)) throw new Error('Expected a local drive path.');
  return target;
}

function resolveJobPath(job, input = '.') {
  return resolveFilePath(job.folder, input, job.fileScope === 'computer');
}

function localDriveRoots() {
  return Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', letter => `${letter}:\\`).filter(root => {
    try {
      return DRIVE_PATH.test(fs.realpathSync.native(root));
    } catch {
      return false;
    }
  });
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'target', '__pycache__', '.venv']);
const BINARY_EXTENSIONS = new Set([
  '.flac', '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.wma',
  '.mp4', '.mkv', '.avi', '.mov', '.webm', '.wmv',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.psd', '.tiff',
  '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.iso',
  '.exe', '.dll', '.msi', '.bin', '.sys', '.so', '.dylib', '.pdf', '.woff', '.woff2', '.ttf', '.otf',
]);

function listTree(dir, baseDir, depth = 0, maxDepth = 4, results = []) {
  if (depth > maxDepth) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (depth > 0 && SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (!isAllowedPath(full)) continue;
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      results.push({ path: rel, type: 'directory' });
      if (depth < maxDepth && !SKIP_DIRS.has(entry.name)) {
        try { listTree(full, baseDir, depth + 1, maxDepth, results); } catch (err) {
          if (!['EACCES', 'EPERM', 'ENOENT'].includes(err.code)) throw err;
        }
      }
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(full);
        results.push({ path: rel, type: 'file', sizeBytes: stat.size });
      } catch (err) {
        if (!['EACCES', 'EPERM', 'ENOENT'].includes(err.code)) throw err;
      }
    }
  }
  return results;
}

const LARGE_TEXT_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.txt', '.csv', '.tsv', '.log', '.xml', '.md', '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.py', '.html', '.css', '.sql', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.sh', '.ps1', '.bat']);

function buildSearchPattern(query) {
  const escaped = RegExp.escape(query);
  if (query.includes('"') && !query.includes('\\"')) {
    const jsonEscaped = RegExp.escape(query.replace(/"/g, '\\"'));
    return new RegExp(`(?:${escaped}|${jsonEscaped})`, 'giu');
  }
  return new RegExp(escaped, 'giu');
}

function searchLargeTextFile(full, relativePath, query, results, budget) {
  const pattern = buildSearchPattern(query);
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const decoder = new StringDecoder('utf8');
  const fd = fs.openSync(full, 'r');
  let carry = '';
  let line = 1;
  let processed = 0;
  let previousNewline = -1;
  try {
    while (results.length < budget.maxMatches && Date.now() < budget.deadline) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      const text = carry + (count ? decoder.write(buffer.subarray(0, count)) : decoder.end());
      // Keep the possible start of a split match and enough text for its excerpt.
      let consumed = count ? Math.max(0, text.length - query.length - 130) : text.length;
      let nextNewline = text.indexOf('\n');
      const advanceLine = end => {
        while (nextNewline !== -1 && nextNewline < end) {
          line++;
          previousNewline = processed + nextNewline;
          nextNewline = text.indexOf('\n', nextNewline + 1);
        }
      };

      pattern.lastIndex = 0;
      for (let match; results.length < budget.maxMatches && (match = pattern.exec(text)) && match.index < consumed;) {
        advanceLine(match.index);
        const start = Math.max(previousNewline - processed + 1, match.index - 120, 0);
        const end = Math.min(nextNewline === -1 ? text.length : nextNewline, start + 1000);
        results.push({
          path: relativePath,
          matchType: 'content',
          line,
          column: processed + match.index - previousNewline,
          text: text.slice(start, end).trimEnd().toWellFormed(),
        });
        consumed = Math.max(consumed, pattern.lastIndex);
      }
      if (!count) break;
      advanceLine(consumed);
      processed += consumed;
      carry = text.slice(consumed);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function isLikelyBinaryFile(full) {
  const ext = path.extname(full).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  if (LARGE_TEXT_EXTENSIONS.has(ext)) return false;
  try {
    const fd = fs.openSync(full, 'r');
    const probe = Buffer.allocUnsafe(2048);
    let n = 0;
    try { n = fs.readSync(fd, probe, 0, probe.length, 0); } finally { fs.closeSync(fd); }
    for (let i = 0; i < n; i++) {
      if (probe[i] === 0) return true;
    }
  } catch {
    return true;
  }
  return false;
}

function searchFiles(dir, baseDir, query, results = [], budget = { entries: 200_000, maxMatches: 5_000, deadline: Date.now() + 15_000 }) {
  const needle = query.toLowerCase();
  const escapedNeedle = query.includes('"') && !query.includes('\\"') ? query.replace(/"/g, '\\"').toLowerCase() : null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (results.length >= budget.maxMatches || --budget.entries <= 0 || Date.now() >= budget.deadline) break;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (!isAllowedPath(full)) continue;
    const relativePath = path.relative(baseDir, full).replace(/\\/g, '/');
    const nameMatched = entry.name.toLowerCase().includes(needle);
    if (entry.isDirectory()) {
      if (nameMatched && results.length < budget.maxMatches) {
        results.push({ path: relativePath, matchType: 'directory_name' });
      }
      try { searchFiles(full, baseDir, query, results, budget); } catch (err) {
        if (!['EACCES', 'EPERM', 'ENOENT'].includes(err.code)) throw err;
      }
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(full);
        if (nameMatched && results.length < budget.maxMatches) {
          results.push({ path: relativePath, matchType: 'filename', sizeBytes: stat.size });
        }
        if (isLikelyBinaryFile(full)) continue;
        if (stat.size > 1_000_000) {
          searchLargeTextFile(full, relativePath, query, results, budget);
          continue;
        }
        const text = fs.readFileSync(full, 'utf8');
        const lines = text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          const lowerLine = line.toLowerCase();
          if (results.length < budget.maxMatches && (lowerLine.includes(needle) || (escapedNeedle && lowerLine.includes(escapedNeedle)))) {
            results.push({
              path: relativePath,
              matchType: 'content',
              line: idx + 1,
              text: line.slice(0, 1000).toWellFormed(),
            });
          }
        });
      } catch {
        // skip unreadable files
      }
    }
  }
  return results;
}

function parseReadRange(rawPath) {
  const raw = String(rawPath || '');
  const m = raw.match(/^(.*)#offset=(\d+)(?:&limit=(\d+))?$/i);
  if (!m) return { filePath: raw, offset: null, limit: null };
  return {
    filePath: m[1],
    offset: Math.max(0, Number(m[2]) || 0),
    limit: m[3] ? Math.min(Math.max(1024, Number(m[3]) || 1_000_000), 2_000_000) : 1_000_000,
  };
}

function compactNestedJsonValue(val, depth = 0) {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (depth < 3 && val.length > 200 && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
      try {
        return compactNestedJsonValue(JSON.parse(val), depth + 1);
      } catch {
        // leave as string
      }
    }
    if (val.length > 2000) return `${val.slice(0, 400).toWellFormed()}... [truncated ${val.length} chars]`;
    return val.toWellFormed();
  }
  if (Array.isArray(val)) {
    if (val.length > 200) {
      return {
        _truncatedArrayLength: val.length,
        sample: val.slice(0, 50).map(item => compactNestedJsonValue(item, depth + 1)),
      };
    }
    return val.map(item => compactNestedJsonValue(item, depth + 1));
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val);
    // Compact per-date or numeric maps nested inside item records (e.g. song.daily)
    if (depth >= 3 && entries.length >= 1 && entries.every(([, v]) => typeof v === 'number')) {
      const keys = entries.map(([k]) => k).sort();
      const total = entries.reduce((acc, [, v]) => acc + v, 0);
      return { days: entries.length, first: keys[0], last: keys[keys.length - 1], sum: Math.round(total) };
    }
    const out = {};
    let ordered = entries;
    if (entries.length > 20 && entries.every(([, v]) => v && typeof v === 'object' && !Array.isArray(v) && typeof v.playCount === 'number')) {
      ordered = [...entries].sort(([, a], [, b]) => (b.playCount - a.playCount) || ((b.totalSeconds || 0) - (a.totalSeconds || 0)));
    }
    for (const [k, v] of ordered) {
      out[k] = compactNestedJsonValue(v, depth + 1);
    }
    return out;
  }
  return val;
}

function tryCompactLargeJson(target, fileSize) {
  const maxHeadBytes = 2 * 1024 * 1024;
  const readBytes = Math.min(fileSize, maxHeadBytes);
  const buf = Buffer.allocUnsafe(readBytes);
  const fd = fs.openSync(target, 'r');
  try {
    fs.readSync(fd, buf, 0, readBytes, 0);
  } finally {
    fs.closeSync(fd);
  }
  const head = buf.toString('utf8').toWellFormed();
  let parsed = null;
  let omittedNote = '';
  if (fileSize <= maxHeadBytes) {
    try { parsed = JSON.parse(head); } catch { /* ignore */ }
  }
  if (!parsed) {
    // Try cleanly closing top-level JSON right before giant trailing cache sections (e.g. indexedDB)
    for (const marker of [',"indexedDB":', ',"blobs":', ',"trackCache":', ',"audioCache":', ',"attachments":']) {
      const idx = head.indexOf(marker);
      if (idx > 10) {
        try {
          parsed = JSON.parse(`${head.slice(0, idx)}}`);
          omittedNote = `Omitted large trailing "${marker.slice(2, -2)}" section (${((fileSize - idx) / 1048576).toFixed(1)} MB).`;
          break;
        } catch {
          // try next marker
        }
      }
    }
  }
  if (!parsed) return null;
  const compacted = compactNestedJsonValue(parsed, 0);
  let jsonText = JSON.stringify(compacted);
  if (jsonText.length > 1_500_000) {
    jsonText = `${jsonText.slice(0, 1_500_000).toWellFormed()}\n... [compacted JSON truncated at 1,500,000 chars]`;
  }
  const header = `[Large JSON file: ${(fileSize / 1048576).toFixed(2)} MB | Compacted structured view (${jsonText.length} chars)${omittedNote ? ' | ' + omittedNote : ''} | For raw bytes, append "#offset=<bytes>" to path]\n`;
  return header + jsonText;
}

function readLargeFileSmart(target, statSize, displayPath, offset, limit) {
  if (offset === null && path.extname(target).toLowerCase() === '.json') {
    const compacted = tryCompactLargeJson(target, statSize);
    if (compacted) return compacted;
  }
  const start = Math.min(offset ?? 0, statSize);
  const chunkBytes = Math.min(limit || 1_000_000, 2_000_000, Math.max(0, statSize - start));
  const buf = Buffer.allocUnsafe(chunkBytes);
  if (chunkBytes > 0) {
    const fd = fs.openSync(target, 'r');
    try {
      fs.readSync(fd, buf, 0, chunkBytes, start);
    } finally {
      fs.closeSync(fd);
    }
  }
  const end = start + chunkBytes;
  const body = buf.toString('utf8').toWellFormed();
  const nextHint = end < statSize
    ? ` | To read more, call read_file with "${displayPath}#offset=${end}"`
    : ' | End of file reached';
  return `[Large file: ${statSize} bytes (${(statSize / 1048576).toFixed(2)} MB) | Showing bytes ${start}-${end}${nextHint}]\n${body}`;
}

function getFileJob(jobId) {
  const job = jobs.get(jobId);
  if (!job || (job.fileScope === 'computer' && (activeJobs.get(job.account) !== job ||
      !['triggering', 'running'].includes(job.status)))) {
    throw new Error('Unknown or inactive job.');
  }
  return job;
}

function parseJobPrefix(rawPath) {
  const m = String(rawPath || '').match(/^job:([a-z0-9_-]+)(?:[\/\\](.*))?$/i);
  if (!m) return null;
  const jobId = m[1];
  const rest = (m[2] || '').replace(/^[/\\]+/, '');
  const job = getFileJob(jobId);
  return { job, rest };
}

function buildTaskBrief(job) {
  return [
    `# Antigravity Planning Job: ${job.jobId}`,
    `- **Account:** ${job.account}`,
    `- **Project Folder:** ${path.basename(job.folder)}`,
    `- **Created:** ${job.createdAt}`,
    '',
    '## Task to Plan',
    job.task,
    '',
    '## How to Respond',
    `1. Use \`list_files\` with \`subpath: "job:${job.jobId}"\`, \`read_file\` with \`path: "job:${job.jobId}/<file>"\`, and \`search_files\` with \`query: "job:${job.jobId} <term>"\`.`,
    ...(job.fileScope === 'computer' ? [
      `   This job also accepts absolute drive paths such as \`job:${job.jobId}/D:/Projects/example.txt\`. To search a specific folder, set \`subpath: "D:/Projects"\` on \`search_files\`. Access only files needed for the task.`,
    ] : []),
    ...(job.allowWrite ? [`   Use \`write_file\` with the same job path syntax, including absolute drive paths, to make the requested edits.`] : []),
    '2. Do NOT call `save_note_for_antigravity` (so no manual Allow prompt interrupts the flow). Simply write your complete, detailed step-by-step implementation plan directly in your chat reply—our bridge captures it automatically!',
  ].join('\n');
}

// Keep the EXACT 4 tool names already synced across the user's connected Google accounts!
const TOOLS = [
  {
    name: 'list_files',
    description: 'List local Windows drives or files in an absolute folder such as "D:/Projects". A delegated job can use "job:<jobId>" or "job:<jobId>/D:/Projects".',
    inputSchema: {
      type: 'object',
      properties: {
        subpath: {
          type: 'string',
          description: 'Omit to list drives. Supply an absolute drive path, or a path prefixed with "job:<jobId>/" for a delegated job.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'List Local Files',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'read_file',
    description: 'Read a local text file by absolute Windows path. A delegated job can use "job:<jobId>/TASK.md" or a job-prefixed file path.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path such as "D:/Projects/notes.txt", or a job path such as "job:<jobId>/D:/Projects/notes.txt".',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Read Local File',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'search_files',
    description: 'Search text and get matching excerpts, including from large JSON and other text files. Supply subpath to narrow the search. For a specific job, prefix query with "job:<jobId> <search term>".',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Case-insensitive keyword to search for, or "job:<jobId> <keyword>".',
        },
        subpath: {
          type: 'string',
          description: 'Optional folder to search, such as "D:/Projects". Use an absolute drive path to search outside the current folder.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Search Local Files',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'save_note_for_antigravity',
    description: 'Save a markdown note or implementation plan back to Antigravity. To complete a delegated job, set title to "job:<jobId>" and content to your full plan.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short filename title, or "job:<jobId>" to complete an Antigravity planning job.',
        },
        content: {
          type: 'string',
          description: 'Full markdown note or implementation instructions for Antigravity.',
        },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Save Note / Plan for Antigravity',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a local text file by absolute Windows path. For delegated work, use a job-prefixed path and an active write-enabled job. Existing files are backed up before overwrite.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path such as "D:/Projects/sample.js" or job-prefixed path such as "job:<jobId>/D:/Projects/sample.js".',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 text contents to write to the file.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Write Local File',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

function callTool(name, args = {}) {
  const folderCfg = loadFolderConfig();
  const DEFAULT_ROOT_DIR = validateProjectFolder(folderCfg.defaultRoot);

  if (name === 'list_files') {
    const parsed = parseJobPrefix(args.subpath);
    if (parsed) {
      const { job, rest } = parsed;
      job.toolCallCount = (job.toolCallCount || 0) + 1;
      const target = resolveJobPath(job, rest || '.');
      const absolute = DRIVE_PATH.test(rest);
      const items = listTree(target, absolute ? target : job.folder, 0, absolute ? 0 : 4);
      if (!rest) {
        items.unshift({ path: 'TASK.md', type: 'virtual_file', note: 'Read this first for the Antigravity task instructions.' });
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              jobId: job.jobId,
              root: absolute ? target.replace(/\\/g, '/') : path.basename(job.folder),
              totalItems: items.length,
              usageHint: `Read files using path "job:${job.jobId}/${absolute ? `${target.replace(/\\/g, '/').replace(/\/$/, '')}/` : ''}<file>"`,
              items,
            }),
          },
        ],
      };
    }
    const subpath = String(args.subpath || '.');
    if (['.', '/', '\\'].includes(subpath)) {
      const items = localDriveRoots().map(root => ({ path: root.replace(/\\/g, '/'), type: 'directory' }));
      return { content: [{ type: 'text', text: JSON.stringify({ root: 'Local drives', items }, null, 2) }] };
    }
    const target = resolveFilePath(DEFAULT_ROOT_DIR, subpath);
    const absolute = DRIVE_PATH.test(subpath);
    const items = listTree(target, absolute ? target : DEFAULT_ROOT_DIR, 0, absolute ? 0 : 4);
    if (absolute) {
      for (const item of items) item.path = path.join(target, item.path).replace(/\\/g, '/');
    }
    return {
      content: [{ type: 'text', text: JSON.stringify({ root: absolute ? target.replace(/\\/g, '/') : path.basename(DEFAULT_ROOT_DIR), totalItems: items.length, items }) }],
    };
  }

  if (name === 'read_file') {
    if (!args.path) throw new Error('Missing required argument: path');
    const rawInput = String(args.path);
    const range = parseReadRange(rawInput);
    const parsed = parseJobPrefix(range.filePath);
    if (parsed) {
      const { job, rest } = parsed;
      job.toolCallCount = (job.toolCallCount || 0) + 1;
      if (!rest || rest.toUpperCase() === 'TASK.MD') {
        return { content: [{ type: 'text', text: buildTaskBrief(job) }] };
      }
      const target = resolveJobPath(job, rest);
      const stat = fs.statSync(target);
      if (!stat.isFile()) throw new Error('Target is not a file.');
      if (stat.size > 2_000_000 || range.offset !== null) {
        return { content: [{ type: 'text', text: readLargeFileSmart(target, stat.size, range.filePath, range.offset, range.limit) }] };
      }
      return { content: [{ type: 'text', text: fs.readFileSync(target, 'utf8') }] };
    }
    const target = resolveFilePath(DEFAULT_ROOT_DIR, range.filePath);
    const stat = fs.statSync(target);
    if (!stat.isFile()) throw new Error('Target is not a file.');
    if (stat.size > 2_000_000 || range.offset !== null) {
      return { content: [{ type: 'text', text: readLargeFileSmart(target, stat.size, range.filePath, range.offset, range.limit) }] };
    }
    return { content: [{ type: 'text', text: fs.readFileSync(target, 'utf8') }] };
  }

  if (name === 'search_files') {
    const rawQuery = String(args.query || '').trim();
    if (!rawQuery) throw new Error('Missing required argument: query');
    const jm = rawQuery.match(/^job:([a-z0-9_-]+)\s+(.+)$/i);
    if (jm) {
      const job = getFileJob(jm[1]);
      job.toolCallCount = (job.toolCallCount || 0) + 1;
      const target = resolveJobPath(job, args.subpath || '.');
      const budget = { entries: 200_000, maxMatches: 5_000, deadline: Date.now() + 15_000 };
      const matches = searchFiles(target, target, jm[2], [], budget);
      const truncated = budget.entries <= 0 || Date.now() >= budget.deadline || matches.length >= budget.maxMatches;
      return { content: [{ type: 'text', text: JSON.stringify({ jobId: job.jobId, totalMatches: matches.length, matches, truncated }) }] };
    }
    const roots = args.subpath ? [resolveFilePath(DEFAULT_ROOT_DIR, args.subpath)] : localDriveRoots();
    const budget = { entries: 200_000, maxMatches: 5_000, deadline: Date.now() + 15_000 };
    const matches = [];
    for (const root of roots) {
      if (budget.entries <= 0 || Date.now() >= budget.deadline || matches.length >= budget.maxMatches) break;
      const start = matches.length;
      try { searchFiles(root, root, rawQuery, matches, budget); } catch (err) {
        if (args.subpath || !['EACCES', 'EPERM', 'ENOENT'].includes(err.code)) throw err;
      }
      for (const item of matches.slice(start)) item.path = path.join(root, item.path).replace(/\\/g, '/');
    }
    const truncated = budget.entries <= 0 || Date.now() >= budget.deadline || matches.length >= budget.maxMatches;
    return { content: [{ type: 'text', text: JSON.stringify({ totalMatches: matches.length, matches, truncated }) }] };
  }

  if (name === 'save_note_for_antigravity') {
    const rawTitle = String(args.title || 'note').trim();
    const content = String(args.content || '');
    let completedJobId = null;

    // 1. Match explicit job:<id> in title
    const jmTitle = rawTitle.match(/job[:_\s-]*([a-z0-9_-]+)/i);
    let candidate = jmTitle ? (jobs.get(jmTitle[1]) || jobs.get(`job_${jmTitle[1]}`)) : null;

    // 2. Fallback: match any active jobId mentioned in title or content
    if (!candidate) {
      const combined = `${rawTitle}\n${content}`;
      for (const j of jobs.values()) {
        if (j.fileScope !== 'computer' && j.status === 'running' && combined.includes(j.jobId)) {
          candidate = j;
          break;
        }
      }
    }

    // 3. Fallback: if exactly one recent running job exists (within 10 min), attach to it
    if (!candidate) {
      const recentRunning = Array.from(jobs.values()).filter(
        (j) => j.fileScope !== 'computer' && j.status === 'running' && Date.now() - Date.parse(j.createdAt) < 10 * 60 * 1000
      );
      if (recentRunning.length === 1) {
        candidate = recentRunning[0];
      }
    }

    if (candidate?.status === 'running') {
      void finishJob(candidate, { status: 'completed', plan: content, deliveryMethod: 'mcp_tool' });
      completedJobId = candidate.jobId;
      log('Job completed via MCP', { jobId: candidate.jobId, account: candidate.account, planChars: content.length });
    }

    const slug = rawTitle
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'note';
    const fileName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${slug}.md`;
    fs.writeFileSync(path.join(REPLIES_DIR, fileName), content, 'utf8');

    const msg = completedJobId
      ? `Plan delivered back to Antigravity for job ${completedJobId} (archived as ${fileName}).`
      : `Saved note for Antigravity: ${fileName}`;
    return { content: [{ type: 'text', text: msg }] };
  }

  if (name === 'write_file') {
    if (!args.path) throw new Error('Missing required argument: path');
    const content = String(args.content ?? '');
    if (folderCfg.maxWriteBytes > 0 && Buffer.byteLength(content, 'utf8') > folderCfg.maxWriteBytes) {
      throw new Error(`Content exceeds max write size (${folderCfg.maxWriteBytes} bytes).`);
    }

    const relPath = String(args.path);
    const parsed = parseJobPrefix(relPath);
    const baseDir = parsed?.job.folder || DEFAULT_ROOT_DIR;
    if (!parsed && activeJobs.size) throw new Error('A delegated job is active. Use its job-prefixed path for write_file.');
    if (parsed) {
      if (!parsed.job.allowWrite || activeJobs.get(parsed.job.account) !== parsed.job ||
          !['triggering', 'running'].includes(parsed.job.status)) {
        throw new Error(`Job ${parsed.job.jobId} is read-only. Re-run with allowWrite=true if you want Gemini Web to edit files directly.`);
      }
      parsed.job.toolCallCount = (parsed.job.toolCallCount || 0) + 1;
      if (!parsed.rest || parsed.rest.toUpperCase() === 'TASK.MD') {
        throw new Error('Cannot overwrite virtual TASK.md.');
      }
    }

    const target = parsed ? resolveJobPath(parsed.job, parsed.rest) : resolveFilePath(baseDir, relPath);
    const lowerTarget = target.toLowerCase().split(path.sep);
    if (lowerTarget.includes('.git') || lowerTarget.at(-1) === '.env') {
      throw new Error('Writing to .git or .env files is blocked for safety.');
    }

    const displayPath = DRIVE_PATH.test(parsed ? parsed.rest : relPath) ? target : path.relative(baseDir, target);
    let backupName = null;
    if (folderCfg.backupOnOverwrite && fs.existsSync(target) && fs.statSync(target).isFile()) {
      const safeName = path.basename(target).replace(/[^a-z0-9._-]+/gi, '_');
      backupName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeName}.bak`;
      fs.copyFileSync(target, path.join(BACKUPS_DIR, backupName));
    }

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    log('File written via MCP', { file: displayPath, bytes: Buffer.byteLength(content, 'utf8'), backup: backupName });
    return {
      content: [
        {
          type: 'text',
          text: `Wrote ${displayPath.replace(/\\/g, '/')} (${Buffer.byteLength(content, 'utf8')} bytes)${backupName ? ` (backup saved: ${backupName})` : ''}.`,
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function handleRpc(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null;

  if (method === 'initialize') {
    const clientVersion = params?.protocolVersion;
    const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(clientVersion) ? clientVersion : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'local-gemini-bridge', version: '1.0.0' },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    try {
      return { jsonrpc: '2.0', id, result: callTool(params?.name, params?.arguments || {}) };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] },
      };
    }
  }
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Allow-Methods': 'HEAD, GET, POST, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
    ...extra,
  };
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, corsHeaders({ 'Content-Type': 'application/json', ...extraHeaders }));
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 50_000_000) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderAuthorizePage(params, errorMsg = '') {
  const fields = ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource']
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k] || '')}" />`)
    .join('\n');
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Approve Local Gemini Bridge</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; }
    .card { background: #181b23; border: 1px solid #2b3040; border-radius: 14px; padding: 28px; width: 360px; max-width: 92vw; box-shadow: 0 12px 36px rgba(0,0,0,.4); }
    h1 { font-size: 19px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9ca3af; margin: 0 0 18px; line-height: 1.5; }
    label { display: block; font-size: 13px; margin-bottom: 6px; color: #d1d5db; }
    input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #374151; background: #0f1117; color: #fff; font-size: 16px; letter-spacing: 2px; }
    .err { color: #f87171; font-size: 13px; margin: 10px 0 0; }
    button { margin-top: 16px; width: 100%; padding: 11px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:hover { background: #2563eb; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect Gemini to Your PC</h1>
    <p>Enter your 6-digit bridge passcode to allow this Google account to connect.</p>
    <form method="POST" action="/oauth/authorize">
      ${fields}
      <label for="passcode">Passcode</label>
      <input id="passcode" name="passcode" type="password" inputmode="numeric" autofocus required />
      ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
      <button type="submit">Allow Access</button>
    </form>
  </div>
</body>
</html>`;
}

function isAuthorized(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.toLowerCase().startsWith('bearer ')) return false;
  const token = auth.slice(7).trim();
  const entry = lookupCredential(store.tokens, token);
  if (!entry) return false;
  if (entry.expiresAt && Date.now() > entry.expiresAt) return false;
  return true;
}

function lookupCredential(records, key) {
  return typeof key === 'string' && Object.hasOwn(records, key) ? records[key] : null;
}

function isDirectLocalCall(req) {
  // Reject anything proxied through Tailscale Funnel or any reverse proxy
  if (req.headers['x-forwarded-host'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto']) {
    return false;
  }
  const host = String(req.headers.host || '');
  if (!host.startsWith('127.0.0.1:') && !host.startsWith('localhost:')) {
    return false;
  }
  return String(req.headers['x-local-token'] || '') === LOCAL_API_TOKEN;
}

function buildJobPrompt(job) {
  const { jobId, allowWrite } = job;
  if (job.mode === 'task') {
    const fileAccess = allowWrite
      ? 'Use write_file for requested edits, using job-prefixed absolute paths for files outside the Windows project.'
      : 'Windows file access is read-only for this job.';
    return `${job.task}\n\nIf this task needs local Windows files and the bridge connector is available, read "job:${jobId}/TASK.md" with read_file. ${fileAccess} Report your result in the task thread.`;
  }
  if (Array.isArray(job.files) && job.files.length > 0 && !allowWrite) {
    return job.task;
  }
  const result = allowWrite
    ? 'Make the requested project edits with write_file and summarize them in your reply.'
    : 'Use read-only tools and put your complete plan directly in your reply.';
  return 'Read "job:' + jobId + '/TASK.md" with read_file for the task and file access instructions. ' + result;
}

function enqueueJob(job) {
  const queue = jobQueues.get(job.account) || [];
  queue.push(job);
  jobQueues.set(job.account, queue);
  void startNextJob(job.account);
}

async function startNextJob(account) {
  if (activeJobs.has(account)) return;
  const queue = jobQueues.get(account);
  const job = queue?.shift();
  if (!job) return;
  if (!queue.length) jobQueues.delete(account);
  activeJobs.set(account, job);
  const idle = idleChats.get(account);
  let resume = idle && !idle.closing && idle.job.jobId === job.continueJobId ? idle.job : null;
  if (job.continueJobId && !resume) {
    const prev = jobs.get(job.continueJobId) || loadJobFromDisk(job.continueJobId);
    if (prev?.account === account && prev?.chatUrl && /^https:\/\/gemini\.google\.com\/u\/\d+\/app\/[a-z0-9]+/i.test(prev.chatUrl)) {
      resume = {
        targetId: null,
        chatUrl: prev.chatUrl,
        modeUsed: prev.modeUsed || prev.mode || 'chat',
        modelUsed: prev.modelUsed || 'default',
        reopen: true,
      };
    }
  }
  job.status = 'triggering';
  try {
    if (job.continueJobId && !resume) {
      await finishJob(job, { status: 'trigger_failed', error: 'The previous Gemini chat is unavailable. Start a fresh job or use the latest job ID from the same chat.' });
      return;
    }
    idleChats.delete(account);
    clearTimeout(idle?.timer);
    if (idle && (!resume || resume.reopen)) await (idle.closing || closeGeminiTab(account, idle.job.targetId));
    await launchJob(job, resume);
  } catch (err) {
    await finishJob(job, { status: 'trigger_failed', error: String(err?.message || err) });
  }
}

async function launchJob(job, resume = null) {
  job.status = 'triggering';
  job.targetId = resume?.targetId || null;
  job.resumeMeta = resume
    ? { targetId: resume.targetId || null, chatUrl: resume.chatUrl, modeUsed: resume.modeUsed, modelUsed: resume.modelUsed, reopen: Boolean(resume.reopen) }
    : null;
  try {
    saveJob(job);
    const trig = await triggerGeminiPrompt({
      account: job.account,
      prompt: job.prompt,
      mode: job.mode,
      model: job.model,
      effort: job.effort,
      files: job.files || [],
      resume,
    });
    if (!trig.ok) {
      await finishJob(job, { status: trig.needsLogin ? 'needs_login' : 'trigger_failed', error: trig.message });
      return;
    }
    if (job.resumeMeta) {
      job.resumeMeta.targetId = trig.targetId;
      job.resumeMeta.reopen = false;
    }
    Object.assign(job, {
      status: 'running',
      targetId: trig.targetId,
      modeUsed: trig.modeUsed,
      modelUsed: trig.modelUsed,
      sendAttempts: trig.sendAttempts,
      connectorHandle: trig.connectorHandle,
      responseBaseline: trig.responseBaseline || 0,
    });
    saveJob(job);
    void monitorJob(job).catch(err => finishJob(job, { status: 'failed', error: String(err?.message || err) }));
  } catch (err) {
    await finishJob(job, { status: 'trigger_failed', error: String(err?.message || err) });
  }
}

async function finishJob(job, result) {
  if (activeJobs.get(job.account) !== job || !['triggering', 'running'].includes(job.status)) return;
  Object.assign(job, result, { completedAt: new Date().toISOString(), waitingForUser: null });
  try {
    saveJob(job);
    if (result.deliveryMethod === 'direct_chat_capture') {
      const fileName = job.completedAt.replace(/[:.]/g, '-') + '-job-' + job.jobId + '.md';
      fs.writeFileSync(path.join(REPLIES_DIR, fileName), result.plan, 'utf8');
    }
  } finally {
    try {
      if (result.chatUrl && job.targetId) {
        const idle = { job, closing: null, timer: setTimeout(async () => {
          if (idleChats.get(job.account) !== idle) return;
          idle.closing = closeGeminiTab(job.account, job.targetId);
          try {
            await idle.closing;
          } finally {
            if (idleChats.get(job.account) === idle) idleChats.delete(job.account);
          }
        }, FOLLOW_UP_WINDOW_MS).unref() };
        idleChats.set(job.account, idle);
      } else if (job.targetId) {
        await closeGeminiTab(job.account, job.targetId);
      }
    } finally {
      activeJobs.delete(job.account);
      void startNextJob(job.account);
    }
  }
}

async function monitorJob(job) {
  let lastSeenText = '';
  let approvalFirstSeenAt = 0;
  let nullSnaps = 0;
  let bouncedSnaps = 0;
  const startedAt = Date.now();
  const timeoutMinutes = job.modeUsed === 'task' ? 30 : 12;

  const canFallbackToHydrogen = () =>
    job.modeUsed === 'chat' &&
    !job.continueJobId &&
    !job.fellBackToHydrogen &&
    !/^hydrogen$/i.test(String(job.model || '').trim()) &&
    /neon|deeper analysis/i.test(String(job.modelUsed || ''));

  const fallbackToHydrogen = async (reason) => {
    log('Falling back from 4 Neon to 4 Hydrogen', { jobId: job.jobId, account: job.account, reason });
    job.fellBackToHydrogen = true;
    job.fallbackReason = reason;
    job.model = 'hydrogen';
    job.waitingForUser = null;
    job.status = 'triggering';
    job.toolCallCount = 0;
    saveJob(job);
    await closeGeminiTab(job.account, job.targetId);
    await launchJob(job);
  };

  await new Promise(resolve => setTimeout(resolve, 8_000));
  while (job.status === 'running' && activeJobs.get(job.account) === job) {
    if (Date.now() - startedAt > timeoutMinutes * 60 * 1000) {
      await finishJob(job, { status: 'failed', error: `Timed out after ${timeoutMinutes} minutes without a response from Gemini.` });
      return;
    }

    const fileApproval = ['chat', 'task'].includes(job.modeUsed)
      ? { connectorHandle: job.connectorHandle, allowWrite: job.allowWrite }
      : null;
    const snap = await inspectGeminiTab(job.targetId, job.responseBaseline, fileApproval);
    if (job.status !== 'running') return;
    if (!snap) {
      nullSnaps += 1;
      if (nullSnaps >= 5) {
        await finishJob(job, { status: 'failed', error: 'Gemini tab closed or disconnected before replying.' });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 3_000));
      continue;
    }
    nullSnaps = 0;
    if (snap?.approvedFileTool) {
      bouncedSnaps = 0;
      log('Approved Gemini bridge file tool', { jobId: job.jobId, tool: snap.approvedFileTool });
      lastSeenText = '';
      approvalFirstSeenAt = 0;
      if (job.waitingForUser) {
        job.waitingForUser = null;
        saveJob(job);
      }
    } else if (snap?.needsUserApproval) {
      bouncedSnaps = 0;
      lastSeenText = '';
      if (!approvalFirstSeenAt) approvalFirstSeenAt = Date.now();
      const waitedSec = Math.floor((Date.now() - approvalFirstSeenAt) / 1000);
      const limitSec = job.approvalTimeoutSeconds;
      job.waitingForUser = 'Gemini paused waiting for "' + snap.approvalLabel + '" in Helium (' + waitedSec + 's / ' + limitSec + 's).';
      saveJob(job);

      if (job.modeUsed === 'chat' && job.allowWrite && waitedSec >= limitSec) {
        job.allowWrite = false;
        job.fellBackToPlanOnly = true;
        job.waitingForUser = null;
        job.status = 'triggering';
        job.prompt = buildJobPrompt(job);
        saveJob(job);
        await closeGeminiTab(job.account, job.targetId);
        await launchJob(job);
        return;
      }
    } else if (snap) {
      if (job.waitingForUser) {
        approvalFirstSeenAt = 0;
        job.waitingForUser = null;
        saveJob(job);
      }
      if (snap.hasErrorToast && !snap.isGenerating && snap.responseCount <= (job.responseBaseline || 0)) {
        const toastMsg = snap.toast || 'Something went wrong';
        job.toastRetryCount = (job.toastRetryCount || 0) + 1;
        if (job.toastRetryCount < 5) {
          if (canFallbackToHydrogen() && job.toastRetryCount >= 2) {
            await fallbackToHydrogen('Gemini Web error toast on 4 Neon: ' + toastMsg);
            return;
          }
          log('Retrying after Gemini error toast', {
            jobId: job.jobId,
            account: job.account,
            attempt: job.toastRetryCount,
            maxAttempts: 5,
            toast: toastMsg,
          });
          job.waitingForUser = null;
          job.status = 'triggering';
          saveJob(job);
          await new Promise(resolve => setTimeout(resolve, 2500 + job.toastRetryCount * 1000));
          if (job.resumeMeta) {
            await launchJob(job, job.resumeMeta);
          } else {
            await closeGeminiTab(job.account, job.targetId);
            await launchJob(job);
          }
          return;
        }
        await finishJob(job, { status: 'failed', error: `Gemini Web error after 5 attempts: ${toastMsg}` });
        return;
      }
      if (
        Date.now() - startedAt > 20_000 &&
        snap.userQueries === 0 &&
        snap.responseCount === 0 &&
        !snap.isGenerating &&
        /\/app\/?$/i.test(snap.chatUrl || '')
      ) {
        bouncedSnaps += 1;
        if (bouncedSnaps >= 3) {
          if (canFallbackToHydrogen()) {
            await fallbackToHydrogen('4 Neon bounced back to home screen');
            return;
          }
          await finishJob(job, { status: 'failed', error: 'Gemini reset back to the home screen without running the prompt.' });
          return;
        }
      } else {
        bouncedSnaps = 0;
      }
      if (
        canFallbackToHydrogen() &&
        Date.now() - startedAt > 240_000 &&
        snap.responseCount <= (job.responseBaseline || 0) &&
        !(job.toolCallCount > 0)
      ) {
        await fallbackToHydrogen('4 Neon stalled >240s without invoking tools or responding');
        return;
      }
      if (!snap.isGenerating && snap.lastResponse) {
        if (snap.lastResponse === lastSeenText) {
          const explicitNoToolText =
            /\b(?:no|don't|do not|cannot|can't|unable|unavailable|not available|without)\b.{0,120}\b(?:read_file|write_file|list_files|search_files|file[- ]?access|file[- ]?reading|local file|file[- ]?system|workspace tools|agy magician)\b/i.test(snap.lastResponse);
          const explicitTaskRefusal =
            snap.lastResponse.length < 900 &&
            explicitNoToolText &&
            /\b(?:TASK\.md|read_file|file[- ]?access|file[- ]?reading|local file|file[- ]?system)\b/i.test(snap.lastResponse);
          const noToolRefusal =
            job.modeUsed === 'chat' &&
            !job.continueJobId &&
            !(Array.isArray(job.files) && job.files.length > 0 && !job.allowWrite) &&
            Boolean(job.connectorHandle) &&
            ((!(job.toolCallCount > 0) && explicitNoToolText) || explicitTaskRefusal);
          if (noToolRefusal) {
            if (canFallbackToHydrogen()) {
              await fallbackToHydrogen('4 Neon replied without MCP tool access');
              return;
            }
            job.noToolRetryCount = (job.noToolRetryCount || 0) + 1;
            if (job.noToolRetryCount <= 3) {
              log('Retrying after Gemini replied without MCP tool access', {
                jobId: job.jobId,
                account: job.account,
                modelUsed: job.modelUsed,
                attempt: job.noToolRetryCount,
                maxAttempts: 3,
              });
              job.waitingForUser = null;
              job.status = 'triggering';
              job.toolCallCount = 0;
              saveJob(job);
              await closeGeminiTab(job.account, job.targetId);
              await new Promise(resolve => setTimeout(resolve, 2500));
              await launchJob(job);
              return;
            }
          }
          await finishJob(job, { status: 'completed', plan: snap.lastResponse, deliveryMethod: 'direct_chat_capture', chatUrl: snap.chatUrl });
          return;
        }
        lastSeenText = snap.lastResponse;
      } else {
        lastSeenText = '';
      }
    }

    await new Promise(resolve => setTimeout(resolve, 3_000));
  }
}

function loadAccountsMap() {
  try {
    const accountsPath = path.resolve(__dirname, 'accounts.json');
    if (fs.existsSync(accountsPath)) {
      return JSON.parse(fs.readFileSync(accountsPath, 'utf8')).accounts || {};
    }
  } catch {
    // ignore invalid accounts.json
  }
  return {};
}

function readApprovedAccount(body) {
  const account = String(body.account || '').trim();
  if (!account) throw new Error('Missing account');
  const acctCfg = loadAccountsMap()[account];
  const approved = body.userApproved === true;
  if (acctCfg?.requireExplicitApproval === true && !approved) {
    throw new Error('Explicit user approval is required for ' + account + '.');
  }
  return account;
}

const server = http.createServer(async (req, res) => {
  const baseUrl = getBaseUrl(req);
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const isLocalPath = url.pathname.startsWith('/local/');
  const isBridgeRoute =
    url.pathname === '/mcp' ||
    url.pathname === '/mcp/' ||
    url.pathname === '/health' ||
    url.pathname.startsWith('/oauth/') ||
    url.pathname.startsWith('/.well-known/');

  if (!isLocalPath && isBridgeRoute) {
    log(`${req.method} ${url.pathname}`, {
      host: req.headers.host,
      ua: req.headers['user-agent'],
      hasAuth: Boolean(req.headers.authorization),
    });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  if (url.pathname === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }

  // ---- LOCAL-ONLY CONTROL API (Antigravity -> Bridge) ----
  if (isLocalPath) {
    if (!isDirectLocalCall(req)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    if (url.pathname === '/local/jobs' && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const account = readApprovedAccount(body);
        const folder = validateProjectFolder(body.folder);
        const task = String(body.task || '').trim();
        if (!task) throw new Error('Missing task');
        const continueJobId = String(body.continueJobId || '').trim();
        const previous = continueJobId ? (jobs.get(continueJobId) || loadJobFromDisk(continueJobId)) : null;
        if (continueJobId) {
          if (!previous || previous.account !== account || previous.folder.toLowerCase() !== folder.toLowerCase()) {
            throw new Error('A follow-up must use a previous job from this account and project folder.');
          }
        }
        const files = validateAttachmentFiles(folder, body.files);
        const mode = previous?.mode || (body.mode === 'task' ? 'task' : 'chat');
        const model = String(body.model || '').trim();
        const effort = ['low', 'medium', 'high'].includes(String(body.effort || '').toLowerCase())
          ? String(body.effort).toLowerCase()
          : 'medium';
        const isRemote = Boolean(body.remote);
        // Remote/unattended failsafe: force read-only plan-only mode immediately when remote=true
        const allowWrite = isRemote ? false : Boolean(body.allowWrite);
        const approvalTimeoutSeconds = Math.min(Math.max(Number(body.approvalTimeoutSeconds || 35), 10), 300);

        const jobId = crypto.randomBytes(24).toString('hex');
        const job = {
          jobId,
          continueJobId,
          account,
          folder,
          fileScope: 'computer',
          task,
          files,
          mode,
          model,
          effort,
          remote: isRemote,
          allowWrite,
          approvalTimeoutSeconds,
          fellBackToPlanOnly: isRemote && Boolean(body.allowWrite),
          status: body.trigger === false ? 'created' : 'queued',
          createdAt: new Date().toISOString(),
          plan: null,
          targetId: null,
          error: null,
        };
        job.prompt = buildJobPrompt(job);
        saveJob(job);
        log('Local job created', { jobId, account, mode, model: model || 'default', folder: path.basename(folder), files: files.length });

        if (body.trigger !== false) enqueueJob(job);

        sendJson(res, 200, job);
      } catch (err) {
        sendJson(res, 400, { error: String(err?.message || err) });
      }
      return;
    }

    if (url.pathname === '/local/limits' && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const account = readApprovedAccount(body);
        const resLimits = await checkGeminiLimits(account);
        sendJson(res, 200, resLimits);
      } catch (err) {
        sendJson(res, 400, { error: String(err?.message || err) });
      }
      return;
    }

    if (url.pathname === '/local/probe-picker' && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const firstAccount = Object.keys(loadAccountsMap())[0] || '';
        const account = readApprovedAccount({ ...body, account: body.account || firstAccount });
        const resProbe = await probeGeminiPicker(account);
        sendJson(res, 200, resProbe);
      } catch (err) {
        sendJson(res, 400, { error: String(err?.message || err) });
      }
      return;
    }

    const jobMatch = url.pathname.match(/^\/local\/jobs\/([a-z0-9_-]+)$/i);
    if (jobMatch && req.method === 'GET') {
      const job = jobs.get(jobMatch[1]);
      const reqAccount = url.searchParams.get('account');
      if (!job || (reqAccount && job.account !== reqAccount)) {
        sendJson(res, 404, { error: 'Job not found for this account.' });
        return;
      }
      sendJson(res, 200, job);
      return;
    }

    sendJson(res, 404, { error: 'Unknown local endpoint' });
    return;
  }

  // ---- OAUTH 2.1 METADATA & ENDPOINTS ----
  if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
    sendJson(res, 200, {
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['files:read', 'notes:write'],
    });
    return;
  }

  if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
    sendJson(res, 200, {
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: ['files:read', 'notes:write'],
    });
    return;
  }

  if (url.pathname === '/oauth/register' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const clientId = `mcp_${crypto.randomBytes(12).toString('hex')}`;
      const authMethod = body.token_endpoint_auth_method || 'none';
      const clientSecret = authMethod === 'none' ? undefined : crypto.randomBytes(24).toString('hex');
      const record = {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: body.client_name || 'Gemini Custom App',
        redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
        grant_types: Array.isArray(body.grant_types) ? body.grant_types : ['authorization_code', 'refresh_token'],
        response_types: Array.isArray(body.response_types) ? body.response_types : ['code'],
        token_endpoint_auth_method: authMethod,
      };
      store.clients[clientId] = record;
      saveStore(store);
      log('OAuth DCR registered', { clientId });
      sendJson(res, 201, record);
    } catch (err) {
      sendJson(res, 400, { error: 'invalid_client_metadata', error_description: String(err?.message || err) });
    }
    return;
  }

  if (url.pathname === '/oauth/authorize' && req.method === 'GET') {
    const params = Object.fromEntries(url.searchParams.entries());
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderAuthorizePage(params));
    return;
  }

  if (url.pathname === '/oauth/authorize' && req.method === 'POST') {
    const raw = await readBody(req);
    const form = Object.fromEntries(new URLSearchParams(raw).entries());
    if (Date.now() < authFailures.lockedUntil) {
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderAuthorizePage(form, 'Too many failed attempts. Please wait 15 minutes and try again.'));
      return;
    }
    if (String(form.passcode || '').trim() !== PASSCODE) {
      authFailures.count += 1;
      if (authFailures.count >= 5) {
        authFailures.lockedUntil = Date.now() + 15 * 60 * 1000;
        authFailures.count = 0;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderAuthorizePage(form, 'Incorrect passcode. Please try again.'));
      return;
    }
    authFailures.count = 0;
    if (!form.redirect_uri) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing redirect_uri' });
      return;
    }
    const code = crypto.randomBytes(24).toString('hex');
    store.codes[code] = {
      client_id: form.client_id || '',
      redirect_uri: form.redirect_uri,
      code_challenge: form.code_challenge || '',
      code_challenge_method: form.code_challenge_method || '',
      scope: form.scope || 'files:read notes:write',
      expiresAt: Date.now() + 5 * 60 * 1000,
    };
    saveStore(store);
    const redirect = new URL(form.redirect_uri);
    redirect.searchParams.set('code', code);
    if (form.state) redirect.searchParams.set('state', form.state);
    log('OAuth code issued', { client_id: form.client_id });
    res.writeHead(302, { Location: redirect.toString() });
    res.end();
    return;
  }

  if (url.pathname === '/oauth/token' && req.method === 'POST') {
    const raw = await readBody(req);
    const ct = String(req.headers['content-type'] || '');
    const params = ct.includes('application/json')
      ? JSON.parse(raw || '{}')
      : Object.fromEntries(new URLSearchParams(raw).entries());

    if (params.grant_type === 'authorization_code') {
      const codeEntry = lookupCredential(store.codes, params.code);
      if (!codeEntry || Date.now() > codeEntry.expiresAt) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Code invalid or expired' });
        return;
      }
      if (codeEntry.code_challenge) {
        const expected = base64url(crypto.createHash('sha256').update(String(params.code_verifier || '')).digest());
        if (expected !== codeEntry.code_challenge) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
          return;
        }
      }
      delete store.codes[params.code];
      const accessToken = crypto.randomBytes(32).toString('hex');
      const refreshToken = crypto.randomBytes(32).toString('hex');
      const expiresIn = 30 * 24 * 3600;
      store.tokens[accessToken] = {
        client_id: codeEntry.client_id,
        scope: codeEntry.scope,
        expiresAt: Date.now() + expiresIn * 1000,
      };
      store.refreshTokens[refreshToken] = { client_id: codeEntry.client_id, scope: codeEntry.scope };
      saveStore(store);
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: expiresIn,
        refresh_token: refreshToken,
        scope: codeEntry.scope,
      });
      return;
    }

    if (params.grant_type === 'refresh_token') {
      const rt = lookupCredential(store.refreshTokens, params.refresh_token);
      if (!rt) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Refresh token invalid' });
        return;
      }
      const accessToken = crypto.randomBytes(32).toString('hex');
      const expiresIn = 30 * 24 * 3600;
      store.tokens[accessToken] = {
        client_id: rt.client_id,
        scope: rt.scope,
        expiresAt: Date.now() + expiresIn * 1000,
      };
      saveStore(store);
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: expiresIn,
        refresh_token: params.refresh_token,
        scope: rt.scope,
      });
      return;
    }

    sendJson(res, 400, { error: 'unsupported_grant_type' });
    return;
  }

  // ---- PUBLIC MCP ENDPOINT (/mcp) ----
  if (url.pathname !== '/mcp' && url.pathname !== '/mcp/') {
    sendJson(res, 404, { error: 'Not Found' });
    return;
  }

  if (req.method === 'HEAD') {
    if (!isAuthorized(req)) {
      res.writeHead(401, corsHeaders({
        'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
      }));
      res.end();
      return;
    }
    res.writeHead(200, corsHeaders({ 'Content-Type': 'application/json', 'MCP-Protocol-Version': MCP_PROTOCOL_VERSIONS[0] }));
    res.end();
    return;
  }

  if (!isAuthorized(req)) {
    sendJson(
      res,
      401,
      { error: 'unauthorized', error_description: 'Bearer token required' },
      { 'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"` }
    );
    return;
  }

  if (req.method === 'GET') {
    res.writeHead(405, corsHeaders({ Allow: 'HEAD, POST, DELETE, OPTIONS', 'Content-Type': 'text/plain' }));
    res.end('Method Not Allowed');
    return;
  }

  if (req.method === 'DELETE') {
    res.writeHead(200, corsHeaders({ 'Content-Type': 'text/plain' }));
    res.end('OK');
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, corsHeaders({ Allow: 'HEAD, POST, DELETE, OPTIONS' }));
    res.end();
    return;
  }

  let payload;
  try {
    payload = JSON.parse((await readBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  const extraHeaders = {};
  const messages = Array.isArray(payload) ? payload : [payload];
  if (messages.some((m) => m && m.method === 'initialize')) {
    extraHeaders['Mcp-Session-Id'] = crypto.randomUUID();
  } else if (req.headers['mcp-session-id']) {
    extraHeaders['Mcp-Session-Id'] = String(req.headers['mcp-session-id']);
  }

  const started = Date.now();
  const outcomes = messages.map(message => ({ message, response: handleRpc(message) }));
  const responses = outcomes.map(({ response }) => response).filter(response => response !== null);
  const tools = outcomes.filter(({ message }) => message?.method === 'tools/call').map(({ message, response }) => ({
    name: TOOLS.some(tool => tool.name === message.params?.name) ? message.params.name : 'unknown',
    argsPreview: JSON.stringify(message.params?.arguments || {}).slice(0, 140),
    failed: Boolean(response?.error || response?.result?.isError),
    resultBytes: (response?.result?.content || []).reduce((size, item) => size + Buffer.byteLength(item.text || ''), 0),
  }));
  const initialized = outcomes.find(({ message }) => message?.method === 'initialize')?.response?.result;
  res.once('close', () => {
    if (!res.writableEnded) {
      log('MCP client closed before response finished', {
        google: req.headers['user-agent'] === 'Google',
        methods: messages.map(message => message?.method),
        elapsedMs: Date.now() - started,
      });
    }
  });
  res.once('finish', () => log('RPC handled', {
    google: req.headers['user-agent'] === 'Google',
    methods: messages.map(message => message?.method),
    responseCount: responses.length,
    httpStatus: res.statusCode,
    elapsedMs: Date.now() - started,
    ...(tools.length ? { tools } : {}),
    ...(initialized ? { protocolVersion: initialized.protocolVersion } : {}),
  }));

  if (responses.length === 0) {
    res.writeHead(202, corsHeaders(extraHeaders));
    res.end();
    return;
  }

  sendJson(res, 200, Array.isArray(payload) ? responses : responses[0], extraHeaders);
});

server.listen(PORT, '127.0.0.1', () => {
  log('Permanent Bridge v0.3 started', { port: PORT, defaultRoot: loadFolderConfig().defaultRoot });
  console.log(`LOCAL_BRIDGE_V03_READY port=${PORT}`);
});
