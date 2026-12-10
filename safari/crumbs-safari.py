#!/usr/bin/env python3
"""Crumbs for Safari (macOS). No extension install needed.

Every minute it asks Safari for its open tabs and which tab is in front.
A tab that has not been in front for IDLE_MIN minutes becomes a Crumbs memory
(the ingest-tab Edge Function fetches the page, writes the markdown memory, asks the question).
On first run it signs you in anonymously and opens your dashboard already signed in as you.

Run:  python3 safari/crumbs-safari.py            (IDLE_MIN=30)
Demo: IDLE_MIN=1 python3 safari/crumbs-safari.py
"""
import json, os, subprocess, sys, time, urllib.request, urllib.parse, webbrowser

URL = "https://aveconesnpxsktzxrdhk.supabase.co"
DASH = "https://kaanacay23-a11y.github.io/crumbs/"
STATE = os.path.expanduser("~/.crumbs-safari.json")
IDLE_MIN = float(os.environ.get("IDLE_MIN", "30"))

def anon_key():
    html = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "index.html")).read()
    return html.split("SUPABASE_ANON = '")[1].split("'")[0]
ANON = anon_key()

def http(method, path, body=None, token=None):
    req = urllib.request.Request(URL + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"apikey": ANON, "content-type": "application/json",
                                          "Authorization": f"Bearer {token or ANON}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"null")

def load():
    try: return json.load(open(STATE))
    except Exception: return {"tabs": {}}

def save(s):
    json.dump(s, open(STATE, "w")); os.chmod(STATE, 0o600)

def session(s):
    """Access token for our user; refreshes and stores the rotated refresh token."""
    if s.get("access") and s.get("exp", 0) > time.time() + 120:
        return s["access"]
    if s.get("refresh"):
        j = http("POST", "/auth/v1/token?grant_type=refresh_token", {"refresh_token": s["refresh"]})
    else:
        j = http("POST", "/auth/v1/signup", {})
        s["user"] = j["user"]["id"]
    s.update(access=j["access_token"], refresh=j["refresh_token"], exp=time.time() + j["expires_in"])
    save(s)
    return s["access"]

def open_dashboard(s):
    """Hand the session to the dashboard so it shows this same user's memory."""
    frag = urllib.parse.urlencode({"access_token": s["access"], "refresh_token": s["refresh"],
                                   "expires_in": int(s["exp"] - time.time()), "token_type": "bearer"})
    webbrowser.open(f"{DASH}#{frag}")

SCRIPT = '''
tell application "Safari"
  set out to ""
  try
    set cur to URL of current tab of front window
  on error
    set cur to ""
  end try
  repeat with w in windows
    repeat with t in tabs of w
      set out to out & (URL of t) & tab & (name of t) & linefeed
    end repeat
  end repeat
  return cur & linefeed & "---" & linefeed & out
end tell
'''

def safari_tabs():
    r = subprocess.run(["osascript", "-e", SCRIPT], capture_output=True, text=True, timeout=30)
    if r.returncode:
        raise RuntimeError(r.stderr.strip())
    cur, _, rest = r.stdout.partition("\n---\n")
    tabs = {}
    for line in rest.splitlines():
        if "\t" in line:
            u, name = line.split("\t", 1)
            if u.startswith("http"):
                tabs[u] = name
    return cur.strip(), tabs

def tick(s):
    cur, tabs = safari_tabs()
    now = time.time()
    seen = s["tabs"]
    for u, name in tabs.items():
        t = seen.setdefault(u, {"last": now, "captured": False, "title": name})
        t["title"] = name
        if u == cur:
            t["last"] = now  # you are looking at it
    for u in list(seen):
        if u not in tabs:
            del seen[u]  # tab closed in Safari
    token = session(s)
    for u, t in seen.items():
        idle = (now - t["last"]) / 60
        if t["captured"] or u == cur or idle < IDLE_MIN:
            continue
        try:
            row = http("POST", "/functions/v1/ingest-tab", {"url": u, "title": t["title"], "text": "",
                                                            "intent": "", "idle_minutes": round(idle)}, token)
            t["captured"] = True
            print(f"  remembered [{row.get('category')}] {t['title'][:70]}")
        except Exception as e:
            print(f"  could not remember {u[:70]}: {e}")
    save(s)
    return len(tabs)

if __name__ == "__main__":
    s = load()
    session(s)
    if "--no-open" not in sys.argv:
        open_dashboard(s)
    print(f"Crumbs is watching Safari. Tabs out of sight for {IDLE_MIN:g} min become memories. Ctrl-C to stop.")
    while True:
        try:
            n = tick(s)
            print(time.strftime("%H:%M"), f"{n} Safari tabs")
        except Exception as e:
            print("Safari read failed:", e)
        if "--once" in sys.argv:
            break
        time.sleep(60)
