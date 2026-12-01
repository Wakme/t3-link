const ids = ['port', 'token', 'enabled', 'accountIndex', 'accountEmail'];
chrome.storage.local.get(ids).then(data => {
  for (const id of ids) {
    if (id === 'enabled') document.getElementById(id).checked = !!data[id];
    else if (data[id] !== undefined) document.getElementById(id).value = data[id];
  }
});
document.getElementById('settings').addEventListener('submit', async event => {
  event.preventDefault();
  await chrome.storage.local.set({ accountIndex: Number(document.getElementById('accountIndex').value), accountEmail: document.getElementById('accountEmail').value.trim(), port: Number(document.getElementById('port').value), token: document.getElementById('token').value.trim(), enabled: document.getElementById('enabled').checked });
  document.getElementById('status').textContent = '已保存。等待 T3 启动本地 ACP 桥接器。';
});
setInterval(async () => {
  const { status, statusAt } = await chrome.storage.local.get(['status', 'statusAt']);
  if (status) document.getElementById('status').textContent = status + '\n' + new Date(statusAt).toLocaleTimeString();
}, 1500);
