# 🍞 Crumbs

**Clean up the breadcrumbs in your mind and your tabs.**

40 tabs open and no idea why? Crumbs watches your browser. Any tab you leave alone becomes a **memory your AI can read**: what it was, why you opened it, and the one question that closes the loop. Then Crumbs closes the tab, and nothing is lost.

> You searched "standing desk under $400", opened 6 product pages, and wandered off.
> Crumbs groups them into one thread: *"You were comparing standing desks. Did you buy the FlexiSpot E7, or should I close these?"*
> One click and all 6 tabs are gone, safely in memory. Later you ask Claude "what was that desk I looked at?" and it knows.

**Live:** https://kaanacay23-a11y.github.io/crumbs/ · **Privacy:** [privacy.html](privacy.html)

## What you get

- **Tidy up without fear.** The toolbar badge counts tabs that are safe in memory. One click closes them all. <kbd>⌥⇧S</kbd> parks the current tab right away.
- **Rabbit holes, not tab soup.** Tabs opened from the same search become one thread you can answer at once.
- **"What was I doing?"** A summary of your open threads, plus the pages you keep coming back to.
- **Search everything you've looked at**, including page text and YouTube transcripts.
- **Your AI knows.** Connect Claude Code, Claude Desktop, Cursor or any MCP client with one key. Tools: `what_was_i_doing`, `search_tabs`, `read_tab_memory`, `resolve_loop`, `get_profile`.
- **Answer the loop anywhere.** Mark it done, keep it, or "close the tab" from the dashboard or your AI, and the real tab closes.
- **Private by default.** No account. Incognito, pinned tabs, mail, chat, banks, password managers, health portals, sign-in pages and any page with a password or card field are never captured. Pause anytime, turn it off per site, forget any memory.

## How it works
```
Chrome extension ── tab idle 30 min (or ⌥⇧S) ──▶ page text / YouTube transcript + the search that led there
   │  owns an anonymous Supabase session                │
   │                                    Edge Function ingest-tab (+ Claude Haiku)
   │                                                     │
   │          Storage: memory/{user}/{category}/{domain}/{date}-{slug}.md  + profile.md
   │          Postgres `tabs`: open loop, question to ask, thread (intent), full-text index
   │                                                     │
   ◀── Realtime: status=close_requested ◀── dashboard (via bridge.js) · MCP agents (function `mcp`)
  closes the real tab
```

- **Identity:** the extension signs itself in anonymously on install. The dashboard borrows short-lived access tokens from it through `bridge.js`; the refresh token never leaves the extension (two holders of one rotating refresh token get the session revoked).
- **Same page, one memory:** URLs are normalized (tracking params and hash dropped). Coming back to a page refreshes its memory and counts it ("you came back 3×").
- **Agents:** `POST /functions/v1/mcp` speaks MCP (streamable HTTP, JSON). Auth is a personal agent key from the dashboard; only its SHA-256 is stored in `agent_keys`. `GET /functions/v1/memory` (`?q=` to search, `?path=` for one file) is the same memory as markdown for a user JWT.

## Install (Chrome, Arc, Brave, Edge)
1. Download this repo and unzip it.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, pick `extension/`.
3. The dashboard opens and connects by itself.

**Safari:** `safari/install.sh` runs `safari/crumbs_safari.py` every minute via launchd. It does the same job over Apple Events and hands the dashboard a token when it's open in Safari.

## Connect your AI
On the dashboard, click **Create an agent key**, then copy one of the snippets:
```bash
claude mcp add --transport http crumbs https://<project>.supabase.co/functions/v1/mcp --header "Authorization: Bearer crumbs_…"
```
Then ask: "what was I doing?", "what was that video about sleep I watched last week?", "close everything about standing desks".

## Self-host
1. Create a Supabase project. Apply `schema.sql` (idempotent: safe to re-run). Turn on anonymous sign-ins (Authentication → Providers).
2. Deploy the functions: `supabase functions deploy ingest-tab memory` and `supabase functions deploy mcp --no-verify-jwt` (`supabase/config.toml` already sets this for `mcp`).
3. `supabase secrets set ANTHROPIC_API_KEY=…` for real summaries and questions. Without it, a heuristic writes them.
4. Put your project URL and anon key in `index.html` and `extension/config.js` (or paste them under Advanced in the extension popup).

## Develop
- `python3 test-pipeline.py`: end-to-end check against the live project (auth, ingest, dedup, search, agent keys, MCP). Creates a throwaway anonymous user and deletes its data.
- `scripts/package-extension.sh`: builds `dist/crumbs-<version>.zip` for the Chrome Web Store.
