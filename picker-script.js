// Dynamically loaded on every job (hot-reloads without restarting server.mjs or dropping Helium!)
window.__agyFindAndOpenModelPicker = function(wanted, pickBottomMost, taskMode = false) {
  function queryAllDeep(root, results = []) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      results.push(node);
      if (node.shadowRoot) queryAllDeep(node.shadowRoot, results);
      node = walker.nextNode();
    }
    return results;
  }

  function cleanText(el) {
    let out = '';
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += ' ' + (child.textContent || '');
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName.toLowerCase();
        const cls = String(child.className || '').toLowerCase();
        if (tag === 'svg' || tag === 'mat-icon' || cls.includes('material-icon') || cls.includes('google-symbols') || cls.includes('material-symbols')) {
          continue;
        }
        out += ' ' + cleanText(child);
      }
    }
    return out
      .replace(/\b(keyboard_arrow_down|expand_more|arrow_drop_down|chevron_down|unfold_more|stat_minus_1)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const all = queryAllDeep(document.body);
  const editor = all.find(el => {
    const t = el.tagName.toLowerCase();
    if (!(t === 'rich-textarea' || t === 'input-area-v2' || el.getAttribute('contenteditable') === 'true')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 10;
  });
  const editorRect = editor ? editor.getBoundingClientRect() : null;

  const known = [
    'auto', 'everyday', 'deeper', 'code', 'complex',
    'neon', 'hydrogen', 'carbon', 'argon', 'pro', 'thinking', 'fast', 'gemini',
  ];

  const picker =
    all.find(el => {
      const t = el.tagName.toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (t !== 'button' && role !== 'button') return false;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 16 || r.width > 340 || r.height > 72) return false;
      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
      return Boolean(el.closest('bard-mode-switcher')) || aria.includes('mode picker') || aria.includes('model picker');
    }) ||
    all.find(el => {
      const t = el.tagName.toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (t !== 'button' && role !== 'button') return false;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 16 || r.width > 340 || r.height > 72) return false;
      if (el.closest('nav, aside, [role="navigation"], model-response, user-query')) return false;
      if (editorRect && !taskMode) {
        if (r.left < editorRect.left - 80) return false;
        if (Math.abs(r.top - editorRect.bottom) > 220 && Math.abs(r.bottom - editorRect.top) > 220) return false;
      }
      const txt = cleanText(el).toLowerCase();
      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
      if ((!txt && !aria.includes('model')) || txt.length > 44) return false;
      if (['chat', 'task', 'tasks', 'task mode', 'new', 'send', 'submit', 'dictate'].includes(txt)) return false;
      if (aria.includes('upload') || aria.includes('tools') || aria.includes('dictate') || aria.includes('send')) return false;
      if (aria.includes('model') || (!taskMode && aria.includes('mode'))) return true;
      return known.some(k => txt === k || txt.startsWith(k + ' '));
    });

  if (!picker) {
    return { status: 'no_picker' };
  }

  const label = cleanText(picker);
  picker.click();
  return { status: 'opened', prev: label };
};

window.__agySelectModelOption = function(wanted, pickBottomMost, desiredEffort) {
  const target = String(wanted || '').toLowerCase();
  const effortTarget = ['low', 'medium', 'high'].includes(String(desiredEffort || '').toLowerCase())
    ? String(desiredEffort).toLowerCase()
    : 'medium';

  function cleanText(el) {
    let out = '';
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += ' ' + (child.textContent || '');
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName.toLowerCase();
        const cls = String(child.className || '').toLowerCase();
        if (tag === 'svg' || tag === 'mat-icon' || cls.includes('material-icon') || cls.includes('google-symbols') || cls.includes('material-symbols')) {
          continue;
        }
        out += '\n' + cleanText(child);
      }
    }
    return out
      .replace(/\b(check|check_circle|done|lock|arrow_forward|chevron_right|open_in_new)\b/gi, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n+/g, '\n')
      .trim();
  }

  function queryAllDeep(root, results = []) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      results.push(node);
      if (node.shadowRoot) queryAllDeep(node.shadowRoot, results);
      node = walker.nextNode();
    }
    return results;
  }

  const overlayRoots = Array.from(
    document.querySelectorAll('.cdk-overlay-container, [role="menu"], [role="listbox"], .mat-mdc-menu-panel')
  );

  for (const root of overlayRoots) {
    const items = queryAllDeep(root).filter(el => {
      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      return (
        tag === 'button' ||
        tag === 'mat-option' ||
        ['menuitem', 'menuitemradio', 'option', 'button', 'radio', 'tab'].includes(role)
      );
    });
    const seen = new Set();
    const visible = items.filter(el => {
      if (seen.has(el)) return false;
      seen.add(el);
      if (items.some(other => other !== el && other.contains(el))) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 18) return false;
      const firstLine = (cleanText(el).split('\n')[0] || '').trim().toLowerCase();
      const fullTxt = cleanText(el).toLowerCase();
      if (!firstLine) return false;
      if (
        firstLine.includes('upgrade') ||
        firstLine.includes('learn more') ||
        firstLine.includes('manage plan') ||
        firstLine.includes('subscribe') ||
        fullTxt.includes('upgrade to') ||
        fullTxt.includes('not available') ||
        fullTxt.includes('unavailable') ||
        firstLine === 'thinking level' ||
        firstLine.startsWith('thinking level')
      ) return false;
      // Ignore pure effort pill buttons (Low / Medium / High) when picking the model row
      if (['low', 'medium', 'high', 'minimal'].includes(firstLine)) return false;
      // Keep already-selected model row, skip genuinely disabled/unavailable rows (like locked Carbon)
      const isSelected =
        el.getAttribute('aria-checked') === 'true' ||
        el.getAttribute('aria-selected') === 'true' ||
        el.classList.contains('mdc-list-item--selected');
      if (!isSelected && (el.disabled || el.getAttribute('aria-disabled') === 'true')) return false;
      return true;
    }).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

    if (visible.length === 0) continue;

    // Find Thinking level effort option (handles both inline pills and submenu items like "Medium\nBalanced depth")
    const findEffortEl = () => items.find(el => {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const firstLine = (cleanText(el).split('\n')[0] || '').trim().toLowerCase();
      const aria = (el.getAttribute('aria-label') || '').trim().toLowerCase();
      return firstLine === effortTarget || aria === effortTarget || aria.startsWith(effortTarget + ' ');
    });
    const effortBtn = desiredEffort !== null ? findEffortEl() : null;
    if (effortBtn) {
      const er = effortBtn.getBoundingClientRect();
      if (er.width < 10 || er.height < 10) {
        // Expand "Thinking level" submenu item first if effort items are collapsed/hidden
        const thinkingTrigger = items.find(el => (cleanText(el).split('\n')[0] || '').trim().toLowerCase().startsWith('thinking level'));
        if (thinkingTrigger) {
          try {
            thinkingTrigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            thinkingTrigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            thinkingTrigger.click();
          } catch {}
        }
      }
    }

    const availableLabels = visible.map(el => (cleanText(el).split('\n')[0] || '').trim());

    let match = null;
    if (pickBottomMost) {
      // Strictly prefer Deeper analysis (4 Neon) first, falling back to Everyday help (4 Hydrogen) — never pick 4 Carbon automatically
      match =
        visible.find(el => {
          const full = cleanText(el).toLowerCase();
          return full.includes('deeper analysis') || full.includes('neon');
        }) ||
        visible.find(el => {
          const full = cleanText(el).toLowerCase();
          return full.includes('everyday help') || full.includes('hydrogen');
        }) ||
        visible.find(el => {
          const full = cleanText(el).toLowerCase();
          return !full.includes('carbon') && !full.includes('code & complex') && !full.includes('code and complex');
        }) ||
        visible[0];
    } else if (target === 'neon') {
      match = visible.find(el => {
        const full = cleanText(el).toLowerCase();
        return full.includes('deeper analysis') || /\bneon\b/.test(full);
      });
    } else if (target === 'hydrogen') {
      match = visible.find(el => {
        const full = cleanText(el).toLowerCase();
        return full.includes('everyday help') || /\bhydrogen\b/.test(full);
      });
    } else if (target === 'carbon') {
      match = visible.find(el => {
        const full = cleanText(el).toLowerCase();
        return full.includes('code & complex') || full.includes('code and complex') || /\bcarbon\b/.test(full);
      });
    } else {
      match =
        visible.find(el => (cleanText(el).split('\n')[0] || '').trim().toLowerCase() === target) ||
        visible.find(el => cleanText(el).toLowerCase().includes(target));
    }

    if (match) {
      const alreadyChecked =
        match.getAttribute('aria-checked') === 'true' ||
        match.getAttribute('aria-selected') === 'true' ||
        Boolean(match.querySelector('[aria-label="Selected"]'));
      if (!alreadyChecked) {
        match.click();
      }
      const label = (cleanText(match).split('\n')[0] || '').trim();
      return { ok: true, label, alreadyChecked, availableLabels };
    }
  }
  return { ok: false, overlayCount: overlayRoots.length };
};

window.__agySelectThinkingLevel = function(desiredEffort) {
  const effortTarget = ['low', 'medium', 'high'].includes(String(desiredEffort || '').toLowerCase())
    ? String(desiredEffort).toLowerCase()
    : 'medium';

  function queryAllDeep(root, results = []) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      results.push(node);
      if (node.shadowRoot) queryAllDeep(node.shadowRoot, results);
      node = walker.nextNode();
    }
    return results;
  }

  function cleanText(el) {
    let out = '';
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) out += ' ' + (child.textContent || '');
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName.toLowerCase();
        const cls = String(child.className || '').toLowerCase();
        if (tag === 'svg' || tag === 'mat-icon' || cls.includes('material-icon') || cls.includes('google-symbols') || cls.includes('material-symbols')) continue;
        out += '\n' + cleanText(child);
      }
    }
    return out.replace(/[ \t]+/g, ' ').replace(/\n+/g, '\n').trim();
  }

  const overlayRoots = Array.from(
    document.querySelectorAll('.cdk-overlay-container, [role="menu"], [role="listbox"], .mat-mdc-menu-panel')
  );
  for (const root of overlayRoots) {
    const items = queryAllDeep(root).filter(el => {
      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      return tag === 'button' || tag === 'gem-menu-item' || ['menuitem', 'menuitemradio', 'option', 'button', 'radio'].includes(role);
    });
    const effortBtn = items.find(el => {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const firstLine = (cleanText(el).split('\n')[0] || '').trim().toLowerCase();
      const aria = (el.getAttribute('aria-label') || '').trim().toLowerCase();
      return firstLine === effortTarget || aria === effortTarget || aria.startsWith(effortTarget + ' ');
    });
    if (effortBtn) {
      const r = effortBtn.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) {
        const trigger = items.find(el => (cleanText(el).split('\n')[0] || '').trim().toLowerCase().startsWith('thinking level'));
        if (trigger) {
          trigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          trigger.click();
        }
        return { ok: false, needsRetry: true };
      }
      effortBtn.click();
      return { ok: true, effort: effortTarget };
    }
    const trigger = items.find(el => (cleanText(el).split('\n')[0] || '').trim().toLowerCase().startsWith('thinking level'));
    if (trigger) {
      trigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      trigger.click();
      return { ok: false, needsRetry: true };
    }
  }
  return { ok: false, needsRetry: false };
};

window.__agyReadLimitsAndModels = function() {
  function cleanText(el) {
    let out = '';
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += ' ' + (child.textContent || '');
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName.toLowerCase();
        const cls = String(child.className || '').toLowerCase();
        if (tag === 'svg' || tag === 'mat-icon' || cls.includes('material-icon') || cls.includes('google-symbols') || cls.includes('material-symbols')) {
          continue;
        }
        out += '\n' + cleanText(child);
      }
    }
    return out
      .replace(/\b(check|check_circle|done|lock|arrow_forward|chevron_right|open_in_new|keyboard_arrow_down|expand_more)\b/gi, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n+/g, '\n')
      .trim();
  }

  const limitRegex = /\b(?:quota|usage limit|(?:daily|weekly|monthly|rate) limit|limits? (?:reset|reached)|(?:hit|reached) (?:your |the )?limit|resets? (?:at|in|on|every|tomorrow)|available again|try again (?:after|at|in|on|tomorrow)|(?:\d[\d,.]*%?|no)\s+(?:(?:\w+\s+){0,3})(?:remaining|left)\b|(?:remaining|left)\s*:\s*\d)|剩余|剩餘|配额|配額|重置|用量上限|已达上限|已達上限/i;

  // 1. Read every menu entry inside the open model dropdown (including disabled rows & subtext!)
  const overlayRoots = Array.from(
    document.querySelectorAll('.cdk-overlay-container, [role="menu"], [role="listbox"], .mat-mdc-menu-panel')
  );
  const models = new Map();
  const limitNotices = new Set();

  for (const root of overlayRoots) {
    const items = Array.from(
      root.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], mat-option, button, [role="button"], div')
    );
    const seen = new Set();
    for (const el of items) {
      if (seen.has(el)) continue;
      const role = (el.getAttribute('role') || '').toLowerCase();
      const tag = el.tagName.toLowerCase();
      const isMenuItem = role === 'menuitem' || role === 'menuitemradio' || role === 'option' || tag === 'mat-option' || tag === 'button';
      if (!isMenuItem) continue;
      if (items.some(other => other !== el && other.contains(el) && ((other.getAttribute('role') || '').includes('menu') || other.tagName.toLowerCase() === 'mat-option'))) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 18) continue;
      const full = cleanText(el);
      if (!full) continue;
      seen.add(el);
      const lines = full.split('\n').map(s => s.trim()).filter(Boolean);
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const model = {
        name: lines[0] || full,
        details: lines.slice(1).join(' — '),
        disabled,
      };
      models.set(full, model);
      const notice = full.replace(/\s+/g, ' ');
      if (limitRegex.test(notice)) {
        limitNotices.add(notice);
      }
    }
  }

  // 2. Also scan visible page banners / alerts / notices for any limit or reset countdown text
  const bannerEls = Array.from(
    document.querySelectorAll('[role="alert"], [role="status"], .banner, .notice, .warning, snack-bar-container, mat-card, p, span, div')
  );
  for (const el of bannerEls) {
    if (el.children.length > 3) continue;
    if (el.closest('nav, aside, [role="navigation"], model-response, user-query')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 12) continue;
    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 260) continue;
    if (limitRegex.test(t)) limitNotices.add(t);
  }

  return {
    models: [...models.values()],
    limitNotices: [...limitNotices].slice(0, 10),
  };
};
