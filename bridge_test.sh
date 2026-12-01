#!/bin/sh
# Deterministic real-browser test of the Umami bridge. Three pages load in
# headless Chrome against a live CalcPulse server and the real Umami script:
#   page A: CalcPulse first, Umami after
#   page B: Umami first, CalcPulse after
#   page C: CalcPulse, then a late foreign replacement of window.umami
# Each page must deliver pageview, calc_start and calc_result to the server.
# Exits 1 with a report when any event is missing. Runs in CI (ubuntu-latest
# ships google-chrome, node, python3, curl, openssl). Usage: sh bridge_test.sh
set -e
D=$(mktemp -d)
trap 'kill $SRV $STATIC 2>/dev/null; rm -rf "$D"' EXIT
cp tracker.js "$D/t.js"
curl -sf -o "$D/umami.js" https://cloud.umami.is/script.js
SCRIPT='<script>addEventListener("load",function(){setTimeout(function(){var el=document.querySelector("input");el.value="12000";el.dispatchEvent(new Event("input",{bubbles:true}));umami.track("calculator-result",{balance:12000})},400)})</script>'
INPUT='<main><input aria-label="loan amount" value="10000"></main>'
cat > "$D/pageA.html" <<HTML
<!doctype html><meta charset=utf-8><title>A: calcpulse first</title>
<script src="/t.js" data-site="bridge-a" data-host="http://127.0.0.1:8090"></script>
<script src="/umami.js" data-website-id="x"></script>
$INPUT
$SCRIPT
HTML
cat > "$D/pageB.html" <<HTML
<!doctype html><meta charset=utf-8><title>B: umami first</title>
<script src="/umami.js" data-website-id="x"></script>
<script src="/t.js" data-site="bridge-b" data-host="http://127.0.0.1:8090"></script>
$INPUT
$SCRIPT
HTML
cat > "$D/pageC.html" <<HTML
<!doctype html><meta charset=utf-8><title>C: late foreign replacement</title>
<script src="/t.js" data-site="bridge-c" data-host="http://127.0.0.1:8090"></script>
$INPUT
<script>addEventListener("load",function(){setTimeout(function(){
  window.umami={track:function(){}}; // a late script replaces window.umami outright
  var el=document.querySelector("input");el.value="12000";el.dispatchEvent(new Event("input",{bubbles:true}));
  umami.track("calculator-result",{balance:12000})},400)})</script>
HTML
(cd "$D" && python3 -m http.server 8085 --bind 127.0.0.1 >/dev/null 2>&1) & STATIC=$!
DB="$D/db" PORT=8090 ALLOW_BOTS=1 TOKEN=$(openssl rand -hex 24) SECRET=$(openssl rand -hex 24) node --no-warnings server.mjs >/dev/null 2>&1 & SRV=$!
sleep 2
for P in A B C; do
  google-chrome --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --user-data-dir="$D/prof$P" --virtual-time-budget=8000 --dump-dom "http://127.0.0.1:8085/page$P.html" >/dev/null 2>&1 || true
done
sleep 1
DB="$D/db" node --no-warnings --input-type=module -e "
import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync(process.env.DB);
let bad=0;
for (const site of ['bridge-a','bridge-b','bridge-c']) {
  const names=db.prepare('select name,count(*) n from ev where site=? group by name').all(site);
  const have=Object.fromEntries(names.map(x=>[x.name,x.n]));
  const missing=['pageview','calc_start','calc_result'].filter(n=>!have[n]);
  console.log(site, JSON.stringify(have), missing.length?'MISSING: '+missing:'ok');
  if (missing.length) bad=1;
}
process.exit(bad);"
echo 'bridge browser test: all three orders delivered'
