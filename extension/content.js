let active;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const visible = node => !!(node && node.getClientRects().length);
const responses = () => [...document.querySelectorAll('model-response')];
const responseText = node => (node?.querySelector('.markdown, .model-response-text, message-content') ?? node)?.innerText?.trim() ?? '';
const button = pattern => [...document.querySelectorAll('button')].find(node =>
  visible(node) && pattern.test([node.getAttribute('aria-label'), node.getAttribute('title'), node.textContent].join(' ')));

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
    const send = button(/send message|send prompt|发送|提交/i) ?? document.querySelector('button.send-button');
    if (!send || send.disabled) throw new Error('Gemini Send button not found or disabled. No prompt was sent.');
    send.click();
    let last = '';
    let stableSince = Date.now();
    const deadline = Date.now() + 160000;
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
    throw new Error('Could not confirm a completed Gemini reply within 160 seconds. Inspect its tab; do not resend automatically.');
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
