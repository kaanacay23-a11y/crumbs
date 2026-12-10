# 🍞 Crumbs

**Clean up the breadcrumbs in your mind and your tabs.**

40 tabs open and no idea why? Crumbs watches your browser. Any tab you leave alone for 30 minutes becomes a **memory your AI agents can read**: what it was, why you opened it, and the one question that closes the loop.

> You searched "standing desk under $300", opened 6 product pages, and wandered off.
> Crumbs: *"You were looking at the FlexiSpot E7. Did you buy it, or should I close it?"* Tap **Close** and the real tab closes.

**Live:** https://kaanacay23-a11y.github.io/crumbs/

## How it works
```
Chrome extension ── tab idle 30 min ──▶ page text / YouTube transcript + the search that led you there
        │                                          │
        │                          Edge Function ingest-tab (+ Claude)
        │                                          │
        │                 Storage: memory/{user}/{category}/{domain}/{date}-{slug}.md
        │                          + memory/{user}/profile.md (what agents learned about you)
        │                          + Postgres row in `tabs` (open loop + question to ask)
        │                                          │
        ◀──── Realtime: status=close_requested ◀── Dashboard / any agent answers the loop
   closes the real tab
```

**Supabase pieces:** Auth (anonymous, zero signup), Postgres with RLS (`tabs`), Storage (the markdown memory tree, one folder per user, RLS on the folder), Edge Functions (`ingest-tab` writes memories, `memory` is the agent read endpoint), Realtime (the dashboard updates live and the extension closes tabs).

**For agents:** `GET /functions/v1/memory` with the user's JWT returns the folder tree, every open loop with the question to ask, and the profile. `GET /functions/v1/memory?path=…` returns one memory file. To answer a loop, PATCH `tabs.status` to `done`, `kept` or `close_requested`.

## Setup
1. Create a Supabase project. Run `schema.sql` in the SQL Editor. Turn on anonymous sign-ins (Authentication, then Providers).
2. Deploy `supabase/functions/ingest-tab` and `supabase/functions/memory`. You can use the dashboard editor or run `supabase functions deploy`. Optionally add the `ANTHROPIC_API_KEY` secret for Claude summaries. Without it, a heuristic is used.
3. Put your project URL and anon key into `index.html`.
4. Chrome: open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and pick `extension/`. On the dashboard, click **Connect extension** and paste the result into the extension popup.
5. Safari: `xcrun safari-web-extension-converter extension/` wraps the same extension for Safari.
