#!/bin/sh
# Deterministic real-browser test of the Umami bridge. Four pages load in
# headless Chrome against a live CalcPulse server, a pinned stand-in of the
# Umami v2 script (fixtures/umami.js, fetched from nowhere, so an Umami deploy
# cannot break this build) and a local stand-in Umami collector:
#   page A: CalcPulse first, Umami after
#   page B: Umami first, CalcPulse after
#   page C: CalcPulse, then a late foreign replacement of window.umami
#   page D: window.umami made non-configurable before CalcPulse loads, so the
#           defineProperty-refused fallback path is what bridges it
# Every page must deliver pageview, calc_start and calc_result to CalcPulse.
# Pages B, C and D must also deliver the tracked event to Umami; on page A the
# bridge itself answers umami.track, faithful to Umami v2 keeping an existing
# window.umami. Exits 1 with a report when any event is missing. Runs in CI
# (ubuntu-latest ships google-chrome, node, python3, openssl). Usage: sh bridge_test.sh
set -e
D=$(mktemp -d)
trap 'kill $SRV $STATIC $COLL 2>/dev/null; rm -rf "$D"' EXIT
cp tracker.js "$D/t.js"
cp fixtures/umami.js "$D/umami.js"
SCRIPT='<script>addEventListener("load",function(){setTimeout(function(){var el=document.querySelector("input");el.value="12000";el.dispatchEvent(new Event("input",{bubbles:true}));umami.track("calculator-result",{balance:12000})},400)})</script>'
INPUT='<main><input aria-label="loan amount" value="10000"></main>'
# A foreign script's own delivery to the stand-in Umami collector (pages C and D).
foreign_track() { printf 'track:function(n,p){navigator.sendBeacon("http://127.0.0.1:8092/api/send",JSON.stringify({payload:{website:"%s",name:n,data:p}}))}' "$1"; }
cat > "$D/pageA.html" <<HTML
<!doctype html><meta charset=utf-8><title>A: calcpulse first</title>
<script src="/t.js" data-site="bridge-a" data-host="http://127.0.0.1:8090"></script>
<script src="/umami.js" data-website-id="bridge-a" data-host="http://127.0.0.1:8092"></script>
$INPUT
$SCRIPT
HTML
cat > "$D/pageB.html" <<HTML
<!doctype html><meta charset=utf-8><title>B: umami first</title>
<script src="/umami.js" data-website-id="bridge-b" data-host="http://127.0.0.1:8092"></script>
<script src="/t.js" data-site="bridge-b" data-host="http://127.0.0.1:8090"></script>
$INPUT
$SCRIPT
HTML
cat > "$D/pageC.html" <<HTML
<!doctype html><meta charset=utf-8><title>C: late foreign replacement</title>
<script src="/t.js" data-site="bridge-c" data-host="http://127.0.0.1:8090"></script>
$INPUT
<script>addEventListener("load",function(){setTimeout(function(){
  window.umami={$(foreign_track bridge-c)}; // a late script replaces window.umami outright
  var el=document.querySelector("input");el.value="12000";el.dispatchEvent(new Event("input",{bubbles:true}));
  umami.track("calculator-result",{balance:12000})},400)})</script>
HTML
cat > "$D/pageD.html" <<HTML
<!doctype html><meta charset=utf-8><title>D: defineProperty refused</title>
<script>Object.defineProperty(window,"umami",{configurable:false,writable:false,value:{$(foreign_track bridge-d)}})</script>
<script src="/t.js" data-site="bridge-d" data-host="http://127.0.0.1:8090"></script>
$INPUT
$SCRIPT
HTML
(cd "$D" && python3 -m http.server 8085 --bind 127.0.0.1 >/dev/null 2>&1) & STATIC=$!
DB="$D/db" PORT=8090 ALLOW_BOTS=1 TOKEN=$(openssl rand -hex 24) SECRET=$(openssl rand -hex 24) node --no-warnings server.mjs >/dev/null 2>&1 & SRV=$!
ULOG="$D/umami.log" node --no-warnings --input-type=module -e "
import http from 'node:http';import fs from 'node:fs';
http.createServer((q,r)=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>{
  if(q.url=='/api/send'){try{const p=JSON.parse(b).payload;fs.appendFileSync(process.env.ULOG,p.website+' '+p.name+'\n')}catch{}}
  r.writeHead(204,{'access-control-allow-origin':'*'});r.end();});}).listen(8092,'127.0.0.1');" & COLL=$!
sleep 2
for P in A B C D; do
  google-chrome --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --user-data-dir="$D/prof$P" --virtual-time-budget=8000 --dump-dom "http://127.0.0.1:8085/page$P.html" >/dev/null 2>&1 || true
done
sleep 1
DB="$D/db" ULOG="$D/umami.log" node --no-warnings --input-type=module -e "
import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs';
const db=new DatabaseSync(process.env.DB);
let bad=0;
for (const site of ['bridge-a','bridge-b','bridge-c','bridge-d']) {
  const names=db.prepare('select name,count(*) n from ev where site=? group by name').all(site);
  const have=Object.fromEntries(names.map(x=>[x.name,x.n]));
  const missing=['pageview','calc_start','calc_result'].filter(n=>!have[n]);
  console.log(site,'-> calcpulse',JSON.stringify(have),missing.length?'MISSING: '+missing:'ok');
  if (missing.length) bad=1;
}
const um=fs.existsSync(process.env.ULOG)?fs.readFileSync(process.env.ULOG,'utf8').trim().split('\n').filter(Boolean):[];
console.log('umami collector got:',JSON.stringify(um));
for (const site of ['bridge-b','bridge-c','bridge-d']) {
  const n=um.filter(l=>l==site+' calculator-result').length;
  console.log(site,'-> umami',n==1?'ok':'MISSING ('+n+' deliveries)');
  if (n!=1) bad=1;
}
process.exit(bad);"
echo 'bridge browser test: all four orders delivered to calcpulse; B, C, D also to umami'
