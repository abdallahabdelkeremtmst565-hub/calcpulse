#!/bin/sh
# Deterministic real-browser test of the Umami bridge. Six pages load in
# headless Chrome against a live CalcPulse server, a pinned stand-in of the
# Umami v2 script (fixtures/umami.js, fetched from nowhere, so an Umami deploy
# cannot break this build) and a local stand-in Umami collector:
#   page A: CalcPulse first, Umami after
#   page B: Umami first, CalcPulse after
#   page C: CalcPulse, then a late foreign replacement of window.umami
#   page D: window.umami made non-configurable before CalcPulse loads, so the
#           defineProperty-refused fallback path is what bridges it
#   pages E, F: the same two load orders with the REAL Umami v2 release file
#           (fixtures/umami-v2-release.js, 9,490 bytes, fetched from cloud.umami.is/script.js
#           on 2026-12-01 and pinned by sha256 in fixtures/umami-v2-release.sha256; the build
#           fails if the file changes, so no network is needed and a refresh is deliberate)
# Every page must deliver pageview, calc_start and calc_result to CalcPulse.
# Pages B, C and D must deliver the tracked event to Umami exactly once. Page A
# now delivers to both (no stub while parsing, so the real Umami v2 installs itself and is wrapped),
# as asserted below.
# Pages A and E (CalcPulse first) must deliver to Umami exactly once; a change is noticed.
# Exits 1 with a report when any event is missing. Runs in CI
# (ubuntu-latest ships google-chrome, node, python3, openssl). Usage: sh bridge_test.sh
set -e
D=$(mktemp -d)
trap 'kill $SRV $STATIC $COLL $DLY 2>/dev/null; rm -rf "$D"' EXIT
cp tracker.js "$D/t.js"
cp fixtures/umami.js "$D/umami.js"
(cd fixtures && sha256sum -c umami-v2-release.sha256 >/dev/null) || { echo "pinned Umami release file changed"; exit 1; }
cp fixtures/umami-v2-release.js "$D/umami-real.js"
SCRIPT='<script>addEventListener("load",function(){setTimeout(function(){var el=document.querySelector("input");el.value="12000";el.dispatchEvent(new Event("input",{bubbles:true}));umami.track("calculator-result",{balance:12000})},400)})</script>'
# Waits (up to 3 s) until the REAL Umami is ready (it has identify(); our stub does not), reports ready-yes or ready-no to the
# collector, then does the same input and umami.track as SCRIPT. Network timing is controlled by the delay server below.
ready_script() { echo '<script>addEventListener("load",function(){setTimeout(function(){var n=0,go=function(){var ok=window.umami&&typeof window.umami.identify==="function";if(!ok&&n++<30)return setTimeout(go,100);navigator.sendBeacon("http://127.0.0.1:8092/api/send",JSON.stringify({type:"event",payload:{website:"'"$1"'",name:"ready-"+(ok?"yes":"no")}}));var el=document.querySelector("input");el.value="12000";el.dispatchEvent(new Event("input",{bubbles:true}));umami.track("calculator-result",{balance:12000})};go()},400)})</script>'; }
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
cat > "$D/pageE.html" <<HTML
<!doctype html><meta charset=utf-8><title>E: calcpulse first, real Umami release</title>
<script src="/t.js" data-site="bridge-e" data-host="http://127.0.0.1:8090"></script>
<script src="/umami-real.js" data-website-id="bridge-e" data-host-url="http://127.0.0.1:8092"></script>
$INPUT
$SCRIPT
HTML
cat > "$D/pageF.html" <<HTML
<!doctype html><meta charset=utf-8><title>F: real Umami release first</title>
<script src="/umami-real.js" data-website-id="bridge-f" data-host-url="http://127.0.0.1:8092"></script>
<script src="/t.js" data-site="bridge-f" data-host="http://127.0.0.1:8090"></script>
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
cat > "$D/pageG.html" <<HTML
<!doctype html><meta charset=utf-8><title>G: both deferred, CalcPulse first</title>
<script defer src="/t.js" data-site="bridge-g" data-host="http://127.0.0.1:8090"></script>
<script defer src="http://127.0.0.1:8086/umami-real.js?d=0" data-website-id="bridge-g" data-host-url="http://127.0.0.1:8092"></script>
$INPUT
$(ready_script bridge-g)
HTML
cat > "$D/pageH.html" <<HTML
<!doctype html><meta charset=utf-8><title>H: both deferred, Umami first</title>
<script defer src="http://127.0.0.1:8086/umami-real.js?d=0" data-website-id="bridge-h" data-host-url="http://127.0.0.1:8092"></script>
<script defer src="/t.js" data-site="bridge-h" data-host="http://127.0.0.1:8090"></script>
$INPUT
$(ready_script bridge-h)
HTML
cat > "$D/pageI.html" <<HTML
<!doctype html><meta charset=utf-8><title>I: CalcPulse deferred, Umami async (0 ms)</title>
<script defer src="/t.js" data-site="bridge-i" data-host="http://127.0.0.1:8090"></script>
<script async src="http://127.0.0.1:8086/umami-real.js?d=0" data-website-id="bridge-i" data-host-url="http://127.0.0.1:8092"></script>
$INPUT
$(ready_script bridge-i)
HTML
cat > "$D/pageJ.html" <<HTML
<!doctype html><meta charset=utf-8><title>J: Umami async (0 ms) first, CalcPulse deferred</title>
<script async src="http://127.0.0.1:8086/umami-real.js?d=0" data-website-id="bridge-j" data-host-url="http://127.0.0.1:8092"></script>
<script defer src="/t.js" data-site="bridge-j" data-host="http://127.0.0.1:8090"></script>
$INPUT
$(ready_script bridge-j)
HTML
cat > "$D/pageK.html" <<HTML
<!doctype html><meta charset=utf-8><title>K: CalcPulse deferred, Umami async delayed 800 ms</title>
<script defer src="/t.js" data-site="bridge-k" data-host="http://127.0.0.1:8090"></script>
<script async src="http://127.0.0.1:8086/umami-real.js?d=800" data-website-id="bridge-k" data-host-url="http://127.0.0.1:8092"></script>
$INPUT
$(ready_script bridge-k)
HTML
cat > "$D/pageL.html" <<HTML
<!doctype html><meta charset=utf-8><title>L: Umami async delayed 800 ms first, CalcPulse deferred</title>
<script async src="http://127.0.0.1:8086/umami-real.js?d=800" data-website-id="bridge-l" data-host-url="http://127.0.0.1:8092"></script>
<script defer src="/t.js" data-site="bridge-l" data-host="http://127.0.0.1:8090"></script>
$INPUT
$(ready_script bridge-l)
HTML
cat > "$D/pageM.html" <<HTML
<!doctype html><meta charset=utf-8><title>M: CalcPulse deferred, Umami injected after load (documented limit)</title>
<script defer src="/t.js" data-site="bridge-m" data-host="http://127.0.0.1:8090"></script>
<script>addEventListener("load",function(){var s=document.createElement("script");s.src="http://127.0.0.1:8086/umami-real.js?d=0";s.setAttribute("data-website-id","bridge-m");s.setAttribute("data-host-url","http://127.0.0.1:8092");document.head.appendChild(s)})</script>
$INPUT
$(ready_script bridge-m)
HTML
UF="$D/umami-real.js" node --no-warnings --experimental-sqlite --input-type=module -e "
import http from 'node:http';import fs from 'node:fs';
http.createServer((q,r)=>{const d=Number(new URL(q.url,'http://x').searchParams.get('d')||0);setTimeout(()=>{r.writeHead(200,{'content-type':'text/javascript'});r.end(fs.readFileSync(process.env.UF))},d)}).listen(8086,'127.0.0.1');" & DLY=$!
(cd "$D" && python3 -m http.server 8085 --bind 127.0.0.1 >/dev/null 2>&1) & STATIC=$!
DB="$D/db" PORT=8090 PATH_ALLOW='*' ALLOW_BOTS=1 TOKEN=$(openssl rand -hex 24) SECRET=$(openssl rand -hex 24) node --no-warnings --experimental-sqlite server.mjs >/dev/null 2>&1 & SRV=$!
ULOG="$D/umami.log" node --no-warnings --experimental-sqlite --input-type=module -e "
import http from 'node:http';import fs from 'node:fs';
http.createServer((q,r)=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>{
  if(q.url=='/api/send'){try{const p=JSON.parse(b).payload;fs.appendFileSync(process.env.ULOG,p.website+' '+p.name+'\n')}catch{}}
  r.writeHead(204,{'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'POST,OPTIONS'});r.end();});}).listen(8092,'127.0.0.1');" & COLL=$!
sleep 2
for P in A B C D E F G H I J K L M; do
  google-chrome --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --user-data-dir="$D/prof$P" --virtual-time-budget=8000 --dump-dom "http://127.0.0.1:8085/page$P.html" >/dev/null 2>&1 || true
done
sleep 1
DB="$D/db" ULOG="$D/umami.log" node --no-warnings --experimental-sqlite --input-type=module -e "
import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs';
const db=new DatabaseSync(process.env.DB);
let bad=0;
for (const site of ['bridge-a','bridge-b','bridge-c','bridge-d','bridge-e','bridge-f','bridge-g','bridge-h','bridge-i','bridge-j','bridge-k','bridge-l','bridge-m']) {
  const names=db.prepare('select name,count(*) n from ev where site=? group by name').all(site);
  const have=Object.fromEntries(names.map(x=>[x.name,x.n]));
  const missing=['pageview','calc_start','calc_result'].filter(n=>have[n]!==1);
  console.log(site,'-> calcpulse',JSON.stringify(have),missing.length?'NOT EXACTLY ONE of: '+missing:'ok (exactly one each)');
  if (missing.length) bad=1;
}
const WANT_E=1; // real release, CalcPulse first: both receive umami.track
const um=fs.existsSync(process.env.ULOG)?fs.readFileSync(process.env.ULOG,'utf8').trim().split('\n').filter(Boolean):[];
console.log('umami collector got:',JSON.stringify(um));
for (const [site,want] of [['bridge-a',1],['bridge-b',1],['bridge-c',1],['bridge-d',1],['bridge-e',WANT_E],['bridge-f',1],['bridge-g',1],['bridge-h',1],['bridge-i',1],['bridge-j',1],['bridge-k',1],['bridge-l',1],['bridge-m',0]]) {
  const n=um.filter(l=>l==site+' calculator-result').length;
  console.log(site,'-> umami',n==want?'ok ('+n+' delivery, as documented)':'WRONG: '+n+' deliveries, want '+want);
  if (n!=want) bad=1;
}
for (const [site,want] of [['bridge-g','yes'],['bridge-h','yes'],['bridge-i','yes'],['bridge-j','yes'],['bridge-k','yes'],['bridge-l','yes'],['bridge-m','no']]) {
  const got=um.filter(l=>l.startsWith(site+' ready-')).map(l=>l.slice(site.length+7));
  const ok=got.length==1&&got[0]==want;
  console.log(site,'-> umami ready',ok?'ok ('+want+')':'WRONG: '+JSON.stringify(got)+', want one '+want);
  if (!ok) bad=1;
}
process.exit(bad);"
echo 'bridge browser test: exact delivery counts hold on all thirteen pages'
