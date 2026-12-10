// Runs on the Crumbs dashboard only. Lets the page use this extension's memory:
// it can ask for a short-lived access token, the extension's status, or to tidy remembered tabs.
// The refresh token never leaves the extension.
document.documentElement.dataset.crumbsExt = chrome.runtime.getManifest().version;
window.addEventListener('message', async (e) => {
  if (e.source !== window || e.origin !== location.origin || e.data?.crumbs !== 'req') return;
  const { id, type } = e.data;
  let res;
  try { res = await chrome.runtime.sendMessage({ type }); } catch (err) { res = { error: String(err) }; }
  window.postMessage({ crumbs: 'res', id, res }, location.origin);
});
