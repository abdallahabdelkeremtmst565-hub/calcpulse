// Tests, third part (run in parallel with test.mjs and test-late.mjs by `npm test`).
import {spawn,spawnSync} from 'node:child_process';import fs from 'node:fs';import vm from 'node:vm';import {DatabaseSync} from 'node:sqlite';
const R=[];const check=(n,a,b)=>R.push([n,a,b]);const sleep=ms=>new Promise(r=>setTimeout(r,ms));
import crypto from 'node:crypto';
// Fresh random credentials every run: no secret literals live in the repo.
const SEC={TOKEN:crypto.randomBytes(24).toString('hex'),SECRET:crypto.randomBytes(24).toString('hex'),MAX_EVENTS_PER_VISITOR_DAY:'0',PATH_ALLOW:'*'};
const boot=async(port,env,db)=>{const p=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:String(port),STATS_CACHE_SECONDS:'0',DB:db||'/tmp/cp-test-'+port+'-'+Date.now()+'.db',...env},stdio:['ignore','ignore','ignore']});for(let i=0;i<150;i++){await sleep(100);if(await fetch('http://127.0.0.1:'+port+'/').then(()=>true,()=>false))break}await sleep(150);return p}; // wait until the port answers (a loaded box can take seconds), not a fixed sleep
const GPX=crypto.randomBytes(16).toString('hex'),PX={'x-proxy-secret':GPX};
const H={authorization:'Bearer '+SEC.TOKEN};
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
 {// Independent oracle: a plain JS model of the funnel, not the server's SQL. It sorts the rows by (ts desc, id desc), keeps the first N,
  // and replays the visit rules (pageview opens a visit, start after it, result after a start, cta after a result) over the kept rows.
  const rd=new DatabaseSync(dbm,{readOnly:true}),rows=rd.prepare("select id,ts,path,name,vid from ev where site='mix'").all();rd.close();
  const model=N=>{const kept=[...rows].sort((x,y)=>y.ts-x.ts||y.id-x.id).slice(0,N),ord=[...kept].sort((x,y)=>x.ts-y.ts||x.id-y.id),vis={};
   for(const r of ord){const k=r.vid+'|'+r.path;if(r.name=='pageview')vis[k]={s:0,r:0,c:0,p:r.path};else{const v=vis[k];if(!v)continue;if(r.name=='calc_start')v.s=1;else if(r.name=='calc_result'&&v.s)v.r=1;else if(r.name=='cta_click'&&v.r)v.c=1}}
   const V=Object.values(vis);return{ids:kept.map(r=>r.id).sort((x,y)=>x-y).join(','),last:kept[kept.length-1].id,f:[V.length,V.filter(v=>v.s).length,V.filter(v=>v.r).length,V.filter(v=>v.c).length],paths:V.map(v=>v.p).sort().join(',')}};
  const m10=model(10),m11=model(11);
  check('tie oracle (independent JS model): budget 10 keeps db ids 18..27, funnel [3,3,1,0] on /m5,/m6,/m7; the server reports the same floor id and the same funnel',[m10.ids,m10.f,m10.paths,a.funnelFloor.id==m10.last,[a.f.pv,a.f.start,a.f.res,a.f.cta],ks(a)],['18,19,20,21,22,23,24,25,26,27',[3,3,1,0],'/m5,/m6,/m7',true,[3,3,1,0],'/m5,/m6,/m7']);
  check('tie oracle: budget 11 keeps db ids 17..27, funnel [4,4,2,1] on /m4../m7; the server matches',[m11.ids,m11.f,m11.paths,c.funnelFloor.id==m11.last,[c.f.pv,c.f.start,c.f.res,c.f.cta],ks(c)],['17,18,19,20,21,22,23,24,25,26,27',[4,4,2,1],'/m4,/m5,/m6,/m7',true,[4,4,2,1],'/m4,/m5,/m6,/m7']);}
 // exact boundary: budget 10 starts at id 18 (id 17, v4's pageview, is out); budget 11 starts at id 17 (v4 becomes a session). The ids 28-30 with an older ts never enter, so the cut is by (ts desc, id desc), not by id alone.
 check('tied-timestamp boundary is exact: budget 11 adds exactly id 17 (/m4: pv 4, start 4, result 2, cta 1) and never the older-ts rows /m8',[ks(c),c.f.pv,c.f.start,c.f.res,c.f.cta,ks(a).includes('/m8')],['/m4,/m5,/m6,/m7',4,4,2,1,false]);
}
let bad=0;for(const [n,a,b] of R){const x=JSON.stringify(a)!==JSON.stringify(b);if(x){bad++;console.log('FAIL',n,'got',JSON.stringify(a),'want',JSON.stringify(b))}}
console.log(bad?'FAILED':'ALL PASSED ('+R.length+' checks)');process.exit(bad?1:0);
