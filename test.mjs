// Tests: funnel, input ranges, auth, escaping, size limit, rate limit, secrets, retention, tracker exit logic. Run: npm test
import {spawn} from 'node:child_process';import fs from 'node:fs';import vm from 'node:vm';import {DatabaseSync} from 'node:sqlite';
const R=[];const check=(n,a,b)=>R.push([n,a,b]);const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const SEC={TOKEN:'7f3a9c1e5b2d8046af71c3e9',SECRET:'b81d4f6a02c97e35d1a8f64b'};
const boot=async(port,env,db)=>{const p=spawn('node',['--no-warnings','server.mjs'],{env:{...process.env,PORT:String(port),DB:db||'/tmp/cp-test-'+port+'-'+Date.now()+'.db',...env},stdio:['ignore','ignore','ignore']});await sleep(1200);return p};
const H={authorization:'Bearer '+SEC.TOKEN};

// ---- main server
const U='http://127.0.0.1:8199';
const p=await boot(8199,{...SEC,CPC:'0.5',TRUST_PROXY:'1',RATE_PER_MIN:'5000',FIELDS:'rate,amount,term',OFFERS:'card-a,card-b'});
const post=(b,ip,ua='t')=>fetch(U+'/e',{method:'POST',headers:{'x-forwarded-for':ip,'user-agent':ua},body:JSON.stringify({s:'t',w:1200,...b})});
for(let i=0;i<10;i++){const ip='1.1.1.'+i;await post({u:'/loan',n:'pageview',r:'https://google.com/'},ip);
 if(i<7)await post({u:'/loan',n:'calc_start'},ip);
 if(i<5)await post({u:'/loan',n:'calc_result',p:{balance:5200}},ip);
 else if(i<7)await post({u:'/loan',n:'field_exit',p:{field:'rate'}},ip);
 if(i<2)await post({u:'/loan',n:'cta_click',p:{offer:'card-a'}},ip)}
// out-of-order: result with no pageview; offer click before the result
await post({u:'/loan',n:'calc_result'},'2.2.2.2');
for(const n of['pageview','calc_start','cta_click','calc_result'])await post({u:'/loan',n:n},'3.3.3.3');
// same visitor, two visits: the first never starts, the second finishes. Must not merge into one funnel.
for(const n of['pageview','pageview','calc_start','calc_result'])await post({u:'/loan',n:n},'5.5.5.5');
await post({u:'/loan',n:'pageview'},'9.9.9.9','Googlebot/2.1');
await post({u:'/loan',n:'drop table'},'9.9.9.8');
await post({u:'/<script>alert(1)</script>',n:'pageview'},'9.9.9.7');
await post({u:'/rt',n:'calc_result',p:{balance:'5200',email:'a@b.com',note:'hello',debt:-50,junk:'12abc',field:'<img onerror=x>',offer:'evil-offer'}},'4.4.4.4');
// two overlapping visits: same visitor, same page, two tabs, events interleaved. Visit A finishes, visit B only starts.
const ov=(b,i)=>fetch(U+'/e',{method:'POST',headers:{'x-forwarded-for':'6.6.6.6','user-agent':'t'},body:JSON.stringify({s:'ov',w:1200,u:'/loan',i,...b})});
for(const [n,i] of [['pageview','aaaaaaaa'],['pageview','bbbbbbbb'],['calc_start','aaaaaaaa'],['calc_start','bbbbbbbb'],['calc_result','aaaaaaaa'],['cta_click','aaaaaaaa'],['cta_click','bbbbbbbb']])await ov({n},i);
// text values with no allowlist set for that key are dropped, not learned
await ov({n:'field_exit',p:{field:'rate',offer:'card-a',note:'x'}},'aaaaaaaa');
// a visit that sends the same result three times counts once in every figure (source, device, day)
const rp=(b)=>fetch(U+'/e',{method:'POST',headers:{'x-forwarded-for':'7.7.7.7','user-agent':'t'},body:JSON.stringify({s:'rep',w:500,u:'/loan',i:'cccccccc',r:'https://news.example/x',...b})});
for(const n of['pageview','calc_start','calc_result','calc_result','calc_result'])await rp({n});
await sleep(300);
const get=(path,h=H)=>fetch(U+path,{headers:h});
const s=await (await get('/api/stats?site=t')).json();
const pg=s.pages.find(x=>x.path=='/loan'),csv=await (await get('/export.csv?site=t')).text(),rt=s.buckets.find(b=>b.path=='/rt');
check('pageviews counted, bot and bad event dropped',s.tot.pv,14);
check('visits (every pageview is a visit)',s.f.pv,14);
check('/loan started (ordered, per visit)',pg.start,9);
check('/loan finished (ordered, per visit)',pg.calcs,7);
check('offer clicks raw (revenue base)',pg.clicks,3);
check('ordered funnel offer click (click before result excluded)',s.f.cta,2);
check('second visit of same visitor counted on its own',s.f.res-5-1,1);
const so=await (await get('/api/stats?site=ov')).json(),po=so.pages.find(x=>x.path=='/loan');
check('overlapping visits are two visits',po.n,2);
check('overlapping visits: both started, only one finished, only the finished one can click',[so.f.pv,so.f.res,so.f.cta],[2,1,1]);
check('visit id is stored only as a salted hash',/aaaaaaaa|bbbbbbbb/.test(await (await get('/export.csv?site=ov')).text()),false);
const sr=await (await get('/api/stats?site=rep')).json();
check('repeated result events count the visit once: source',sr.src.find(x=>x.ref=='news.example').calcs,1);
check('repeated result events count the visit once: device',sr.dev.find(x=>x.dev=='mobile').c,1);
check('repeated result events count the visit once: day and funnel',[sr.series.reduce((a,x)=>a+x.calcs,0),sr.f.res],[1,1]);
check('top quit field',s.fields[0].f,'rate');
check('balance stored as range',s.buckets.some(b=>b.props.includes('"balance":"5000+"')),true);
check('numeric string bucketed, text keys dropped, field and offer outside the allowlists are (other)',rt&&rt.props,'{"balance":"5000+","debt":"negative","field":"(other)","offer":"(other)"}');
check('email and free text never stored',/a@b\.com|hello|12abc|onerror/.test(csv),false);
check('script path not stored',/<script>/.test(csv),false);
check('no token is 401',(await fetch(U+'/api/stats?site=t')).status,401);
check('wrong token is 401',(await get('/api/stats?site=t',{authorization:'Bearer nope'})).status,401);
check('token in URL is not accepted',(await fetch(U+'/api/stats?site=t&token='+SEC.TOKEN)).status,401);
check('csv without token is 401',(await fetch(U+'/export.csv?site=t')).status,401);
const csp=(await fetch(U+'/')).headers.get('content-security-policy')||'';
check('CSP has no unsafe-inline for scripts',/script-src 'self'(;|$)/.test(csp)&&!/script-src[^;]*unsafe-inline/.test(csp),true);
check('dashboard page has no inline script',/<script(?![^>]*src)/.test(await (await fetch(U+'/')).text()),false);
check('dash.js is served',(await fetch(U+'/dash.js')).status,200);
// oversized body is cut off while reading and nothing is stored
let big;try{big=(await fetch(U+'/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'t',u:'/big',n:'pageview',p:{x:'a'.repeat(50000)}})})).status}catch{big=413}
check('oversized body rejected',big,413);
await sleep(200);
check('oversized body not stored',(await (await get('/export.csv?site=t')).text()).includes('/big'),false);
p.kill();

// ---- rate limit
const p2=await boot(8198,{...SEC,RATE_PER_MIN:'5'});
const codes=[];for(let i=0;i<9;i++)codes.push((await fetch('http://127.0.0.1:8198/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'t',u:'/',n:'pageview'})})).status);
check('rate limit returns 429 after the limit',codes.filter(c=>c==429).length,4);
check('rate limit allows the first requests',codes.slice(0,5).every(c=>c==204),true);
p2.kill();

// ---- weak secrets are refused
for(const [tk,sc] of [['a'.repeat(32),SEC.SECRET],[SEC.TOKEN,SEC.TOKEN],['changemechangeme12345',SEC.SECRET],['abababababababababab',SEC.SECRET],[SEC.TOKEN,'password-password-1234'],['0123456789012345',SEC.SECRET]]){
 const pw=spawn('node',['--no-warnings','server.mjs'],{env:{...process.env,PORT:'8195',DB:'/tmp/cp-test-w.db',TOKEN:tk,SECRET:sc},stdio:'ignore'});
 check('refuses weak or equal secrets: '+tk.slice(0,12)+'/'+sc.slice(0,8),await new Promise(r=>pw.on('exit',r)),1)}
// ---- delivery: valid event 204 and stored, filtered event 204, database failure 500
const ddb='/tmp/cp-test-del-'+Date.now()+'.db';const p5=await boot(8194,{...SEC},ddb);
const send5=(b)=>fetch('http://127.0.0.1:8194/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'d',u:'/a',...b})});
check('valid event is accepted',(await send5({n:'pageview'})).status,204);
await sleep(150);check('valid event is stored',(await (await fetch('http://127.0.0.1:8194/export.csv?site=d',{headers:H})).text()).includes('/a'),true);
check('unknown event name is dropped quietly',(await send5({n:'nope'})).status,204);
{const d=new DatabaseSync(ddb);d.exec('drop table ev');d.close()}
check('failed database write returns 500, not 204',(await send5({n:'pageview'})).status,500);
p5.kill();

// ---- secrets are required
const p3=spawn('node',['--no-warnings','server.mjs'],{env:{...process.env,PORT:'8197',DB:'/tmp/cp-test-x.db',TOKEN:'',SECRET:'dev'},stdio:'ignore'});
const code=await new Promise(r=>p3.on('exit',r));check('refuses to start without strong TOKEN and SECRET',code,1);

// ---- retention: old events are deleted at start
const rdb='/tmp/cp-test-ret-'+Date.now()+'.db';
{const d=new DatabaseSync(rdb);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text)');
 const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid) values(?,?,?,?,?,?,?)');ins.run(Date.now()-5*864e5,'old','/a','pageview','x','desktop','v1');ins.run(Date.now()-3600e3,'old','/b','pageview','x','desktop','v2');d.close()}
const p4=await boot(8196,{...SEC,RETENTION_DAYS:'2'},rdb);
const old=await (await fetch('http://127.0.0.1:8196/export.csv?site=old',{headers:H})).text();
check('events older than RETENTION_DAYS are deleted',[old.includes('/a'),old.includes('/b')],[false,true]);p4.kill();

// ---- tracker: a tab switch is not an exit
const sent=[];let hidden=null;const timers=[];const L={};
const ctx={navigator:{sendBeacon:(u,b)=>sent.push(JSON.parse(b).n)},location:{pathname:'/x',hostname:'h'},innerWidth:1000,
 document:{referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},addEventListener:(e,f)=>L[e]=f},
 addEventListener:(e,f)=>L['w'+e]=f,setTimeout:(f,ms)=>{timers.push([f,ms]);return timers.length},clearTimeout:i=>{if(i)timers[i-1]=null},window:{}};
ctx.window=ctx;vm.createContext(ctx);vm.runInContext(fs.readFileSync('tracker.js','utf8'),ctx);
const el={tagName:'INPUT',name:'rate',getAttribute:()=>null,closest:()=>true};
L.input({target:el});
ctx.document.visibilityState='hidden';L.visibilitychange();ctx.document.visibilityState='visible';L.visibilitychange();
timers.forEach(t=>t&&t[1]==30000&&t[0]());
check('tab switch and return sends no field_exit',sent.includes('field_exit'),false);
ctx.document.visibilityState='hidden';L.visibilitychange();timers.forEach(t=>t&&t[1]==30000&&t[0]());
check('staying hidden 30s sends one field_exit',sent.filter(n=>n=='field_exit').length,1);
L.wpagehide();check('no second field_exit after pagehide',sent.filter(n=>n=='field_exit').length,1);

// ---- tracker: a result sent by any path counts as completion, so leaving afterwards is not an exit
for(const way of ['calcpulse','umami-old-name','umami-new-name']){
 const sent2=[];const L2={};const ctx2={navigator:{sendBeacon:(u,b)=>sent2.push(JSON.parse(b))},location:{pathname:'/x',hostname:'h'},innerWidth:1000,
  document:{referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},addEventListener:(e,f)=>L2[e]=f},
  addEventListener:(e,f)=>L2['w'+e]=f,setTimeout:()=>1,clearTimeout:()=>{},window:{}};
 ctx2.window=ctx2;vm.createContext(ctx2);vm.runInContext(fs.readFileSync('tracker.js','utf8'),ctx2);
 L2.input({target:el});
 if(way=='calcpulse')ctx2.calcpulse('calc_result');else ctx2.umami.track(way=='umami-old-name'?'calculator-result':'calc_result');
 L2.wpagehide();
 check('finished calc ('+way+') is not a false exit',sent2.map(x=>x.n).includes('field_exit'),false);
 check('every event of one page load carries the same visit id',new Set(sent2.map(x=>x.i)).size,1)}

// ---- genkey: fresh secrets are generated, not invented
{const g=spawn('node',['--no-warnings','server.mjs','--genkey'],{env:{...process.env},stdio:['ignore','pipe','ignore']});
 let out='';g.stdout.on('data',c=>out+=c);const gcode=await new Promise(r=>g.on('exit',r));
 const tk=(out.match(/^TOKEN=([0-9a-f]{48})$/m)||[])[1],sk=(out.match(/^SECRET=([0-9a-f]{48})$/m)||[])[1];
 check('genkey prints two distinct 48-hex secrets and exits 0',[gcode,!!tk,!!sk,tk!==sk],[0,true,true,true]);
 const pg=await boot(8193,{TOKEN:tk,SECRET:sk});
 check('genkey secrets are accepted at startup',(await fetch('http://127.0.0.1:8193/api/stats?site=x',{headers:{authorization:'Bearer '+tk}})).status,200);pg.kill()}

// ---- ORIGINS allowlist: events from other browser origins are rejected
{const po=await boot(8192,{...SEC,ORIGINS:'good.example,www.good.example'});
 const postO=(origin)=>fetch('http://127.0.0.1:8192/e',{method:'POST',headers:{'user-agent':'t',...(origin?{origin}:{} )},body:JSON.stringify({s:'t',u:'/',n:'pageview'})});
 check('allowed origin is accepted',(await postO('https://good.example')).status,204);
 check('other origin is rejected',(await postO('https://evil.example')).status,403);
 check('missing origin is rejected when ORIGINS is set',(await postO(null)).status,403);
 po.kill()}

// ---- VID_RETENTION_DAYS: old visitor ids are erased, fresh ones kept
{const vdb='/tmp/cp-test-vid-'+Date.now()+'.db';
 {const d=new DatabaseSync(vdb);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,vis) values(?,?,?,?,?,?,?,?)');
  ins.run(Date.now()-5*864e5,'v','/old','pageview','x','desktop','oldvid','oldvis');
  ins.run(Date.now()-3600e3,'v','/new','pageview','x','desktop','newvid','newvis');d.close()}
 const pv=await boot(8191,{...SEC,RETENTION_DAYS:'90',VID_RETENTION_DAYS:'1'},vdb);
 await sleep(300);
 {const d=new DatabaseSync(vdb);const rows=d.prepare('select path,vid,vis from ev order by path').all();d.close();
  const o=rows.find(x=>x.path=='/old'),n=rows.find(x=>x.path=='/new');
  check('old visitor id erased to a per-row marker',/^erased-\d+$/.test(o.vid)&&o.vis=='',true);
  check('fresh visitor id kept',n.vid=='newvid'&&n.vis=='newvis',true)}
 const vst=await (await fetch('http://127.0.0.1:8191/api/stats?site=v',{headers:H})).json();
 check('erased events still count as pageviews',vst.tot.pv,2);pv.kill()}

// ---- umami bridge: both script-loading orders reach CalcPulse and Umami
// Order A: CalcPulse first, then the real Umami script replaces window.umami.
{const sentA=[],umA=[],LA={};const ctxA={navigator:{sendBeacon:(u,b)=>sentA.push(JSON.parse(b))},location:{pathname:'/x',hostname:'h'},innerWidth:1000,
  document:{referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},addEventListener:(e,f)=>LA[e]=f},
  addEventListener:(e,f)=>LA['w'+e]=f,setTimeout:()=>1,clearTimeout:()=>{},window:{}};
 ctxA.window=ctxA;vm.createContext(ctxA);vm.runInContext(fs.readFileSync('tracker.js','utf8'),ctxA);
 ctxA.umami={track:n=>umA.push(n)}; // real Umami loads later and replaces the stub
 LA.wload();LA.wload(); // load handler re-bridges; a second fire must not double-wrap
 ctxA.umami.track('calculator-result');
 check('bridge order A (calcpulse first): event reaches calcpulse',sentA.map(x=>x.n).filter(n=>n=='calc_result').length,1);
 check('bridge order A: event still reaches real umami',umA,['calculator-result'])}
// Order B: the real Umami script is already on the page when CalcPulse loads.
{const sentB=[],umB=[],LB={};const ctxB={navigator:{sendBeacon:(u,b)=>sentB.push(JSON.parse(b))},location:{pathname:'/x',hostname:'h'},innerWidth:1000,
  document:{referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},addEventListener:(e,f)=>LB[e]=f},
  addEventListener:(e,f)=>LB['w'+e]=f,setTimeout:()=>1,clearTimeout:()=>{},window:{}};
 ctxB.window=ctxB;ctxB.umami={track:n=>umB.push(n)}; // Umami was here first
 vm.createContext(ctxB);vm.runInContext(fs.readFileSync('tracker.js','utf8'),ctxB);
 LB.wload();
 ctxB.umami.track('calc_result');
 check('bridge order B (umami first): event reaches calcpulse',sentB.map(x=>x.n).filter(n=>n=='calc_result').length,1);
 check('bridge order B: event still reaches real umami',umB,['calc_result']);
 check('bridge order B: pageview sent exactly once',sentB.map(x=>x.n).filter(n=>n=='pageview').length,1)}

let bad=0;for(const [n,a,b] of R){const x=JSON.stringify(a)!==JSON.stringify(b);if(x){bad++;console.log('FAIL',n,'got',JSON.stringify(a),'want',JSON.stringify(b))}}
console.log(bad?'FAILED':'ALL PASSED ('+R.length+' checks)');process.exit(bad?1:0);
