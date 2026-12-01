import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.BRIDGE_PORT || 38471);
const LOCKED_ACCOUNT = String(process.env.BRIDGE_ACCOUNT || '').trim();
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const accounts = fs.existsSync(ACCOUNTS_FILE)
  ? (JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')).accounts || {})
  : {};
const ACCOUNT_CFG = accounts[LOCKED_ACCOUNT] || {};
const PROVIDER_NAME = String(process.env.BRIDGE_PROVIDER_NAME || ACCOUNT_CFG.displayName || LOCKED_ACCOUNT).trim();
const TOKEN_FILE = path.join(__dirname, 'local-api-token.txt');
const REQUIRES_EXPLICIT_USER_CONFIRM = ACCOUNT_CFG.requireExplicitApproval === true;

if (!LOCKED_ACCOUNT) {
  console.error('BRIDGE_ACCOUNT environment variable is required.');
  process.exit(1);
}

function getLocalToken() {
  return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function localFetch(urlPath, opts = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}${urlPath}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'X-Local-Token': getLocalToken(),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `Bridge HTTP ${res.status}`);
  return data;
}

const APPROVAL_NOTE = REQUIRES_EXPLICIT_USER_CONFIRM
  ? ` IMPORTANT FOR ${PROVIDER_NAME}: ${PROVIDER_NAME} defaults to NOT using Anti-Gemini Magician. Do NOT call this tool unless the user's prompt or parent directions explicitly specify using Magician for ${PROVIDER_NAME}. Otherwise skip Gemini Web and complete the task directly yourself. Only set userApproved=true when explicitly instructed.`
  : '';

const approvalSchema = REQUIRES_EXPLICIT_USER_CONFIRM ? {
  userApproved: {
    type: 'boolean',
    description: `Set true only after the user explicitly approves using ${PROVIDER_NAME} for this task.`,
  },
} : {};

const TOOLS = [
  {
    name: 'plan_with_my_gemini',
    description:
      `[You are "${PROVIDER_NAME}", locked strictly to account "${LOCKED_ACCOUNT}"] ` +
      `Delegate a planning, architecture, or deep-thinking task to this provider's own Gemini Web account (gemini.google.com). ` +
      `Use effort="medium" for most tasks and effort="high" for big/complex tasks. Use continue_job_id for a small follow-up to the same job. Omit it for a new task or unrelated subtask.${APPROVAL_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Clear description of what you want Gemini Web to analyze or plan.',
        },
        folder: {
          type: 'string',
          description: 'Absolute path to the task project. Jobs can read across local drives and can write across those drives when allowWrite=true.',
        },
        continue_job_id: {
          type: 'string',
          description: 'Previous job ID in this account and folder to continue the SAME Gemini chat (e.g., planning rounds or 25%/50%/75%/100% milestone check-ins). Stays open for 90 minutes and automatically reopens the saved chat URL if closed.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 10,
          description: 'Optional list of local file paths (absolute or relative to folder; max 10 files, under 100 MB total) to upload directly into Gemini Web as attachments alongside your prompt. Over-informing Gemini Web with relevant source/config/log files is encouraged.',
        },
        mode: {
          type: 'string',
          enum: ['chat', 'task'],
          description: 'Use "chat" for normal replies or "task" to submit work to Gemini Task mode, which can use Google’s remote computer. Default: "chat". A follow-up inherits its mode.',
        },
        model: {
          type: 'string',
          description: 'Optional Gemini Web model. Task mode defaults to Neon. Chat mode defaults to "highest".',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Chat mode Thinking level under Deeper analysis (4 Neon): "low" (Fast and efficient), "medium" (Balanced depth, default for most tasks), or "high" (Extra thorough, for big/complex tasks). Task mode leaves Thinking level alone.',
        },
        allowWrite: {
          type: 'boolean',
          description: 'Default false. Set true to permit write_file across local drives for this job. Unresolved Chat write prompts can fall back to read-only. Remote jobs are read-only.',
        },
        remote: {
          type: 'boolean',
          description: 'Set true when running remotely/unattended (user is away from keyboard). Immediately skips write_file and stays in read-only plan-only mode.',
        },
        approvalTimeoutSeconds: {
          type: 'integer',
          description: 'Seconds to wait on an in-chat Gemini Allow popup before automatically falling back to read-only plan-only mode (default: 35, max: 300).',
        },
        ...approvalSchema,
        wait: {
          type: 'boolean',
          description: 'If true (default), wait for Gemini Web to return the finished plan. Set false for long Task Mode jobs to get a job_id immediately.',
        },
        timeoutSeconds: {
          type: 'integer',
          description: 'Max seconds to wait when wait=true (default: 120, capped at 140 so it always returns a job_id before a 180s MCP client deadline).',
        },
      },
      required: ['task', 'folder'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_gemini_job',
    description: `[You are "${PROVIDER_NAME}", locked to "${LOCKED_ACCOUNT}"] Check the status and retrieve the finished plan for a Gemini Web job started by this provider.`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'The job_id returned by plan_with_my_gemini.',
        },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_gemini_limits',
    description:
      `[You are "${PROVIDER_NAME}", locked to "${LOCKED_ACCOUNT}"] ` +
      `Inspect this provider's Gemini Web page without sending a prompt. Reports available models and any visible remaining usage and reset time.${APPROVAL_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: approvalSchema,
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  if ((name === 'plan_with_my_gemini' || name === 'check_gemini_limits') &&
      REQUIRES_EXPLICIT_USER_CONFIRM && args.userApproved !== true) {
    return {
      isError: true,
      content: [{ type: 'text', text: `${PROVIDER_NAME} defaults to NOT using Anti-Gemini Magician. Only call this tool when the user or parent directions explicitly specify using Magician for ${PROVIDER_NAME} (and set userApproved=true). Otherwise skip Gemini Web and complete the task directly.` }],
    };
  }
  if (name === 'check_gemini_limits') {
    const info = await localFetch('/local/limits', {
      method: 'POST',
      body: JSON.stringify({ account: LOCKED_ACCOUNT, userApproved: args.userApproved === true }),
    });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              providerName: PROVIDER_NAME,
              lockedAccount: LOCKED_ACCOUNT,
              requiresUserConfirmationBeforeUse: REQUIRES_EXPLICIT_USER_CONFIRM,
              ...info,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === 'plan_with_my_gemini') {
    const job = await localFetch('/local/jobs', {
      method: 'POST',
      body: JSON.stringify({
        account: LOCKED_ACCOUNT,
        folder: args.folder,
        continueJobId: args.continue_job_id,
        files: Array.isArray(args.files) ? args.files : [],
        userApproved: args.userApproved === true,
        task: args.task,
        mode: args.mode,
        model: args.model ? String(args.model) : '',
        effort: args.effort ? String(args.effort) : 'medium',
        allowWrite: Boolean(args.allowWrite),
        remote: Boolean(args.remote),
        approvalTimeoutSeconds: args.approvalTimeoutSeconds ? Number(args.approvalTimeoutSeconds) : 35,
        trigger: true,
      }),
    });

    if (job.status === 'needs_login' || job.status === 'trigger_failed') {
      return {
        isError: true,
        content: [{ type: 'text', text: job.error || `Failed to trigger Gemini Web (${job.status}).` }],
      };
    }

    const shouldWait = args.wait !== false;
    if (!shouldWait) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                job_id: job.jobId,
                provider: PROVIDER_NAME,
                account: LOCKED_ACCOUNT,
                status: job.status,
                modeUsed: job.modeUsed,
                modelUsed: job.modelUsed,
                next: 'Call check_gemini_job with this job_id to retrieve the finished plan.',
              },
              null,
              2
            ),
          },
        ],
      };
    }

    // Cap at 140s so plan_with_my_gemini always returns a job_id before a 180s MCP client deadline
    const timeoutSec = Math.min(Math.max(Number(args.timeoutSeconds || 120), 15), 140);
    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      await sleep(2500);
      const latest = await localFetch(`/local/jobs/${job.jobId}?account=${encodeURIComponent(LOCKED_ACCOUNT)}`);
      if (latest.status === 'completed') {
        const notes = [];
        if (latest.fellBackToHydrogen) notes.push(`4 Neon was unavailable (${latest.fallbackReason || 'stalled'}), so the bridge automatically fell back to 4 Hydrogen.`);
        if (latest.fellBackToPlanOnly) notes.push('Write approval was skipped/timed out, so the bridge automatically fell back to read-only plan-only mode.');
        const fallbackNote = notes.length ? `\n*(Note: ${notes.join(' ')})*\n` : '';
        return {
          content: [
            {
              type: 'text',
              text: `# Result from Gemini Web (${PROVIDER_NAME} / ${LOCKED_ACCOUNT}, mode: ${latest.modeUsed}, model: ${latest.modelUsed || 'default'}, job ${latest.jobId})${fallbackNote}\n\n${latest.plan}`,
            },
          ],
        };
      }
      if (['failed', 'needs_login', 'trigger_failed'].includes(latest.status)) {
        return { isError: true, content: [{ type: 'text', text: latest.error || 'Gemini job failed.' }] };
      }
    }

    return {
      content: [
        {
          type: 'text',
          text:
            `Gemini Web (${PROVIDER_NAME} / ${LOCKED_ACCOUNT}) is still working on job "${job.jobId}" after ${timeoutSec}s. ` +
            `Call check_gemini_job(job_id="${job.jobId}") shortly to retrieve the plan once Gemini finishes.`,
        },
      ],
    };
  }

  if (name === 'check_gemini_job') {
    const jobId = String(args.job_id || '').trim();
    if (!jobId) throw new Error('Missing job_id');
    const latest = await localFetch(`/local/jobs/${encodeURIComponent(jobId)}?account=${encodeURIComponent(LOCKED_ACCOUNT)}`);
    if (['failed', 'needs_login', 'trigger_failed'].includes(latest.status)) {
      return { isError: true, content: [{ type: 'text', text: latest.error || 'Gemini job failed.' }] };
    }
    if (latest.status === 'completed') {
      const notes = [];
      if (latest.fellBackToHydrogen) notes.push(`4 Neon was unavailable (${latest.fallbackReason || 'stalled'}), so the bridge automatically fell back to 4 Hydrogen.`);
      if (latest.fellBackToPlanOnly) notes.push('Write approval was skipped/timed out, so the bridge automatically fell back to read-only plan-only mode.');
      const fallbackNote = notes.length ? `\n*(Note: ${notes.join(' ')})*\n` : '';
      return {
        content: [
          {
            type: 'text',
            text: `# Result from Gemini Web (${PROVIDER_NAME} / ${LOCKED_ACCOUNT}, mode: ${latest.modeUsed}, model: ${latest.modelUsed || 'default'}, job ${latest.jobId})${fallbackNote}\n\n${latest.plan}`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              job_id: latest.jobId,
              provider: PROVIDER_NAME,
              account: LOCKED_ACCOUNT,
              status: latest.status,
              modeUsed: latest.modeUsed,
              modelUsed: latest.modelUsed,
              waitingForUser: latest.waitingForUser || null,
              error: latest.error,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: `gemini-web-bridge-${LOCKED_ACCOUNT}`, version: '1.0.0' },
        },
      });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result });
    } else if (method === 'resources/list') {
      send({ jsonrpc: '2.0', id, result: { resources: [] } });
    } else if (method === 'prompts/list') {
      send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] },
    });
  }
});
