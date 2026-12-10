const $ = (s) => document.querySelector(s);
const send = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra });
const say = (t, err = false) => { $('#msg').textContent = t; $('#msg').className = 'msg' + (err ? ' err' : ''); };
let tab = null, st = null;

async function refresh() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  st = await send('status', { tab });
  const pausedUntil = st.pausedUntil > Date.now() ? new Date(st.pausedUntil) : null;
  const dot = $('#dot');
  dot.className = 'dot' + (!st.connected ? ' off' : pausedUntil ? ' pause' : '');
  dot.textContent = !st.configured ? 'Not set up' : !st.connected ? 'Offline' : pausedUntil ? 'Paused' : `Watching ${st.watching} tabs`;
  if (st.configured && !st.connected) say(`Can't reach your memory: ${st.authError || 'unknown error'}`, true);

  $('#n').textContent = st.tidyable;
  $('#nlabel').textContent = st.tidyable === 1 ? 'tab is safe in memory and can be closed' : 'tabs are safe in memory and can be closed';
  $('#tidy').disabled = !st.tidyable;
  $('#tidy').textContent = st.tidyable ? `Tidy up: close ${st.tidyable}` : `Nothing to tidy yet (idle ${st.settings.idleMin}+ min)`;

  const c = st.current;
  $('#park').disabled = !c?.capturable || !st.connected;
  $('#site').innerHTML = '';
  if (c?.capturable) {
    const label = document.createElement('span');
    label.textContent = c.sensitive ? `🔒 ${c.domain}: private, never auto-captured` : c.blocked ? `🚫 ${c.domain}: you turned Crumbs off here` : `👀 ${c.domain}`;
    $('#site').append(label);
    if (!c.sensitive) {
      const b = document.createElement('button');
      b.textContent = c.blocked ? 'Allow again' : 'Never this site';
      b.onclick = async () => { await send('block', { domain: c.domain, on: !c.blocked }); refresh(); };
      $('#site').append(b);
    }
  } else $('#site').textContent = 'Crumbs ignores this page.';

  $('#pause').textContent = pausedUntil ? `▶ Resume (paused until ${pausedUntil.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})` : '⏸ Pause for 1 hour';
  const s = st.stats || {};
  $('#stats').textContent = `${s.remembered || 0} tabs remembered · ${s.closed || 0} closed by Crumbs`;
  $('#idle').value = st.settings.idleMin;
  $('#auto').checked = !!st.settings.autoClose;
}

$('#tidy').onclick = async () => {
  const r = await send('tidy');
  say(r.closed ? `Closed ${r.closed} tabs. They're all in your memory.` : 'Nothing to close.');
  refresh();
};
$('#park').onclick = async () => {
  say('Remembering…');
  const r = await send('park', { tab });
  if (r.error) say(r.error, true); else window.close();
};
$('#open').onclick = () => chrome.tabs.create({ url: self.CRUMBS.dashboard });
$('#pause').onclick = async () => { await send('pause', { minutes: st.pausedUntil > Date.now() ? 0 : 60 }); refresh(); };
$('#idle').onchange = () => send('settings', { settings: { idleMin: Math.max(1, Number($('#idle').value) || 30) } });
$('#auto').onchange = () => send('settings', { settings: { autoClose: $('#auto').checked } });
$('#saveBackend').onclick = async () => {
  let b = null;
  try { b = $('#backend').value.trim() ? JSON.parse($('#backend').value) : null; } catch { return say('That is not valid JSON.', true); }
  const r = await send('backend', { backend: b });
  say(r.ok ? 'Connected.' : 'Saved, but could not sign in. Check the URL and anon key, and that anonymous sign-ins are on.', !r.ok);
  refresh();
};
$('#reset').onclick = async () => {
  if (!confirm('Start a fresh, empty memory? Your current memories stay on the server but this browser stops using them.')) return;
  const r = await send('reset'); say(r.ok ? 'Fresh memory started.' : 'Could not sign in.', !r.ok); refresh();
};
refresh();
