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

async function getHeliumWsUrl(cfg) {
  const debugPort = Number(cfg.browserDebugPort || 0);
  if (debugPort > 0) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      if (res.ok) {
        const data = await res.json();
        if (data?.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
      }
    } catch {
      // fall through to clear error or DevToolsActivePort fallback
    }
    throw new Error(
      `Dedicated Helium agent browser is not running on port ${debugPort}. Start the "GeminiHeliumAgent" task or run launch-helium-agent.vbs.`
    );
  }
  const portFile = cfg.browserDevToolsActivePort || cfg.heliumDevToolsActivePort;
  if (!portFile || !fs.existsSync(portFile)) {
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
    this.eventListeners = new Set();
    this.keepaliveTimer = null;
    this.connectPromise = null;
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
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
          if (msg.method && this.eventListeners.size) {
            for (const fn of this.eventListeners) {
              try { fn(msg); } catch { /* ignore listener errors */ }
            }
          }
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

  async evalJs(sessionId, expression, userGesture = false) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, ...(userGesture ? { userGesture: true } : {}) },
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
const STOP_LABEL = 'stop response|stop generating|stop task|停止回答|停止生成|停止任务';
const DEEP_HELPER = `
  const __qAll = (sel, root = document) => {
    const out = [];
    const seen = new Set();
    const walk = (r) => {
      if (!r) return;
      try {
        for (const el of r.querySelectorAll(sel)) {
          if (!seen.has(el)) { seen.add(el); out.push(el); }
        }
      } catch {}
      const w = document.createTreeWalker(r, NodeFilter.SHOW_ELEMENT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (n.shadowRoot) walk(n.shadowRoot);
      }
    };
    walk(root);
    return out;
  };
  const __findEditor = () => __qAll(${JSON.stringify(EDITOR)}).find(el => {
    const r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 10;
  }) || __qAll(${JSON.stringify(EDITOR)})[0] || null;
`;

export function isHeliumConnected() {
  return Boolean(sharedCdp.ws && sharedCdp.ws.readyState === WebSocket.OPEN);
}

export async function closeGeminiTab(_account, targetId) {
  if (!targetId) return;
  const sessionId = activeTabs.get(targetId);
  activeTabs.delete(targetId);
  if (sessionId) {
    try {
      await sharedCdp.evalJs(sessionId, `(() => {
        ${DEEP_HELPER}
        const stopBtn = __qAll('button[aria-label*="Stop"], button[aria-label*="停止"], button[aria-label*="Cancel"]').find(b => !b.disabled);
        if (stopBtn) stopBtn.click();
      })()`);
      await sleep(150);
    } catch {
      // ignore stop errors before closing
    }
  }
  try {
    const cfg = loadConfig();
    const wsUrl = await getHeliumWsUrl(cfg);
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
      ${DEEP_HELPER}
      const toast = __qAll('[role="alert"], .mat-mdc-snack-bar-label, snack-bar-container')
        .map(el => (el.textContent || '').trim()).filter(Boolean).join(' | ');

      const isVisible = el => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const stopBtn = __qAll('button').find(b => {
        if (!isVisible(b)) return false;
        const l = (b.getAttribute('aria-label') || b.textContent || '').toLowerCase();
        return /${STOP_LABEL}/.test(l) || (l.trim() === 'stop' && b.closest('input-area-v2, rich-textarea, form'));
      });

      const toolBusy = __qAll('mat-progress-bar, .loading-indicator').some(isVisible);

      const allowedLabels = ['always allow', 'allow all', 'allow', 'allow once', '始终允许', '全部允许', '允许', '仅允许一次'];
      const buttonLabel = button => (button.getAttribute('aria-label') || button.innerText || button.textContent || '').trim().toLowerCase();
      // Ignore controls that have been disabled or hidden after an approval.
      const approvalButtons = __qAll('button, [role="button"]').filter(b => {
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        const style = window.getComputedStyle(b);
        if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
        const rect = b.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 10) return false;
        return [...allowedLabels, 'confirm', 'approve', '确认', '批准'].includes(buttonLabel(b));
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
        const findApprovalCard = (btn) => {
          const explicit = btn.closest('[role="dialog"], [role="alertdialog"], mat-dialog-container, tool-call-confirmation, mcp-tool-confirmation');
          if (explicit) return explicit;
          let node = btn.parentElement;
          for (let depth = 0; depth < 8 && node && !['BODY', 'HTML', 'MAIN'].includes(node.tagName); depth++) {
            const t = (node.innerText || '').trim().toLowerCase();
            if (t.length > 2400) break;
            if (t.includes(approval.connectorHandle.toLowerCase()) || /\\bjob:[a-f0-9]{16,}\\b/.test(t)) return node;
            node = node.parentElement;
          }
          return btn.parentElement?.parentElement || null;
        };
        for (const button of fileButtons) {
          if (clicked.has(button) || button.closest('.markdown, user-query')) continue;
          const dialog = findApprovalCard(button);
          const text = (dialog?.innerText || '').trim().toLowerCase();
          if (!text || (!text.includes(approval.connectorHandle.toLowerCase()) && !/\\bjob:[a-f0-9]{16,}\\b/.test(text))) continue;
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

      // Extract clean markdown content from model responses (piercing Shadow DOM on each response host)
      const responseHosts = __qAll('model-response, task-response, [data-test-id="task-response"]');
      const texts = [];
      for (const host of responseHosts) {
        const inner = __qAll('.markdown, message-content, .model-response-text', host.shadowRoot || host)
          .filter(el => !el.closest('model-thoughts, .thoughts-container, [data-test-id="thoughts"]'));
        const leaf = inner.filter(el => !inner.some(other => other !== el && el.contains(other)));
        const txt = (leaf.length ? leaf : inner)
          .map(el => (el.innerText || el.textContent || '').trim())
          .filter(Boolean)
          .join('\\n')
          .trim();
        if (txt) texts.push(txt);
      }
      if (!texts.length) {
        for (const el of __qAll('.markdown, message-content, .model-response-text')) {
          if (el.closest('user-query, model-thoughts, .thoughts-container')) continue;
          const t = (el.innerText || el.textContent || '').trim();
          if (t) texts.push(t);
        }
      }

      // Handle occasional A/B "Which response is more helpful?" split: Choice A is first substantial block
      const hasABChoice = __qAll('button').some(b =>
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
        userQueries: __qAll('user-query, .user-query-container, [data-test-id="user-query"]').length,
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
        ${DEEP_HELPER}
        const href = location.href || '';
        if (href.startsWith('chrome-error://') || href.includes('chromewebdata')) {
          return { status: 'network_error', href };
        }
        if (href.includes('accounts.google.com') || href.includes('ServiceLogin')) {
          return { status: 'needs_login', href };
        }
        const acctBtn = __qAll('a[aria-label*="Google Account"], button[aria-label*="Google Account"], a[aria-label*="Google 账号"], button[aria-label*="Google 账号"], a[aria-label*="Google 帐号"], button[aria-label*="Google 帐号"]')[0];
        const acctLabel = acctBtn ? (acctBtn.getAttribute('aria-label') || '') : '';
        const emailMatch = acctLabel.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/);
        const email = emailMatch ? emailMatch[0].toLowerCase() : '';

        const editor = __findEditor();
        const hasPicker = Boolean(__qAll('bard-mode-switcher, [aria-label*="mode picker"], [aria-label*="model picker"]').length);
        const hydrated = hasPicker && Boolean(email);
        if (editor && (hydrated || (${i} >= 36 && (Boolean(email) || hasPicker)))) {
          const rect = editor.getBoundingClientRect();
          if (rect.width > 40 && rect.height > 10) {
            return { status: 'ready', href, email, acctLabel, hasPicker };
          }
        }
        return { status: 'loading', href, email, hasPicker };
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
    ${DEEP_HELPER}
    const editor = __findEditor();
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
    ${DEEP_HELPER}
    const buttons = __qAll('button');
    const sendBtn = buttons.find(b => {
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      const r = b.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      const style = window.getComputedStyle(b);
      if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
      const label = (b.getAttribute('aria-label') || b.getAttribute('mattooltip') || b.textContent || '').toLowerCase();
      return label.includes('send message') || ['send', 'send task', 'submit', 'submit task', 'start task', '发送消息', '发送'].includes(label.trim());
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
      ${DEEP_HELPER}
      const editor = __findEditor();
      const editorText = (editor?.value ?? editor?.innerText ?? editor?.textContent ?? '').trim();
      const toast = __qAll('[role="alert"], .mat-mdc-snack-bar-label, snack-bar-container')
        .map(el => (el.textContent || '').trim()).filter(Boolean).join(' | ');
      const hasErrorToast = /something went wrong/i.test(toast);
      const taskConsentDialog = __qAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane')
        .find(el => /hand off tasks to gemini/i.test((el.innerText || el.textContent || '')));
      let clickedTaskContinue = false;
      if (taskConsentDialog) {
        const contBtn = __qAll('button', taskConsentDialog).find(b =>
          !b.disabled && /^(continue|got it|get started|agree|i agree|继续|同意)$/i.test((b.innerText || b.textContent || '').trim())
        );
        if (contBtn) {
          contBtn.click();
          clickedTaskContinue = true;
        }
      }
      const userQueries = __qAll('user-query, .user-query-container, [data-test-id="user-query"], task-user-query').length;
      const stopBtn = __qAll('button').some(b => {
        const l = (b.getAttribute('aria-label') || b.textContent || '').toLowerCase();
        return /${STOP_LABEL}/.test(l) || (l.trim() === 'stop' && b.closest('input-area-v2, rich-textarea, form'));
      });
      return { editorLen: editorText.length, hasErrorToast, toast, taskConsent: Boolean(taskConsentDialog), clickedTaskContinue, userQueries, stopBtn, url: location.href };
    })()`);

    if (check?.clickedTaskContinue) {
      await sleep(1200);
      continue;
    }
    if (check?.taskConsent) {
      return { accepted: false, fatal: true, reason: 'Task mode showed "Hand off tasks to Gemini" dialog without a clickable Continue button.' };
    }

    const submitted = previousUserQueries === null
      ? check?.userQueries > 0 || check?.stopBtn || (taskStartUrl ? check?.url && check.url !== taskStartUrl : false)
      : check?.userQueries > previousUserQueries || check?.stopBtn;
    if (check && check.editorLen === 0 && submitted) {
      return { accepted: true };
    }
    if (check?.hasErrorToast && check.editorLen > 0) {
      return { accepted: false, reason: check.toast || 'Something went wrong toast' };
    }
  }
  return { accepted: false, reason: 'Prompt was not submitted (no user message or generating indicator detected)' };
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

  // Wait up to 8s for Gemini's model switcher to finish hydrating after the prompt box appears
  let opened = null;
  for (let attempt = 0; attempt < 16; attempt++) {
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
    await sleep(450);
    let effortLabel = '';
    const isHydrogenChoice = /everyday help|hydrogen/i.test(String(chosen.label || ''));
    if (normalizedEffort !== null && (!isHydrogenChoice || normalizedEffort === 'high')) {
      // Ensure the model menu is open (clicking a different model closes it), then select Thinking level (low/medium/high)
      if (!chosen.alreadyChecked) {
        await sharedCdp.evalJs(
          sessionId,
          `window.__agyFindAndOpenModelPicker(${JSON.stringify(wanted)}, ${JSON.stringify(pickBottomMost)}, false)`
        );
        await sleep(500);
      }
      let effRes = await sharedCdp.evalJs(sessionId, `window.__agySelectThinkingLevel(${JSON.stringify(normalizedEffort)})`);
      if (effRes?.needsRetry) {
        await sleep(400);
        effRes = await sharedCdp.evalJs(sessionId, `window.__agySelectThinkingLevel(${JSON.stringify(normalizedEffort)})`);
      }
      if (effRes?.ok) {
        effortLabel = ` (${effRes.effort})`;
        await sleep(300);
      }
      // Close menu if it stayed open
      await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
      await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
      await sleep(250);
    } else if (chosen.alreadyChecked) {
      await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
      await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
      await sleep(250);
    }
    return chosen.availableLabels
      ? `${chosen.label}${effortLabel} (from: ${chosen.availableLabels.join(' | ')})`
      : `${chosen.label || wanted}${effortLabel}`;
  }

  await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
  await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
  await sleep(250);
  return `default (opened "${opened.prev}", option "${wanted}" not found, overlays=${chosen?.overlayCount ?? 0})`;
}

async function activateTaskMode(sessionId) {
  const control = `((click) => {
    ${DEEP_HELPER}
    const editor = __findEditor();
    if (!editor) return false;
    const rect = editor.getBoundingClientRect();
    const candidates = __qAll('button, [role="tab"], [role="radio"], [role="button"]');
    const task = candidates.find(el => {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('nav, aside, [role="navigation"]')) return false;
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || Math.abs(box.top - rect.bottom) > 220) return false;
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

export function checkGeminiLimits(account) {
  const run = triggerQueue.then(() => checkGeminiLimitsInternal(account));
  triggerQueue = run.catch(() => {});
  return run;
}

async function checkGeminiLimitsInternal(account) {
  const cfg = loadConfig();
  const acct = cfg.accounts[account];
  if (!acct) throw new Error(`Unknown account: ${account}`);
  if (acct.googleUserIndex === null || acct.googleUserIndex === undefined) {
    return { ok: false, error: `Account "${account}" has no Helium /u/N slot configured.` };
  }
  const wsUrl = await getHeliumWsUrl(cfg);
  await sharedCdp.ensureConnected(wsUrl);
  const geminiUrl = `https://gemini.google.com/u/${acct.googleUserIndex}/app`;
  const isDedicatedHeadless = Number(cfg.browserDebugPort || 0) > 0;
  const { targetId } = await sharedCdp.send('Target.createTarget', { url: geminiUrl, background: !isDedicatedHeadless });
  if (isDedicatedHeadless) {
    await sharedCdp.send('Target.activateTarget', { targetId }).catch(() => {});
  }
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
    for (let i = 0; i < 16; i++) {
      opened = await sharedCdp.evalJs(sessionId, `window.__agyFindAndOpenModelPicker('highest', true)`);
      if (opened?.status === 'opened' || opened?.status === 'already_selected') break;
      await sleep(500);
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
  const wsUrl = await getHeliumWsUrl(cfg);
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

async function attachFilesToGemini(sessionId, files) {
  if (!Array.isArray(files) || !files.length) return { ok: true, count: 0 };

  await sharedCdp.send('DOM.enable', {}, sessionId);
  await sharedCdp.send('Network.enable', {}, sessionId).catch(() => {});
  await sharedCdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId);

  let resolveChooser = null;
  const chooserPromise = new Promise((resolve) => { resolveChooser = resolve; });
  const uploadReqIds = new Set();
  const processReqIds = new Set();
  let uploadDoneCount = 0;
  let processDoneCount = 0;
  const unsub = sharedCdp.onEvent((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Page.fileChooserOpened' && msg.params?.backendNodeId) {
      resolveChooser?.(msg.params.backendNodeId);
    } else if (msg.method === 'Network.requestWillBeSent') {
      const url = String(msg.params?.request?.url || '');
      const method = String(msg.params?.request?.method || '');
      if (method === 'POST' && /push\.clients6\.google\.com\/upload/i.test(url)) {
        uploadReqIds.add(msg.params.requestId);
      } else if (method === 'POST' && /ProcessFile/i.test(url)) {
        processReqIds.add(msg.params.requestId);
      }
    } else if (msg.method === 'Network.loadingFinished') {
      const rid = msg.params?.requestId;
      if (uploadReqIds.has(rid)) {
        uploadReqIds.delete(rid);
        uploadDoneCount += 1;
      }
      if (processReqIds.has(rid)) {
        processReqIds.delete(rid);
        processDoneCount += 1;
      }
    } else if (msg.method === 'Network.loadingFailed') {
      uploadReqIds.delete(msg.params?.requestId);
      processReqIds.delete(msg.params?.requestId);
    }
  });

  try {
    const clickedPlus = await sharedCdp.evalJs(sessionId, `(() => {
      ${DEEP_HELPER}
      const btn = __qAll('button').find(b => {
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        const r = b.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) return false;
        const label = (b.getAttribute('aria-label') || b.getAttribute('mattooltip') || b.textContent || '').toLowerCase();
        return label.includes('upload') || label.includes('add files') || label.includes('上传');
      });
      if (btn) { btn.click(); return true; }
      return false;
    })()`, true);

    if (!clickedPlus) {
      return { ok: false, message: 'Could not find the "Upload & tools" button in Gemini Web to attach files.' };
    }
    await sleep(700);

    const clickedUpload = await sharedCdp.evalJs(sessionId, `(() => {
      ${DEEP_HELPER}
      const items = __qAll('.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"]');
      const m = items.find(el => /upload files|上传文件/i.test((el.innerText || el.textContent || el.getAttribute('aria-label') || '')));
      if (m) { m.click(); return true; }
      return false;
    })()`, true);

    if (!clickedUpload) {
      await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
      await sharedCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
      return { ok: false, message: 'Could not find the "Upload files" option in Gemini Web.' };
    }

    const backendNodeId = await Promise.race([
      chooserPromise,
      sleep(6000).then(() => null),
    ]);
    if (!backendNodeId) {
      return { ok: false, message: 'Gemini Web did not open its file input after clicking "Upload files".' };
    }

    await sharedCdp.send('DOM.setFileInputFiles', { files, backendNodeId }, sessionId);

    const stems = files.map(f => path.parse(f).name.toLowerCase()).filter(Boolean);
    let visibleSince = 0;
    for (let i = 0; i < 90; i++) {
      await sleep(800);
      const st = await sharedCdp.evalJs(sessionId, `((expectedStems) => {
        ${DEEP_HELPER}
        const bodyText = (document.body.innerText || '').toLowerCase();
        const toast = __qAll('[role="alert"], .mat-mdc-snack-bar-label, snack-bar-container')
          .map(el => (el.textContent || '').trim()).filter(Boolean).join(' | ');
        const uploadError = /couldn't upload|cannot upload|can't upload|failed to upload|unsupported|too large|file limit|无法上传|不支持/i.test(toast);
        const matched = expectedStems.filter(s => bodyText.includes(s)).length;
        const uploaderSpinners = __qAll('uploader-file-preview mat-progress-spinner, uploader-file-preview mat-progress-bar, [class*="file-preview"] mat-progress-spinner, [class*="file-preview"] [role="progressbar"]').length;
        return { matched, total: expectedStems.length, uploaderSpinners, uploadError, toast };
      })(${JSON.stringify(stems)})`);

      if (st?.uploadError) {
        return { ok: false, message: `Gemini Web rejected an attached file: ${st.toast}` };
      }
      const allVisible = st && st.matched >= st.total && st.uploaderSpinners === 0;
      const inFlight = uploadReqIds.size > 0 || processReqIds.size > 0;
      const netDone = !inFlight && (processDoneCount >= files.length || (uploadDoneCount >= files.length && visibleSince && Date.now() - visibleSince >= 3500));
      if (allVisible) {
        if (!visibleSince) visibleSince = Date.now();
        if (netDone || (!inFlight && Date.now() - visibleSince >= 6000)) {
          await sleep(600);
          return { ok: true, count: files.length };
        }
      } else {
        visibleSince = 0;
      }
    }

    return { ok: false, message: `Timed out waiting for Gemini Web to finish uploading ${files.length} attached file(s).` };
  } finally {
    unsub();
    await sharedCdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, sessionId).catch(() => {});
  }
}

async function triggerGeminiPromptInternal({ account, prompt, mode = 'chat', model = '', effort = 'medium', files = [], resume = null }) {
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

  const wsUrl = await getHeliumWsUrl(cfg);
  await sharedCdp.ensureConnected(wsUrl);

  const isReopen = Boolean(resume?.reopen && resume?.chatUrl);
  const geminiUrl = isReopen ? resume.chatUrl : `https://gemini.google.com/u/${acct.googleUserIndex}/app`;
  const isDedicatedHeadless = Number(cfg.browserDebugPort || 0) > 0;
  const { targetId } = (!isReopen && resume) || await sharedCdp.send('Target.createTarget', {
    url: geminiUrl,
    background: !isDedicatedHeadless,
  });
  if (isDedicatedHeadless) {
    await sharedCdp.send('Target.activateTarget', { targetId }).catch(() => {});
  }

  let keepTab = false;
  try {
    const result = await submitGeminiPrompt({ account, acct, geminiUrl, targetId, prompt, mode, model, effort, files, resume });
    keepTab = result.ok;
    return result;
  } finally {
    if (!keepTab) await closeGeminiTab(account, targetId);
  }
}

async function submitGeminiPrompt({ account, acct, geminiUrl, targetId, prompt, mode, model, effort, files = [], resume }) {
  const isReopen = Boolean(resume?.reopen);
  let sessionId = activeTabs.get(targetId);
  if (!resume || isReopen) {
    ({ sessionId } = await sharedCdp.send('Target.attachToTarget', { targetId, flatten: true }));
    activeTabs.set(targetId, sessionId);
    await sharedCdp.send('Page.enable', {}, sessionId);
    await sharedCdp.send('Runtime.enable', {}, sessionId);
  } else if (!sessionId) {
    return { ok: false, message: 'The previous Gemini chat has closed.' };
  }

  const state = await waitForGeminiReady(sessionId, geminiUrl, (!resume || isReopen) ? 3 : 1);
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
    if (isReopen) await sleep(1500);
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
  if (!resume && effectiveModel && (!modelUsed || modelUsed.startsWith('default ('))) {
    return { ok: false, message: `Could not select model "${effectiveModel}" (${modelUsed || 'picker failed'}). No prompt was sent.` };
  }

  if (Array.isArray(files) && files.length) {
    const attachedFiles = await attachFilesToGemini(sessionId, files);
    if (!attachedFiles.ok) {
      return { ok: false, message: attachedFiles.message || 'Failed to attach files in Gemini Web.' };
    }
  }

  const handle = String(acct.connectorHandle || '').trim();
  const skipChatConnectorForAttachments = modeUsed === 'chat' && Array.isArray(files) && files.length > 0;
  let lastSendError = '';

  for (let sendAttempt = 0; sendAttempt < 5; sendAttempt++) {
    if (sendAttempt === 0) {
      const focused = await clearAndFocusEditor(sessionId);
      if (!focused) {
        return { ok: false, message: 'Could not focus the Gemini input box.' };
      }

      if (handle && !skipChatConnectorForAttachments) {
        let attached = false;
        const maxPickTries = modeUsed === 'task' ? 3 : 14;
        for (let pass = 0; pass < (modeUsed === 'task' ? 1 : 2) && !attached; pass++) {
          if (pass > 0) {
            await clearAndFocusEditor(sessionId);
            await sleep(800);
          }
          await sharedCdp.send('Input.insertText', { text: '@' }, sessionId);
          await sleep(500);
          await sharedCdp.send('Input.insertText', { text: handle }, sessionId);
          for (let pickTry = 0; pickTry < maxPickTries; pickTry++) {
            await sleep(400);
            attached = await sharedCdp.evalJs(sessionId, `((name) => {
              ${DEEP_HELPER}
              const target = name.toLowerCase();
              const editor = __findEditor();
              if (editor && __qAll('[data-at-mention-chip="true"]', editor).some(c => (c.innerText || c.textContent || '').toLowerCase().includes(target))) {
                return true;
              }
              const eRect = editor ? editor.getBoundingClientRect() : null;
              const inOverlay = __qAll('.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container mat-option, .cdk-overlay-container button, [role="listbox"] [role="option"], [role="menu"] [role="menuitem"]');
              const fallback = __qAll('[role="option"], [role="menuitem"], mat-option');
              const candidates = inOverlay.length ? inOverlay : fallback;
              const match = candidates.find(el => {
                if (el.closest('user-query, model-response, nav, aside, bard-sidenav, side-navigation-v2, conversations-list, .conversation-items-container')) return false;
                const rect = el.getBoundingClientRect();
                if (rect.width < 20 || rect.height < 14 || rect.height > 120) return false;
                if (eRect && rect.right < eRect.left) return false;
                const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                if (!txt || txt.length > 140) return false;
                return txt.includes(target);
              });
              if (match) { match.click(); return true; }
              return false;
            })(${JSON.stringify(handle)})`);
            if (attached) break;
          }
        }
        if (!attached) {
          if (modeUsed === 'task' || resume) {
            // Task mode runs on Google's remote computer; resumed chats already have the connector active in-session
            await clearAndFocusEditor(sessionId);
          } else {
            return {
              ok: false,
              message: `Could not attach connector "@${handle}" in Gemini /u/${acct.googleUserIndex}. Make sure "${handle}" is enabled under Settings > Connected Apps for this account. No prompt was sent.`,
            };
          }
        } else {
          await sleep(500);
          await sharedCdp.evalJs(sessionId, `(() => {
            ${DEEP_HELPER}
            const editor = __findEditor();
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
      await sleep(2500 + sendAttempt * 1000);
      await sharedCdp.evalJs(sessionId, `(() => {
        ${DEEP_HELPER}
        const editor = __findEditor();
        if (editor) editor.focus();
      })()`);
      await sleep(300);
    }

    await clickSendOrEnter(sessionId);
    const check = await verifySendAccepted(sessionId, before?.userQueries ?? null, modeUsed === 'task' ? state.href : null);
    if (check.accepted) {
      await sleep(1500);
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
    if (check.fatal) {
      return { ok: false, message: check.reason };
    }
    lastSendError = check.reason || 'Send bounced';
  }

  return {
    ok: false,
    message: `Gemini rejected or bounced the prompt 5 times on /u/${acct.googleUserIndex}: ${lastSendError}`,
  };
}
