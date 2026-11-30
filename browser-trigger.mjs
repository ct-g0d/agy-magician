import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');

function loadConfig() {
  return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getHeliumWsUrl(cfg) {
  const portFile = cfg.browserDevToolsActivePort || cfg.heliumDevToolsActivePort;
  if (!fs.existsSync(portFile)) {
    throw new Error(
      'Helium remote debugging is not active. Open chrome://inspect/#remote-debugging in Helium and turn Remote debugging ON.'
    );
  }
  const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const port = (lines[0] || '').trim();
  const wsPath = (lines[1] || '').trim();
  if (!port || !wsPath) {
    throw new Error(`Invalid DevToolsActivePort file at ${portFile}`);
  }
  return `ws://127.0.0.1:${port}${wsPath}`;
}

class BrowserCdp {
  constructor() {
    this.ws = null;
    this.wsUrl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.keepaliveTimer = null;
    this.connectPromise = null;
  }

  startKeepalive() {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    // Gentle 60s keepalive that never force-closes a healthy open WebSocket
    this.keepaliveTimer = setInterval(async () => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        await Promise.race([
          this.send('Target.getTargets'),
          sleep(8000).then(() => null),
        ]);
      } catch {
        // Let the real WebSocket 'close' event handle actual disconnects
      }
    }, 60_000);
    this.keepaliveTimer.unref?.();
  }

  async ensureConnected(wsUrl) {
    if (this.connectPromise) {
      return this.connectPromise;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.wsUrl === wsUrl) {
      return;
    }
    this.close();
    this.wsUrl = wsUrl;
    this.connectPromise = new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              'Timed out waiting for Helium remote debugging approval. Use desktop controls to click "Allow" on Helium’s native dialog for this local bridge connection, then retry.'
            )
          ),
        120_000
      );
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.startKeepalive();
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || 'Helium CDP WebSocket error (make sure Helium is open with remote debugging enabled).'));
      });
      ws.addEventListener('message', (evt) => {
        try {
          const msg = JSON.parse(String(evt.data));
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
            else res(msg.result);
          }
        } catch {
          // ignore
        }
      });
      ws.addEventListener('close', () => {
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error('Helium CDP connection closed'));
        }
        this.pending.clear();
        this.ws = null;
      });
    }).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Helium CDP is not connected'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Helium did not respond to ${method}.`));
      }, 10_000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  async evalJs(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'JS eval error');
    }
    return res.result?.value;
  }

  close() {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

const sharedCdp = new BrowserCdp();
const activeTabs = new Map(); // targetId -> sessionId
const EDITOR = 'rich-textarea [contenteditable="true"], div.ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], input-area-v2 [contenteditable="true"], input-area-v2 textarea, textarea[aria-label*="prompt" i]';
const STOP_LABEL = 'stop response|stop generating|stop task';

export function isHeliumConnected() {
  return Boolean(sharedCdp.ws && sharedCdp.ws.readyState === WebSocket.OPEN);
}

export async function closeGeminiTab(_account, targetId) {
  if (!targetId) return;
  const sessionId = activeTabs.get(targetId);
  activeTabs.delete(targetId);
  try {
    const cfg = loadConfig();
    const wsUrl = getHeliumWsUrl(cfg);
    await sharedCdp.ensureConnected(wsUrl);
    const closed = await sharedCdp.send('Target.closeTarget', { targetId });
    if (closed?.success === true) return;
  } catch {
    // fall through to New chat reset below
  }
  // Fallback if closing the tab fails: click "New chat" at the top-left corner so old context never leaks
  if (sessionId) {
    try {
      await sharedCdp.evalJs(sessionId, `(() => {
        if (location.origin !== 'https://gemini.google.com') return;
        const candidates = Array.from(document.querySelectorAll('a, button, [role="button"]'));
        const btn = candidates.find(el => {
          const r = el.getBoundingClientRect();
          if (r.top > 220 || r.left > 320 || r.width < 20) return false;
          const t = ((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).trim().toLowerCase();
          return /new chat|新对话|新聊天|新增對話|新聊天/i.test(t);
        });
        if (btn) btn.click();
      })()`);
    } catch {
      // ignore
    }
  }
}

/**
 * Inspect the open background Gemini tab:
 * - Detects whether Gemini is still generating or calling tools
 * - Detects unexpected approval/confirmation prompts (e.g. Task Mode high-stakes actions)
 * - Extracts the clean final response text (handling A/B Choice splits too)
 */
export async function inspectGeminiTab(targetId, responseBaseline = 0, fileApproval = null) {
  const sessionId = activeTabs.get(targetId);
  if (!sessionId) return null;
  try {
    return await sharedCdp.evalJs(sessionId, `(() => {
      const toast = Array.from(document.querySelectorAll('[role="alert"], .mat-mdc-snack-bar-label, snack-bar-container'))
        .map(el => (el.textContent || '').trim()).filter(Boolean).join(' | ');

      const stopBtn = Array.from(document.querySelectorAll('button')).find(b => {
        const l = (b.getAttribute('aria-label') || b.textContent || '').toLowerCase();
        return /${STOP_LABEL}/.test(l) || (l.trim() === 'stop' && b.closest('input-area-v2, rich-textarea, form'));
      });

      const toolBusy = Boolean(
        document.querySelector('mat-progress-bar, .loading-indicator, [aria-busy="true"]')
      );

      const allowedLabels = ['always allow', 'allow all', 'allow', 'allow once'];
      const buttonLabel = button => (button.getAttribute('aria-label') || button.innerText || button.textContent || '').trim().toLowerCase();
      // Ignore controls that have been disabled or hidden after an approval.
      const approvalButtons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(b => {
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        const style = window.getComputedStyle(b);
        if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
        const rect = b.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 10) return false;
        return [...allowedLabels, 'confirm', 'approve'].includes(buttonLabel(b));
      });
      const approvalBtn = approvalButtons[0];

      let approvedFileTool = null;
      const approval = ${JSON.stringify(fileApproval)};
      if (approval?.connectorHandle && location.origin === 'https://gemini.google.com') {
        const clicked = window.__agyApprovedFileButtons ??= new WeakSet();
        const tools = [
          ['list_files', /\\blist (?:local )?files\\b/],
          ['read_file', /\\bread (?:a |local )?files?\\b/],
          ['search_files', /\\bsearch (?:local )?files\\b/],
          ['write_file', /\\bwrite (?:a |local )?files?\\b/],
        ];
        const fileButtons = allowedLabels.flatMap(label => approvalButtons.filter(button => buttonLabel(button) === label));
        for (const button of fileButtons) {
          if (clicked.has(button) || button.closest('.markdown, user-query')) continue;
          const dialog = button.closest('[role="dialog"], [role="alertdialog"], mat-dialog-container, tool-call-confirmation, mcp-tool-confirmation');
          const text = (dialog?.innerText || '').trim().toLowerCase();
          if (!text || !text.includes(approval.connectorHandle.toLowerCase())) continue;
          if (buttonLabel(button) === 'allow all' && /\\ball (?:tools|actions|permissions)\\b/.test(text)) continue;
          const matches = tools.filter(([name, words]) => new RegExp('\\\\b' + name + '\\\\b').test(text) || words.test(text));
          if (matches.length !== 1) continue;
          const [name] = matches[0];
          if (name === 'write_file' && !approval.allowWrite) continue;
          for (const choice of fileButtons) {
            if (dialog.contains(choice)) clicked.add(choice);
          }
          button.click();
          approvedFileTool = name;
          break;
        }
      }

      // Extract clean markdown content from model responses (excluding collapsed "Show thinking" headers)
      const containers = Array.from(document.querySelectorAll('model-response .markdown, model-response message-content, .model-response-text, task-response .markdown, task-response message-content, [data-test-id="task-response"] .markdown'));
      const texts = containers
        .map(el => (el.innerText || el.textContent || '').trim())
        .filter(Boolean);

      // Handle occasional A/B "Which response is more helpful?" split: Choice A is first substantial block
      const hasABChoice = Array.from(document.querySelectorAll('button')).some(b =>
        (b.textContent || '').toLowerCase().includes('this response is more helpful')
      );

      const responses = texts.slice(${responseBaseline});
      const lastResponse = hasABChoice && responses.length >= 2 ? responses[0] : (responses.at(-1) || '');

      return {
        isGenerating: Boolean(stopBtn) || toolBusy,
        hasErrorToast: /something went wrong/i.test(toast),
        toast,
        needsUserApproval: Boolean(approvalBtn),
        approvedFileTool,
        approvalLabel: approvalBtn ? buttonLabel(approvalBtn) : '',
        responseCount: responses.length,
        userQueries: document.querySelectorAll('user-query, .user-query-container, [data-test-id="user-query"]').length,
        chatUrl: location.origin === 'https://gemini.google.com' ? location.href : null,
        lastResponse,
        hasABChoice,
      };
    })()`);
  } catch {
    return null;
  }
}

async function waitForGeminiReady(sessionId, geminiUrl, attempts = 3) {
  for (let navAttempt = 0; navAttempt < attempts; navAttempt++) {
    if (navAttempt > 0) {
      await sharedCdp.send('Page.navigate', { url: geminiUrl }, sessionId);
      await sleep(1500);
    }

    for (let i = 0; i < 45; i++) {
      const state = await sharedCdp.evalJs(sessionId, `(() => {
        const href = location.href || '';
        if (href.startsWith('chrome-error://') || href.includes('chromewebdata')) {
          return { status: 'network_error', href };
        }
        if (href.includes('accounts.google.com') || href.includes('ServiceLogin')) {
          return { status: 'needs_login', href };
        }
        const acctBtn = document.querySelector('a[aria-label*="Google Account"], button[aria-label*="Google Account"], a[aria-label*="Google 账号"], button[aria-label*="Google 账号"], a[aria-label*="Google 帐号"], button[aria-label*="Google 帐号"]');
        const acctLabel = acctBtn ? (acctBtn.getAttribute('aria-label') || '') : '';
        const emailMatch = acctLabel.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/);
        const email = emailMatch ? emailMatch[0].toLowerCase() : '';

        const editor = document.querySelector(${JSON.stringify(EDITOR)});
        if (editor) {
          const rect = editor.getBoundingClientRect();
          if (rect.width > 40 && rect.height > 10) {
            return { status: 'ready', href, email, acctLabel };
          }
        }
        return { status: 'loading', href, email };
      })()`);

      if (state?.status === 'network_error') {
        await sleep(2000);
        break;
      }
      if (state?.status === 'needs_login' || state?.status === 'ready') {
        return state;
      }
      await sleep(500);
    }
  }
  return { status: 'timeout', href: 'timeout' };
}

async function clearAndFocusEditor(sessionId) {
  return await sharedCdp.evalJs(sessionId, `(() => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    if (!editor) return false;
    editor.focus();
    if (editor.tagName === 'TEXTAREA') editor.select();
    else {
      const range = document.createRange();
      range.selectNodeContents(editor);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    document.execCommand('delete', false, null);
    return true;
  })()`);
}

async function clickSendOrEnter(sessionId) {
  const clickedSend = await sharedCdp.evalJs(sessionId, `(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const sendBtn = buttons.find(b => {
      const label = (b.getAttribute('aria-label') || b.getAttribute('mattooltip') || b.textContent || '').toLowerCase();
      return !b.disabled && (label.includes('send message') || ['send', 'send task', 'submit', 'submit task', 'start task'].includes(label.trim()));
    });
    if (sendBtn) { sendBtn.click(); return true; }
    return false;
  })()`);

  if (!clickedSend) {
    await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId);
    await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId);
  }
}

async function verifySendAccepted(sessionId, previousUserQueries = null, taskStartUrl = null) {
  for (let i = 0; i < 14; i++) {
    await sleep(500);
    const check = await sharedCdp.evalJs(sessionId, `(() => {
      const editor = document.querySelector(${JSON.stringify(EDITOR)});
      const editorText = (editor?.value ?? editor?.innerText ?? editor?.textContent ?? '').trim();
      const toast = Array.from(document.querySelectorAll('[role="alert"], .mat-mdc-snack-bar-label, snack-bar-container'))
        .map(el => (el.textContent || '').trim()).filter(Boolean).join(' | ');
      const hasErrorToast = /something went wrong/i.test(toast);
      const userQueries = document.querySelectorAll('user-query, .user-query-container, [data-test-id="user-query"], task-user-query').length;
      const stopBtn = Array.from(document.querySelectorAll('button')).some(b => {
        const l = (b.getAttribute('aria-label') || b.textContent || '').toLowerCase();
        return /${STOP_LABEL}/.test(l) || (l.trim() === 'stop' && b.closest('input-area-v2, rich-textarea, form'));
      });
      return { editorLen: editorText.length, hasErrorToast, toast, userQueries, stopBtn, url: location.href };
    })()`);

    if (check?.hasErrorToast) {
      return { accepted: false, reason: check.toast || 'Something went wrong toast' };
    }
    const submitted = previousUserQueries === null
      ? check?.userQueries > 0 || check?.stopBtn || (taskStartUrl ? check?.url && check.url !== taskStartUrl : i >= 4)
      : check?.userQueries > previousUserQueries || check?.stopBtn;
    if (check && check.editorLen === 0 && submitted) {
      return { accepted: true };
    }
  }
  return { accepted: false, reason: 'Prompt remained in input box after clicking Send' };
}

const PICKER_SCRIPT_FILE = path.join(__dirname, 'picker-script.js');

async function selectGeminiModel(sessionId, requestedModel, effort = 'medium') {
  const wanted = String(requestedModel || '').trim();
  if (!wanted) return 'default';
  const pickBottomMost = wanted.toLowerCase() === 'highest' || wanted.toLowerCase() === 'bottom';
  const normalizedEffort = effort === null ? null : ['low', 'medium', 'high'].includes(String(effort || '').toLowerCase())
    ? String(effort).toLowerCase()
    : 'medium';

  // Hot-load picker-script.js from disk so future UI tweaks NEVER need a server restart or Allow popup!
  const scriptSrc = fs.readFileSync(PICKER_SCRIPT_FILE, 'utf8');
  await sharedCdp.evalJs(sessionId, scriptSrc);

  // Wait up to 3s for Gemini's model switcher to finish hydrating after the prompt box appears
  let opened = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    opened = await sharedCdp.evalJs(
      sessionId,
      `window.__agyFindAndOpenModelPicker(${JSON.stringify(wanted)}, ${JSON.stringify(pickBottomMost)}, ${effort === null})`
    );
    if (opened?.status === 'already_selected' || opened?.status === 'opened') break;
    await sleep(500);
  }

  if (opened?.status === 'already_selected') return opened.label;
  if (opened?.status !== 'opened') {
    const dbg = opened?.nearEditor ? ` | nearEditor=${JSON.stringify(opened.nearEditor)}` : '';
    return `default (picker not found for "${wanted}"${dbg})`;
  }

  await sleep(800);

  const chosen = await sharedCdp.evalJs(
    sessionId,
    `window.__agySelectModelOption(${JSON.stringify(wanted)}, ${JSON.stringify(pickBottomMost)}, ${JSON.stringify(normalizedEffort)})`
  );

  if (chosen?.ok) {
    await sleep(500);
    return chosen.availableLabels
      ? `${chosen.label} (from: ${chosen.availableLabels.join(' | ')})`
      : (chosen.label || wanted);
  }

  await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
  await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
  await sleep(250);
  return `default (opened "${opened.prev}", option "${wanted}" not found, overlays=${chosen?.overlayCount ?? 0})`;
}

async function activateTaskMode(sessionId) {
  const control = `((click) => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    if (!editor) return false;
    const rect = editor.getBoundingClientRect();
    const candidates = Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"], [role="button"]'));
    const task = candidates.find(el => {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('nav, aside, [role="navigation"]')) return false;
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || Math.abs(box.top - rect.bottom) > 180) return false;
      const labels = [el.getAttribute('aria-label'), el.innerText, el.textContent];
      return labels.some(label => /^(task|task mode|switch to task mode)$/i.test(label?.trim()));
    });
    if (!task) return false;
    const selected = task.matches('[aria-pressed="true"], [aria-selected="true"], [aria-checked="true"], [data-state="active"], [data-state="on"], .active, .selected') ||
      Boolean(task.closest('.mat-button-toggle-checked, [data-mode="task"][data-state="active"]'));
    if (selected) return 'active';
    if (click) task.click();
    return 'found';
  })`;
  let clicked = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const status = await sharedCdp.evalJs(sessionId, `${control}(${!clicked})`);
    if (status === 'active') return true;
    if (status === 'found') clicked = true;
    await sleep(250);
  }
  return false;
}

export async function checkGeminiLimits(account) {
  const cfg = loadConfig();
  const acct = cfg.accounts[account];
  if (!acct) throw new Error(`Unknown account: ${account}`);
  if (acct.googleUserIndex === null || acct.googleUserIndex === undefined) {
    return { ok: false, error: `Account "${account}" has no Helium /u/N slot configured.` };
  }
  const wsUrl = getHeliumWsUrl(cfg);
  await sharedCdp.ensureConnected(wsUrl);
  const geminiUrl = `https://gemini.google.com/u/${acct.googleUserIndex}/app`;
  const { targetId } = await sharedCdp.send('Target.createTarget', { url: geminiUrl, background: true });
  try {
    const { sessionId } = await sharedCdp.send('Target.attachToTarget', { targetId, flatten: true });
    activeTabs.set(targetId, sessionId);
    await sharedCdp.send('Page.enable', {}, sessionId);
    await sharedCdp.send('Runtime.enable', {}, sessionId);
    const state = await waitForGeminiReady(sessionId, geminiUrl);
    if (state?.status !== 'ready') {
      return { ok: false, account, provider: acct.displayName, error: `Gemini page state: ${state?.status || 'unknown'}` };
    }
    if (acct.expectedEmail && state.email !== acct.expectedEmail.trim().toLowerCase()) {
      return { ok: false, account, provider: acct.displayName, error: 'Could not verify the locked Google account for this browser slot.' };
    }
    const scriptSrc = fs.readFileSync(PICKER_SCRIPT_FILE, 'utf8');
    await sharedCdp.evalJs(sessionId, scriptSrc);

    // Open the model dropdown to expose any per-model limits or reset times
    let opened = null;
    for (let i = 0; i < 6; i++) {
      opened = await sharedCdp.evalJs(sessionId, `window.__agyFindAndOpenModelPicker('highest', true)`);
      if (opened?.status === 'opened' || opened?.status === 'already_selected') break;
      await sleep(400);
    }
    await sleep(700);
    const info = await sharedCdp.evalJs(sessionId, `window.__agyReadLimitsAndModels()`);

    // Close menu cleanly before closing tab
    await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
    await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);

    return {
      ok: true,
      provider: acct.displayName,
      account,
      slot: `/u/${acct.googleUserIndex}`,
      email: state.email || acct.expectedEmail || 'unknown',
      currentSelection: opened?.prev || opened?.label || 'unknown',
      models: info?.models || [],
      limitNotices: info?.limitNotices || [],
      checkedAt: new Date().toISOString(),
      summary:
        info?.limitNotices?.length
          ? info.limitNotices.join(' | ')
          : 'No remaining quota or reset time was visible. Remaining usage and reset time are unknown.',
    };
  } finally {
    await closeGeminiTab(account, targetId);
  }
}

export async function probeGeminiPicker(account) {
  const cfg = loadConfig();
  const acct = cfg.accounts[account];
  if (!acct) throw new Error(`Unknown account: ${account}`);
  const wsUrl = getHeliumWsUrl(cfg);
  await sharedCdp.ensureConnected(wsUrl);
  const geminiUrl = `https://gemini.google.com/u/${acct.googleUserIndex}/app`;
  const { targetId } = await sharedCdp.send('Target.createTarget', { url: geminiUrl, background: true });
  const { sessionId } = await sharedCdp.send('Target.attachToTarget', { targetId, flatten: true });
  activeTabs.set(targetId, sessionId);
  try {
    await sharedCdp.send('Page.enable', {}, sessionId);
    await sharedCdp.send('Runtime.enable', {}, sessionId);
    const state = await waitForGeminiReady(sessionId, geminiUrl);
    if (state?.status !== 'ready') return { ok: false, state };
    const result = await selectGeminiModel(sessionId, acct.defaultModel || 'highest');
    return { ok: true, account, slot: acct.googleUserIndex, email: state.email, selected: result };
  } finally {
    await closeGeminiTab(account, targetId);
  }
}

// Serialize only the brief browser-tab trigger phase (~6s per tab) so parallel subagents never step on each other!
let triggerQueue = Promise.resolve();

export function triggerGeminiPrompt(opts) {
  const run = triggerQueue.then(() => triggerGeminiPromptInternal(opts));
  triggerQueue = run.catch(() => {});
  return run;
}

async function triggerGeminiPromptInternal({ account, prompt, mode = 'chat', model = '', effort = 'medium', resume = null }) {
  const cfg = loadConfig();
  const acct = cfg.accounts[account];
  if (!acct) throw new Error(`Unknown account: ${account}`);
  if (acct.googleUserIndex === null || acct.googleUserIndex === undefined) {
    return {
      ok: false,
      needsLogin: true,
      message: `Account "${account}" is not mapped to a Helium /u/N slot yet in accounts.json.`,
    };
  }

  const wsUrl = getHeliumWsUrl(cfg);
  await sharedCdp.ensureConnected(wsUrl);

  const geminiUrl = `https://gemini.google.com/u/${acct.googleUserIndex}/app`;
  const { targetId } = resume || await sharedCdp.send('Target.createTarget', {
    url: geminiUrl,
    background: true,
  });

  let keepTab = false;
  try {
    const result = await submitGeminiPrompt({ account, acct, geminiUrl, targetId, prompt, mode, model, effort, resume });
    keepTab = result.ok;
    return result;
  } finally {
    if (!keepTab) await closeGeminiTab(account, targetId);
  }
}

async function submitGeminiPrompt({ account, acct, geminiUrl, targetId, prompt, mode, model, effort, resume }) {
  let sessionId = activeTabs.get(targetId);
  if (!resume) {
    ({ sessionId } = await sharedCdp.send('Target.attachToTarget', { targetId, flatten: true }));
    activeTabs.set(targetId, sessionId);
    await sharedCdp.send('Page.enable', {}, sessionId);
    await sharedCdp.send('Runtime.enable', {}, sessionId);
  } else if (!sessionId) {
    return { ok: false, message: 'The previous Gemini chat has closed.' };
  }

  const state = await waitForGeminiReady(sessionId, geminiUrl, resume ? 1 : 3);
  if (state?.status === 'needs_login') {
    return {
      ok: false,
      needsLogin: true,
      message: `Helium slot /u/${acct.googleUserIndex} for "${account}" is signed out of Google.`,
    };
  }
  if (state?.status !== 'ready') {
    return {
      ok: false,
      message: `Could not load Gemini prompt box in Helium /u/${acct.googleUserIndex} (last state: ${state?.status || 'unknown'}).`,
    };
  }

  const expected = String(acct.expectedEmail || '').trim().toLowerCase();
  if (expected && state.email !== expected) {
    return {
      ok: false,
      message: `Could not verify the locked Google account for "${account}" in Helium /u/${acct.googleUserIndex}.`,
    };
  }

  let before = null;
  if (resume) {
    before = await inspectGeminiTab(targetId);
    if (!before?.chatUrl || before.chatUrl !== resume.chatUrl || !before.responseCount || before.isGenerating || before.needsUserApproval) {
      return { ok: false, message: 'The previous Gemini chat changed or is busy. Start a fresh job if needed.' };
    }
  }

  let modeUsed = resume?.modeUsed || 'chat';
  if (!resume && mode === 'task') {
    if (!await activateTaskMode(sessionId)) {
      return { ok: false, message: 'Could not verify that Task mode is active. Enable it in Gemini for this account and retry.' };
    }
    modeUsed = 'task';
  }

  const requestedModel = String(model || '').trim();
  const effectiveModel = modeUsed === 'task' && (!requestedModel || requestedModel.toLowerCase() === 'highest')
    ? 'neon'
    : requestedModel || String(acct.defaultModel || '').trim();
  const modelUsed = resume ? resume.modelUsed : await selectGeminiModel(sessionId, effectiveModel, modeUsed === 'task' ? null : effort);
  if (!resume && modeUsed === 'task' && (!modelUsed || modelUsed.startsWith('default ('))) {
    return { ok: false, message: `Could not select the Task model ${effectiveModel}. No prompt was sent.` };
  }

  const handle = String(acct.connectorHandle || '').trim();
  let lastSendError = '';

  for (let sendAttempt = 0; sendAttempt < 3; sendAttempt++) {
    if (sendAttempt === 0) {
      const focused = await clearAndFocusEditor(sessionId);
      if (!focused) {
        return { ok: false, message: 'Could not focus the Gemini input box.' };
      }

      if (handle) {
        await sharedCdp.send('Input.insertText', { text: `@${handle}` }, sessionId);
        await sleep(900);
        const attached = await sharedCdp.evalJs(sessionId, `((name) => {
          const target = name.toLowerCase();
          const items = Array.from(document.querySelectorAll('[role="option"], [role="menuitem"], mat-option, li, button'));
          const match = items.find(el => {
            const rect = el.getBoundingClientRect();
            if (rect.width < 20 || rect.height < 10) return false;
            const txt = (el.textContent || '').trim().toLowerCase();
            return txt.includes(target);
          });
          if (match) { match.click(); return true; }
          return false;
        })(${JSON.stringify(handle)})`);
        if (!attached) {
          await clearAndFocusEditor(sessionId);
        } else {
          await sleep(500);
          await sharedCdp.evalJs(sessionId, `(() => {
            const editor = document.querySelector(${JSON.stringify(EDITOR)});
            if (!editor) return;
            editor.focus();
            if (editor.tagName === 'TEXTAREA') {
              editor.setSelectionRange(editor.value.length, editor.value.length);
              return;
            }
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(false);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          })()`);
          await sharedCdp.send('Input.insertText', { text: ' ' }, sessionId);
        }
      }

      await sharedCdp.send('Input.insertText', { text: prompt }, sessionId);
      await sleep(500);
    } else {
      await sleep(2500);
      await sharedCdp.evalJs(sessionId, `(() => {
        const editor = document.querySelector(${JSON.stringify(EDITOR)});
        if (editor) editor.focus();
      })()`);
      await sleep(300);
    }

    await clickSendOrEnter(sessionId);
    const check = await verifySendAccepted(sessionId, before?.userQueries ?? null, modeUsed === 'task' ? state.href : null);
    if (check.accepted) {
      return {
        ok: true,
        targetId,
        modeUsed,
        connectorHandle: handle,
        modelUsed,
        responseBaseline: before?.responseCount || 0,
        sendAttempts: sendAttempt + 1,
        verifiedEmail: state.email || 'unknown',
      };
    }
    lastSendError = check.reason || 'Send bounced';
  }

  return {
    ok: false,
    message: `Gemini rejected or bounced the prompt 3 times on /u/${acct.googleUserIndex}: ${lastSendError}`,
  };
}
