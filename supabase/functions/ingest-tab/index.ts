// ingest-tab: turns an idle tab into a memory.
// Input (POST, user's JWT in Authorization): { url, title, text, transcript, intent, idle_minutes, chrome_tab_id }
// Output: the tabs row. Side effects: markdown file in Storage memory/{user}/{category}/{domain}/..., profile.md line.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type Insight = {
  category: string; summary: string; why_it_matters: string; intent: string;
  open_question: string; suggested_action: string; learned_about_user: string;
};

const CATS = ["shopping", "video", "learning", "research", "todo", "other"];

function heuristic(url: string, title: string, text: string, intent: string, transcript: string): Insight {
  const d = new URL(url).hostname;
  const t = (title + " " + url + " " + text.slice(0, 2000)).toLowerCase();
  const category = transcript || /youtube|vimeo/.test(d) ? "video"
    : /amazon|shop|cart|buy|price|\$\d|add to cart|checkout|ebay|bestbuy|etsy/.test(t) ? "shopping"
    : /docs|tutorial|course|learn|how to|guide/.test(t) ? "learning"
    : /todo|form|apply|sign up|register|book/.test(t) ? "todo"
    : /github|arxiv|wiki|paper|blog/.test(t) ? "research" : "other";
  const q: Record<string, string> = {
    shopping: `You were looking at "${title}". Did you buy it, or should I close it?`,
    video: `You never finished "${title}". Still want to watch it, or should I save the gist and close it?`,
    learning: `You started reading "${title}". Want a 3-line summary so you can close it?`,
    todo: `"${title}" looks like a task you started. Did you finish it?`,
    research: `You were researching "${intent || title}". Done, or keep this thread open?`,
    other: `If you don't need "${title}" anymore, I'll close it. OK?`,
  };
  return {
    category,
    summary: (text || transcript).replace(/\s+/g, " ").slice(0, 280),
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
  const prompt = `A person with ADHD left this browser tab idle for 30+ minutes. Turn it into a memory an agent can act on later.
URL: ${url}
Title: ${title}
What they searched before opening it (intent signal): ${intent || "unknown"}
Page text (excerpt): ${text.slice(0, 5000)}
${transcript ? `Video transcript (excerpt): ${transcript.slice(0, 6000)}` : ""}

Reply with ONLY a JSON object with keys:
category (one of ${CATS.join("|")}), summary (2 sentences, what this page/video is),
why_it_matters (1 sentence, why this matters to THIS person given their intent),
intent (best guess of why they opened it), open_question (one friendly question an agent should ask to close this loop, e.g. "Did you buy X, or should I close it?"),
suggested_action (ask_if_bought|ask_to_close|summarize_and_close|keep|remind_later),
learned_about_user (one short fact about the person's interests/goals inferred from this tab).`;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 600, messages: [{ role: "user", content: prompt }] }),
    });
    const j = await r.json();
    const out = j.content?.[0]?.text ?? "";
    const parsed = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    if (!CATS.includes(parsed.category)) parsed.category = "other";
    return parsed;
  } catch (_) { return null; }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "tab";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization")! } },
    });
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return new Response(JSON.stringify({ error: "not signed in" }), { status: 401, headers: cors });

    const b = await req.json();
    const url: string = b.url;
    if (!/^https?:\/\//.test(url || "")) return new Response(JSON.stringify({ error: "url must be http(s)" }), { status: 400, headers: cors });
    let title: string = b.title || "", text: string = b.text || "";
    const transcript: string = b.transcript || "", intentIn: string = b.intent || "";
    if (!text) { // pasted from the dashboard: fetch the page ourselves
      try {
        const html = await (await fetch(url, { headers: { "user-agent": "Mozilla/5.0 Crumbs" } })).text();
        title ||= (html.match(/<title[^>]*>([^<]*)/i)?.[1] ?? "").trim();
        text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 6000);
      } catch (_) { /* page blocked us; title falls back to url */ }
    }
    title ||= url;
    const domain = new URL(url).hostname.replace(/^www\./, "");

    const ins = (await claude(url, title, text, intentIn, transcript)) ?? heuristic(url, title, text, intentIn, transcript);
    const date = new Date().toISOString().slice(0, 10);
    const path = `${user.id}/${ins.category}/${domain}/${date}-${slug(title)}.md`;

    const md = `---
url: ${url}
title: ${JSON.stringify(title)}
domain: ${domain}
category: ${ins.category}
intent: ${JSON.stringify(ins.intent || intentIn)}
idle_minutes: ${b.idle_minutes ?? ""}
captured_at: ${new Date().toISOString()}
status: open
suggested_action: ${ins.suggested_action}
---

# ${title}

**Why they opened it:** ${ins.intent || intentIn || "unknown"}

**What it is:** ${ins.summary}

**Why it matters to them:** ${ins.why_it_matters}

**Open loop, ask them:** ${ins.open_question}
${transcript ? `\n## Transcript excerpt\n\n${transcript.slice(0, 4000)}\n` : ""}${text ? `\n## Page excerpt\n\n${text.slice(0, 2500)}\n` : ""}`;

    await sb.storage.from("memory").upload(path, new Blob([md], { type: "text/markdown" }), { upsert: true });

    // profile.md: running list of what agents have learned about this person
    const pPath = `${user.id}/profile.md`;
    const { data: old } = await sb.storage.from("memory").download(pPath);
    const prev = old ? await old.text() : "# What we know about this person\n\n";
    await sb.storage.from("memory").upload(pPath,
      new Blob([prev + `- ${date}: ${ins.learned_about_user} (from ${domain})\n`], { type: "text/markdown" }), { upsert: true });

    const { data: row, error } = await sb.from("tabs").insert({
      url, title, domain, category: ins.category, intent: ins.intent || intentIn, summary: ins.summary,
      why_it_matters: ins.why_it_matters, open_question: ins.open_question, suggested_action: ins.suggested_action,
      storage_path: path, idle_minutes: b.idle_minutes ?? null, chrome_tab_id: b.chrome_tab_id ?? null,
    }).select().single();
    if (error) throw error;
    return new Response(JSON.stringify(row), { headers: { ...cors, "content-type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: cors });
  }
});
