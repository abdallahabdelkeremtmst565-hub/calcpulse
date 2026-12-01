// Smoke test: starts the server, sends events, checks the stats API. Run: npm test
import {spawn} from 'node:child_process';
const db='/tmp/calcpulse-test-'+Date.now()+'.db';
const p=spawn('node',['--no-warnings','server.mjs'],{env:{...process.env,PORT:'8199',DB:db,CPC:'0.5'},stdio:'inherit'});
await new Promise(r=>setTimeout(r,1200));
const post=(b,ip)=>fetch('http://127.0.0.1:8199/e',{method:'POST',headers:{'x-forwarded-for':ip,'user-agent':'t'},body:JSON.stringify({s:'t',w:1200,...b})});
for(let i=0;i<10;i++){const ip='1.1.1.'+i;await post({u:'/loan',n:'pageview',r:'https://google.com/'},ip);
 if(i<7)await post({u:'/loan',n:'calc_start'},ip);
 if(i<5)await post({u:'/loan',n:'calc_result',p:{balance:5200}},ip);
 else if(i<7)await post({u:'/loan',n:'field_exit',p:{field:'rate'}},ip);
 if(i<2)await post({u:'/loan',n:'cta_click'},ip)}
await fetch('http://127.0.0.1:8199/e',{method:'POST',headers:{'x-forwarded-for':'9.9.9.9','user-agent':'Googlebot/2.1'},body:JSON.stringify({s:'t',u:'/loan',n:'pageview'})});
const s=await (await fetch('http://127.0.0.1:8199/api/stats?site=t')).json();
const pg=s.pages[0];const ok=[[s.tot.pv,10],[pg.start,7],[pg.calcs,5],[pg.clicks,2],[pg.rev,1],[s.fields[0].f,'rate'],[s.buckets[0].props.includes('balance:5000+'),true]];
let bad=0;for(const [a,b] of ok)if(a!==b){bad++;console.log('FAIL',a,'!=',b)}
console.log(bad?'FAILED':'ALL PASSED ('+ok.length+' checks)');p.kill();process.exit(bad?1:0);
