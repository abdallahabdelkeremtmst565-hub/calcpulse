// Tests: starts the server, sends events, checks stats, ordered funnel, input ranges, auth, escaping. Run: npm test
import {spawn} from 'node:child_process';
const db='/tmp/calcpulse-test-'+Date.now()+'.db',U='http://127.0.0.1:8199',TOK='test-token';
const p=spawn('node',['--no-warnings','server.mjs'],{env:{...process.env,PORT:'8199',DB:db,CPC:'0.5',TOKEN:TOK},stdio:'inherit'});
await new Promise(r=>setTimeout(r,1200));
const post=(b,ip,ua='t')=>fetch(U+'/e',{method:'POST',headers:{'x-forwarded-for':ip,'user-agent':ua},body:JSON.stringify({s:'t',w:1200,...b})});
const H={authorization:'Bearer '+TOK};
// 10 visitors on /loan: all view, 7 start, 5 finish, 2 of those click an offer, 2 quit at "rate"
for(let i=0;i<10;i++){const ip='1.1.1.'+i;await post({u:'/loan',n:'pageview',r:'https://google.com/'},ip);
 if(i<7)await post({u:'/loan',n:'calc_start'},ip);
 if(i<5)await post({u:'/loan',n:'calc_result',p:{balance:5200}},ip);
 else if(i<7)await post({u:'/loan',n:'field_exit',p:{field:'rate'}},ip);
 if(i<2)await post({u:'/loan',n:'cta_click',p:{offer:'card-a'}},ip)}
// out-of-order visitors must not count: result with no pageview or start, offer click before the result
await post({u:'/loan',n:'calc_result'},'2.2.2.2');
await post({u:'/loan',n:'pageview'},'3.3.3.3');await post({u:'/loan',n:'calc_start'},'3.3.3.3');await post({u:'/loan',n:'cta_click'},'3.3.3.3');await post({u:'/loan',n:'calc_result'},'3.3.3.3');
// bots, unknown events, junk are dropped
await post({u:'/loan',n:'pageview'},'9.9.9.9','Googlebot/2.1');
await post({u:'/loan',n:'drop table'},'9.9.9.8');
await post({u:'/<script>alert(1)</script>',n:'pageview'},'9.9.9.7');
// numeric string is bucketed, free text and emails are dropped, negatives do not crash
await post({u:'/rt',n:'calc_result',p:{balance:'5200',email:'a@b.com',note:'hello',debt:-50,junk:'12abc'}},'4.4.4.4');
await new Promise(r=>setTimeout(r,300));
const s=await (await fetch(U+'/api/stats?site=t',{headers:H})).json();
const pg=s.pages.find(x=>x.path=='/loan');
const csv=await (await fetch(U+'/export.csv?site=t',{headers:H})).text();
const rt=s.buckets.find(b=>b.path=='/rt');
const ok=[
 ['pageviews counted, bot and bad event dropped',s.tot.pv,12],
 ['/loan started (ordered)',pg.start,8],
 ['/loan finished (ordered, result before start excluded)',pg.calcs,6],
 ['offer clicks raw (revenue base)',pg.clicks,3],
 ['ordered funnel finish',s.f.res,6],
 ['ordered funnel offer click (click before result excluded)',s.f.cta,2],
 ['top quit field',s.fields[0].f,'rate'],
 ['balance stored as range',s.buckets.some(b=>b.props.includes('"balance":"5000+"')),true],
 ['numeric string bucketed',rt&&rt.props,'{"balance":"5000+","debt":"negative"}'],
 ['email and free text never stored',/a@b\.com|hello|12abc/.test(csv),false],
 ['script path not stored',/<script>/.test(csv),false],
 ['no token is 401',(await fetch(U+'/api/stats?site=t')).status,401],
 ['wrong token is 401',(await fetch(U+'/api/stats?site=t',{headers:{authorization:'Bearer nope'}})).status,401],
 ['csv without token is 401',(await fetch(U+'/export.csv?site=t')).status,401],
 ['dashboard page sends CSP',(await fetch(U+'/')).headers.get('content-security-policy')!=null,true],
];
let bad=0;for(const [n,a,b] of ok)if(a!==b){bad++;console.log('FAIL',n,'got',a,'want',b)}
console.log(bad?'FAILED':'ALL PASSED ('+ok.length+' checks)');p.kill();process.exit(bad?1:0);
