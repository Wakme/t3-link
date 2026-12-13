let active;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const visible = node => !!(node && node.getClientRects().length);
const responses = () => [...document.querySelectorAll('model-response')];
const nodeLabel = node => [
  node?.getAttribute('aria-label'),
  node?.getAttribute('title'),
  node?.innerText ?? node?.textContent,
].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

function responseText(node) {
  const body = node?.querySelector('.markdown, .model-response-text, message-content') ?? node;
  if (!body) return '';
  return body.innerText?.trim() ?? '';
}

const button = pattern => [...document.querySelectorAll('button')].find(node =>
  visible(node) && pattern.test(nodeLabel(node)));

const MODEL_SPECS = {
  'gemini-4-neon': {
    label: 'Gemini 4 Neon',
    buttonSelected: /\bneon\b/i,
    itemMatch: /\b4\s*neon\b|\bneon\b/i,
  },
  'gemini-4-carbon': {
    label: 'Gemini 4 Carbon',
    buttonSelected: /\bcarbon\b/i,
    itemMatch: /\b4\s*carbon\b|\bcarbon\b/i,
  },
  'gemini-4-hydrogen': {
    label: 'Gemini 4 Hydrogen',
    buttonSelected: /\bhydrogen\b/i,
    itemMatch: /\b4\s*hydrogen\b|\bhydrogen\b/i,
  },
  'gemini-auto': {
    label: 'Gemini Auto',
    buttonSelected: /(?:当前模式为[“"']?自动[”"']?|currently\s+auto\b|^\s*(?:自动|auto)\s*$)/i,
    itemMatch: /^(?:(?:已选中|selected)\s+)?(?:自动|auto)(?:\s|$)/i,
  },
};

const THINKING_PATTERNS = {
  low: /^(?:(?:已选中|selected)\s+)?(?:低|low)(?:\s|$)/i,
  medium: /^(?:(?:已选中|selected)\s+)?(?:中|medium)(?:\s|$)/i,
  high: /^(?:(?:已选中|selected)\s+)?(?:高|high)(?:\s|$)/i,
};

const MODE_PATTERNS = {
  chat: /^(?:对话|chat)$/i,
  task: /^(?:任务|task)$/i,
};

const THINKING_MENU_RE = /思考等级|thinking\s*level/i;
const MODE_PICKER_RE = /模式选择器|mode\s*picker/i;

async function waitFor(fn, timeoutMs, operation) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (operation.cancelled) throw new Error('Cancelled');
    const result = fn();
    if (result) return result;
    await delay(100);
  }
  return null;
}

const visibleMenus = () => [...document.querySelectorAll('[role="menu"], [role="listbox"], .mat-mdc-menu-panel')].filter(visible);
const menuContainers = () => {
  const menus = visibleMenus();
  if (menus.length > 0) return menus;
  return [...document.querySelectorAll('.cdk-overlay-pane')].filter(visible);
};
const MENU_ITEM_SELECTOR = '[role="menuitemradio"], [role="menuitemcheckbox"], [role="menuitem"], [role="option"], [mat-menu-item], .mat-mdc-menu-item, button';
const menuItems = menu => [...menu.querySelectorAll(MENU_ITEM_SELECTOR)].filter(visible);
const findModePicker = () => [...document.querySelectorAll('button')].find(node => visible(node) && MODE_PICKER_RE.test(nodeLabel(node)));

async function closeMenus() {
  for (let i = 0; i < 3 && visibleMenus().length > 0; i++) {
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true,
    }));
    await delay(120);
  }
  if (visibleMenus().length > 0) {
    const backdrop = document.querySelector('.cdk-overlay-backdrop');
    if (backdrop) {
      backdrop.click();
      await delay(120);
    }
  }
}

async function selectConversationMode(mode, operation) {
  const pattern = MODE_PATTERNS[mode];
  if (!pattern) return;
  const findToggle = () => [...document.querySelectorAll('button')].find(node => {
    if (!visible(node)) return false;
    const text = (node.innerText ?? node.textContent ?? '').trim();
    const aria = (node.getAttribute('aria-label') ?? '').trim();
    return (pattern.test(text) || pattern.test(aria)) && node.hasAttribute('aria-pressed');
  });
  const toggle = responses().length === 0 ? await waitFor(findToggle, 1500, operation) : findToggle();
  if (!toggle) return;
  if (toggle.getAttribute('aria-pressed') === 'true') return;
  toggle.click();
  await waitFor(() => toggle.getAttribute('aria-pressed') === 'true', 2000, operation);
  await delay(150);
}

async function selectModelAndThinking(modelId, thinkingLevel, operation) {
  const wantModel = modelId && modelId !== 'browser-default';
  const wantThinking = thinkingLevel && thinkingLevel !== 'default';
  if (!wantModel && !wantThinking) return;

  const picker = await waitFor(findModePicker, 4000, operation);
  if (!picker) throw new Error('Gemini 模型选择器未找到，网页结构可能已变化。');

  const findModelItem = spec => menuContainers()
    .flatMap(menuItems)
    .find(item => {
      const text = (item.innerText ?? item.textContent ?? '').replace(/\s+/g, ' ').trim();
      const full = nodeLabel(item);
      return !THINKING_MENU_RE.test(full) && (spec.itemMatch.test(text) || spec.itemMatch.test(full));
    });

  if (wantModel) {
    const spec = MODEL_SPECS[modelId];
    if (!spec) throw new Error(`不支持的 Gemini 模型标识：${modelId}`);
    if (!spec.buttonSelected.test(nodeLabel(picker))) {
      await closeMenus();
      picker.click();
      const targetItem = await waitFor(() => findModelItem(spec), 3500, operation);
      if (!targetItem) {
        const seen = menuContainers().flatMap(menuItems).map(item => (item.innerText ?? item.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        await closeMenus();
        throw new Error(`在 Gemini 网页菜单中未找到模型「${spec.label}」（当前可见菜单项：${seen.join(' | ') || '无'}）。`);
      }
      if (targetItem.getAttribute('aria-checked') !== 'true') {
        targetItem.click();
        await waitFor(() => {
          const current = findModePicker();
          return current && spec.buttonSelected.test(nodeLabel(current));
        }, 2500, operation);
        await delay(150);
      } else {
        await closeMenus();
      }
    }
  }

  if (wantThinking) {
    const thinkRe = THINKING_PATTERNS[thinkingLevel];
    if (!thinkRe) throw new Error(`不支持的思考等级：${thinkingLevel}`);
    const findThinkingTrigger = () => menuContainers()
      .flatMap(menuItems)
      .find(item => THINKING_MENU_RE.test(nodeLabel(item)));
    let thinkingTrigger = findThinkingTrigger();
    if (!thinkingTrigger) {
      const currentPicker = findModePicker();
      if (!currentPicker) return;
      currentPicker.click();
      thinkingTrigger = await waitFor(findThinkingTrigger, 3000, operation);
    }
    if (!thinkingTrigger) {
      await closeMenus();
      return;
    }
    thinkingTrigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    thinkingTrigger.click();
    const subItem = await waitFor(() => {
      const menus = menuContainers();
      for (let i = menus.length - 1; i >= 0; i--) {
        const hit = menuItems(menus[i]).find(item => {
          const text = (item.innerText ?? item.textContent ?? '').replace(/\s+/g, ' ').trim();
          return thinkRe.test(text) || thinkRe.test(nodeLabel(item));
        });
        if (hit) return hit;
      }
      return null;
    }, 3000, operation);
    if (subItem && subItem.getAttribute('aria-checked') !== 'true') {
      subItem.click();
      await delay(150);
    }
    await closeMenus();
  }
}

async function run(message) {
  if (active) throw new Error('Gemini tab is already running a prompt');
  const operation = { id: message.id, cancelled: false };
  active = operation;
  try {
    const signIn = [...document.querySelectorAll('button')].some(node => visible(node) && /^(Sign in|登录)$/i.test(node.innerText.trim()));
    if (signIn) throw new Error('Sign in to Gemini in this browser, then start a new T3 session.');
    if (message.expectedAccount) {
      const account = document.querySelector('a[href*="accounts.google.com/SignOutOptions"]');
      const label = [account?.getAttribute('aria-label'), account?.getAttribute('title'), account?.textContent].join(' ').toLowerCase();
      if (!label.includes(message.expectedAccount.toLowerCase())) throw new Error('Google account could not be verified. Inspect the tab and account settings; no prompt was sent.');
    }

    await selectConversationMode(message.mode, operation);
    await selectModelAndThinking(message.model, message.thinking, operation);
    if (operation.cancelled) throw new Error('Cancelled');

    const editor = [...document.querySelectorAll('[contenteditable="true"][role="textbox"], .ql-editor[contenteditable="true"], textarea')].find(visible);
    if (!editor) throw new Error('Gemini prompt editor not found. Its page may have changed.');
    if ((editor.innerText ?? editor.value ?? '').trim()) throw new Error('Gemini editor contains a draft. Clear it before using this bridge.');
    const previous = responses().at(-1);
    const beforeText = responseText(previous);
    const count = responses().length;
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(editor, message.text);
    } else {
      document.execCommand('selectAll', false);
      document.execCommand('insertText', false, message.text);
    }
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: message.text }));
    await delay(300);
    if (operation.cancelled) throw new Error('Cancelled');
    function readySendButton() {
      return [...document.querySelectorAll('button')].find(node => visible(node) && !node.disabled &&
        node.getAttribute('aria-disabled') !== 'true' &&
        (node.matches('.send-button, [data-test-id="send-button"]') ||
         [node.getAttribute('aria-label'), node.getAttribute('title'), node.innerText]
           .some(label => /^(?:send(?: message| prompt)?|发送(?:消息|提示)?|提交)(?:\s*[(（].*)?$/i.test(label?.trim() ?? ''))));
    }
    const readyDeadline = Date.now() + 15000;
    let send = readySendButton();
    while (!send && Date.now() < readyDeadline) {
      if (operation.cancelled) throw new Error('Cancelled');
      await delay(150);
      send = readySendButton();
    }
    if (!send) throw new Error('Gemini 发送按钮没有就绪，消息仍在草稿中。');
    const queries = () => [...document.querySelectorAll('user-query')];
    const previousQuery = queries().at(-1);
    editor.focus();
    editor.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true,
    }));
    const sentDeadline = Date.now() + 12000;
    while (true) {
      if (operation.cancelled) throw new Error('Cancelled');
      const latestQuery = queries().at(-1);
      if (latestQuery && latestQuery !== previousQuery) break;
      if (Date.now() >= sentDeadline) throw new Error('网页未确认发送。请检查 Gemini 标签页里的草稿和消息记录。桥接器没有重发。');
      await delay(200);
    }
    let last = '';
    let stableSince = Date.now();
    const deadline = Date.now() + 280000;
    while (Date.now() < deadline) {
      if (operation.cancelled) throw new Error('Cancelled');
      const nodes = responses();
      const latest = nodes.at(-1);
      const text = responseText(latest);
      const fresh = nodes.length > count || (latest !== previous && !!latest) || (latest === previous && text !== beforeText);
      const stop = button(/stop response|stop generating|停止回答|停止生成/i);
      if (text !== last) { last = text; stableSince = Date.now(); }
      // Stable text alone can be a paused stream. Require the completed-response toolbar too.
      const finished = latest?.querySelector('[aria-label*="Copy"], [aria-label*="复制"], [data-test-id="copy-button"], button.copy-button');
      if (fresh && text && !stop && finished && Date.now() - stableSince > 1500) return { text };
      await delay(300);
    }
    throw new Error('Could not confirm a completed Gemini reply within 280 seconds. Inspect its tab; do not resend automatically.');
  } finally { if (active === operation) active = undefined; }
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.type === 'ping') { reply({ ready: true }); return; }
  if (message.type === 'cancel') {
    if (active?.id === message.id) {
      active.cancelled = true;
      button(/stop response|stop generating|停止回答|停止生成/i)?.click();
    }
    reply({}); return;
  }
  if (message.type === 'prompt') {
    run(message).then(reply, error => reply({ error: error.message }));
    return true;
  }
});
