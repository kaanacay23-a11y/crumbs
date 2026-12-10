// memory: agent-facing read endpoint. GET with the user's JWT.
//   GET /memory          -> markdown index: folder tree + open loops + profile
//   GET /memory?path=... -> one memory file
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization")! } },
  });
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return new Response("not signed in", { status: 401, headers: cors });
  const md = (s: string) => new Response(s, { headers: { ...cors, "content-type": "text/markdown; charset=utf-8" } });

  const path = new URL(req.url).searchParams.get("path");
  if (path) {
    if (!path.startsWith(user.id + "/")) return new Response("forbidden", { status: 403, headers: cors });
    const { data } = await sb.storage.from("memory").download(path);
    return md(data ? await data.text() : "not found");
  }

  const { data: tabs } = await sb.from("tabs").select("*").order("captured_at", { ascending: false }).limit(500);
  const tree: Record<string, Record<string, string[]>> = {};
  for (const t of tabs ?? []) ((tree[t.category] ||= {})[t.domain] ||= []).push(`${t.storage_path?.split("/").pop()}  [${t.status}]`);
  const { data: prof } = await sb.storage.from("memory").download(`${user.id}/profile.md`);

  let out = `# Tab memory for ${user.id}\n\nBucket \`memory\`, root \`${user.id}/\`. Fetch a file with ?path=<full path>.\n\n## Folder tree\n`;
  for (const [cat, doms] of Object.entries(tree)) {
    out += `- ${cat}/\n`;
    for (const [dom, files] of Object.entries(doms)) out += `  - ${dom}/\n` + files.map((f) => `    - ${f}`).join("\n") + "\n";
  }
  out += `\n## Open loops (ask the user, then PATCH tabs.status to done|kept|close_requested)\n`;
  for (const t of (tabs ?? []).filter((t) => t.status === "open")) out += `- [${t.category}] ${t.title} (${t.url})\n  - Ask: ${t.open_question}\n  - Intent: ${t.intent || "unknown"}\n  - File: ${t.storage_path}\n`;
  out += `\n${prof ? await prof.text() : ""}`;
  return md(out);
});
