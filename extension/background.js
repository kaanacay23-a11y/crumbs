// Crumbs background worker.
// Watches every tab. A tab you leave alone for N minutes is captured once (page text or YouTube
// transcript, plus the search that led you to it) and sent to the ingest-tab Edge Function, which
// writes it into your Supabase memory tree. Then it is safe to close: "Tidy up" closes every tab
// already in memory, and when you (or your AI) answer "close it", the real tab closes.
//
// Identity: the extension owns one anonymous Supabase session. The dashboard borrows short-lived
// access tokens through bridge.js instead of sharing the refresh token (two holders of one rotating
// refresh token get the whole session revoked by Supabase's reuse detection).
importScripts('config.js');

const DEFAULT_SETTINGS = { idleMin: 30, autoClose: false };

// ---------- storage ----------
// local: settings, session, stats, blocklist. session (cleared when the browser restarts, like tab ids): per-tab state.
const L = { get: async (k, d) => (await chrome.storage.local.get(k))[k] ?? d, set: (o) => chrome.storage.local.set(o) };
const S = chrome.storage.session;
const tk = (id) => 't:' + id;
async function tmeta(id) { return (await S.get(tk(id)))[tk(id)] || null; }
// Per-tab write queue: tab events fire concurrently, and a read-modify-write race would drop fields (like intent).
const queues = new Map();
function patch(id, p) {
  const run = (queues.get(id) || Promise.resolve()).then(async () => {
    const cur = (await tmeta(id)) || {};
    const n = { ...cur, ...(typeof p === 'function' ? p(cur) : p) };
    await S.set({ [tk(id)]: n });
    return n;
  });
  queues.set(id, run.catch(() => {}));
  return run;
}
async function allMeta() {
  const all = await S.get(null), out = {};
  for (const [k, v] of Object.entries(all)) if (k.startsWith('t:')) out[Number(k.slice(2))] = v;
  return out;
}
async function settings() { return { ...DEFAULT_SETTINGS, ...(await L.get('settings', {})) }; }
async function bump(k, n = 1) { const s = await L.get('stats', {}); s[k] = (s[k] || 0) + n; await L.set({ stats: s }); }

// ---------- urls ----------
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
function urlKey(u) { // must match urlKey in supabase/functions/ingest-tab
  try {
    const x = new URL(u); x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|dclid|msclkid|mc_|igshid|ref_?$|ref_src|si$|feature$|pp$)/i.test(k)) x.searchParams.delete(k);
    x.hostname = x.hostname.replace(/^www\./, '');
    return x.toString().replace(/\/$/, '');
  } catch { return u; }
}

// Never captured automatically: mail, chat, banks, password managers, health portals, sign-in pages, private docs.
const SENSITIVE_HOSTS = [
  'mail.google.com', 'inbox.google.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'mail.yahoo.com',
  'proton.me', 'mail.proton.me', 'icloud.com', 'fastmail.com', 'hey.com',
  'docs.google.com', 'drive.google.com', 'onedrive.live.com', 'dropbox.com', 'notion.so', 'notion.site',
  'web.whatsapp.com', 'messenger.com', 'web.telegram.org', 'slack.com', 'discord.com', 'teams.microsoft.com', 'linkedin.com/messaging',
  'chatgpt.com', 'chat.openai.com', 'claude.ai', 'gemini.google.com',
  '1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com',
  'paypal.com', 'venmo.com', 'wise.com', 'revolut.com', 'monzo.com', 'stripe.com', 'coinbase.com', 'binance.com', 'kraken.com',
  'chase.com', 'wellsfargo.com', 'bankofamerica.com', 'capitalone.com', 'americanexpress.com', 'citi.com', 'schwab.com', 'fidelity.com', 'vanguard.com', 'robinhood.com',
  'td.com', 'rbc.com', 'rbcroyalbank.com', 'scotiabank.com', 'bmo.com', 'cibc.com', 'tangerine.ca', 'wealthsimple.com', 'questrade.com',
  'irs.gov', 'canada.ca', 'cra-arc.gc.ca', 'gov.uk',
];
function sensitive(u) {
  const h = host(u);
  return SENSITIVE_HOSTS.some((s) => h === s || h.endsWith('.' + s)) ||
    /^(login|auth|signin|sso|accounts?|secure|id|identity|banking|myaccount|portal)\./.test(h) ||
    /bank|creditunion|mychart|patient|healthrecord/.test(h);
}
function capturable(t) {
  if (!t || !/^https?:/.test(t.url || '') || t.incognito) return false;
  const h = host(t.url);
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[)|\.(local|test|localhost|internal)$/.test(h)) return false;
  return !t.url.startsWith(CRUMBS.dashboard);
}

// ---------- backend + auth ----------
async function backend() { const o = await L.get('backend', null); return o?.url && o?.anon ? o : { url: CRUMBS.url, anon: CRUMBS.anon }; }
const ready = (b) => !!b.anon && !b.anon.includes('_HERE');
let refreshing = null;
async function accessToken() {
  const b = await backend(); if (!ready(b)) return null;
  const s = await L.get('session', null);
  if (s?.access && s.exp > Date.now() + 60_000) return s.access;
  return refreshing ||= (async () => {
    try {
      // No session yet: become an anonymous user (zero signup). Otherwise rotate the refresh token.
      const r = s?.refresh
        ? await fetch(`${b.url}/auth/v1/token?grant_type=refresh_token`, { method: 'POST', headers: { apikey: b.anon, 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: s.refresh }) })
        : await fetch(`${b.url}/auth/v1/signup`, { method: 'POST', headers: { apikey: b.anon, 'content-type': 'application/json' }, body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!j.access_token) { await L.set({ authError: j.msg || j.error_description || j.message || `HTTP ${r.status}` }); return null; }
      await L.set({ session: { access: j.access_token, exp: Date.now() + j.expires_in * 1000, refresh: j.refresh_token, user: j.user?.id || s?.user }, authError: null });
      return j.access_token;
    } catch (e) { await L.set({ authError: String(e) }); return null; } finally { refreshing = null; }
  })();
}
async function rest(path, init = {}) {
  const b = await backend(), token = await accessToken(); if (!token) return null;
  return fetch(`${b.url}/rest/v1/${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, apikey: b.anon, 'content-type': 'application/json', ...(init.headers || {}) } });
}
const markClosed = (rowIds) => rowIds.length && rest(`tabs?id=in.(${rowIds.join(',')})`, { method: 'PATCH', body: JSON.stringify({ tab_open: false }) });

// ---------- intent: what were you searching when you opened this? ----------
function searchQuery(u) {
  try {
    const x = new URL(u), h = x.hostname;
    if (/(^|\.)(google|bing|duckduckgo|ecosia|search\.brave|kagi|startpage)\./.test(h) || /^search\.yahoo\./.test(h)) return x.searchParams.get('q') || x.searchParams.get('p');
    if (/youtube\./.test(h)) return x.searchParams.get('search_query');
    if (/amazon\./.test(h)) return x.searchParams.get('k');
    if (/(reddit|github|stackoverflow|twitter|x)\.com$/.test(h) && x.pathname.includes('search')) return x.searchParams.get('q');
    if (/perplexity\.ai$/.test(h)) return x.searchParams.get('q');
  } catch {}
  return null;
}

async function intentFromOpener(openerId) {
  try {
    const op = await chrome.tabs.get(openerId), opUrl = op.url || op.pendingUrl || '';
    return searchQuery(opUrl) || (await tmeta(openerId))?.intent || (op.title && !/^https?:/.test(op.title) ? `from: ${op.title}` : null);
  } catch { return null; }
}

chrome.tabs.onCreated.addListener(async (tab) => {
  const intent = tab.openerTabId != null ? await intentFromOpener(tab.openerTabId) : null;
  await patch(tab.id, (cur) => ({ lastActive: Date.now(), intent: intent || cur.intent || null, captured: !!cur.captured, openerChecked: tab.openerTabId != null }));
});

chrome.tabs.onUpdated.addListener(async (id, info, tab) => {
  if (!info.url) return;
  // The opener isn't always known at onCreated (e.g. tabs opened by other extensions); it is by now.
  const cur = await tmeta(id);
  const late = !cur?.intent && !cur?.openerChecked && tab.openerTabId != null ? await intentFromOpener(tab.openerTabId) : null;
  await patch(id, (prev) => {
    const p = { url: info.url, captured: !!prev.captured && prev.capturedKey === urlKey(info.url), lastActive: tab.active ? Date.now() : (prev.lastActive || Date.now()), openerChecked: true };
    const q = searchQuery(prev.url || ''); // same-tab navigation from a search page: that search is the intent
    if (q && !searchQuery(info.url)) p.intent = q;
    else if (late && !prev.intent) p.intent = late;
    return p;
  });
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const last = await L.get('lastActiveId', null);
  if (last != null && last !== tabId && (await tmeta(last))) await patch(last, { lastActive: Date.now() }); // just left it
  await patch(tabId, { lastActive: Date.now() });
  await L.set({ lastActiveId: tabId });
});

chrome.tabs.onRemoved.addListener(async (id) => {
  const m = await tmeta(id); await S.remove(tk(id));
  if (m?.rowId) await markClosed([m.rowId]); // you closed it yourself: the memory is still there
});

// ---------- capture ----------
async function grab(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN',
    func: async () => {
      if (document.querySelector('input[type=password], input[autocomplete^="cc-"], input[name*="card" i][name*="number" i]')) return { sensitive: true };
      const main = document.querySelector('article, main, [role=main]');
      const out = {
        title: document.querySelector('meta[property="og:title"]')?.content || document.title,
        text: ((document.querySelector('meta[name=description]')?.content || '') + '\n' + ((main?.innerText?.length > 400 ? main.innerText : document.body?.innerText) || '')).slice(0, 8000),
        transcript: '',
      };
      try { // YouTube: pull captions from the player response
        let pr = window.ytInitialPlayerResponse;
        const vid = new URLSearchParams(location.search).get('v');
        if (vid && pr?.videoDetails?.videoId !== vid) pr = document.querySelector('#movie_player')?.getPlayerResponse?.();
        if (vid && pr?.videoDetails?.videoId !== vid) pr = null; // wrong video: skip transcript rather than lie
        const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (tracks?.length) {
          const t = tracks.find((t) => t.languageCode?.startsWith('en')) || tracks[0];
          const j = await (await fetch(t.baseUrl + '&fmt=json3')).json();
          out.transcript = j.events.filter((e) => e.segs).map((e) => e.segs.map((s) => s.utf8).join('')).join(' ').replace(/\s+/g, ' ').slice(0, 12000);
        }
        if (pr?.videoDetails) { out.title = pr.videoDetails.title || out.title; out.text = `Channel: ${pr.videoDetails.author}\n${(pr.videoDetails.shortDescription || '').slice(0, 3000)}`; }
      } catch {}
      return out;
    },
  });
  return result;
}

async function captureTab(tab, idleMin, { parked = false } = {}) {
  const b = await backend(), token = await accessToken();
  if (!token) return { error: (await L.get('authError', null)) || 'Crumbs is not connected yet' };
  const m = (await tmeta(tab.id)) || {};
  let page = { title: tab.title, text: '', transcript: '' };
  const priv = sensitive(tab.url);
  if (priv) page.text = '(private page: Crumbs saved the title and link only)';
  else if (!tab.discarded) { try { page = (await grab(tab.id)) || page; } catch (e) { console.warn('grab failed', e); } }
  if (page.sensitive) {
    if (!parked) { await patch(tab.id, { captured: true, capturedKey: urlKey(tab.url), skipped: 'sensitive' }); return { skipped: 'sensitive' }; }
    page = { title: tab.title, text: '(page has a password or card field: Crumbs saved the title and link only)', transcript: '' };
  }
  try {
    const r = await fetch(`${b.url}/functions/v1/ingest-tab`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, apikey: b.anon, 'content-type': 'application/json' },
      body: JSON.stringify({ url: tab.url, title: page.title || tab.title, text: page.text, transcript: page.transcript, intent: m.intent || '', idle_minutes: idleMin, chrome_tab_id: tab.id, parked }),
    });
    const row = await r.json().catch(() => ({}));
    if (!r.ok || !row.id) throw new Error(row.error || `HTTP ${r.status}`);
    await patch(tab.id, { captured: true, capturedKey: urlKey(tab.url), rowId: row.id, failures: 0 });
    await bump('remembered');
    return { row };
  } catch (e) {
    console.warn('ingest failed', e);
    await patch(tab.id, { failures: (m.failures || 0) + 1, lastFail: Date.now() });
    return { error: String(e.message || e) };
  }
}

async function paused() { return (await L.get('pausedUntil', 0)) > Date.now(); }
async function blocked(u) { return (await L.get('blocked', [])).includes(host(u)); }

let sweeping = false;
async function sweep() {
  if (sweeping) return; sweeping = true;
  try {
    if (!(await accessToken())) return;
    const st = await settings(), metas = await allMeta(), isPaused = await paused();
    for (const t of await chrome.tabs.query({})) {
      if (t.active || t.audible) { await patch(t.id, { lastActive: Date.now() }); continue; } // being read or playing
      if (isPaused || t.pinned || !capturable(t) || sensitive(t.url) || (await blocked(t.url))) continue;
      const s = metas[t.id] || (await patch(t.id, { lastActive: Date.now(), captured: false }));
      if (s.captured && s.capturedKey === urlKey(t.url)) continue;
      if (s.lastFail && Date.now() - s.lastFail < Math.min(60, 2 ** (s.failures || 0)) * 60_000) continue; // backoff
      const mins = (Date.now() - (s.lastActive || Date.now())) / 60000;
      if (mins < st.idleMin) continue;
      const res = await captureTab(t, Math.round(mins), { parked: st.autoClose });
      if (res.row && st.autoClose) { await S.remove(tk(t.id)); await chrome.tabs.remove(t.id).catch(() => {}); await bump('closed'); }
    }
  } finally { sweeping = false; await badge(); }
  await pollClose();
}

// Tabs already safe in memory, still open, not in use: these can go.
async function tidyable() {
  const metas = await allMeta();
  return (await chrome.tabs.query({})).filter((t) => !t.active && !t.pinned && !t.audible &&
    metas[t.id]?.rowId && metas[t.id].capturedKey === urlKey(t.url));
}
async function badge() {
  const n = (await tidyable()).length;
  await chrome.action.setBadgeBackgroundColor({ color: '#d9622b' });
  await chrome.action.setBadgeText({ text: n ? String(n) : '' });
  await chrome.action.setTitle({ title: n ? `Crumbs: ${n} tabs are safe in memory and can be closed` : 'Crumbs' });
}
async function tidy() {
  const victims = await tidyable(), metas = await allMeta();
  const rows = victims.map((t) => metas[t.id].rowId);
  await S.remove(victims.map((t) => tk(t.id))); // so onRemoved doesn't PATCH each one again
  if (victims.length) await chrome.tabs.remove(victims.map((t) => t.id));
  await markClosed(rows);
  await bump('closed', victims.length);
  await badge();
  return { closed: victims.length };
}
async function park(tab) {
  try { tab = await chrome.tabs.get(tab.id); } catch { return { error: 'That tab is gone.' }; }
  if (!capturable(tab)) return { error: "Crumbs can't save this kind of page." };
  const res = await captureTab(tab, 0, { parked: true });
  if (res.row) { await S.remove(tk(tab.id)); await chrome.tabs.remove(tab.id).catch(() => {}); await bump('closed'); await badge(); }
  return res;
}

// ---------- close loop: you or your agent said "close it" ----------
async function closeIfAsked(row) {
  if (row?.status !== 'close_requested') return;
  if (row.chrome_tab_id != null) {
    try { const t = await chrome.tabs.get(row.chrome_tab_id); if (urlKey(t.url) === urlKey(row.url)) { await S.remove(tk(t.id)); await chrome.tabs.remove(t.id); await bump('closed'); } } catch {}
  }
  await rest(`tabs?id=eq.${row.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'closed', tab_open: false }) });
}
async function pollClose() {
  const r = await rest('tabs?status=eq.close_requested&select=id,url,status,chrome_tab_id');
  if (r?.ok) for (const row of await r.json()) await closeIfAsked(row);
}

let ws = null;
async function realtime() {
  const b = await backend(), token = await accessToken();
  if (!token || (ws && ws.readyState <= 1)) return;
  ws = new WebSocket(`${b.url.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${b.anon}&vsn=1.0.0`);
  ws.onopen = () => {
    ws.send(JSON.stringify({ topic: 'realtime:crumbs-ext', event: 'phx_join', ref: '1', payload: {
      config: { postgres_changes: [{ event: 'UPDATE', schema: 'public', table: 'tabs' }] }, access_token: token } }));
    const hb = setInterval(() => ws?.readyState === 1 ? ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: 'hb' })) : clearInterval(hb), 20000);
  };
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.event === 'postgres_changes') closeIfAsked(m.payload?.data?.record); };
  ws.onclose = () => { ws = null; };
}

// ---------- lifecycle ----------
chrome.alarms.create('sweep', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => { sweep(); realtime(); });
chrome.runtime.onStartup.addListener(async () => {
  // Tab ids don't survive a browser restart: nothing in memory is "still open" any more.
  await rest('tabs?tab_open=eq.true', { method: 'PATCH', body: JSON.stringify({ tab_open: false }) });
  realtime();
});
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  const token = await accessToken();
  if (reason === 'install' && token) chrome.tabs.create({ url: CRUMBS.dashboard + '#welcome' });
  realtime(); badge();
});
chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (cmd !== 'park-tab') return;
  tab ||= (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  const r = await park(tab);
  if (r.error) { await chrome.action.setBadgeText({ text: '!' }); setTimeout(badge, 4000); }
});

// ---------- messages from the popup and from the dashboard (via bridge.js) ----------
const BRIDGE_ALLOWED = new Set(['ping', 'token', 'status', 'tidy']);
async function status(tab) {
  const token = await accessToken(), s = await L.get('session', null), tabs = await chrome.tabs.query({});
  return {
    version: chrome.runtime.getManifest().version, configured: ready(await backend()), connected: !!token,
    authError: token ? null : await L.get('authError', null), user: s?.user || null,
    watching: tabs.filter(capturable).length, tidyable: (await tidyable()).length,
    stats: await L.get('stats', {}), settings: await settings(), pausedUntil: await L.get('pausedUntil', 0),
    blocked: await L.get('blocked', []),
    current: tab ? { domain: host(tab.url), capturable: capturable(tab), sensitive: sensitive(tab.url || ''), blocked: await blocked(tab.url || '') } : null,
  };
}
const handlers = {
  ping: async () => ({ ok: true, version: chrome.runtime.getManifest().version }),
  token: async () => { const token = await accessToken(); return token ? { token, user: (await L.get('session', null))?.user } : { error: (await L.get('authError', null)) || 'not connected' }; },
  status: async (m) => status(m.tab),
  tidy: async () => tidy(),
  sweep: async () => { await sweep(); return { ok: true }; },
  park: async (m) => park(m.tab),
  pause: async (m) => { await L.set({ pausedUntil: m.minutes ? Date.now() + m.minutes * 60_000 : 0 }); return { ok: true }; },
  block: async (m) => { const b = new Set(await L.get('blocked', [])); m.on ? b.add(m.domain) : b.delete(m.domain); await L.set({ blocked: [...b] }); return { ok: true }; },
  settings: async (m) => { await L.set({ settings: { ...(await settings()), ...m.settings } }); return { ok: true }; },
  backend: async (m) => { await L.set({ backend: m.backend || null, session: null, authError: null }); ws?.close(); return { ok: !!(await accessToken()) }; },
  reset: async () => { await L.set({ session: null, authError: null }); ws?.close(); return { ok: !!(await accessToken()) }; },
};
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const type = typeof msg === 'string' ? msg : msg?.type;
  if (sender.id !== chrome.runtime.id || !handlers[type] || (sender.tab && !BRIDGE_ALLOWED.has(type))) return false;
  handlers[type](msg).then(reply, (e) => reply({ error: String(e) }));
  return true;
});
