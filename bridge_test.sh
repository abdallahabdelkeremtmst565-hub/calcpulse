#!/bin/sh
# Real-browser test of the Umami bridge in both script-loading orders.
# Serves tracker.js + the real Umami script locally, loads page A (CalcPulse
# first, Umami after) and page B (Umami first, CalcPulse after) in headless
# Chrome, and prints the events the server received. Both pages must show
# pageview, calc_start and calc_result (input interaction -> umami.track).
# Needs: node, python3, google-chrome, curl. Usage: sh bridge_test.sh
set -e
D=$(mktemp -d); cp tracker.js "$D/t.js"
curl -s -o "$D/umami.js" https://cloud.umami.is/script.js
for P in A B; do
  if [ "$P" = A ]; then FIRST='/t.js" data-site="bridge-a'; SECOND='/umami.js"'; else FIRST='/umami.js"'; SECOND='/t.js" data-site="bridge-b'; fi
  cat > "$D/page$P.html" <<HTML
<!doctype html><meta charset=utf-8><title>$P</title>
<script src="$FIRST" data-host="http://127.0.0.1:8090" data-website-id="x"></script>
<script src="$SECOND" data-host="http://127.0.0.1:8090" data-website-id="x"></script>
<main><input aria-label="loan amount" value="10000"></main>
<script>addEventListener('load',()=>{setTimeout(()=>{const el=document.querySelector('input');el.value='12000';el.dispatchEvent(new Event('input',{bubbles:true}));umami.track('calculator-result',{balance:12000})},400)})</script>
HTML
done
(cd "$D" && python3 -m http.server 8085 --bind 127.0.0.1 >/dev/null 2>&1) & STATIC=$!
rm -f "$D/db"; DB="$D/db" PORT=8090 ALLOW_BOTS=1 TOKEN=$(openssl rand -hex 24) SECRET=$(openssl rand -hex 24) node --no-warnings server.mjs >/dev/null 2>&1 & SRV=$!
sleep 2
for P in A B; do google-chrome --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --user-data-dir="$D/prof$P" --virtual-time-budget=6000 --dump-dom "http://127.0.0.1:8085/page$P.html" >/dev/null 2>&1 || true; done
sleep 1
DB="$D/db" node -e "const{DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync(process.env.DB).prepare('select site,name from ev order by site,id').all())"
kill $SRV $STATIC 2>/dev/null; rm -rf "$D"
