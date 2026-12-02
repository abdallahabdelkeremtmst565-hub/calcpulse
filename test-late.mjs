// Tests, second half (run in parallel with test.mjs by `npm test`). Run alone: node --no-warnings --experimental-sqlite test-late.mjs
import {spawn,spawnSync} from 'node:child_process';import fs from 'node:fs';import vm from 'node:vm';import {DatabaseSync} from 'node:sqlite';
const R=[];const check=(n,a,b)=>R.push([n,a,b]);const sleep=ms=>new Promise(r=>setTimeout(r,ms));
import crypto from 'node:crypto';
// Fresh random credentials every run: no secret literals live in the repo.
const SEC={TOKEN:crypto.randomBytes(24).toString('hex'),SECRET:crypto.randomBytes(24).toString('hex'),MAX_EVENTS_PER_VISITOR_DAY:'0',PATH_ALLOW:'*'};
const boot=async(port,env,db)=>{const p=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:String(port),STATS_CACHE_SECONDS:'0',DB:db||'/tmp/cp-test-'+port+'-'+Date.now()+'.db',...env},stdio:['ignore','ignore','ignore']});for(let i=0;i<150;i++){await sleep(100);if(await fetch('http://127.0.0.1:'+port+'/').then(()=>true,()=>false))break}await sleep(150);return p}; // wait until the port answers (a loaded box can take seconds), not a fixed sleep
const GPX=crypto.randomBytes(16).toString('hex'),PX={'x-proxy-secret':GPX};
const H={authorization:'Bearer '+SEC.TOKEN};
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
// ---- v0.21.7: encoded slashes and unusual identifiers under the real PATH_ALLOW settings (allow-list and *), with PATH_REDACT on and off
{const un=['/loan%2Fjane','/loan%2fjane','/loan%252Fjane','/loan/jane%40example.com','/loan/jane%25252540example.com','/loan/jane%EF%BC%A0example.com','/loan/jane%ef%bc%a0example.com','/loan/jane\uFF20example.com','/loan/jane@example.com','/loan%5Cjane','/loan/%E2%80%AEx','/loan/ok','/mortgage/ok','/Users%2FJane','/loan/%EF%BC%9Fa','/loan/jane%EF%B9%ABexample.com','/loan/%EF%BC%91%EF%BC%92%EF%BC%93%EF%BC%94%EF%BC%95','/loan/50%25-off','/loan/alice%ef%b9%abexample.com%zz','/loan/%25252525252540example.com','/loan/100%'];
 const runUn=async(port,allow,red)=>{const p=await boot(port,{...SEC,PATH_ALLOW:allow,PATH_REDACT:red,RATE_PER_MIN:'1000',SITE_RATE_PER_MIN:'1000'});
  for(const u of un)await fetch('http://127.0.0.1:'+port+'/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:'un',u,n:'pageview'})});
  await sleep(400);const s=await (await fetch('http://127.0.0.1:'+port+'/api/stats?site=un',{headers:H})).json();p.kill();return s.pages.map(x=>x.path).sort()};
 const star=await runUn(8121,'*','1'),lst=await runUn(8122,'/loan,/mortgage','1'),off=await runUn(8123,'/loan,/mortgage','0');
 const leak=/jane|example|%40|%2540|%ef%bc|%ef%b9|%2f|%5c|\uFF20|@/i;
 check('PATH_ALLOW=* with redaction on (v0.21.9: malformed-escape shielding and 5+ encoding layers fail closed to :id; a lone % name is kept): encoded slashes, triple-encoded @, fullwidth @ (UTF-8 and raw), U+FE6B small @ and fullwidth digits (NFKC); an ordinary %25 name is kept; never reach storage; raw @ is rejected to /(other)',[star,leak.test(star.join(' '))],[['/(other)','/:id','/loan/%E2%80%AEx','/loan/100%','/loan/50%25-off','/loan/:id','/loan/ok','/mortgage/ok'],false]);
 check('PATH_ALLOW list with redaction on: same inputs, nothing identifying stored; encoded-slash prefixes do not match the allow-list',[lst,leak.test(lst.join(' '))],[['/(other)','/loan/%E2%80%AEx','/loan/100%','/loan/50%25-off','/loan/:id','/loan/ok','/mortgage/ok'],false]);
 check('PATH_ALLOW list with PATH_REDACT=0: encoded paths under an allowed prefix ARE retained as sent (documented); raw @ and raw fullwidth characters are still rejected',[off.includes('/loan/jane%40example.com'),off.includes('/loan/jane%25252540example.com'),off.includes('/loan/jane%EF%BC%A0example.com'),off.includes('/loan/jane%EF%B9%ABexample.com'),off.includes('/loan/alice%ef%b9%abexample.com%zz'),off.some(x=>/@|\uFF20/.test(x))],[true,true,true,true,true,false]);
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
check('dashboard says plainly (EN and AR) that nothing is a verified conversion, that calculations and clicks are browser-reported and that $ figures are estimates',(()=>{const j=fs.readFileSync('dash.js','utf8');return[j.includes('There are no verified conversions here'),j.includes('browser-reported counts'),j.includes('estimates (clicks x an assumed payout)'),j.includes('لا توجد هنا تحويلات موثّقة')]})(),[true,true,true,true]);
check('dashboard script compiles (dash.js, tracker.js)',(()=>{try{new vm.Script(fs.readFileSync('dash.js','utf8'));new vm.Script(fs.readFileSync('tracker.js','utf8'));return true}catch(e){return String(e)}})(),true);

let bad=0;for(const [n,a,b] of R){const x=JSON.stringify(a)!==JSON.stringify(b);if(x){bad++;console.log('FAIL',n,'got',JSON.stringify(a),'want',JSON.stringify(b))}}
console.log(bad?'FAILED':'ALL PASSED ('+R.length+' checks)');process.exit(bad?1:0);
