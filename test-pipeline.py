#!/usr/bin/env python3
"""End-to-end check against the live Supabase project, making the same calls the extension,
dashboard and an MCP client make. Creates a throwaway anonymous user and deletes its data after.
Usage: python3 test-pipeline.py   (reads the URL and anon key from extension/config.js)"""
import hashlib, json, os, re, secrets, sys, urllib.error, urllib.request

cfg = open(os.path.join(os.path.dirname(__file__) or ".", "extension/config.js")).read()
B = re.search(r"url: '([^']+)'", cfg).group(1)
ANON = re.search(r"anon: '([^']+)'", cfg).group(1)
fails = 0


def call(method, path, body=None, headers=None, raw=False):
    h = {"apikey": ANON, "content-type": "application/json", **(headers or {})}
    req = urllib.request.Request(B + path, method=method, headers=h, data=None if body is None else json.dumps(body).encode())
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            t = r.read().decode()
            return r.status, (t if raw else (json.loads(t) if t else None))
    except urllib.error.HTTPError as e:
        t = e.read().decode()
        try: return e.code, (t if raw else json.loads(t))
        except Exception: return e.code, t


def check(name, ok, detail=""):
    global fails
    fails += 0 if ok else 1
    print(("  ok   " if ok else "  FAIL ") + name + ("" if ok else f"\n       {str(detail)[:400]}"))


print("1. anonymous sign-in (what the extension does on install)")
s, r = call("POST", "/auth/v1/signup", {})
check("signup", s == 200 and "access_token" in r, r)
TOK, UID = r["access_token"], r["user"]["id"]
AUTH = {"Authorization": f"Bearer {TOK}"}

print("2. idle tab -> ingest-tab")
tab = {"url": "https://www.amazon.ca/FlexiSpot-Standing-Desk/dp/B08TEST?utm_source=x", "title": "FlexiSpot E7 Standing Desk, 55x28 inch",
       "text": "FlexiSpot E7 electric standing desk. Price: $399.99. Add to Cart. Buy Now. Dual motor, 4 memory presets.",
       "intent": "standing desk under 400", "idle_minutes": 31, "chrome_tab_id": 12345}
s, row = call("POST", "/functions/v1/ingest-tab", tab, AUTH)
check("ingest returns a row", s == 200 and row.get("id"), row)
check("category is shopping", row.get("category") == "shopping", row.get("category"))
check("open question present", bool(row.get("open_question")), row)
print("     asks:", row.get("open_question"))

print("3. drifting back to the same page (different tracking params) updates, not duplicates")
s, row2 = call("POST", "/functions/v1/ingest-tab", {**tab, "url": tab["url"].replace("utm_source=x", "utm_source=y#reviews")}, AUTH)
check("same row id", row2.get("id") == row.get("id"), row2)
check("capture_count is 2", row2.get("capture_count") == 2, row2.get("capture_count"))

print("4. a second thread, pasted from the dashboard (server fetches the page)")
s, row3 = call("POST", "/functions/v1/ingest-tab", {"url": "https://en.wikipedia.org/wiki/Attention_deficit_hyperactivity_disorder", "intent": "adhd focus tricks", "parked": True}, AUTH)
check("pasted URL ingested", s == 200 and row3.get("id"), row3)
check("title fetched from the page", "attention" in (row3.get("title") or "").lower(), row3.get("title"))
check("pasted tab is not 'open in browser'", row3.get("tab_open") is False, row3.get("tab_open"))

print("5. rows + storage")
s, rows = call("GET", "/rest/v1/tabs?select=id,title,status,storage_path,url_key", None, AUTH)
check("2 rows (dedup worked)", s == 200 and len(rows) == 2, rows)
s, files = call("POST", "/storage/v1/object/list/memory", {"prefix": f"{UID}/shopping/amazon.ca"}, AUTH)
check("markdown file in Storage", s == 200 and len(files) == 1, files)

print("6. memory endpoint: index + search")
s, idx = call("GET", "/functions/v1/memory", None, AUTH, raw=True)
check("index lists open loops", s == 200 and "Open loops" in idx and "FlexiSpot" in idx, idx[:300])
s, hits = call("GET", "/functions/v1/memory?q=standing%20desk", None, AUTH, raw=True)
check("search finds the desk", s == 200 and "FlexiSpot" in hits, hits[:300])

print("7. agent key + MCP server")
key = "crumbs_" + secrets.token_urlsafe(24)
s, r = call("POST", "/rest/v1/agent_keys", {"name": "test", "key_hash": hashlib.sha256(key.encode()).hexdigest()}, {**AUTH, "Prefer": "return=minimal"})
check("agent key stored", s in (200, 201), r)
MCP = {"Authorization": f"Bearer {key}", "accept": "application/json, text/event-stream"}


def rpc(method, params=None, i=1, headers=MCP):
    return call("POST", "/functions/v1/mcp", {"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}}, headers)


s, r = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}, headers={"Authorization": "Bearer crumbs_wrongwrongwrongwrongwrong"})
check("bad key is refused", s == 401, (s, r))
s, r = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}})
check("initialize", s == 200 and r.get("result", {}).get("serverInfo", {}).get("name") == "crumbs", (s, r))
s, r = call("POST", "/functions/v1/mcp", {"jsonrpc": "2.0", "method": "notifications/initialized"}, MCP)
check("notification -> 202", s == 202, (s, r))
s, r = rpc("tools/list")
names = [t["name"] for t in (r.get("result") or {}).get("tools", [])] if isinstance(r, dict) else []
check("tools/list", {"what_was_i_doing", "search_tabs", "read_tab_memory", "resolve_loop", "get_profile"} <= set(names), r)
text = lambda r: (r.get("result") or {}).get("content", [{}])[0].get("text", "") if isinstance(r, dict) else str(r)
s, r = rpc("tools/call", {"name": "what_was_i_doing", "arguments": {}})
check("what_was_i_doing shows the desk thread", "standing desk under 400" in text(r), r)
print("     " + text(r)[:240].replace("\n", "\n     "))
s, r = rpc("tools/call", {"name": "search_tabs", "arguments": {"query": "dual motor"}})
check("search_tabs searches page content", "FlexiSpot" in text(r), r)
s, r = rpc("tools/call", {"name": "read_tab_memory", "arguments": {"id": row["id"]}})
check("read_tab_memory returns markdown", "# FlexiSpot" in text(r), r)
s, r = rpc("tools/call", {"name": "resolve_loop", "arguments": {"id": row["id"], "outcome": "close_tab"}})
check("resolve_loop close_tab", "Closing" in text(r), r)
s, rows = call("GET", f"/rest/v1/tabs?id=eq.{row['id']}&select=status,resolved_at", None, AUTH)
check("status is close_requested, resolved_at set", rows and rows[0]["status"] == "close_requested" and rows[0]["resolved_at"], rows)
s, r = rpc("tools/call", {"name": "get_profile", "arguments": {}})
check("get_profile", "What we know" in text(r), r)
s, r = call("GET", "/rest/v1/agent_keys?select=last_used_at", None, AUTH)
check("key last_used_at recorded", r and r[0]["last_used_at"], r)

print("8. clean up")
call("DELETE", f"/rest/v1/tabs?user_id=eq.{UID}", None, AUTH)
call("DELETE", f"/rest/v1/agent_keys?user_id=eq.{UID}", None, AUTH)
s, objs = call("POST", "/storage/v1/object/list/memory", {"prefix": UID, "limit": 100}, AUTH)
paths = []
for o in objs if isinstance(objs, list) else []:
    paths.append(f"{UID}/{o['name']}")
for cat in ["shopping", "learning", "research", "other", "video", "todo"]:
    s, doms = call("POST", "/storage/v1/object/list/memory", {"prefix": f"{UID}/{cat}"}, AUTH)
    for d in doms if isinstance(doms, list) else []:
        s, fs = call("POST", "/storage/v1/object/list/memory", {"prefix": f"{UID}/{cat}/{d['name']}"}, AUTH)
        paths += [f"{UID}/{cat}/{d['name']}/{f['name']}" for f in (fs if isinstance(fs, list) else [])]
if paths: call("DELETE", "/storage/v1/object/memory", {"prefixes": paths}, AUTH)
print(f"\n{'ALL PASSED' if not fails else f'{fails} FAILED'}")
sys.exit(1 if fails else 0)
