#!/bin/bash
# End-to-end check: does an idle tab become a memory agents can read?
# Makes the exact calls the extension makes. Usage: ANON=<anon key> ./test-pipeline.sh
set -e
B=https://aveconesnpxsktzxrdhk.supabase.co
: "${ANON:?set ANON to the project anon key}"

echo "1. anonymous sign-in (what the dashboard does)"
RES=$(curl -s -X POST "$B/auth/v1/signup" -H "apikey: $ANON" -H 'content-type: application/json' -d '{}')
TOK=$(printf '%s' "$RES" | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')
UID_=$(printf '%s' "$RES" | python3 -c 'import sys,json; print(json.load(sys.stdin)["user"]["id"])')
echo "   user $UID_"

echo "2. extension sends an idle tab to ingest-tab"
curl -s -X POST "$B/functions/v1/ingest-tab" -H "Authorization: Bearer $TOK" -H "apikey: $ANON" -H 'content-type: application/json' -d '{
  "url":"https://www.amazon.ca/FlexiSpot-Standing-Desk/dp/B08TEST",
  "title":"FlexiSpot E7 Standing Desk, 55x28 inch",
  "text":"FlexiSpot E7 electric standing desk. Price: $399.99. Add to Cart. Buy Now. Dual motor, 4 memory presets.",
  "intent":"standing desk under 400","idle_minutes":31,"chrome_tab_id":12345}' | python3 -m json.tool | head -20

echo "3. row is in the tabs table"
curl -s "$B/rest/v1/tabs?select=title,category,intent,open_question,storage_path,status" -H "Authorization: Bearer $TOK" -H "apikey: $ANON" | python3 -m json.tool

echo "4. markdown file is in Storage"
curl -s -X POST "$B/storage/v1/object/list/memory" -H "Authorization: Bearer $TOK" -H "apikey: $ANON" -H 'content-type: application/json' -d "{\"prefix\":\"$UID_/shopping/amazon.ca\"}" | python3 -m json.tool

echo "5. agent reads its memory (GET /functions/v1/memory)"
curl -s "$B/functions/v1/memory" -H "Authorization: Bearer $TOK" -H "apikey: $ANON"
