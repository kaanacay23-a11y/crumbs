// memory: agent-facing read endpoint. GET with the user's JWT.
//   GET /memory            -> markdown index: open loops grouped by thread, folder tree, profile
//   GET /memory?q=desk     -> markdown search results across every memory
//   GET /memory?path=...   -> one memory file
// For long-lived agent access (Claude, Cursor, ...) use the `mcp` function with an agent key instead.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return new Response("not signed in", { status: 401, headers: cors });
  const md = (s: string, status = 200) => new Response(s, { status, headers: { ...cors, "content-type": "text/markdown; charset=utf-8" } });
  const params = new URL(req.url).searchParams;

  const path = params.get("path");
  if (path) {
    if (!path.startsWith(user.id + "/") || path.includes("..")) return md("forbidden", 403);
    const { data } = await sb.storage.from("memory").download(path);
    return data ? md(await data.text()) : md("not found", 404);
  }

  const cols = "id,url,title,domain,category,intent,summary,open_question,storage_path,status,tab_open,capture_count,captured_at";
  const q = (params.get("q") || "").trim();
  if (q) {
    const { data: hits, error } = await sb.from("tabs").select(cols)
      .textSearch("fts", q, { type: "websearch", config: "english" }).order("captured_at", { ascending: false }).limit(25);
    if (error) return md(`search failed: ${error.message}`, 500);
    let out = `# Tab memory search: "${q}"\n\n${hits?.length ? "" : "No matches.\n"}`;
    for (const t of hits ?? []) out += `- [${t.status}] ${t.title} (${t.url})\n  - ${t.summary ?? ""}\n  - Intent: ${t.intent || "unknown"} · ${t.captured_at.slice(0, 10)} · id ${t.id}\n  - File: ${t.storage_path}\n`;
    return md(out);
  }

  const { data: tabs } = await sb.from("tabs").select(cols).order("captured_at", { ascending: false }).limit(500);
  const all = tabs ?? [];
  const open = all.filter((t) => t.status === "open");
  const threads: Record<string, typeof open> = {};
  for (const t of open) (threads[(t.intent || "").trim().toLowerCase() || `~${t.category}`] ||= []).push(t);

  let out = `# Tab memory for ${user.id}\n\n${open.length} open loops, ${all.length} memories. Fetch a file with ?path=<full path>, search with ?q=<words>.\n\n## Open loops by thread (ask the user, then PATCH tabs.status to done|kept|close_requested)\n`;
  for (const [k, ts] of Object.entries(threads).sort((a, b) => b[1].length - a[1].length)) {
    out += `\n### ${k.startsWith("~") ? `Unthreaded ${k.slice(1)}` : `Thread: ${ts[0].intent}`} (${ts.length})\n`;
    for (const t of ts) out += `- [${t.category}] ${t.title} (${t.url})${t.tab_open ? "" : " [tab already closed, safe in memory]"}\n  - Ask: ${t.open_question}\n  - id ${t.id} · file ${t.storage_path}\n`;
  }
  const tree: Record<string, Record<string, string[]>> = {};
  for (const t of all) ((tree[t.category] ||= {})[t.domain] ||= []).push(`${t.storage_path?.split("/").pop()}  [${t.status}]`);
  out += `\n## Folder tree\n`;
  for (const [cat, doms] of Object.entries(tree)) {
    out += `- ${cat}/\n`;
    for (const [dom, files] of Object.entries(doms)) out += `  - ${dom}/\n` + files.map((f) => `    - ${f}`).join("\n") + "\n";
  }
  const { data: prof } = await sb.storage.from("memory").download(`${user.id}/profile.md`);
  out += `\n${prof ? await prof.text() : ""}`;
  return md(out);
});
