// Tests, timing-sensitive part (event-loop stall and stats-worker responsiveness). `npm test` runs it alone, after the other parts, so parallel CPU load cannot disturb its bars.
import {spawn,spawnSync} from 'node:child_process';import fs from 'node:fs';import vm from 'node:vm';import {DatabaseSync} from 'node:sqlite';
const R=[];const check=(n,a,b)=>R.push([n,a,b]);const sleep=ms=>new Promise(r=>setTimeout(r,ms));
import crypto from 'node:crypto';
// Fresh random credentials every run: no secret literals live in the repo.
const SEC={TOKEN:crypto.randomBytes(24).toString('hex'),SECRET:crypto.randomBytes(24).toString('hex'),MAX_EVENTS_PER_VISITOR_DAY:'0',PATH_ALLOW:'*'};
const boot=async(port,env,db)=>{const p=spawn('node',['--no-warnings','--experimental-sqlite','server.mjs'],{env:{...process.env,PORT:String(port),STATS_CACHE_SECONDS:'0',DB:db||'/tmp/cp-test-'+port+'-'+Date.now()+'.db',...env},stdio:['ignore','ignore','ignore']});for(let i=0;i<150;i++){await sleep(100);if(await fetch('http://127.0.0.1:'+port+'/').then(()=>true,()=>false))break}await sleep(150);return p}; // wait until the port answers (a loaded box can take seconds), not a fixed sleep
const GPX=crypto.randomBytes(16).toString('hex'),PX={'x-proxy-secret':GPX};
const H={authorization:'Bearer '+SEC.TOKEN};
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
// ---- v0.21: dashboard queries run in a worker thread: events and health stay responsive during a slow stats call
{const dbw='/tmp/cp-test-statsload-'+Date.now()+'.db';
 {const d=new DatabaseSync(dbw);d.exec('create table ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text,vis text)');
  const ins=d.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)');
  d.exec('begin');const now=Date.now();
  for(let i=0;i<150000;i++){const v='v'+(i%30000);ins.run(now-(i%5000)*1000,'big','/p'+(i%40),i%7==0?'calc_start':i%11==0?'calc_result':'pageview','https://r'+(i%90)+'.example/','desktop',v,null,'vis'+(i%60000))}
  d.exec('commit');d.close()}
 let first=null;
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
 if(attempt==0)first={worst,lag:hz.loop_lag_ms.max};
 const over=!(worst<600&&hz.loop_lag_ms.max<600);
 if(attempt==0&&over){pw.kill();await sleep(300);console.log('  (FIRST ATTEMPT OVER THE 600 ms BAR: '+worst+' ms health, '+hz.loop_lag_ms.max+' ms loop lag. This fails the test. One more run on a fresh server follows only to classify it as a flake or a regression.)');continue}
 if(attempt==1)console.log('  (classification: the fresh-server rerun gave '+worst+' ms health, '+hz.loop_lag_ms.max+' ms loop lag: '+(over?'REGRESSION, both runs over the bar':'FLAKE, the first run was a slow outlier; still reported as a failure')+')');
 // the bar applies to the FIRST attempt only; a passing rerun never turns a failed first attempt into a pass
 check('stats in a worker: events stored (204) while stats run, the bounded queue answers 503 beyond '+2+'; FIRST attempt: health under 600 ms and loop lag under 600 ms (a retry only classifies a miss, it cannot pass it)',[ec.every(c=>c==204),sc.filter(c=>c==200).length>=2,sc.filter(c=>c==503).length>=1,sc.every(c=>c==200||c==503),first.worst<600,first.lag<600],[true,true,true,true,true,true]);
 pw.kill();break}
}
let bad=0;for(const [n,a,b] of R){const x=JSON.stringify(a)!==JSON.stringify(b);if(x){bad++;console.log('FAIL',n,'got',JSON.stringify(a),'want',JSON.stringify(b))}}
console.log(bad?'FAILED':'ALL PASSED ('+R.length+' checks)');process.exit(bad?1:0);
