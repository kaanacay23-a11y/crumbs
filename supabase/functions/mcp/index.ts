// mcp: Crumbs as an MCP server (streamable HTTP, stateless, JSON responses).
// Lets Claude Code, Claude Desktop, Cursor or any MCP client read and act on your tab memory.
//
// Auth: a personal agent key made on the dashboard ("Connect your AI"), sent as
//   Authorization: Bearer crumbs_...   or   x-crumbs-key: crumbs_...   or   ?key=crumbs_...
// Only sha256(key) is stored, in public.agent_keys. Deploy with verify_jwt = false (see supabase/config.toml):
// the agent key is the credential here, not a Supabase JWT.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-crumbs-key, content-type, mcp-protocol-version, mcp-session-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const COLS = "id,url,title,domain,category,intent,summary,why_it_matters,open_question,status,tab_open,chrome_tab_id,capture_count,captured_at,last_seen_at,resolved_at,storage_path";

type Row = Record<string, any>;
type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };

async function sha256(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function userFromKey(req: Request): Promise<string | null> {
  const k = req.headers.get("x-crumbs-key") ||
    (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") ||
    new URL(req.url).searchParams.get("key") || "";
  if (!/^crumbs_[A-Za-z0-9_-]{20,}$/.test(k)) return null;
  const { data } = await admin.from("agent_keys").select("id,user_id").eq("key_hash", await sha256(k)).maybeSingle();
  if (!data) return null;
  await admin.from("agent_keys").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  return data.user_id;
}

const ago = (d: string) => {
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const line = (t: Row) =>
  `- **${t.title}** (${t.domain}, ${t.category}, ${ago(t.captured_at)}${t.capture_count > 1 ? `, came back ${t.capture_count}x` : ""}${t.status === "open" ? (t.tab_open ? ", tab still open" : ", tab closed, safe in memory") : `, ${t.status}`})\n` +
  `  ${t.summary ?? ""}\n  Ask: ${t.open_question ?? ""}\n  id: ${t.id} · ${t.url}`;

const TOOLS = [
  {
    name: "what_was_i_doing",
    description: "The user's open loops: browser tabs they abandoned, grouped into threads by what they were looking for, newest first, each with the question that closes it. Call this when the user asks what they were doing, wants to pick up where they left off, or feels scattered.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Max loops (default 30)" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "search_tabs",
    description: "Search everything the user has looked at in their browser (titles, summaries, the search that led them there, page text and video transcripts). Use for 'what was that video/product/article about X'.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to search for" },
        include_resolved: { type: "boolean", description: "Also search loops already marked done/closed (default true)" },
        limit: { type: "number", description: "Max results (default 10)" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "read_tab_memory",
    description: "The full markdown memory for one tab: what it is, why they opened it, page excerpt or transcript.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Tab memory id" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "resolve_loop",
    description: "Record the user's answer to an open loop. done = finished/bought; kept = still want it, stop asking; close_tab = close the real browser tab now (the memory stays); reopen = put it back in open loops. Only call after the user has answered.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        outcome: { type: "string", enum: ["done", "kept", "close_tab", "reopen"] },
      },
      required: ["id", "outcome"],
    },
  },
  {
    name: "get_profile",
    description: "What Crumbs has learned about the user's interests and goals from their browsing.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

async function callTool(uid: string, name: string, a: Row): Promise<string> {
  const mine = () => admin.from("tabs").select(COLS).eq("user_id", uid);
  switch (name) {
    case "what_was_i_doing": {
      const { data, error } = await mine().eq("status", "open").order("captured_at", { ascending: false }).limit(Math.min(Number(a.limit) || 30, 100));
      if (error) throw error;
      if (!data?.length) return "No open loops. The user's tabs and head are clear.";
      const threads = new Map<string, Row[]>();
      for (const t of data) {
        const k = (t.intent || "").trim().toLowerCase() || `~${t.category}`;
        threads.set(k, [...(threads.get(k) || []), t]);
      }
      let out = `${data.length} open loops. Ask about one thread at a time, then call resolve_loop with their answer.\n`;
      for (const [k, ts] of threads) out += `\n## ${k.startsWith("~") ? `Other ${k.slice(1)}` : `Thread: ${ts[0].intent}`} (${ts.length})\n${ts.map(line).join("\n")}\n`;
      return out;
    }
    case "search_tabs": {
      const q = String(a.query || "").trim();
      if (!q) return "Give a query.";
      const limit = Math.min(Number(a.limit) || 10, 50);
      let s = mine().textSearch("fts", q, { type: "websearch", config: "english" });
      if (a.include_resolved === false) s = s.in("status", ["open", "kept"]);
      let { data, error } = await s.order("captured_at", { ascending: false }).limit(limit);
      if (error) throw error;
      if (!data?.length) { // fall back to substring match on short or odd queries
        const like = `%${q.replace(/[%_,()\\*]/g, " ").trim()}%`;
        ({ data } = await mine().or(`title.ilike.${like},intent.ilike.${like},summary.ilike.${like},url.ilike.${like}`)
          .order("captured_at", { ascending: false }).limit(limit));
      }
      return data?.length ? `${data.length} matches for "${q}":\n\n${data.map(line).join("\n")}` : `Nothing in tab memory matches "${q}".`;
    }
    case "read_tab_memory": {
      const { data: t } = await mine().eq("id", String(a.id)).maybeSingle();
      if (!t) return "No tab memory with that id.";
      const { data: f } = await admin.storage.from("memory").download(t.storage_path);
      return f ? await f.text() : line(t);
    }
    case "resolve_loop": {
      const { data: t } = await mine().eq("id", String(a.id)).maybeSingle();
      if (!t) return "No tab memory with that id.";
      const status = a.outcome === "close_tab" ? (t.tab_open && t.chrome_tab_id != null ? "close_requested" : "closed")
        : a.outcome === "reopen" ? "open" : a.outcome === "kept" ? "kept" : a.outcome === "done" ? "done" : null;
      if (!status) return "outcome must be done, kept, close_tab or reopen.";
      const { error } = await admin.from("tabs").update({ status }).eq("id", t.id).eq("user_id", uid);
      if (error) throw error;
      return status === "close_requested" ? `Closing "${t.title}" in their browser. The memory is kept.` : `"${t.title}" marked ${status}.`;
    }
    case "get_profile": {
      const { data: f } = await admin.storage.from("memory").download(`${uid}/profile.md`);
      return f ? await f.text() : "Nothing learned yet.";
    }
  }
  throw new Error(`unknown tool ${name}`);
}

async function handle(uid: string, m: Rpc): Promise<Row | null> {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
  if (m.id === undefined) return null; // notification
  switch (m.method) {
    case "initialize": {
      const asked = m.params?.protocolVersion;
      return ok({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "crumbs", version: "0.2.0" },
        instructions: "Crumbs is the user's memory of browser tabs they abandoned: what each page was, why they opened it, and one question that closes the loop. Use what_was_i_doing when they want to pick up where they left off, search_tabs to recall something they saw, and resolve_loop once they answer.",
      });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": {
      try {
        const text = await callTool(uid, m.params?.name, m.params?.arguments || {});
        return ok({ content: [{ type: "text", text }] });
      } catch (e) {
        return ok({ content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
      }
    }
    case "resources/list": return ok({ resources: [] });
    case "prompts/list": return ok({ prompts: [] });
    default: return err(-32601, `method not found: ${m.method}`);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return new Response("Crumbs MCP: POST JSON-RPC here.", { status: 405, headers: { ...cors, Allow: "POST" } });
  const uid = await userFromKey(req);
  if (!uid) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Missing or unknown Crumbs agent key. Make one on the Crumbs dashboard under 'Connect your AI'." } }),
      { status: 401, headers: { ...cors, "content-type": "application/json" } });
  }
  let body: Rpc | Rpc[];
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }), { status: 400, headers: { ...cors, "content-type": "application/json" } });
  }
  const out = Array.isArray(body)
    ? (await Promise.all(body.map((m) => handle(uid, m)))).filter(Boolean)
    : await handle(uid, body);
  if (!out || (Array.isArray(out) && !out.length)) return new Response(null, { status: 202, headers: cors });
  return new Response(JSON.stringify(out), { headers: { ...cors, "content-type": "application/json" } });
});
