// CalcPulse load scenarios. Synthetic data only, local instance it starts itself.
// Usage (from the repo root): node loadtest.mjs   (CACHE=0 disables the stats cache)
import {spawn} from 'node:child_process';import fs from 'node:fs';import crypto from 'node:crypto';
const TOK=crypto.randomBytes(24).toString('hex'),SEC=crypto.randomBytes(24).toString('hex'),PORT=8096,U='http://127.0.0.1:'+PORT;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const DB='/tmp/load-cp-'+Date.now()+'.db';
const srv=spawn('node',['--no-warnings','--experimental-sqlite',new URL('./server.mjs',import.meta.url).pathname],{cwd:new URL('.',import.meta.url).pathname,env:{...process.env,TOKEN:TOK,SECRET:SEC,PORT:String(PORT),DB,RATE_PER_MIN:'10000000',SITE_RATE_PER_MIN:'10000000',MAX_EVENTS_PER_SITE_DAY:'100000000',MAX_EVENTS_PER_VISITOR_DAY:'0',PATH_ALLOW:'*',IP_SHARE_PCT:'100',STATS_CACHE_SECONDS:process.env.CACHE||'30',ALLOW_BOTS:'1'},stdio:'ignore'});
await sleep(1500);
const rss=()=>{try{return +fs.readFileSync('/proc/'+srv.pid+'/status','utf8').match(/VmRSS:\s+(\d+)/)[1]/1024}catch{return -1}};
const cpu=()=>{const s=fs.readFileSync('/proc/'+srv.pid+'/stat','utf8').split(' ');return (+s[13]+ +s[14])/100};
const pct=(a,p)=>a.length?a.slice().sort((x,y)=>x-y)[Math.min(a.length-1,Math.floor(a.length*p))]:0;
const H={authorization:'Bearer '+TOK};
const ev=(site,n,i)=>fetch(U+'/e',{method:'POST',headers:{'user-agent':'t'},body:JSON.stringify({s:site,u:'/calc'+(i%5),n,i:'v'+i,r:'https://r'+(i%20)+'.example/',w:i%2?400:1200})});
async function timed(fn,lat,err){const t=Date.now();try{const r=await fn();if(r.status>=400)err.n++; await r.arrayBuffer()}catch{err.n++}lat.push(Date.now()-t)}
async function scenario(name,users,perUser,extra){
  const lat=[],err={n:0},slat=[],serr={n:0};const c0=cpu(),t0=Date.now();let maxrss=rss();
  const tick=setInterval(()=>{maxrss=Math.max(maxrss,rss())},100);
  const stop={v:false};
  const dash=extra?(async()=>{while(!stop.v){await timed(()=>fetch(U+'/api/stats?site=load',{headers:H}),slat,serr);await sleep(250)}})():null;
  await Promise.all(Array.from({length:users},async(_,u)=>{
    for(let k=0;k<perUser;k++){const n=['pageview','calc_start','calc_result','cta_click'][k%4];await timed(()=>ev('load',n,u),lat,err);}
  }));
  stop.v=true;if(dash)await dash;clearInterval(tick);
  const secs=(Date.now()-t0)/1000;
  console.log(JSON.stringify({scenario:name,users,requests:users*perUser,secs:+secs.toFixed(1),rps:Math.round(users*perUser/secs),ingest_ms:{p50:pct(lat,.5),p95:pct(lat,.95),p99:pct(lat,.99),max:Math.max(...lat)},errors:err.n,...(extra?{dashboard_ms:{n:slat.length,p50:pct(slat,.5),p95:pct(slat,.95),max:Math.max(...slat)},dash_errors:serr.n}:{}),cpu_s:+(cpu()-c0).toFixed(1),rss_mb:Math.round(maxrss)}));
}
for(const users of [10,50,200,1000])await scenario('ingest burst',users,10);
await scenario('ingest 200 users + dashboard polling every 250 ms',200,40,true);
// breaking point: ramp
for(const users of [2000,4000]){try{await scenario('ramp',users,5)}catch(e){console.log('ramp failed at',users,String(e).slice(0,120));break}}
const health=await (await fetch(U+'/api/health',{headers:H})).json();
console.log('final health',JSON.stringify({db_mb:health.db_mb,counters:health.counters}));
srv.kill();
