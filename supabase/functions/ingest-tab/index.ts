// ingest-tab: turns an idle tab into a memory.
// Input (POST, user's JWT in Authorization): { url, title, text, transcript, intent, idle_minutes, chrome_tab_id, parked }
// Output: the tabs row. Side effects: markdown file in Storage memory/{user}/{category}/{domain}/..., profile.md line.
// Drifting back to the same page again updates the existing open memory instead of making a duplicate.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "content-type": "application/json" } });

type Insight = {
  category: string; summary: string; why_it_matters: string; intent: string;
  open_question: string; suggested_action: string; learned_about_user: string;
};

const CATS = ["shopping", "video", "learning", "research", "todo", "other"];
const ACTIONS = ["ask_if_bought", "ask_to_close", "summarize_and_close", "keep", "remind_later"];

// Same page = same memory: drop tracking params and the hash.
export function urlKey(u: string): string {
  try {
    const x = new URL(u);
    x.hash = "";
    for (const k of [...x.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|dclid|msclkid|mc_|igshid|ref_?$|ref_src|si$|feature$|pp$)/i.test(k)) x.searchParams.delete(k);
    }
    x.hostname = x.hostname.replace(/^www\./, "");
    return x.toString().replace(/\/$/, "");
  } catch { return u; }
}

function heuristic(url: string, title: string, text: string, intent: string, transcript: string): Insight {
  const d = new URL(url).hostname.replace(/^www\./, "");
  const head = (title + " " + url).toLowerCase(), body = text.slice(0, 3000).toLowerCase();
  const category = transcript || /(youtube|youtu\.be|vimeo|twitch|tiktok)/.test(d) ? "video"
    : /(amazon|ebay|etsy|bestbuy|walmart|target|costco|ikea|aliexpress|shopify|wayfair|homedepot|canadiantire|newegg)\./.test(d) ||
      /\/(dp|product|products|item|p)\//.test(head) || /add to (cart|bag|basket)|buy now/.test(body) ? "shopping"
    : /(wikipedia|arxiv|github|scholar\.google|stackoverflow|stackexchange|reddit|news\.ycombinator|substack|medium|nature|sciencedirect|pubmed)\./.test(d) ||
      /(paper|study|research|review|vs\.? |comparison|best )/.test(head) ? "research"
    : /^(docs|developer|developers|learn|support|help)\./.test(d) || /(tutorial|course|lesson|guide|how to|docs|documentation)/.test(head) ? "learning"
    : /(apply|application|form|register|booking|reservation|checkout|sign ?up|renew|invoice|appointment)/.test(head) ? "todo"
    : "other";
  const q: Record<string, string> = {
    shopping: `You were looking at "${title}". Did you buy it, or should I close it?`,
    video: `You never finished "${title}". Still want to watch it, or should I save the gist and close it?`,
    learning: `You started reading "${title}". Want a 3-line summary so you can close it?`,
    todo: `"${title}" looks like a task you started. Did you finish it?`,
    research: `You were researching "${intent || title}". Done, or keep this thread open?`,
    other: `If you don't need "${title}" anymore, I'll close it. OK?`,
  };
  const firstSentences = (text || transcript).replace(/\s+/g, " ").trim().slice(0, 280);
  return {
    category,
    summary: firstSentences || title,
    why_it_matters: intent ? `You opened this while looking for "${intent}".` : "Opened and left idle.",
    intent: intent || "",
    open_question: q[category],
    suggested_action: category === "shopping" ? "ask_if_bought" : "ask_to_close",
    learned_about_user: intent ? `Interested in: ${intent}` : `Visited ${d} (${category})`,
  };
}

async function claude(url: string, title: string, text: string, intent: string, transcript: string): Promise<Insight | null> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return null;
  const prompt = `A person (often with ADHD, often with 40 tabs open) left this browser tab idle. Turn it into a memory an agent can act on later.
URL: ${url}
Title: ${title}
What they searched before opening it (intent signal): ${intent || "unknown"}
Page text (excerpt): ${text.slice(0, 5000)}
${transcript ? `Video transcript (excerpt): ${transcript.slice(0, 6000)}` : ""}

Reply with ONLY a JSON object with keys:
category (one of ${CATS.join("|")}),
summary (2 sentences: what this page/video actually says or sells, with the concrete details someone would want later: prices, names, key claims, steps),
why_it_matters (1 sentence, why this matters to THIS person given their intent),
intent (best guess of why they opened it, a short phrase),
open_question (one friendly question an agent should ask to close this loop, e.g. "Did you buy the FlexiSpot E7 ($399), or should I close it?"),
suggested_action (${ACTIONS.join("|")}),
learned_about_user (one short fact about the person's interests/goals inferred from this tab).`;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 700, messages: [{ role: "user", content: prompt }] }),
    });
    if (!r.ok) { console.warn("claude", r.status, await r.text()); return null; }
    const j = await r.json();
    const out: string = j.content?.[0]?.text ?? "";
    const parsed = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    if (!CATS.includes(parsed.category)) parsed.category = "other";
    if (!ACTIONS.includes(parsed.suggested_action)) parsed.suggested_action = "ask_to_close";
    for (const k of ["summary", "why_it_matters", "intent", "open_question", "learned_about_user"]) parsed[k] = String(parsed[k] ?? "");
    return parsed;
  } catch (e) { console.warn("claude failed", e); return null; }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "tab";
const yaml = (s: string) => JSON.stringify(s ?? "");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return json({ error: "not signed in" }, 401);

    const b = await req.json().catch(() => ({}));
    const url: string = String(b.url || "");
    if (!/^https?:\/\//.test(url)) return json({ error: "url must be http(s)" }, 400);
    let title = String(b.title || "").slice(0, 300);
    let text = String(b.text || "").slice(0, 8000);
    const transcript = String(b.transcript || "").slice(0, 12000);
    const intentIn = String(b.intent || "").slice(0, 300);
    if (!text && !transcript) { // pasted from the dashboard: fetch the page ourselves
      try {
        const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; Crumbs/0.2)" }, signal: AbortSignal.timeout(8000) });
        const html = (await res.text()).slice(0, 400_000);
        const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
        const meta = (name: string) => decode(html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']*)`, "i"))?.[1] ??
          html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${name}["']`, "i"))?.[1] ?? "").trim();
        title ||= meta("og:title") || decode(html.match(/<title[^>]*>([^<]*)/i)?.[1] ?? "").trim();
        const desc = meta("og:description") || meta("description");
        // Drop page chrome, then prefer the article/main element over the whole body.
        const clean = html.replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|template)\b[\s\S]*?<\/\1>/gi, " ");
        const main = clean.match(/<(article|main)\b[\s\S]*<\/\1>/i)?.[0] ?? clean;
        const body = decode(main.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
        text = (desc ? desc + "\n" : "") + body.slice(0, 6000);
      } catch (_) { /* page blocked us; title falls back to url */ }
    }
    title ||= url;
    const domain = new URL(url).hostname.replace(/^www\./, "");
    const key = urlKey(url);

    const ins = (await claude(url, title, text, intentIn, transcript)) ?? heuristic(url, title, text, intentIn, transcript);
    const now = new Date().toISOString(), date = now.slice(0, 10);

    // Same page already in memory and still open or kept? Refresh it rather than duplicating.
    const { data: existing } = await sb.from("tabs").select("id, storage_path, capture_count, captured_at")
      .eq("url_key", key).in("status", ["open", "kept"]).order("captured_at", { ascending: false }).limit(1).maybeSingle();
    const path = existing?.storage_path || `${user.id}/${ins.category}/${domain}/${date}-${slug(title)}.md`;
    const count = (existing?.capture_count ?? 0) + 1;

    const md = `---
url: ${url}
title: ${yaml(title)}
domain: ${domain}
category: ${ins.category}
intent: ${yaml(ins.intent || intentIn)}
idle_minutes: ${b.idle_minutes ?? ""}
captured_at: ${existing?.captured_at ?? now}
last_seen_at: ${now}
times_drifted_back: ${count}
status: open
suggested_action: ${ins.suggested_action}
---

# ${title}

**Why they opened it:** ${ins.intent || intentIn || "unknown"}

**What it is:** ${ins.summary}

**Why it matters to them:** ${ins.why_it_matters}

**Open loop, ask them:** ${ins.open_question}
${count > 1 ? `\n_They have come back to this page ${count} times._\n` : ""}${transcript ? `\n## Transcript excerpt\n\n${transcript.slice(0, 4000)}\n` : ""}${text ? `\n## Page excerpt\n\n${text.slice(0, 2500)}\n` : ""}`;

    const up = await sb.storage.from("memory").upload(path, new Blob([md], { type: "text/markdown" }), { upsert: true });
    if (up.error) console.warn("storage upload", up.error.message);

    // profile.md: what agents have learned about this person. Deduped, newest 200 facts.
    if (!existing) {
      const pPath = `${user.id}/profile.md`;
      const { data: old } = await sb.storage.from("memory").download(pPath);
      const lines = (old ? await old.text() : "").split("\n").filter((l) => l.startsWith("- "));
      const fact = `${ins.learned_about_user} (from ${domain})`;
      if (!lines.some((l) => l.endsWith(fact))) lines.push(`- ${date}: ${fact}`);
      await sb.storage.from("memory").upload(pPath,
        new Blob([`# What we know about this person\n\n${lines.slice(-200).join("\n")}\n`], { type: "text/markdown" }), { upsert: true });
    }

    const fields = {
      url, url_key: key, title, domain, category: ins.category, intent: ins.intent || intentIn, summary: ins.summary,
      why_it_matters: ins.why_it_matters, open_question: ins.open_question, suggested_action: ins.suggested_action,
      storage_path: path, idle_minutes: b.idle_minutes ?? null, chrome_tab_id: b.chrome_tab_id ?? null,
      content: (transcript || text).slice(0, 6000), tab_open: b.chrome_tab_id != null && !b.parked,
      last_seen_at: now, capture_count: count,
    };
    const q = existing
      ? sb.from("tabs").update({ ...fields, status: "open" }).eq("id", existing.id)
      : sb.from("tabs").insert(fields);
    const { data: row, error } = await q
      .select("id,url,title,domain,category,intent,summary,why_it_matters,open_question,suggested_action,storage_path,status,idle_minutes,chrome_tab_id,tab_open,capture_count,captured_at,last_seen_at")
      .single();
    if (error) throw error;
    return json(row);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
