// Crumbs background worker.
// Watches every tab. A tab you leave alone for IDLE_MIN minutes is captured once
// (page text, or YouTube transcript, plus the search that led you to it) and sent to
// the ingest-tab Edge Function, which writes it into the Supabase memory tree.
// It also listens on Supabase Realtime: when you tell your agent "close it", the real tab closes.

const DEFAULT_IDLE_MIN = 30;

const get = async (k, d) => (await chrome.storage.local.get(k))[k] ?? d;
const set = (o) => chrome.storage.local.set(o);
async function meta() { return get('meta', {}); }
async function patchMeta(id, p) { const m = await meta(); m[id] = { ...(m[id] || {}), ...p }; await set({ meta: m }); return m[id]; }

// ---------- intent: what were you searching when you opened this? ----------
function searchQuery(u) {
  try {
    const x = new URL(u), h = x.hostname;
    if (/google\.|bing\.|duckduckgo\./.test(h)) return x.searchParams.get('q');
    if (/youtube\./.test(h)) return x.searchParams.get('search_query');
    if (/amazon\./.test(h)) return x.searchParams.get('k');
    if (/reddit\./.test(h) && x.pathname.includes('search')) return x.searchParams.get('q');
  } catch {}
  return null;
}

chrome.tabs.onCreated.addListener(async (tab) => {
  let intent = null;
  if (tab.openerTabId) {
    const m = await meta();
    try { const op = await chrome.tabs.get(tab.openerTabId); intent = searchQuery(op.url) || m[tab.openerTabId]?.intent || (op.title ? `from: ${op.title}` : null); } catch {}
  }
  await patchMeta(tab.id, { lastActive: Date.now(), intent, captured: false });
});

chrome.tabs.onUpdated.addListener(async (id, info, tab) => {
  if (!info.url) return;
  const m = await meta(), prev = m[id] || {};
  // same-tab navigation from a search page: that search is the intent
  const q = searchQuery(prev.url || '');
  await patchMeta(id, { url: info.url, captured: false, intent: searchQuery(info.url) ? prev.intent : (q || prev.intent || null), lastActive: tab.active ? Date.now() : (prev.lastActive || Date.now()) });
});

let lastActiveId = null;
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if (lastActiveId != null) await patchMeta(lastActiveId, { lastActive: Date.now() }); // just left it
  await patchMeta(tabId, { lastActive: Date.now() });
  lastActiveId = tabId;
});
chrome.tabs.onRemoved.addListener(async (id) => { const m = await meta(); delete m[id]; await set({ meta: m }); });

// ---------- auth: refresh token pasted from the dashboard ----------
async function cfg() { return get('cfg', null); }
async function accessToken() {
  const c = await cfg(); if (!c) return null;
  const cached = await get('access', null);
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const r = await fetch(`${c.url}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST', headers: { apikey: c.anon, 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: c.refresh_token }),
  });
  const j = await r.json();
  if (!j.access_token) { console.warn('auth failed', j); return null; }
  await set({ cfg: { ...c, refresh_token: j.refresh_token }, access: { token: j.access_token, exp: Date.now() + j.expires_in * 1000 } });
  return j.access_token;
}

// ---------- capture ----------
async function grab(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN',
    func: async () => {
      const out = {
        title: document.title,
        text: ((document.querySelector('meta[name=description]')?.content || '') + '\n' + (document.body?.innerText || '')).slice(0, 8000),
        transcript: '',
      };
      try { // YouTube: pull captions from the player response
        let pr = window.ytInitialPlayerResponse;
        const vid = new URLSearchParams(location.search).get('v');
        if (vid && pr?.videoDetails?.videoId !== vid) pr = document.querySelector('#movie_player')?.getPlayerResponse?.() ;
        if (vid && pr?.videoDetails?.videoId !== vid) pr = null; // wrong video: skip transcript rather than lie
        const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (tracks?.length) {
          const t = tracks.find(t => t.languageCode?.startsWith('en')) || tracks[0];
          const j = await (await fetch(t.baseUrl + '&fmt=json3')).json();
          out.transcript = j.events.filter(e => e.segs).map(e => e.segs.map(s => s.utf8).join('')).join(' ').replace(/\s+/g, ' ').slice(0, 12000);
        }
        if (pr?.videoDetails?.shortDescription) out.text = pr.videoDetails.shortDescription.slice(0, 3000);
      } catch {}
      return out;
    },
  });
  return result;
}

async function captureTab(tab, idleMin) {
  const c = await cfg(), token = await accessToken();
  if (!c || !token) return;
  const m = (await meta())[tab.id] || {};
  let page = { title: tab.title, text: '', transcript: '' };
  try { page = await grab(tab.id); } catch (e) { console.warn('grab failed', e); }
  const r = await fetch(`${c.url}/functions/v1/ingest-tab`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, apikey: c.anon, 'content-type': 'application/json' },
    body: JSON.stringify({ url: tab.url, title: page.title || tab.title, text: page.text, transcript: page.transcript, intent: m.intent || '', idle_minutes: idleMin, chrome_tab_id: tab.id }),
  });
  if (r.ok) await patchMeta(tab.id, { captured: true });
  else console.warn('ingest failed', await r.text());
}

async function sweep() {
  const idle = await get('idleMin', DEFAULT_IDLE_MIN);
  const m = await meta();
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (t.active) { await patchMeta(t.id, { lastActive: Date.now() }); continue; } // still being read
    if (!/^https?:/.test(t.url || '')) continue;
    const s = m[t.id] || (await patchMeta(t.id, { lastActive: Date.now(), captured: false }));
    const mins = (Date.now() - (s.lastActive || Date.now())) / 60000;
    if (!s.captured && mins >= idle) await captureTab(t, Math.round(mins));
  }
  await pollClose();
}

// ---------- close loop: agent said "close it" ----------
async function closeIfAsked(row) {
  if (row?.status !== 'close_requested' || row.chrome_tab_id == null) return;
  try { const t = await chrome.tabs.get(row.chrome_tab_id); if (t.url === row.url) await chrome.tabs.remove(t.id); } catch {}
  const c = await cfg(), token = await accessToken();
  await fetch(`${c.url}/rest/v1/tabs?id=eq.${row.id}`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${token}`, apikey: c.anon, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'closed' }),
  });
}
async function pollClose() {
  const c = await cfg(), token = await accessToken(); if (!c || !token) return;
  const r = await fetch(`${c.url}/rest/v1/tabs?status=eq.close_requested&select=*`, { headers: { Authorization: `Bearer ${token}`, apikey: c.anon } });
  if (r.ok) for (const row of await r.json()) await closeIfAsked(row);
}

let ws = null;
async function realtime() {
  const c = await cfg(), token = await accessToken();
  if (!c || !token || (ws && ws.readyState <= 1)) return;
  ws = new WebSocket(`${c.url.replace('https', 'wss')}/realtime/v1/websocket?apikey=${c.anon}&vsn=1.0.0`);
  ws.onopen = () => {
    ws.send(JSON.stringify({ topic: 'realtime:crumbs-ext', event: 'phx_join', ref: '1', payload: {
      config: { postgres_changes: [{ event: 'UPDATE', schema: 'public', table: 'tabs' }] }, access_token: token } }));
    const hb = setInterval(() => ws?.readyState === 1 ? ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: 'hb' })) : clearInterval(hb), 20000);
  };
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.event === 'postgres_changes') closeIfAsked(m.payload?.data?.record); };
  ws.onclose = () => { ws = null; };
}

chrome.alarms.create('sweep', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => { sweep(); realtime(); });
chrome.runtime.onStartup.addListener(realtime);
chrome.runtime.onInstalled.addListener(realtime);
chrome.runtime.onMessage.addListener((msg, _s, reply) => { if (msg === 'sweep') sweep().then(() => reply('ok')); realtime(); return true; });
