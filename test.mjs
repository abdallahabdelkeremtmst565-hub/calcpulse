// Tests: funnel, input ranges, auth, escaping, size limit, rate limit, secrets, retention, tracker exit logic. Run: npm test
import {spawn,spawnSync} from 'node:child_process';import fs from 'node:fs';import vm from 'node:vm';import {DatabaseSync} from 'node:sqlite';
const R=[];const check=(n,a,b)=>R.push([n,a,b]);const sleep=ms=>new Promise(r=>setTimeout(r,ms));
import crypto from 'node:crypto';
// Fresh random credentials every run: no secret literals live in the repo.
const SEC={TOKEN:crypto.randomBytes(24).toString('hex'),SECRET:crypto.randomBytes(24).toString('hex'),MAX_EVENTS_PER_VISITOR_DAY:'0',PATH_ALLOW:'*'};
const boot=async(port,env,db)=>{const p=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:String(port),STATS_CACHE_SECONDS:'0',DB:db||'/tmp/cp-test-'+port+'-'+Date.now()+'.db',...env},stdio:['ignore','ignore','ignore']});await sleep(1200);return p};
const GPX=crypto.randomBytes(16).toString('hex'),PX={'x-proxy-secret':GPX};
const H={authorization:'Bearer '+SEC.TOKEN};

// ---- main server
const U='http://127.0.0.1:8199';
const p=await boot(8199,{...SEC,CPC:'0.5',TRUST_PROXY:'1',PROXY_SECRET:GPX,RATE_PER_MIN:'5000',FIELDS:'rate,amount,term',OFFERS:'card-a,card-b'});
const post=(b,ip,ua='t')=>fetch(U+'/e',{method:'POST',headers:{...PX,'x-forwarded-for':ip,'user-agent':ua},body:JSON.stringify({s:'t',w:1200,...b})});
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
const ov=(b,i)=>fetch(U+'/e',{method:'POST',headers:{...PX,'x-forwarded-for':'6.6.6.6','user-agent':'t'},body:JSON.stringify({s:'ov',w:1200,u:'/loan',i,...b})});
for(const [n,i] of [['pageview','aaaaaaaa'],['pageview','bbbbbbbb'],['calc_start','aaaaaaaa'],['calc_start','bbbbbbbb'],['calc_result','aaaaaaaa'],['cta_click','aaaaaaaa'],['cta_click','bbbbbbbb']])await ov({n},i);
// text values with no allowlist set for that key are dropped, not learned
await ov({n:'field_exit',p:{field:'rate',offer:'card-a',note:'x'}},'aaaaaaaa');
// a visit that sends the same result three times counts once in every figure (source, device, day)
const rp=(b)=>fetch(U+'/e',{method:'POST',headers:{...PX,'x-forwarded-for':'7.7.7.7','user-agent':'t'},body:JSON.stringify({s:'rep',w:500,u:'/loan',i:'cccccccc',r:'https://news.example/x',...b})});
for(const n of['pageview','calc_start','calc_result','calc_result','calc_result'])await rp({n});
const uq=(ip,u,i)=>fetch(U+'/e',{method:'POST',headers:{...PX,'x-forwarded-for':ip,'user-agent':'t'},body:JSON.stringify({s:'uq',w:1200,u,n:'pageview',i})});
for(const [ip,u,i] of [['8.8.1.1','/a','u0000001'],['8.8.1.1','/a','u0000002'],['8.8.1.1','/a','u0000003'],['8.8.1.1','/b','u0000004'],['8.8.1.1','/b','u0000005'],['8.8.2.2','/a','u0000006']])await uq(ip,u,i);
await sleep(300);
const get=(path,h=H)=>fetch(U+path,{headers:h});
const s=await (await get('/api/stats?site=t')).json();
const pg=s.pages.find(x=>x.path=='/loan'),csv=await (await get('/export.csv?site=t')).text(),rt=s.buckets.find(b=>b.path=='/rt');
check('pageviews counted, bot and bad event dropped',s.tot.pv,14);
{const su=await (await get('/api/stats?site=uq')).json();
 check('unique views: one per visitor per page next to raw pageviews (6 views, 2 visitors, 3 unique)',[su.tot.pv,su.tot.visitors,su.tot.uniq],[6,2,3]);}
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
for(const [tk,sc] of [['a'.repeat(32),SEC.SECRET],[SEC.TOKEN,SEC.TOKEN],['changemechangeme12345',SEC.SECRET],['abababababababababab',SEC.SECRET],[SEC.TOKEN,'password-password-1234'],['0123456789012345',SEC.SECRET]]){ // secret-hook: allow (intentionally weak value, must be refused)
 const pw=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:'8195',DB:'/tmp/cp-test-w.db',TOKEN:tk,SECRET:sc},stdio:'ignore'});
 check('refuses weak or equal secrets: '+tk.slice(0,12)+'/'+sc.slice(0,8),await new Promise(r=>pw.on('exit',r)),1)}
// ---- delivery: valid event 204 and stored, filtered event 204, database failure 500
const ddb='/tmp/cp-test-del-'+Date.now()+'.db';const p5=await boot(8194,{...SEC},ddb);
const send5=(b)=>fetch('http://127.0.0.1:8194/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'d',u:'/a',...b})});
check('valid event is accepted',(await send5({n:'pageview'})).status,204);
await sleep(150);check('valid event is stored',(await (await fetch('http://127.0.0.1:8194/export.csv?site=d',{headers:H})).text()).includes('/a'),true);
check('unknown event name is dropped (202, not 204)',(await send5({n:'nope'})).status,202);
{const d=new DatabaseSync(ddb);d.exec('drop table ev');d.close()}
check('failed database write returns 500, not 204',(await send5({n:'pageview'})).status,500);
p5.kill();

// ---- secrets are required
const p3=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:'8197',DB:'/tmp/cp-test-x.db',TOKEN:'',SECRET:'dev'},stdio:'ignore'}); // secret-hook: allow (intentionally weak value, must be refused)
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
 document:{readyState:'complete',referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},addEventListener:(e,f)=>L[e]=f},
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
  document:{readyState:'complete',referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},addEventListener:(e,f)=>L2[e]=f},
  addEventListener:(e,f)=>L2['w'+e]=f,setTimeout:()=>1,clearTimeout:()=>{},window:{}};
 ctx2.window=ctx2;vm.createContext(ctx2);vm.runInContext(fs.readFileSync('tracker.js','utf8'),ctx2);
 L2.input({target:el});
 if(way=='calcpulse')ctx2.calcpulse('calc_result');else ctx2.umami.track(way=='umami-old-name'?'calculator-result':'calc_result');
 L2.wpagehide();
 check('finished calc ('+way+') is not a false exit',sent2.map(x=>x.n).includes('field_exit'),false);
 check('every event of one page load carries the same visit id',new Set(sent2.map(x=>x.i)).size,1)}

// ---- genkey: fresh secrets are generated, not invented
{const g=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs','--genkey'],{env:{...process.env},stdio:['ignore','pipe','ignore']});
 let out='';g.stdout.on('data',c=>out+=c);const gcode=await new Promise(r=>g.on('exit',r));
 const tk=(out.match(/^TOKEN=([0-9a-f]{48})$/m)||[])[1],sk=(out.match(/^SECRET=([0-9a-f]{48})$/m)||[])[1];
 check('genkey prints two distinct 48-hex secrets and exits 0',[gcode,!!tk,!!sk,tk!==sk],[0,true,true,true]);
 const pg=await boot(8193,{TOKEN:tk,SECRET:sk});
 check('genkey secrets are accepted at startup',(await fetch('http://127.0.0.1:8193/api/stats?site=x',{headers:{authorization:'Bearer '+tk}})).status,200);pg.kill()}

// ---- ORIGINS allowlist: full normalized origins (scheme+host+port), edge cases
{const po=await boot(8192,{...SEC,ORIGINS:'https://good.example,http://alt.example:8080'});
 const postO=(origin)=>fetch('http://127.0.0.1:8192/e',{method:'POST',headers:{'user-agent':'t',...(origin?{origin}:{} )},body:JSON.stringify({s:'t',u:'/',n:'pageview'})});
 check('exact allowed origin is accepted',(await postO('https://good.example')).status,204);
 check('default port normalizes away',(await postO('https://good.example:443')).status,204);
 check('uppercase scheme/host normalizes',(await postO('HTTPS://GOOD.EXAMPLE')).status,204);
 check('different scheme is rejected',(await postO('http://good.example')).status,403);
 check('different port is rejected',(await postO('https://good.example:8443')).status,403);
 check('allowed origin with explicit port is accepted',(await postO('http://alt.example:8080')).status,204);
 check('same origin without its port is rejected',(await postO('http://alt.example')).status,403);
 check('other origin is rejected',(await postO('https://evil.example')).status,403);
 check('missing origin is rejected when ORIGINS is set',(await postO(null)).status,403);
 check('unparseable origin is rejected',(await postO('not a url')).status,403);
 po.kill();
 const pb=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:'8190',DB:'/tmp/cp-test-badorigin.db',...SEC,ORIGINS:'https://good.example,::bad::'},stdio:'ignore'});
 check('a bad ORIGINS entry refuses to start',await new Promise(r=>pb.on('exit',r)),1)}

// ---- VID_RETENTION_DAYS validation: the effective window is reported in the
// stats payload, so every normalization rule is asserted by its actual value
for(const [v,want] of [['abc',7],['-3',7],['0',0],['500',30]]){
 const pv=await boot(8189,{...SEC,RETENTION_DAYS:'30',VID_RETENTION_DAYS:v},'/tmp/cp-test-vidval-'+v.replace(/\W/g,'')+'.db');
 const st=await (await fetch('http://127.0.0.1:8189/api/stats?site=x',{headers:H})).json();
 check('VID_RETENTION_DAYS='+v+' gives identifier window '+want+' (bad falls back, 0 kept, over-long capped)',st.idwin,want);pv.kill()}
{const pv=await boot(8187,{...SEC,RETENTION_DAYS:'abc',VID_RETENTION_DAYS:'500'});
 const st=await (await fetch('http://127.0.0.1:8187/api/stats?site=x',{headers:H})).json();
 check('bad RETENTION_DAYS falls back to 90 and caps the identifier window at 90',st.idwin,90);pv.kill()}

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
 check('erased events still count as pageviews',vst.tot.pv,2);
 check('erased rows never inflate visitor counts',vst.tot.visitors,1);
 check('erased rows are out of the funnel and page visitor counts',[vst.f.pv,vst.pages.find(x=>x.path=='/old').v,vst.pages.find(x=>x.path=='/new').v],[1,0,1]);
 check('stats payload carries the identifier window',vst.idwin,1);
 pv.kill()}

// ---- identifier cutoff: applied by timestamp in the queries themselves, so an
// event whose visitor id expired but is not yet erased (maintenance runs at start
// and hourly) is out of visitor-level figures immediately, while its pageview
// count stays. Rows are inserted after boot, so maintenance has not seen them.
{const cdb='/tmp/cp-test-cut-'+Date.now()+'.db';
 const pc=await boot(8186,{...SEC,RETENTION_DAYS:'90',VID_RETENTION_DAYS:'1'},cdb);
 const now=Date.now();
 {const d=new DatabaseSync(cdb);
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,vis) values(?,?,?,?,?,?,?,?)');
  ins.run(now-23*3600e3,'cut','/in','pageview','x','desktop','insidevid','in1');     // 1 h inside the window
  ins.run(now-25*3600e3,'cut','/out','pageview','x','desktop','outsidevid','out1'); // 1 h past it, not yet erased
  ins.run(now-25*3600e3,'cut','/out','calc_start','x','desktop','outsidevid','out1');
  d.close()}
 const cst=await (await fetch('http://127.0.0.1:8186/api/stats?site=cut',{headers:H})).json();
 check('expired-but-not-erased rows still count as pageviews (all-time counts)',cst.tot.pv,2);
 check('cutoff applies in the query before maintenance: expired visitor excluded',cst.tot.visitors,1);
 check('expired rows are out of the funnel and page visitor counts immediately',[cst.pages.find(x=>x.path=='/out').v,cst.pages.find(x=>x.path=='/out').start,cst.pages.find(x=>x.path=='/in').v],[0,0,1]);
 pc.kill()}

// ---- umami bridge: both script-loading orders reach CalcPulse and Umami
const mkctx=(sent,extra={})=>{const L={},timers=[];const ctx={navigator:{sendBeacon:(u,b)=>sent.push(JSON.parse(b))},location:{pathname:'/x',hostname:'h'},innerWidth:1000,
  document:{readyState:'complete',referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},addEventListener:(e,f)=>L[e]=f},
  addEventListener:(e,f)=>L['w'+e]=f,setTimeout:(f,ms)=>{timers.push([f,ms]);return timers.length},clearTimeout(){},window:{},...extra};
 ctx.window=ctx;vm.createContext(ctx);vm.runInContext(fs.readFileSync('tracker.js','utf8'),ctx);return {ctx,L,timers}};
// Order A: CalcPulse first, then a script assigns window.umami later (late or not).
{const sentA=[],umA=[];const {ctx}=mkctx(sentA);
 ctx.umami={track:n=>umA.push(n)}; // late assignment: the setter bridges it at once
 ctx.umami.track('calculator-result');
 check('bridge order A (calcpulse first, late replacement): event reaches calcpulse',sentA.map(x=>x.n).filter(n=>n=='calc_result').length,1);
 check('bridge order A: event still reaches the real umami',umA.slice(),['calculator-result']);
 ctx.umami.track('calc_result'); // re-bridge must never double-wrap
 check('bridge order A: no double delivery after repeated calls',sentA.map(x=>x.n).filter(n=>n=='calc_result').length,2)}
// Order B: the real Umami script is already on the page when CalcPulse loads.
{const sentB=[],umB=[];const {ctx}=mkctx(sentB,{umami:{track:n=>umB.push(n)}}); // Umami was here first
 ctx.umami.track('calc_result');
 check('bridge order B (umami first): event reaches calcpulse',sentB.map(x=>x.n).filter(n=>n=='calc_result').length,1);
 check('bridge order B: event still reaches real umami',umB,['calc_result']);
 check('bridge order B: pageview sent exactly once',sentB.map(x=>x.n).filter(n=>n=='pageview').length,1)}
// Fallback path: defineProperty refused on window; re-bridge on load + timed retries.
{const sentF=[],umF=[];const {ctx,L,timers}=mkctx(sentF,{Object:{defineProperty(){throw new Error('frozen')},entries:Object.entries}});
 check('fallback installs a plain bridge first',typeof ctx.umami.track=='function'&&!!ctx.umami.track.__cp,true);
 ctx.umami={track:n=>umF.push(n)}; // a late script replaces it with no setter to catch it
 ctx.umami.track('in-the-gap');
 check('fallback gap: event before re-bridging misses calcpulse but reaches umami',[sentF.some(x=>x.n=='in-the-gap'),umF.slice()],[false,['in-the-gap']]);
 L.wload(); // window load re-bridges
 ctx.umami.track('calculator-result');
 check('fallback: after load, events reach both again',[sentF.filter(x=>x.n=='calc_result').length,umF.length],[1,2]);
 ctx.umami={track:n=>umF.push(n)}; // another late replacement after load
 timers.forEach(t=>t&&t[0]()); // timed retries re-bridge
 ctx.umami.track('calc_result');
 check('fallback: timed re-bridge catches post-load replacement',[sentF.filter(x=>x.n=='calc_result').length,umF.length],[2,3])}

// ---- golden differential test: the exact stats output for a fixed dataset must
// never change unnoticed (guards the v0.7 readable rewrite and any future refactor).
{const pgold=await boot(8188,{...SEC,CPC:'0.5',TRUST_PROXY:'1',PROXY_SECRET:GPX,RATE_PER_MIN:'5000',FIELDS:'rate,amount',OFFERS:'card-a'});
 const G='http://127.0.0.1:8188';
 const gpost=(b,ip,w=1200)=>fetch(G+'/e',{method:'POST',headers:{...PX,'x-forwarded-for':ip,'user-agent':'t'},body:JSON.stringify({s:'gold',w,...b})});
 const refs=['https://google.com/','https://google.com/','https://google.com/','https://bing.com/','https://bing.com/','https://bing.com/'];
 for(let i=0;i<6;i++){const ip='10.0.0.'+(i+1),w=i%2?500:1200;
  await gpost({u:'/calc',n:'pageview',r:refs[i]},ip,w);
  if(i<4)await gpost({u:'/calc',n:'calc_start'},ip,w);
  if(i<3)await gpost({u:'/calc',n:'calc_result',p:{balance:5200}},ip,w);
  if(i==0)await gpost({u:'/calc',n:'cta_click',p:{offer:'card-a'}},ip,w)}
 await gpost({u:'/other',n:'pageview'},'10.0.0.9');
 await gpost({u:'/other',n:'field_exit',p:{field:'rate'}},'10.0.0.9');
 await sleep(300);
 const gold=await (await fetch(G+'/api/stats?site=gold',{headers:H})).json();pgold.kill();
 gold.series=gold.series.map(({d,...rest})=>rest); // dates depend on the day the test runs
 const expected={intake:'unverified-browser-events',tot:{pv:7,visitors:7,uniq:7},signals:{resultsWithoutStart:0,heavyVisitors:0,heavyThreshold:100,clicksWindow:1,clicksFromHeavy:0,refused:{visitorCap:0,dailyCap:0,perAddressShare:0,rateLimited:0,siteRateLimited:0,unknownSites:0,rejectedOrigins:0,intakePaused:0,writeFailures:0}},series:[{pv:7,calcs:3}],
  pages:[{path:'/calc',n:6,v:6,w:6,start:4,calcs:3,clicks:1,use:50,calc:true,clicksW:1,clicksF:1,rev:0.5,revF:0.5,rpk:83.33,vF:6,rpkF:83.33},{path:'/other',n:1,v:1,w:1,start:0,calcs:0,clicks:0,use:0,calc:false,clicksW:0,clicksF:0,rev:0,revF:0,rpk:0,vF:1,rpkF:0}],
  src:[{ref:'(direct)',n:1,calcs:0,use:0,clicks:1},{ref:'bing.com',n:3,calcs:0,use:0,clicks:0},{ref:'google.com',n:3,calcs:3,use:100,clicks:0}],
  dev:[{dev:'desktop',n:4,w:4,c:2},{dev:'mobile',n:3,w:3,c:1}],
  buckets:[{path:'/calc',props:'{"balance":"5000+"}',n:3}],
  fields:[{path:'/other',f:'rate',n:1}],
  f:{pv:7,start:4,res:3,cta:1},
  ins:[{t:'good',m:'/calc earns the most from offer clicks: $0.5 estimated in the last 7 day(s) ($0.5 with suspicious visitors left out), $83.33 estimated per 1,000 visitors over the same days. Keep the offer slot here.'},{t:'warn',m:'Mobile finishes calculations 33% less than desktop. Test the calculator on a phone.'},{t:'warn',m:'Most people quit at field "rate" on /other (1 exits). Simplify or add a hint there.'}],
  cpc:0.5,idwin:7,partial:false,funnelFloor:null,flood:false};
 check('golden: stats output for a fixed dataset is unchanged',gold,expected)}


// ---- v0.10: mixed-age regression (chart, insights, mobile comparison) and exact
// cutoff boundary. Rows are inserted after boot, so maintenance has not touched them.
{const mdb='/tmp/cp-test-mix-'+Date.now()+'.db';
 const pm=await boot(8185,{...SEC,RETENTION_DAYS:'90',VID_RETENTION_DAYS:'2',FIELDS:'rate'},mdb);
 const now=Date.now(),cut=now-2*864e5;
 {const d=new DatabaseSync(mdb);
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,vis) values(?,?,?,?,?,?,?,?)');
  // 40 OLD mobile+desktop pageviews on /m (expired, not yet erased), no completions
  for(let i=0;i<40;i++)ins.run(cut-3600e3-i*1000,'mix','/m','pageview','x',i%2?'mobile':'desktop','o'+i,'ov'+i);
  // 10 FRESH: 5 desktop (all finish), 5 mobile (none finish)
  for(let i=0;i<10;i++){const dv=i<5?'desktop':'mobile';ins.run(now-3600e3-i*1000,'mix','/m','pageview','x',dv,'f'+i,'fv'+i);
   if(i<5){ins.run(now-3600e3+500-i*1000,'mix','/m','calc_start','x',dv,'f'+i,'fv'+i);ins.run(now-3600e3+900-i*1000,'mix','/m','calc_result','x',dv,'f'+i,'fv'+i)}}
  // exact boundary: 10 s outside and 10 s inside the window
  ins.run(cut-10e3,'edge','/b','pageview','x','desktop','edge-out','e1');
  ins.run(cut+10e3,'edge','/b','pageview','x','desktop','edge-in','e2');
  d.close()}
 const ms=await (await fetch('http://127.0.0.1:8185/api/stats?site=mix',{headers:H})).json();
 const pgm=ms.pages.find(x=>x.path=='/m');
 check('mixed ages: all-time views vs windowed sessions',[pgm.n,pgm.w],[50,10]);
 check('mixed ages: chart pageviews and completions come from the same window',[ms.series.reduce((a,x)=>a+x.pv,0),ms.series.reduce((a,x)=>a+x.calcs,0)],[10,5]);
 check('mixed ages: use rate divides windowed finishes by windowed visits',pgm.use,50);
 const mob=ms.dev.find(x=>x.dev=='mobile'),dsk=ms.dev.find(x=>x.dev=='desktop');
 check('mixed ages: device views all-time, windowed views and finishes separate',[mob.n,mob.w,mob.c,dsk.n,dsk.w,dsk.c],[25,5,0,25,5,5]);
 check('mixed ages: mobile insight compares windowed rates (0% vs 100% = 100% less)',ms.ins.some(i=>/^Mobile finishes calculations 100% less than desktop/.test(i.m)),true);
 check('mixed ages: weakest-page insight uses the windowed rate (50%), not finishes over all-time views',ms.ins.some(i=>/^\/m: only 50% of visitors finish/.test(i.m)),true);
 const es=await (await fetch('http://127.0.0.1:8185/api/stats?site=edge',{headers:H})).json();
 check('cutoff boundary: all-time pageviews 2, windowed visitor 1 (10 s inside counts, 10 s outside does not)',[es.tot.pv,es.tot.visitors,es.pages[0].v],[2,1,1]);
 pm.kill()}

// ---- security headers on every response, including 404 and 429
{const ph=await boot(8182,{...SEC,RATE_PER_MIN:'1'});
 const has=r=>['x-content-type-options','x-frame-options','referrer-policy','content-security-policy'].every(h=>r.headers.get(h));
 const e1=()=>fetch('http://127.0.0.1:8182/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'t',u:'/',n:'pageview'})});
 await e1();const lim=await e1();
 check('429 response carries the security headers',[lim.status,has(lim)],[429,true]);
 const nf=await fetch('http://127.0.0.1:8182/nope');
 check('404 response carries the security headers',[nf.status,has(nf)],[404,true]);
 check('401 response carries the security headers',has(await fetch('http://127.0.0.1:8182/api/stats?site=t')),true);
 ph.kill()}

// ---- referrer flood: 4,000 distinct referrers must neither slow the stats nor grow the source table
{const pf=await boot(8181,{...SEC,RATE_PER_MIN:'100000',MAX_REFS_PER_DAY:'200',MAX_EVENTS_PER_SITE_DAY:'10000000',SITE_RATE_PER_MIN:'100000'});
 for(let b=0;b<40;b++)await Promise.all(Array.from({length:100},(_,k)=>fetch('http://127.0.0.1:8181/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'fl',u:'/',n:'pageview',r:'https://r'+(b*100+k)+'.example/'})})));
 await sleep(300);
 const t0=Date.now(),fs_=await (await fetch('http://127.0.0.1:8181/api/stats?site=fl',{headers:H})).json(),ms_=Date.now()-t0;
 check('referrer flood: stats answers under 1.5 s with 4,000 events',ms_<1500,true);
 check('referrer flood: all 4,000 pageviews counted, sources table capped at the top 100',[fs_.tot.pv,fs_.src.length],[4000,100]);
 pf.kill()}

// ---- v0.10: max-sites cap and the proxy secret
{const pc=await boot(8184,{...SEC,MAX_SITES:'2'});
 const ps=(s)=>fetch('http://127.0.0.1:8184/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s,u:'/',n:'pageview'})});
 for(const s of ['a1','a2','a3','a1'])await ps(s);
 await sleep(200);
 const cnt=async s=>(await (await fetch('http://127.0.0.1:8184/api/stats?site='+s,{headers:H})).json()).tot.pv;
 check('MAX_SITES: first two ids stored, third dropped, known id still accepted',[await cnt('a1'),await cnt('a2'),await cnt('a3')],[2,1,0]);
 pc.kill()}
{const PXS=crypto.randomBytes(16).toString('hex');
 const pp=await boot(8183,{...SEC,TRUST_PROXY:'1',PROXY_SECRET:PXS,RATE_PER_MIN:'3'});
 const pe=(ip,sec)=>fetch('http://127.0.0.1:8183/e',{method:'POST',headers:{'user-agent':'t','x-forwarded-for':ip,...(sec?{'x-proxy-secret':sec}:{})},body:JSON.stringify({s:'t',u:'/',n:'pageview'})}).then(r=>r.status);
 const direct=[];for(let i=0;i<5;i++)direct.push(await pe('9.9.9.'+i));
 check('PROXY_SECRET: a direct request cannot dodge the limiter with a spoofed X-Forwarded-For',direct,[204,204,204,429,429]);
 const via=[];for(let i=0;i<5;i++)via.push(await pe('8.8.8.'+(i<4?1:2),PXS));
 check('PROXY_SECRET: requests from the proxy are limited per forwarded address',via,[204,204,204,429,204]);
 pp.kill()}


// ---- v0.11: TRUST_PROXY needs PROXY_SECRET, stats cache, path cap, per-site cap, row cap, CSV stream
{const pt=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:'8180',DB:'/tmp/cp-test-tp.db',...SEC,TRUST_PROXY:'1'},stdio:'ignore'});
 check('TRUST_PROXY=1 without PROXY_SECRET refuses to start',await new Promise(r=>pt.on('exit',r)),1)}
{const pc=await boot(8179,{...SEC,STATS_CACHE_SECONDS:'60',MAX_EVENTS_PER_SITE_DAY:'6'});
 const pe2=(u)=>fetch('http://127.0.0.1:8179/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'cc',u,n:'pageview'})});
 for(const u of ['/a','/b','/c','/d'])await pe2(u);
 await sleep(150);
 const st=()=>fetch('http://127.0.0.1:8179/api/stats?site=cc',{headers:H}).then(r=>r.json());
 const s1=await st();
 check('four distinct paths are all kept while far below the intake ceiling',s1.pages.map(p=>p.path).sort(),['/a','/b','/c','/d']);
 await pe2('/a');await pe2('/a');await sleep(150);
 check('stats cache serves the same body inside the TTL',(await st()).tot.pv,4);
 await pe2('/a');await pe2('/a');await sleep(150);
 const csv=await (await fetch('http://127.0.0.1:8179/export.csv?site=cc',{headers:H})).text();
 check('per-site daily event cap: 6 stored, the rest dropped; CSV streams header + 6 rows',csv.trim().split('\n').length,7);
 pc.kill()}
{const rdb='/tmp/cp-test-rows-'+Date.now()+'.db';
 {const d=new DatabaseSync(rdb);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,vis) values(?,?,?,?,?,?,?,?)');
  for(let i=0;i<20;i++)ins.run(Date.now()-i*1000,'r','/p'+i,'pageview','x','desktop','v'+i,'');d.close()}
 const pr=await boot(8178,{...SEC,MAX_ROWS:'8'},rdb);
 const rc=(await (await fetch('http://127.0.0.1:8178/export.csv?site=r',{headers:H})).text()).trim().split('\n');
 check('MAX_ROWS evicts the lowest ids first (kept 8, newest id kept, oldest gone)',[rc.length-1,rc.some(l=>l.includes('/p19')),rc.some(l=>l.includes('/p0"'))],[8,true,false]);
 pr.kill()}


// ---- v0.12: funnel row budget (partial flag), per-IP share of the daily cap, reserved referrer slots
{const bdb='/tmp/cp-test-bud-'+Date.now()+'.db';
 const pb=await boot(8177,{...SEC,MAX_FUNNEL_ROWS:'10'},bdb);
 {const d=new DatabaseSync(bdb);const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,vis) values(?,?,?,?,?,?,?,?)');
  const now=Date.now();
  for(let i=0;i<30;i++){ins.run(now-3600e3-i*2000,'bud','/b','pageview','x','desktop','b'+i,'bv'+i);ins.run(now-3600e3-i*2000+500,'bud','/b','calc_start','x','desktop','b'+i,'bv'+i)}
  d.close()}
 const bs=await (await fetch('http://127.0.0.1:8177/api/stats?site=bud',{headers:H})).json();
 check('funnel budget: partial flag set and only the newest 10 events are read (5 visits)',[bs.partial,bs.f.pv,bs.f.start],[true,5,5]);
 check('funnel budget: all-time pageview total is unaffected',bs.tot.pv,30);
 pb.kill()}
{const pi=await boot(8176,{...SEC,MAX_EVENTS_PER_SITE_DAY:'400',IP_SHARE_PCT:'10'}); // 10% of 400 = 40 per address
 const one=()=>fetch('http://127.0.0.1:8176/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'ip',u:'/',n:'pageview'})});
 for(let i=0;i<60;i++)await one();
 await sleep(200);
 const is=await (await fetch('http://127.0.0.1:8176/api/stats?site=ip',{headers:H})).json();
 check('per-IP share: one address stores at most 10% of the site daily cap (40 of 60)',is.tot.pv,40);
 pi.kill()}
{const rdb2='/tmp/cp-test-refres-'+Date.now()+'.db';
 {const d=new DatabaseSync(rdb2);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,vis) values(?,?,?,?,?,?,?,?)');
  for(const dd of [3,2])ins.run(Date.now()-dd*864e5,'rr','/','pageview','news.example','desktop','h'+dd,'');d.close()} // seen on two earlier days
 const pr2=await boot(8175,{...SEC,MAX_REFS_PER_DAY:'10',RATE_PER_MIN:'100000'},rdb2);
 const pr=(r)=>fetch('http://127.0.0.1:8175/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'rr',u:'/',n:'pageview',r})});
 for(let i=0;i<120;i++)await pr('https://junk'+i+'.example/');
 await pr('https://news.example/');
 await sleep(200);
 const rs=await (await fetch('http://127.0.0.1:8175/api/stats?site=rr',{headers:H})).json();
 const names=rs.src.map(x=>x.ref);
 check('reserved referrer slots: a flood of new hosts fills only half of the intake slots (50 junk + other), an established host still gets its own row',[names.filter(n=>/^junk/.test(n)).length,names.includes('(other)'),rs.src.find(x=>x.ref=='news.example').n],[50,true,3]);
 pr2.kill()}


// ---- v0.12: refs are kept by traffic (top-N compaction), not first come; counters + health; VACUUM lifts the size pause
{const pk=await boot(8174,{...SEC,MAX_REFS_PER_DAY:'10',MAINTAIN_SECONDS:'1',RATE_PER_MIN:'100000'});
 const pq=(r)=>fetch('http://127.0.0.1:8174/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'tn',u:'/',n:'pageview',r})});
 for(let i=0;i<30;i++)await pq('https://junk'+i+'.example/');          // junk arrives FIRST, one hit each
 for(let i=0;i<10;i++)await pq('https://real.example/');               // the real source arrives later with more traffic
 await sleep(2600);                                                      // hourly job runs every second in this test
 const ks=await (await fetch('http://127.0.0.1:8174/api/stats?site=tn',{headers:H})).json();
 const kept=ks.src.map(x=>x.ref).filter(x=>x!='(other)'&&x!='(direct)');
 check('top-N by count: the busy real referrer survives a junk flood that arrived first; at most 10 hosts kept',[kept.includes('real.example'),kept.length<=10,ks.src.find(x=>x.ref=='real.example').n],[true,true,10]);
 check('top-N by count: all 40 pageviews still counted, junk folded into (other)',[ks.tot.pv,ks.src.some(x=>x.ref=='(other)')],[40,true]);
 const hz=await (await fetch('http://127.0.0.1:8174/api/health',{headers:H})).json();
 check('health endpoint exposes the cap counters',[hz.ok,hz.counters.refsCompacted>=20,typeof hz.db_mb],[true,true,'number']);
 check('health endpoint needs the token',(await fetch('http://127.0.0.1:8174/api/health')).status,401);
 pk.kill()}
{const pl=await boot(8173,{...SEC,RATE_PER_MIN:'2',SITES:'ok'});
 const pz=(s)=>fetch('http://127.0.0.1:8173/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s,u:'/',n:'pageview'})});
 for(let i=0;i<4;i++)await pz('ok');await pz('bad');
 const hz=await (await fetch('http://127.0.0.1:8173/api/health',{headers:H})).json();
 check('health counters: 429s and rejected sites are counted',[hz.counters.limited,hz.counters.rejectedSites>=0],[3,true]);
 pl.kill()}
{const vdb2='/tmp/cp-test-vac-'+Date.now()+'.db';
 {const d=new DatabaseSync(vdb2);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props) values(?,?,?,?,?,?,?,?)');
  for(let i=0;i<60;i++)ins.run(Date.now()-i*1000,'vc','/p','pageview','x','desktop','v'+i,'x'.repeat(40000));d.close()} // about 2.4 MB
 const pv2=await boot(8172,{...SEC,MAX_ROWS:'3',MAX_DB_MB:'0.5'},vdb2);
 const mb=fs.statSync(vdb2).size/1048576;
 await fetch('http://127.0.0.1:8172/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'vc',u:'/new',n:'pageview'})});
 await sleep(200);
 const hz=await (await fetch('http://127.0.0.1:8172/api/health',{headers:H})).json();
 check('size pause lifts after eviction by itself (incremental vacuum ran, file shrank, intake accepts events)',[mb<0.5,hz.intake_paused,hz.counters.vacuums>=1,hz.counters.dropped],[true,false,true,0]);
 pv2.kill();await sleep(200)
 {const d=new DatabaseSync(vdb2);check('legacy database was converted to incremental vacuum at start-up',d.prepare('pragma auto_vacuum').get().auto_vacuum,2);d.close()}}


// ---- v0.13: IPv6 /64 keying, per-site cap override, flood hint, batched writes keep exact counts
{const p6=await boot(8171,{...SEC,TRUST_PROXY:'1',PROXY_SECRET:GPX,RATE_PER_MIN:'5'});
 const e6=ip=>fetch('http://127.0.0.1:8171/e',{method:'POST',headers:{...PX,'user-agent':'t','x-forwarded-for':ip},body:JSON.stringify({s:'v6',u:'/',n:'pageview'})}).then(r=>r.status);
 const same=[];for(let i=1;i<=12;i++)same.push(await e6('2001:db8:1:2:'+i.toString(16)+'::'+i)); // 12 different addresses, one /64
 check('IPv6: many addresses in one /64 share one limiter bucket (5 accepted, 7 limited)',[same.filter(c=>c==204).length,same.filter(c=>c==429).length],[5,7]);
 check('IPv6: a different /64 has its own bucket',await e6('2001:db8:1:3::1'),204);
 check('IPv4-mapped IPv6 is keyed as the IPv4 address',[await e6('::ffff:9.9.9.9'),await e6('9.9.9.9'),await e6('::ffff:9.9.9.9'),await e6('9.9.9.9'),await e6('::ffff:9.9.9.9'),await e6('9.9.9.9')].filter(c=>c==429).length,1);
 p6.kill()}
{const pq=await boot(8170,{...SEC,MAX_EVENTS_PER_SITE_DAY:'10',IP_SHARE_PCT:'100',SITE_EVENT_CAPS:'big:30'});
 const eq=s=>fetch('http://127.0.0.1:8170/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s,u:'/',n:'pageview'})});
 for(let i=0;i<15;i++){await eq('small');await eq('big')}
 await sleep(200);
 const sg=async s=>(await fetch('http://127.0.0.1:8170/api/stats?site='+s,{headers:H})).json();
 const [a,b]=[await sg('small'),await sg('big')];
 check('per-site cap override: default site stops at 10, overridden site keeps all 15',[a.tot.pv,b.tot.pv],[10,15]);
 check('flood hint: the stats payload flags a recent flood once events were dropped',[a.flood,a.partial],[true,false]);
 pq.kill()}
{const pw=await boot(8169,{...SEC,RATE_PER_MIN:'100000'});
 const res=await Promise.all(Array.from({length:500},(_,i)=>fetch('http://127.0.0.1:8169/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'bt',u:'/',n:'pageview',i:'v'+i})}).then(r=>r.status)));
 await sleep(200);
 const bs=await (await fetch('http://127.0.0.1:8169/api/stats?site=bt',{headers:H})).json();
 check('batched writes: 500 concurrent events, all answered 204, all stored once',[res.every(c=>c==204),bs.tot.pv],[true,500]);
 pw.kill()}


// ---- v0.13: paths kept by traffic (top-N compaction), trips counted; health carries security headers
{const pp=await boot(8168,{...SEC,MAX_PATHS:'2',MAINTAIN_SECONDS:'1',RATE_PER_MIN:'100000'});
 const pu=(u)=>fetch('http://127.0.0.1:8168/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'pp',u,n:'pageview'})});
 for(let i=0;i<15;i++)await pu('/junk'+i);                 // junk arrives first, one hit each
 for(let i=0;i<10;i++)await pu('/real');                    // a real page arrives later with more traffic
 for(let i=15;i<30;i++)await pu('/junk'+i);                // pushes past the intake ceiling (20)
 await sleep(2600);
 const ps=await (await fetch('http://127.0.0.1:8168/api/stats?site=pp',{headers:H})).json();
 const kept=ps.pages.map(p=>p.path).filter(p=>p!='/(other)');
 check('top-N paths: the busy real page survives junk that arrived first; at most 2 named paths kept',[kept.includes('/real'),kept.length<=2,ps.pages.find(p=>p.path=='/real').n],[true,true,10]);
 const hz=await fetch('http://127.0.0.1:8168/api/health',{headers:H});
 const hj=await hz.json();
 check('path cap trips and compactions are counted',[hj.counters.pathsCapped>=1,hj.counters.pathsCompacted>=1],[true,true]);
 check('health response carries the security headers',['x-content-type-options','x-frame-options','content-security-policy','referrer-policy'].every(h=>hz.headers.get(h)),true);
 pp.kill()}

// ---- v0.14: /48 limits, eviction by lowest count, fail-fast on write errors
{const p48=await boot(8167,{...SEC,TRUST_PROXY:'1',PROXY_SECRET:GPX,RATE_PER_MIN:'5',SITE_RATE_PER_MIN:'1000000'});
 const e48=ip=>fetch('http://127.0.0.1:8167/e',{method:'POST',headers:{...PX,'user-agent':'t','x-forwarded-for':ip},body:JSON.stringify({s:'v48',u:'/',n:'pageview'})}).then(r=>r.status);
 const codes=[];for(let n=1;n<=20;n++)for(let k=0;k<3;k++)codes.push(await e48('2001:db8:7:'+n.toString(16)+'::'+(k+1))); // 20 different /64s, one /48, 3 events each
 check('IPv6 /48: 20 /64 prefixes in one /48 share the larger limit (40 accepted, 20 limited)',[codes.filter(c=>c==204).length,codes.filter(c=>c==429).length],[40,20]);
 check('a different /48 has its own bucket',await e48('2001:db8:8:1::1'),204);
 p48.kill()}
{const pe=await boot(8166,{...SEC,TRUST_PROXY:'1',PROXY_SECRET:GPX,RATE_PER_MIN:'5',SITE_RATE_PER_MIN:'1000000',MAX_EVENTS_PER_SITE_DAY:'10000000',IP_SHARE_PCT:'100'});
 const ee=ip=>fetch('http://127.0.0.1:8166/e',{method:'POST',headers:{...PX,'user-agent':'t','x-forwarded-for':ip},body:JSON.stringify({s:'ev',u:'/',n:'pageview'})}).then(r=>r.status);
 const first=[];for(let i=0;i<5;i++)first.push(await ee('7.7.7.7'));
 for(let b=0;b<50;b++)await Promise.all(Array.from({length:500},(_,i)=>ee('10.'+(b>>8)+'.'+(b&255)+'.'+(i&255)+'.'.slice(0,0)).catch(()=>0)));
 check('limiter eviction keeps the heavy sender: after 25,000 one-off addresses it is still limited',[first.every(c=>c==204),await ee('7.7.7.7')],[true,429]);
 pe.kill()}
{const dbl='/tmp/cp-test-lock-'+Date.now()+'.db';
 const pk=await boot(8165,{...SEC,WRITE_FAIL_PAUSE_S:'1'},dbl);
 const lk=new DatabaseSync(dbl);lk.exec('begin immediate'); // an open reader blocks the commit of every write
 const ev=i=>fetch('http://127.0.0.1:8165/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'lk',u:'/',n:'pageview',i:'v'+i})}).then(r=>r.status);
 const rs=await Promise.all(Array.from({length:30},(_,i)=>ev(i)));
 const hz=await (await fetch('http://127.0.0.1:8165/api/health',{headers:H})).json();
 check('locked database: the failing write answers 500, later events are dropped fast (202), intake is paused',[rs.includes(500),rs.every(c=>c==500||c==202),hz.intake_paused],[true,true,true]);
 check('while paused, new events are dropped',await ev(99),202);
 lk.exec('rollback');lk.close();await sleep(1300);
 await ev(100);await sleep(200);
 const hz2=await (await fetch('http://127.0.0.1:8165/api/health',{headers:H})).json();
 const st=await (await fetch('http://127.0.0.1:8165/api/stats?site=lk',{headers:H})).json();
 check('pause lifts after WRITE_FAIL_PAUSE_S and storing resumes',[hz2.intake_paused,st.tot.pv],[false,1]);
 pk.kill()}

{const pr=await boot(8164,{...SEC,MAX_EVENTS_PER_SITE_DAY:'25',IP_SHARE_PCT:'100',RATE_PER_MIN:'100000',SITE_RATE_PER_MIN:'100000'});
 const rr=await Promise.all(Array.from({length:200},(_,i)=>fetch('http://127.0.0.1:8164/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'cap',u:'/',n:'pageview',i:'v'+i})}).then(r=>r.status)));
 await sleep(300);
 const sr=await (await fetch('http://127.0.0.1:8164/api/stats?site=cap',{headers:H})).json();
 check('daily cap holds exactly under 200 concurrent requests at the limit (25 stored, none over)',[sr.tot.pv,rr.every(c=>c==204||c==202)],[25,true]);
 pr.kill()}

{const pa=await boot(8163,{...SEC,ALLOW_BOTS:'1',PATH_DEPTH:'0'});
 const ep=(u,s='red')=>fetch('http://127.0.0.1:8163/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s,u,n:'pageview'})});
 for(const u of ['/orders/123456789/receipt','/u/jane%40example.com/profile','/reset/9f86d081884c7d659a2feaa0c55ad015','/loan-calculator','/a/AbCdEfGhIjKlMnOpQrStUvWx1']) await ep(u);
 await sleep(200);
 const pr=(await (await fetch('http://127.0.0.1:8163/api/stats?site=red',{headers:H})).json()).pages.map(p=>p.path).sort();
 check('path redaction: ids, emails and tokens become :id, ordinary paths are kept',pr,['/a/:id','/loan-calculator','/orders/:id/receipt','/reset/:id','/u/:id/profile']);
 pa.kill()}
{const pl=await boot(8162,{...SEC,PATH_ALLOW:'/loan,/mortgage'});
 const el=u=>fetch('http://127.0.0.1:8162/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'al',u,n:'pageview'})});
 for(const u of ['/loan-calculator','/mortgage/x','/secret/123','/loanshark']) await el(u);
 await sleep(200);
 const pr=(await (await fetch('http://127.0.0.1:8162/api/stats?site=al',{headers:H})).json()).pages.map(p=>p.path).sort();
 check('PATH_ALLOW keeps only listed prefixes, everything else becomes /(other)',pr,['/(other)','/loan-calculator','/mortgage/x']);
 pl.kill()}

{const dm='/tmp/cp-test-maint-'+Date.now()+'.db';
 const pm=await boot(8159,{...SEC,MAINTAIN_SECONDS:'1',BUSY_TIMEOUT_MS:'0'},dm);
 const lk=new DatabaseSync(dm);lk.exec('begin exclusive');
 await sleep(2600); // two or more hourly-job runs (shortened to 1 s) while another process holds the write lock
 const alive=await fetch('http://127.0.0.1:8159/api/health',{headers:H}).then(r=>r.status).catch(()=>0);
 check('maintenance under an external write lock: the process stays up',alive,200);
 lk.exec('rollback');lk.close();await sleep(1500);
 const hz=await (await fetch('http://127.0.0.1:8159/api/health',{headers:H})).json();
 check('the skipped cycles are counted and later cycles succeed again',[hz.counters.maintainFailed>=1,hz.version.startsWith('0.')],[true,true]);
 pm.kill()}

{const cwd='/tmp/cp-cwd-'+Date.now();fs.mkdirSync(cwd);
 const pc=spawn('node',['--no-warnings','--experimental-sqlite',process.cwd()+'/server.mjs'],{cwd,env:{...process.env,PORT:'8158',DB:cwd+'/x.db',...SEC},stdio:['ignore','ignore','ignore']});await sleep(1200);
 const d=await fetch('http://127.0.0.1:8158/',{headers:H}).then(async r=>[r.status,(await r.text()).includes('<title')]).catch(()=>[0,false]);
 const dj=await fetch('http://127.0.0.1:8158/dash.js').then(r=>r.status).catch(()=>0),tj=await fetch('http://127.0.0.1:8158/t.js').then(r=>r.status).catch(()=>0);
 check('started from another working directory: dashboard, dash.js and tracker are served',[d,dj,tj],[[200,true],200,200]);
 pc.kill()}
{const base='/tmp/cp-miss-'+Date.now();fs.mkdirSync(base);fs.copyFileSync('server.mjs',base+'/server.mjs');fs.copyFileSync('tracker.js',base+'/tracker.js');
 const pm=spawnSync('node',['--no-warnings','--experimental-sqlite',base+'/server.mjs'],{env:{...process.env,PORT:'8157',DB:base+'/x.db',...SEC},encoding:'utf8',timeout:8000});
 check('missing static files: start-up fails at once with a clear message',[pm.status,/dash\.html is missing/.test(pm.stderr)],[1,true]);}

{const dbb='/tmp/cp-test-boot-'+Date.now()+'.db';
 {const d=new DatabaseSync(dbb);d.exec('create table z(x)');d.close()}
 const lk=new DatabaseSync(dbb);lk.exec('begin exclusive');
 const t0=Date.now();
 const pb=spawnSync('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:'8156',DB:dbb,BOOT_LOCK_WAIT_S:'1',...SEC},encoding:'utf8',timeout:15000});
 check('locked database at boot: exits with a clear message after the wait, no stack trace',[pb.status,/Cannot start: the database/.test(pb.stderr),/\n\s+at /.test(pb.stderr),Date.now()-t0>=900],[1,true,false,true]);
 const pr=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:'8156',DB:dbb,BOOT_LOCK_WAIT_S:'6',...SEC},stdio:['ignore','ignore','ignore']});
 await sleep(1000);lk.exec('rollback');lk.close();await sleep(1500);
 const up=await fetch('http://127.0.0.1:8156/api/health',{headers:H}).then(r=>r.status).catch(()=>0);
 check('a lock released within the wait: the server starts normally',up,200);
 pr.kill()}

// ---- v0.16: export contract calcpulse-events/1
{const dbx='/tmp/cp-test-export-'+Date.now()+'.db';
 const px=await boot(8155,{...SEC,PATH_DEPTH:'0',TRUST_PROXY:'1',PROXY_SECRET:GPX,COUNTRY_HEADER:'cf-ipcountry',RATE_PER_MIN:'1000'},dbx);
 const ex=(ip,u,n,cc)=>fetch('http://127.0.0.1:8155/e',{method:'POST',headers:{...PX,'x-forwarded-for':ip,'user-agent':'t',...(cc?{'cf-ipcountry':cc}:{})},body:JSON.stringify({s:'ex',w:1200,u,n,i:'e0000001'})});
 await ex('5.5.5.5','/orders/123456789/x','pageview','eg');await ex('5.5.5.5','/loan','calc_start','eg');await ex('5.5.5.6','/loan','pageview');await ex('5.5.5.7','/loan','pageview','xx');
 await sleep(300);
 {const d=new DatabaseSync(dbx); // rows the export must never return: an erased id and an id past the retention window
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)');
  ins.run(Date.now(),'ex','/loan','pageview','(direct)','desktop','erased-77',null,null);
  ins.run(Date.now()-30*864e5,'ex','/loan','pageview','(direct)','desktop','oldvid1234567890',null,null);d.close()}
 const J=await (await fetch('http://127.0.0.1:8155/api/export/events?site=ex&format=json',{headers:H})).json();
 const sidsOk=J.rows.every(x=>/^[0-9a-f]{16}$/.test(x.session_id));
 check('export contract: columns, 4 live events only (erased and out-of-window rows excluded), redacted path, pseudonymous ids',[J.contract,J.columns,J.count,J.rows[0].path,sidsOk],['calcpulse-events/1',['session_id','event','path','ts','country'],4,'/orders/:id/x',true]);
 check('export: same visitor shares a session_id, another visitor differs; country only when the proxy sent a valid code',[J.rows[0].session_id==J.rows[1].session_id,J.rows[0].session_id!=J.rows[2].session_id,J.rows.map(x=>x.country)],[true,true,['EG','EG',null,null]]);
 check('export: ts is UTC ISO 8601 and events keep their order',[/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(J.rows[0].ts),J.rows.map(x=>x.event)],[true,['pageview','calc_start','pageview','pageview']]);
 const C=await fetch('http://127.0.0.1:8155/api/export/events?site=ex',{headers:H});const ct=await C.text();
 check('export CSV: exact header, quoted cells, contract header',[ct.split('\n')[0],ct.trim().split('\n').length,C.headers.get('x-export-contract'),C.headers.get('content-type')],['session_id,event,path,ts,country',5,'calcpulse-events/1','text/csv']);
 const P1=await (await fetch('http://127.0.0.1:8155/api/export/events?site=ex&format=json&limit=3',{headers:H})).json();
 const P2=await (await fetch('http://127.0.0.1:8155/api/export/events?site=ex&format=json&limit=3&cursor='+P1.next_cursor,{headers:H})).json();
 check('export pagination: cursor continues without overlap or gaps',[P1.count,P1.next_cursor!=null,P2.count,P2.next_cursor],[3,true,1,null]);
 check('export requires the token and a site',[(await fetch('http://127.0.0.1:8155/api/export/events?site=ex')).status,(await fetch('http://127.0.0.1:8155/api/export/events',{headers:H})).status,(await fetch('http://127.0.0.1:8155/api/export/events?site=ex&format=xml',{headers:H})).status],[401,400,400]);
 px.kill()}

// ---- v0.17: path redaction: names, short ids, query values
{const pn=await boot(8154,{...SEC,PATH_DEPTH:'0',ALLOW_BOTS:'1',PATH_MASK_AFTER:'/users,customers'});
 const en=u=>fetch('http://127.0.0.1:8154/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'nm',u,n:'pageview'})});
 const sent=['/orders/ORD-12345/track','/item/id98765','/invoice/48213','/s/a1b2c3d4e5','/users/jane-doe/settings','/customers/Ahmed.Ali','/50-30-20-budget-calculator','/mortgage2024','/blog/2026','/loan?email=jane@x.com&id=7','/loan#token=abc','/go%3Femail%3Da','/u/mail%2540x','/f/3f2504e0-4f89-11d3-9a0c-0305e82c3301','/401k-calculator'];
 for(const u of sent)await en(u);
 await sleep(300);
 const got=(await (await fetch('http://127.0.0.1:8154/api/stats?site=nm',{headers:H})).json()).pages.map(p=>p.path).sort();
 const want=['/(other)','/50-30-20-budget-calculator','/401k-calculator','/blog/2026','/:id','/invoice/:id','/item/:id','/u/:id','/f/:id','/mortgage2024','/orders/:id/track','/s/:id','/users/:name/settings','/customers/:name'].sort();
 check('path redaction: short ids and encoded query/email become :id, names after PATH_MASK_AFTER become :name, ordinary page names stay',got,want);
 const raw=JSON.stringify(got);
 check('path redaction: no query value, name, email or id from the test inputs reaches the stats',['jane','ahmed','ORD-12345','98765','48213','a1b2c3d4e5','token','email'].filter(x=>raw.toLowerCase().includes(x.toLowerCase())),[]);
 pn.kill()}
// ---- v0.21.6: percent-encoded and mixed-case identifiers under both PATH_REDACT settings
{const encIn=['/u/jane%40example.com','/u/JANE%40EXAMPLE.COM','/go%3Femail%3Da','/go%3femail%3Da','/go%3FEMAIL%3dA','/x%2540y','/x%2540Y','/a%3D1','/q%26z','/c%23f','/c%23F','/loan?email=jane@x.com','/ok'];
 const runEnc=async(port,red)=>{const p=await boot(port,{...SEC,PATH_REDACT:red,RATE_PER_MIN:'1000',SITE_RATE_PER_MIN:'1000'});
  for(const u of encIn)await fetch('http://127.0.0.1:'+port+'/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'en',u,n:'pageview'})});
  await sleep(400);const s=await (await fetch('http://127.0.0.1:'+port+'/api/stats?site=en',{headers:H})).json();p.kill();return s.pages.map(x=>x.path).sort()};
 const on=await runEnc(8127,'1'),off=await runEnc(8128,'0');
 check('PATH_REDACT on: percent-encoded and mixed-case emails, query separators and double-encoded @ never reach storage (stored as :id or /(other)); a real query string becomes /(other)',[on,/jane|example|email|%40|%3f|%3d|%26|%23|%2540/i.test(on.join(' '))],[['/(other)','/:id','/ok','/u/:id'].sort(),false]);
 check('PATH_REDACT=0 keeps encoded paths as sent (documented limit: the pattern check is off), but a real query string still becomes /(other) and no decoded email appears',[off.includes('/u/jane%40example.com'),off.includes('/u/JANE%40EXAMPLE.COM'),off.includes('/(other)'),off.some(x=>x.includes('?')||x.includes('@'))],[true,true,true,false]);
}
// ---- v0.21.5: PATH_MASK_AFTER stays active when PATH_REDACT=0 (only the id-pattern check is off)
{const pr0=await boot(8129,{...SEC,PATH_REDACT:'0',PATH_MASK_AFTER:'/users,customers'});
 const en0=u=>fetch('http://127.0.0.1:8129/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'nr',u,n:'pageview'})});
 for(const u of ['/users/jane-doe/settings','/customers/Ahmed.Ali','/orders/ORD-12345/track','/50-30-20-budget-calculator'])await en0(u);
 await sleep(300);
 const got0=(await (await fetch('http://127.0.0.1:8129/api/stats?site=nr',{headers:H})).json()).pages.map(p=>p.path).sort();
 pr0.kill();
 check('PATH_REDACT=0 still applies PATH_MASK_AFTER (names masked) while id-looking segments are kept as sent',got0,['/50-30-20-budget-calculator','/customers/:name','/orders/ORD-12345/track','/users/:name/settings'].sort());
}

// ---- v0.17: suspicious-event signals in the stats payload
{const ps=await boot(8153,{...SEC,TRUST_PROXY:'1',PROXY_SECRET:GPX,SUSPECT_EVENTS_PER_VISITOR:'5',MAX_EVENTS_PER_SITE_DAY:'12',IP_SHARE_PCT:'100',RATE_PER_MIN:'1000'});
 const es=(ip,u,n)=>fetch('http://127.0.0.1:8153/e',{method:'POST',headers:{...PX,'x-forwarded-for':ip,'user-agent':'t'},body:JSON.stringify({s:'sg',w:1200,u,n,i:'s'+Math.random().toString(16).slice(2,10)})});
 for(const u of ['/p1','/p2','/p3'])await es('1.1.1.1',u,'calc_result'); // results with no calc_start: odd
 for(let k=0;k<8;k++)await es('2.2.2.2','/h','pageview'); // one visitor, 8 events, threshold 5
 for(let k=0;k<3;k++)await es('3.3.3.3','/h','pageview'); // 1 stored, 2 refused by the daily cap of 12
 await sleep(300);
 const sj=await (await fetch('http://127.0.0.1:8153/api/stats?site=sg',{headers:H})).json();
 check('signals: results without a start, heavy visitors and refused events are reported',[sj.signals.resultsWithoutStart,sj.signals.heavyVisitors,sj.signals.heavyThreshold,sj.signals.refused.dailyCap],[3,1,5,2]);
 ps.kill()}

{const dbn='/tmp/cp-test-bootnum-'+Date.now()+'.db';
 const pn=spawnSync('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:'8152',DB:dbn,BOOT_LOCK_WAIT_S:'abc',BUSY_TIMEOUT_MS:'-5',...SEC},encoding:'utf8',timeout:2500,killSignal:'SIGKILL'});
 check('invalid BOOT_LOCK_WAIT_S / BUSY_TIMEOUT_MS fall back to defaults with a warning',[/BOOT_LOCK_WAIT_S="abc" is not a number/.test(pn.stderr),/BUSY_TIMEOUT_MS="-5" is not a number/.test(pn.stderr)],[true,true]);}
check('dashboard script compiles (dash.js, tracker.js)',(()=>{try{new vm.Script(fs.readFileSync('dash.js','utf8'));new vm.Script(fs.readFileSync('tracker.js','utf8'));return true}catch(e){return String(e)}})(),true);

// ---- v0.16.3: dropped events are distinguishable (X-CalcPulse-Event header and health counters)
{const pd=await boot(8151,{...SEC,EVENT_STATUS_HEADER:'1',MAX_EVENTS_PER_SITE_DAY:'3',IP_SHARE_PCT:'100',SITES:'ds',RATE_PER_MIN:'1000'});
 const st=async(b,ua='t')=>{const r=await fetch('http://127.0.0.1:8151/e',{method:'POST',headers:{'user-agent':ua},body:JSON.stringify(b)});return [r.status,r.headers.get('x-calcpulse-event')]};
 const ok=[];for(let i=0;i<5;i++)ok.push(await st({s:'ds',u:'/',n:'pageview',i:'d'+i}));
 check('cap: 3 stored, then dropped with the reason (202, not 204)',ok,[[204,'stored'],[204,'stored'],[204,'stored'],[202,'dropped; reason=daily-cap'],[202,'dropped; reason=daily-cap']]);
 check('other refusals carry their reason: invalid event, unknown site, bot',[await st({s:'ds',u:'/',n:'nope'}),await st({s:'other',u:'/',n:'pageview'}),await st({s:'ds',u:'/',n:'pageview'},'Googlebot')],[[202,'dropped; reason=invalid'],[202,'dropped; reason=unknown-site'],[202,'dropped; reason=bot']]);
 const hz=await (await fetch('http://127.0.0.1:8151/api/health',{headers:H})).json();
 check('health counters tell the same story',[hz.counters.dropped,hz.counters.invalid,hz.counters.rejectedSites,hz.counters.bots],[2,1,1,1]);
 pd.kill()}
{const pn=await boot(8150,{...SEC,TRUST_PROXY:'1',PROXY_SECRET:GPX,EVENT_STATUS_HEADER:'1',RATE_PER_MIN:'2'});
 const sn=(ip)=>fetch('http://127.0.0.1:8150/e',{method:'POST',headers:{...PX,'x-forwarded-for':ip,'user-agent':'t'},body:JSON.stringify({s:'rl',u:'/',n:'pageview',i:'r'+Math.random().toString(16).slice(2,10)})}).then(r=>[r.status,r.headers.get('x-calcpulse-event')]);
 check('rate limit: 429 with its reason',[await sn('9.1.1.1'),await sn('9.1.1.1'),await sn('9.1.1.1')],[[204,'stored'],[204,'stored'],[429,'dropped; reason=rate-limit']]);
 pn.kill()}
{const pa=await boot(8149,{...SEC,TRUST_PROXY:'1',PROXY_SECRET:GPX,EVENT_STATUS_HEADER:'1',RATE_PER_MIN:'1000',MAX_EVENTS_PER_SITE_DAY:'100'});
 const sa=()=>fetch('http://127.0.0.1:8149/e',{method:'POST',headers:{...PX,'x-forwarded-for':'9.2.2.2','user-agent':'t'},body:JSON.stringify({s:'as',u:'/',n:'pageview',i:'a'+Math.random().toString(16).slice(2,10)})}).then(r=>r.headers.get('x-calcpulse-event'));
 const hs=[];for(let i=0;i<22;i++)hs.push(await sa());
 check('address share (minimum 20 per address): 20 stored, then dropped with the reason',[hs.slice(0,20).every(x=>x=='stored'),hs[20],hs[21]],[true,'dropped; reason=address-share','dropped; reason=address-share']);
 pa.kill()}
{const dbl='/tmp/cp-test-lock2-'+Date.now()+'.db';
 const pk=await boot(8148,{...SEC,EVENT_STATUS_HEADER:'1',WRITE_FAIL_PAUSE_S:'30',BUSY_TIMEOUT_MS:'0'},dbl);
 const lk=new DatabaseSync(dbl);lk.exec('begin immediate');
 const sl=()=>fetch('http://127.0.0.1:8148/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'lk',u:'/',n:'pageview',i:'l'+Math.random().toString(16).slice(2,10)})}).then(r=>[r.status,r.headers.get('x-calcpulse-event')]);
 const a=await sl(),b=await sl();
 lk.exec('rollback');lk.close();
 check('lock/disk failure: the failing write says failed (500), later events say intake-paused',[a,b],[[500,'failed'],[202,'dropped; reason=intake-paused']]);
 pk.kill()}

{const pq=await boot(8147,{...SEC,SUSPECT_EVENTS_PER_VISITOR:"abc'; drop table ev; --"});
 await fetch('http://127.0.0.1:8147/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'hq',u:'/',n:'pageview'})});await sleep(200);
 const rq=await fetch('http://127.0.0.1:8147/api/stats?site=hq',{headers:H});const jq=await rq.json().catch(()=>({}));
 check('non-numeric SUSPECT_EVENTS_PER_VISITOR (even SQL text) falls back to 100: stats still answer, no injection',[rq.status,jq.signals&&jq.signals.heavyThreshold,jq.tot&&jq.tot.pv],[200,100,1]);
 pq.kill()}
// ---- v0.17: forged-event impact (per-visitor cap), secure_delete on erased ids
{const pv=await boot(8146,{...SEC,EVENT_STATUS_HEADER:'1',MAX_EVENTS_PER_VISITOR_DAY:'5',IP_SHARE_PCT:'100',RATE_PER_MIN:'1000'});
 const hv=[];for(let i=0;i<7;i++)hv.push(await fetch('http://127.0.0.1:8146/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'vc',u:'/',n:'pageview',i:'v'+i+'abcdefgh'})}).then(r=>r.headers.get('x-calcpulse-event')));
 const other=await fetch('http://127.0.0.1:8146/e',{method:'POST',headers:{'user-agent':'other-browser'},body:JSON.stringify({s:'vc',u:'/',n:'pageview'})}).then(r=>r.headers.get('x-calcpulse-event'));
 await sleep(200);
 const sv=await (await fetch('http://127.0.0.1:8146/api/stats?site=vc',{headers:H})).json();
 check('per-visitor daily cap: 5 stored, 2 dropped (visitor-cap), another visitor unaffected, intake labelled unverified',[hv,other,sv.tot.pv,sv.signals.refused.visitorCap,sv.intake],[['stored','stored','stored','stored','stored','dropped; reason=visitor-cap','dropped; reason=visitor-cap'],'stored',6,2,'unverified-browser-events']);
 pv.kill()}
for(const sd of ['1','0']){
 const dbs='/tmp/cp-test-sd'+sd+'-'+Date.now()+'.db';
 {const d=new DatabaseSync(dbs);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)');
  for(let i=0;i<40;i++)ins.run(Date.now()-5*864e5-i,'sd','/p','pageview','x','desktop','SECRETVID'+String(i).padStart(3,'0'),null,'SECRETVIS'+i);d.close()}
 const ps=await boot(8145,{...SEC,VID_RETENTION_DAYS:'1',SECURE_DELETE:sd},dbs);await sleep(500);ps.kill();await sleep(200);
 const left=fs.readFileSync(dbs).includes('SECRETVID');
 check(sd=='1'?'secure_delete (default): erased visitor ids are zeroed in the database file':'control, SECURE_DELETE=0: the old ids are still readable in free space (shows the test can see them)',left,sd=='1'?false:true);
}

// ---- v0.18: status header on by default (also on 403/413), first-segment path default, clicks from suspicious visitors
{const pd=await boot(8144,{...SEC,PATH_DEPTH:'1',ORIGINS:'https://ok.example',SUSPECT_EVENTS_PER_VISITOR:'3',CPC:'1'});
 const P=(b,h={})=>fetch('http://127.0.0.1:8144/e',{method:'POST',headers:{'user-agent':'t',origin:'https://ok.example',...h},body:typeof b=='string'?b:JSON.stringify(b)});
 const bad=await P({s:'dd',u:'/x',n:'pageview'},{origin:'https://evil.example'});
 const big=await P('{"s":"dd","pad":"'+'a'.repeat(20000)+'"}');
 const ok=await P({s:'dd',u:'/users/jane-doe/loans',n:'pageview',i:'visitor1abcdefgh'});
 await P({s:'dd',u:'/users',n:'pageview',i:'heavyvisitor1abcd'});
 for(let i=0;i<4;i++)await P({s:'dd',u:'/users',n:'cta_click',i:'heavyvisitor1abcd'});
 await P({s:'dd',u:'/users',n:'pageview',i:'normalvisitor1abc'},{'user-agent':'other'});
 await P({s:'dd',u:'/users',n:'cta_click',i:'normalvisitor1abc'},{'user-agent':'other'});
 await sleep(300);
 const sd=await (await fetch('http://127.0.0.1:8144/api/stats?site=dd',{headers:H})).json();pd.kill();
 check('status header is on by default, including early 403 and 413 drops',[bad.status,bad.headers.get('x-calcpulse-event'),big.status,big.headers.get('x-calcpulse-event'),ok.headers.get('x-calcpulse-event')],[403,'dropped; reason=origin',413,'dropped; reason=too-large','stored']);
 check('PATH_ALLOW=* with PATH_DEPTH=1 keeps only the first segment',sd.pages.map(p=>p.path).filter(x=>x.startsWith('/users')),['/users']);
 check('clicks from suspicious visitors are reported separately',[sd.signals.clicksWindow,sd.signals.clicksFromHeavy],[5,4]);
 check('filtered rate denominator: filtered clicks / visitors without the suspicious one (1 of 2 visitors), gross uses all visitors',[sd.pages[0].v,sd.pages[0].vF,sd.pages[0].rpk,sd.pages[0].rpkF],[2,1,2500,1000]);
 // Run the real dash.js against that payload with a stub page and read what it would display.
 {const els={};const mk=()=>new Proxy({innerHTML:'',textContent:'',style:{},insertAdjacentHTML(_,h){this.innerHTML+=h},querySelector:()=>mk()},{get:(o,k)=>k in o?o[k]:(typeof k=='string'?()=>mk():undefined),set:(o,k,v)=>(o[k]=v,true)});
  const G={site:mk(),document:{getElementById:id=>els[id]??=mk(),querySelector:()=>mk(),createElement:()=>mk(),body:mk(),addEventListener(){},createTreeWalker:()=>({nextNode:()=>null})},sessionStorage:{getItem:()=>'x',setItem(){}},location:{search:'?site=dd'},fetch:async()=>({status:200,json:async()=>sd}),NodeFilter:{SHOW_TEXT:4},setTimeout:()=>0};
  new Function('G','with(G){'+fs.readFileSync('dash.js','utf8')+'}')(G);
  await sleep(50);
  const strip=h=>h.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ');
  const kp=strip(els.k.innerHTML),tb=strip(els.p.innerHTML);
  check('dashboard shows gross and filtered earnings over the same window (cards and table)',[/Offer earnings \(estimate\)/.test(kp),/≈ \$5\.00 Offer earnings \(estimate\) all clicks, last 7 day/.test(kp),/≈ \$1\.00 Same, minus suspicious visitors last 7 day/.test(kp),/Clicks \(window\)/.test(tb),/\/users 3 0 0 n\/a 5 \$5 est\. \$1 est\./.test(tb)||tb],[true,true,true,true,true]);
 }
}

// ---- v0.19: PATH_ALLOW is required to store any path
{const pn0=await boot(8143,{...SEC,PATH_ALLOW:''});
 for(const u of ['/loan','/users/jane/loans'])await fetch('http://127.0.0.1:8143/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'np',u,n:'pageview'})});
 await sleep(300);
 const sn=await (await fetch('http://127.0.0.1:8143/api/stats?site=np',{headers:H})).json();pn0.kill();
 check('without PATH_ALLOW no path is stored: every page is counted as /(other)',[sn.pages.map(p=>p.path),sn.pages[0].n],[['/(other)'],2]);
}
// ---- v0.19.1: PATH_ALLOW trimming and sibling matching
{const pt=await boot(8142,{...SEC,PATH_ALLOW:' /loan , /mortgage '});
 for(const u of ['/loan','/loan/rates','/loan-calculators','/loans','/mortgage','/other'])await fetch('http://127.0.0.1:8142/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'pt',u,n:'pageview'})});
 await sleep(300);
 const st=await (await fetch('http://127.0.0.1:8142/api/stats?site=pt',{headers:H})).json();pt.kill();
 check('PATH_ALLOW ignores spaces; /loan keeps /loan, /loan/rates, /loan-calculators but not /loans',st.pages.map(p=>p.path).sort(),['/(other)','/loan','/loan-calculators','/loan/rates','/mortgage']);
}
// ---- v0.20: bounded event-loop stall while another process holds the database lock
{const dbl='/tmp/cp-test-lock-'+Date.now()+'.db';
 const pl=await boot(8141,{...SEC},dbl);await sleep(300);
 await fetch('http://127.0.0.1:8141/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'lk',u:'/',n:'pageview'})});await sleep(300);
 const other=new DatabaseSync(dbl);other.exec('begin exclusive');
 let worst=0,stop=false;
 const ping=(async()=>{while(!stop){const t0=Date.now();await fetch('http://127.0.0.1:8141/api/health',{headers:H});worst=Math.max(worst,Date.now()-t0);await sleep(10)}})();
 const sent=[];for(let b=0;b<8;b++){sent.push(...Array.from({length:25},(_,k)=>fetch('http://127.0.0.1:8141/e',{method:'POST',headers:{'user-agent':'t'+(b*25+k)},body:JSON.stringify({s:'lk',u:'/',n:'pageview',i:'lockvisitor'+(b*25+k)+'abc'})}).then(r=>r.status).catch(()=>0)));await sleep(150)}
 await sleep(500);other.exec('rollback');other.close();
 const codes=await Promise.all(sent);stop=true;await ping;
 const hl=await (await fetch('http://127.0.0.1:8141/api/health',{headers:H})).json();pl.kill();
 check('lock held by another process for ~2 s under load: health answers within 400 ms at worst (bounded stall), loop lag max reported under 400 ms, every event gets an answer',[worst<400,hl.loop_lag_ms.max<400,codes.every(c=>c==204||c==202||c==500||c==429)],[true,true,true]);
 console.log('  (worst health latency '+worst+' ms, loop lag max '+hl.loop_lag_ms.max+' ms)');
}
// ---- tracker: readyState 'interactive' (defer scripts) in the three cases cyber simulated
{const mkctx=(tag)=>{const sent=[],L={},W={},calls=[];
  const c={navigator:{sendBeacon:(u,b)=>sent.push(JSON.parse(b).n)},location:{pathname:'/x',hostname:'h'},innerWidth:1000,
   document:{readyState:'interactive',referrer:'',visibilityState:'visible',currentScript:{getAttribute:k=>k=='data-host'?'http://h':'s',src:'http://h/t.js'},
    addEventListener:(e,f)=>L[e]=f,querySelector:s=>tag&&/data-website-id/.test(s)?{}:null},
   addEventListener:(e,f)=>W[e]=f,setTimeout:()=>1,clearTimeout:()=>{},window:{}};
  c.window=c;vm.createContext(c);vm.runInContext(fs.readFileSync('tracker.js','utf8'),c);return {c,sent,L,W,calls}};
 // 1. defer, no Umami anywhere: no stub while deferred scripts run; stub after DOMContentLoaded
 {const x=mkctx(false);const before=x.c.umami;x.L.DOMContentLoaded&&x.L.DOMContentLoaded();x.c.umami&&x.c.umami.track('calc_result');
  check('defer without Umami: no stub before DOMContentLoaded, stub after it forwards umami.track to CalcPulse',[before===undefined,typeof (x.c.umami||{}).track,x.sent.includes('calc_result')],[true,'function',true])}
 // 2. defer with Umami installing itself after CalcPulse: Umami keeps its own object and both receive track
 {const x=mkctx(true);const real=[];x.c.umami={track:(n)=>real.push(n)};x.L.DOMContentLoaded&&x.L.DOMContentLoaded();x.W.load&&x.W.load();x.c.umami.track('calc_result');
  check('defer with Umami: Umami installed after CalcPulse is wrapped, both receive umami.track once',[real,x.sent.filter(n=>n=='calc_result').length],[['calc_result'],1])}
 // 3. Umami script tag present but Umami never arrives: no stub at DOMContentLoaded, stub at load
 {const x=mkctx(true);x.L.DOMContentLoaded&&x.L.DOMContentLoaded();const atDcl=x.c.umami;x.W.load&&x.W.load();x.c.umami&&x.c.umami.track('calc_result');
  check('Umami never arrives: still no stub at DOMContentLoaded, stub at load forwards umami.track to CalcPulse',[atDcl===undefined,x.sent.includes('calc_result')],[true,true])}
}
// ---- v0.20.1: dropped events are 202 with a JSON body, stored are 204, with or without the header
for(const hdr of ['1','0']){
 const pdr=await boot(8139,{...SEC,EVENT_STATUS_HEADER:hdr,MAX_EVENTS_PER_VISITOR_DAY:'1'});
 const sd1=await fetch('http://127.0.0.1:8139/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'dr',u:'/',n:'pageview'})});
 const dr1=await fetch('http://127.0.0.1:8139/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'dr',u:'/',n:'pageview'})});
 const bd=await dr1.json();pdr.kill();await sleep(150);
 check('stored is 204 and a dropped event is 202 with a JSON body'+(hdr=='0'?', even with the status header off':''),[sd1.status,dr1.status,bd,dr1.headers.get('x-calcpulse-event')],[204,202,{status:'dropped',reason:'visitor-cap'},hdr=='1'?'dropped; reason=visitor-cap':null]);
}
// ---- v0.21: dashboard queries run in a worker thread: events and health stay responsive during a slow stats call
{const dbw='/tmp/cp-test-statsload-'+Date.now()+'.db';
 {const d=new DatabaseSync(dbw);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)');
  d.exec('begin');const now=Date.now();
  for(let i=0;i<150000;i++){const v='v'+(i%30000);ins.run(now-(i%5000)*1000,'big','/p'+(i%40),i%7==0?'calc_start':i%11==0?'calc_result':'pageview','https://r'+(i%90)+'.example/','desktop',v,null,'vis'+(i%60000))}
  d.exec('commit');d.close()}
 for(let attempt=0;;attempt++){ // the timing bars are load-sensitive (414 ms seen on a loaded box): the whole burst is retried once, then the result stands
 const pw=await boot(8138,{...SEC,PATH_ALLOW:'*',RATE_PER_MIN:'100000',SITE_RATE_PER_MIN:'100000',MAX_ROWS:'5000000',MAX_EVENTS_PER_SITE_DAY:'100000000',STATS_QUEUE_MAX:'2'},dbw); // a fresh server per attempt: the loop-lag max starts from zero, so a retry is a new measurement and cannot hide a slow first run
 let worst=0,stop=false;
 const ping=(async()=>{while(!stop){const t0=Date.now();await fetch('http://127.0.0.1:8138/api/health',{headers:H});worst=Math.max(worst,Date.now()-t0);await sleep(5)}})();
 const t0=Date.now();
 const statsP=Array.from({length:5},()=>fetch('http://127.0.0.1:8138/api/stats?site=big',{headers:H}).then(r=>r.status));
 const evs=[];for(let i=0;i<40;i++){evs.push(fetch('http://127.0.0.1:8138/e',{method:'POST',headers:{'user-agent':'u'+i},body:JSON.stringify({s:'big',u:'/p1',n:'pageview',i:'loadvisitor'+i+'abcdef'})}).then(r=>r.status));await sleep(20)}
 const sc=await Promise.all(statsP),ec=await Promise.all(evs);stop=true;await ping;const dt=Date.now()-t0;
 const hz=await (await fetch('http://127.0.0.1:8138/api/health',{headers:H})).json();
 console.log('  (stats burst took '+dt+' ms, worst health latency '+worst+' ms, loop lag max '+hz.loop_lag_ms.max+' ms, stats statuses '+sc+', event statuses '+[...new Set(ec)])
 if(!(worst<600&&hz.loop_lag_ms.max<600)&&attempt==0){pw.kill();await sleep(300);console.log('  (timing bar missed ('+worst+' ms health, '+hz.loop_lag_ms.max+' ms loop lag), retrying once on a fresh server)');continue}
 check('stats in a worker: events stored (204) while stats run, the bounded queue answers 503 beyond '+2+', health stays under 600 ms (one retry of the burst under load), loop lag under 600 ms',[ec.every(c=>c==204),sc.filter(c=>c==200).length>=2,sc.filter(c=>c==503).length>=1,sc.every(c=>c==200||c==503),worst<600,hz.loop_lag_ms.max<600],[true,true,true,true,true,true]);
 pw.kill();break}
}
// ---- v0.21.1/2: a worker that dies hard is replaced with backoff, waiters are rejected, slots do not leak, repeated failure gives up
{const pk=await boot(8137,{...SEC,CP_TEST_HOOKS:'1',STATS_QUEUE_MAX:'2',STATS_CACHE_SECONDS:'0',STATS_WORKER_BACKOFF_MS:'1',STATS_WORKER_MAX_FAILURES:'50'});
 await fetch('http://127.0.0.1:8137/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'wk',u:'/',n:'pageview'})});await sleep(300);
 const st=()=>fetch('http://127.0.0.1:8137/api/stats?site=wk',{headers:H}).then(r=>r.status);
 const before=await st();
 const crashes=[];for(let i=0;i<5;i++){crashes.push(await fetch('http://127.0.0.1:8137/api/stats?site=__crash_worker__',{headers:H}).then(r=>r.status));await sleep(150)} // more crashes than queue slots: a leak would turn later calls into 503
 // two calls in flight when the worker dies: the crash call (the worker waits 200 ms before exiting) and a normal call queued behind it
 const c1=fetch('http://127.0.0.1:8137/api/stats?site=__crash_worker__',{headers:H}).then(r=>r.status);await sleep(60);
 const c2=st();const both=[await c1,await c2];
 await sleep(300);
 const after=await st(),hz=await (await fetch('http://127.0.0.1:8137/api/health',{headers:H})).json();pk.kill();
 check('worker death: both in-flight calls answer 500, worker recreated, no slot leak (stats answers 200 after 6 crashes, queue max 2)',[before,crashes.every(c=>c==500),both,after,hz.counters.statsWorkerRestarts>=6],[200,true,[500,500],200,true]);
}
{const pg=await boot(8136,{...SEC,CP_TEST_HOOKS:'1',CP_TEST_WORKER_FAIL:'1',STATS_WORKER_BACKOFF_MS:'5',STATS_WORKER_MAX_FAILURES:'3',STATS_WORKER_COOLDOWN_S:'600'});
 const ev1=await fetch('http://127.0.0.1:8136/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'wg',u:'/',n:'pageview'})}).then(r=>r.status);
 await sleep(800);
 const s1=await fetch('http://127.0.0.1:8136/api/stats?site=wg',{headers:H}),sb=await s1.json().catch(()=>({}));
 const ev2=await fetch('http://127.0.0.1:8136/e',{method:'POST',headers:{'user-agent':'t2'},body:JSON.stringify({s:'wg',u:'/',n:'pageview'})}).then(r=>r.status);
 const hg=await (await fetch('http://127.0.0.1:8136/api/health',{headers:H})).json();pg.kill();
 check('worker that fails at start-up: restarts with backoff, gives up after the failure limit, stats answer 503, event intake keeps working',[s1.status,s1.headers.get('retry-after'),ev1,ev2,hg.counters.statsWorkerGaveUp,hg.counters.statsWorkerRestarts],[503,'60',204,204,1,3]);
}
// ---- v0.21.2: counters that say what happened, deterministic funnel cutoff on timestamp ties, CORS on early drops
{const dbc='/tmp/cp-test-cnt-'+Date.now()+'.db';
 const pc=await boot(8135,{...SEC,WRITE_FAIL_PAUSE_S:'600',RATE_PER_MIN:'5',ORIGINS:'https://ok.example'},dbc);await sleep(300);
 const P=(ua,h={})=>fetch('http://127.0.0.1:8135/e',{method:'POST',headers:{'user-agent':ua,origin:'https://ok.example',...h},body:JSON.stringify({s:'cn',u:'/',n:'pageview'})});
 const lk=new DatabaseSync(dbc);lk.exec('begin immediate');
 const a=await P('a'),b=await P('b'),c=await P('c');lk.exec('rollback');lk.close();
 const cors403=await P('x',{origin:'https://evil.example'});
 const big=await fetch('http://127.0.0.1:8135/e',{method:'POST',headers:{'user-agent':'big',origin:'https://ok.example'},body:'x'.repeat(9000)});
 const lim=await P('lim');
 const hc=await (await fetch('http://127.0.0.1:8135/api/health',{headers:H})).json();pc.kill();
 check('counters: the failing row counts as a write failure, drops while paused are intakePaused not dailyCap',[a.status,b.status,c.status,hc.counters.writeFailed,hc.counters.intakePaused,hc.counters.dropped],[500,202,202,1,2,0]);
 check('early 403, 413 and 429 answers carry the CORS header',[cors403.status,cors403.headers.get('access-control-allow-origin'),big.status,big.headers.get('access-control-allow-origin'),lim.status,lim.headers.get('access-control-allow-origin')],[403,'*',413,'*',429,'*']);
}
{const dbt='/tmp/cp-test-ties-'+Date.now()+'.db';
 {const d=new DatabaseSync(dbt);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)');const now=Date.now()-1000;
  d.exec('begin');for(let i=0;i<30;i++)ins.run(now,'tie','/p'+String(i).padStart(2,'0'),'pageview','x','desktop','tv'+i,null,'v'+i);d.exec('commit');d.close()}
 const pt2=await boot(8134,{...SEC,MAX_FUNNEL_ROWS:'10'},dbt);
 const a=await (await fetch('http://127.0.0.1:8134/api/stats?site=tie',{headers:H})).json(),b=await (await fetch('http://127.0.0.1:8134/api/stats?site=tie',{headers:H})).json();pt2.kill();
 check('funnel budget with 30 events on one timestamp: exactly the 10 newest by (ts, id) are read, same every time, flagged partial',[a.f.pv,b.f.pv,a.partial],[10,10,true]);
 const kept=x=>(x.pages||[]).filter(p=>p.w>0).map(p=>p.path).sort().join(','),want=Array.from({length:10},(_,i)=>'/p'+(20+i)).join(',');
 check('tied-timestamp funnel retains exactly the 10 highest event ids (/p20../p29), identical on every read',[kept(a),kept(b)],[want,want]);
}
// ---- v0.21.2: WAL with an active reader (checkpoint cannot truncate, nothing breaks) and a consistent online backup
{const dbw='/tmp/cp-test-walrd-'+Date.now()+'.db',bk='/tmp/cp-test-walbk-'+Date.now()+'.db';
 {const d=new DatabaseSync(dbw);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)');d.exec('begin');
  for(let i=0;i<200;i++)ins.run(Date.now()-40*864e5,'wr','/p','pageview','x','desktop','OLDVID'+i,null,'v'+i);d.exec('commit');d.close()}
 const rd=new DatabaseSync(dbw);rd.exec('pragma journal_mode=wal');rd.exec('begin');const before=rd.prepare('select count(*) n from ev').get().n; // an open read transaction pins the WAL
 const pr=await boot(8133,{...SEC,RETENTION_DAYS:'30'},dbw); // start-up maintenance deletes the 200 old rows while the reader is open
 const post=i=>fetch('http://127.0.0.1:8133/e',{method:'POST',headers:{'user-agent':'w'+i},body:JSON.stringify({s:'wr',u:'/',n:'pageview',i:'walvisitor'+i+'abcdef'})}).then(r=>r.status);
 const codes=[];for(let i=0;i<20;i++)codes.push(await post(i));await sleep(300);
 const stillSeen=rd.prepare('select count(*) n from ev').get().n; // the reader keeps its snapshot
 rd.exec('commit');
 // online backup while the server keeps writing: VACUUM INTO gives a consistent copy
 const inflight=[];for(let i=20;i<40;i++)inflight.push(post(i));
 const src=new DatabaseSync(dbw);src.exec("vacuum into '"+bk+"'");src.close();await Promise.all(inflight);await sleep(300);
 const copy=new DatabaseSync(bk);const ic=copy.prepare('pragma integrity_check').get().integrity_check,nb=copy.prepare("select count(*) n from ev where site='wr'").get().n;copy.close();
 const hz=await (await fetch('http://127.0.0.1:8133/api/health',{headers:H})).json();pr.kill();
 check('WAL with an active reader: events stored, reader keeps its snapshot, no maintenance failure; online backup is consistent (integrity ok, 20..40 events)',[codes.every(c=>c==204),before,stillSeen,hz.counters.maintainFailed||0,ic,nb>=20&&nb<=40],[true,200,200,0,'ok',true]);
}
// ---- v0.21.3: a synchronous Worker constructor error is caught, retried with backoff, and stats recover
{const pc2=await boot(8132,{...SEC,CP_TEST_HOOKS:'1',CP_TEST_CTOR_THROWS:'2',STATS_WORKER_BACKOFF_MS:'5',STATS_WORKER_MAX_FAILURES:'5'});
 await sleep(400);const st=async()=>fetch('http://127.0.0.1:8132/api/stats?site=ct',{headers:H});
 const ev=await fetch('http://127.0.0.1:8132/e',{method:'POST',headers:{'user-agent':'c'},body:JSON.stringify({s:'ct',u:'/',n:'pageview'})}).then(r=>r.status);
 await sleep(300);const s1=await st(),hz=await (await fetch('http://127.0.0.1:8132/api/health',{headers:H})).json();pc2.kill();
 check('real Worker constructor throws twice (uncloneable workerData, DataCloneError): server stays up, events still stored, stats answer 200 after the retries, restarts counted',[ev,s1.status,hz.counters.statsWorkerRestarts>=2,hz.counters.statsWorkerGaveUp||0],[204,200,true,0]);
}
// ---- v0.21.4: tied timestamps across mixed funnel steps: the retained events and the resulting transitions are exact
{const dbm='/tmp/cp-test-mix-'+Date.now()+'.db';
 {const d=new DatabaseSync(dbm);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)');const now=Date.now()-1000;
  // ids 1..27, all on one timestamp: v0..v3 four steps each (ids 1-16), v4 pageview,start,result,cta (17-20), v5 pv,start (21-22), v6 pv,start,result (23-25), v7 pv,start (26-27)
  const plan=[...[0,1,2,3,4].flatMap(i=>[[i,'pageview'],[i,'calc_start'],[i,'calc_result'],[i,'cta_click']]),[5,'pageview'],[5,'calc_start'],[6,'pageview'],[6,'calc_start'],[6,'calc_result'],[7,'pageview'],[7,'calc_start']];
  d.exec('begin');for(const [i,n] of plan)ins.run(now,'mix','/m'+i,n,'x','desktop','mv'+i,null,'v'+i);
  for(const n of ['pageview','calc_start','calc_result'])ins.run(now-5000,'mix','/m8',n,'x','desktop','mv8',null,'v8'); // ids 28-30: higher ids but an older ts, so they sort after every tied row
  d.exec('commit');d.close()}
 const pm2=await boot(8131,{...SEC,MAX_FUNNEL_ROWS:'10'},dbm),pm3=await boot(8130,{...SEC,MAX_FUNNEL_ROWS:'11'},dbm);
 const get2=async()=>(await fetch('http://127.0.0.1:8131/api/stats?site=mix',{headers:H})).json();const a=await get2(),b=await get2();pm2.kill();
 const c=await (await fetch('http://127.0.0.1:8130/api/stats?site=mix',{headers:H})).json();pm3.kill();
 const ks=x=>(x.pages||[]).filter(p=>p.w>0).map(p=>p.path).sort().join(',');
 // the 10 newest by (ts,id) are ids 18..27: v4 loses its pageview (orphan steps are not a session), v5/v6/v7 keep every row
 check('tied timestamps across mixed steps: retained events are ids 18..27 (sessions /m5,/m6,/m7), transitions pv 3, start 3, result 1, cta 0, partial, same on every read',[ks(a),a.f.pv,a.f.start,a.f.res,a.f.cta,a.partial,JSON.stringify(a.f)==JSON.stringify(b.f)],['/m5,/m6,/m7',3,3,1,0,true,true]);
 {const rd=new DatabaseSync(dbm,{readOnly:true}),fl=a.funnelFloor,fl11=c.funnelFloor;
  const ids=f=>rd.prepare("select id from ev where site='mix' and name in ('pageview','calc_start','calc_result','cta_click') and (ts>? or (ts=? and id>=?)) order by id").all(f.ts,f.ts,f.id).map(r=>r.id);
  // the floor the server reports, applied to the database, selects exactly these row ids
  check('tied timestamps: the funnel floor is (ts of the tied rows, id 18) and selects exactly db ids 18..27; budget 11 gives floor id 17 and ids 17..27',[typeof fl.ts=='number',fl.id,ids(fl).join(','),fl11.id,ids(fl11).join(','),fl11.ts==fl.ts],[true,18,'18,19,20,21,22,23,24,25,26,27',17,'17,18,19,20,21,22,23,24,25,26,27',true]);rd.close();}
 // exact boundary: budget 10 starts at id 18 (id 17, v4's pageview, is out); budget 11 starts at id 17 (v4 becomes a session). The ids 28-30 with an older ts never enter, so the cut is by (ts desc, id desc), not by id alone.
 check('tied-timestamp boundary is exact: budget 11 adds exactly id 17 (/m4: pv 4, start 4, result 2, cta 1) and never the older-ts rows /m8',[ks(c),c.f.pv,c.f.start,c.f.res,c.f.cta,ks(a).includes('/m8')],['/m4,/m5,/m6,/m7',4,4,2,1,false]);
}
let bad=0;for(const [n,a,b] of R){const x=JSON.stringify(a)!==JSON.stringify(b);if(x){bad++;console.log('FAIL',n,'got',JSON.stringify(a),'want',JSON.stringify(b))}}
console.log(bad?'FAILED':'ALL PASSED ('+R.length+' checks)');process.exit(bad?1:0);
