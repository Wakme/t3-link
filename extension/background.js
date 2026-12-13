let polling = false;
let timer;
const inFlight = new Map();
const aborted = new Set();
const config = () => chrome.storage.local.get(['token', 'port', 'enabled', 'accountIndex', 'accountEmail']);
async function api(path, body) {
  const { token, port = 7677 } = await config();
  const response = await fetch(`http://127.0.0.1:${Number(port)}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Local bridge HTTP ${response.status}`);
  return response.json();
}
async function getTab(sessionId) {
  const key = `tab:${sessionId}`;
  const saved = (await chrome.storage.session.get(key))[key];
  if (saved) {
    try {
      const tab = await chrome.tabs.get(saved);
      if (tab.url?.startsWith('https://gemini.google.com/')) return saved;
    } catch {}
    throw new Error('This Gemini session tab was closed or navigated away. Start a new T3 session.');
  }
  const { accountIndex = 0 } = await config();
  if (!Number.isInteger(Number(accountIndex)) || Number(accountIndex) < 0) throw new Error('Invalid Google account index');
  const tab = await chrome.tabs.create({ url: `https://gemini.google.com/u/${Number(accountIndex)}/app`, active: true });
  await chrome.storage.session.set({ [key]: tab.id });
  return tab.id;
}
async function waitForContent(tabId) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try { if ((await chrome.tabs.sendMessage(tabId, { type: 'ping' }))?.ready) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Gemini content script did not load. Refresh its tab.');
}
async function execute(job) {
  inFlight.set(job.id, null);
  try {
    const tabId = await getTab(job.sessionId);
    inFlight.set(job.id, tabId);
    await waitForContent(tabId);
    if (aborted.has(job.id)) throw new Error('Cancelled before sending');
    const { accountEmail = '' } = await config();
    const response = await chrome.tabs.sendMessage(tabId, {
      type: 'prompt',
      id: job.id,
      text: job.text,
      model: job.model,
      thinking: job.thinking,
      mode: job.mode,
      expectedAccount: accountEmail,
    });
    await api('/result', { id: job.id, ...response });
  } catch (error) {
    await api('/result', { id: job.id, error: error.message }).catch(() => {});
  } finally { inFlight.delete(job.id); aborted.delete(job.id); }
}
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const { enabled, token } = await config();
    if (!enabled || !token) return;
    const { job, cancelled } = await api('/next');
    for (const id of cancelled) {
      if (inFlight.has(id)) aborted.add(id);
      const tabId = inFlight.get(id);
      if (tabId) await chrome.tabs.sendMessage(tabId, { type: 'cancel', id }).catch(() => {});
    }
    if (job) void execute(job);
    await chrome.action.setBadgeText({ text: 'ON' });
    await chrome.storage.local.set({ status: '已连接到本地 T3 ACP 桥接器', statusAt: Date.now() });
  } catch (error) {
    const offline = /failed to fetch|networkerror|err_connection_refused|aborted/i.test(error.message ?? '');
    await chrome.action.setBadgeText({ text: offline ? '' : 'ERR' });
    await chrome.storage.local.set({
      status: offline ? '待命中（等待 T3 发起 Gemini Web 任务）' : error.message,
      statusAt: Date.now(),
    });
  } finally { polling = false; }
}
function start() {
  clearInterval(timer);
  timer = setInterval(poll, 1000);
  void poll();
}
chrome.alarms.create('bridge-wake', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(start);
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.enabled || changes.token || changes.port)) start();
});
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
start();
