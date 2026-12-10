const $ = (s) => document.querySelector(s);
chrome.storage.local.get(['cfg', 'idleMin']).then(({ cfg, idleMin }) => {
  if (cfg) $('#cfg').value = JSON.stringify(cfg);
  $('#idle').value = idleMin ?? 30;
});
$('#save').onclick = async () => {
  try {
    const cfg = JSON.parse($('#cfg').value);
    await chrome.storage.local.set({ cfg, idleMin: Number($('#idle').value) || 30, access: null });
    $('#s').textContent = 'Saved. Crumbs is watching your tabs.';
  } catch { $('#s').textContent = 'That is not valid JSON. Copy it again from the dashboard.'; }
};
$('#now').onclick = async () => {
  $('#s').textContent = 'Checking idle tabs…';
  const r = await chrome.runtime.sendMessage('sweep');
  $('#s').textContent = r === 'ok' ? 'Done. Check the dashboard.' : 'Hmm, nothing happened.';
};
