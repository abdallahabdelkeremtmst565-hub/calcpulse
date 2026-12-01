import http from 'node:http';import fs from 'node:fs';import crypto from 'node:crypto';import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync(process.env.DB||'calcpulse.db');
db.exec(`create table if not exists ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text);create index if not exists i1 on ev(site,ts);`);
try{db.exec('alter table ev add column vis text')}catch{} // visit id (salted hash), added in v0.5
const CPC=Number(process.env.CPC||0.5); // assumed value of one offer click, USD
const TOKEN=process.env.TOKEN||'',SECRET=process.env.SECRET||'';
const weak=v=>v.length<16||new Set(v).size<10||/^(.{1,4})\1+$/.test(v)||/change.?me|password|secret|token|admin|qwerty|12345|letmein|example/i.test(v); // too short, too few distinct characters, a repeated pattern, or a common word
if(weak(TOKEN)||weak(SECRET)||TOKEN===SECRET){console.error('Refusing to start: TOKEN and SECRET must each be at least 16 characters with at least 10 distinct characters, no repeated pattern or common word, and different from each other. Example: TOKEN=$(openssl rand -hex 24) SECRET=$(openssl rand -hex 24)');process.exit(1)}
const TRUST_PROXY=process.env.TRUST_PROXY=='1'; // only behind a proxy that sets X-Forwarded-For itself
const RATE=Number(process.env.RATE_PER_MIN||120),MAXBODY=4096;
const clientIp=q=>TRUST_PROXY?(String(q.headers['x-forwarded-for']||'').split(',').pop().trim()||q.socket.remoteAddress):q.socket.remoteAddress;
let hits=new Map();setInterval(()=>hits=new Map(),6e4).unref();
const limited=ip=>{if(hits.size>20000)hits.clear();const n=(hits.get(ip)||0)+1;hits.set(ip,n);return n>RATE};
const allow=k=>process.env[k]?new Set(process.env[k].split(',').filter(Boolean)):null; // FIELDS / OFFERS: allowed values
const ALLOW={field:allow('FIELDS'),offer:allow('OFFERS')}; // explicit allowlists. With no list set, text values for that key are not stored at all.
const val=(site,k,v)=>{v=clean(v).toLowerCase();if(!v||!ALLOW[k])return null;return ALLOW[k].has(v)?v:'(other)'};
const RETENTION_DAYS=Number(process.env.RETENTION_DAYS||90);
const purge=()=>db.prepare('delete from ev where ts<?').run(Date.now()-RETENTION_DAYS*864e5);purge();setInterval(purge,36e5).unref();
const SITES=process.env.SITES?new Set(process.env.SITES.split(',')):null; // optional: only accept these site ids
const NAMES=new Set(['pageview','calc_start','calc_result','cta_click','field_exit','tile_click',...(process.env.EXTRA_EVENTS||'').split(',').filter(Boolean)]);
const authed=(q,u)=>{const a=(q.headers.authorization||'').replace(/^Bearer /,'');const x=Buffer.from(a),y=Buffer.from(TOKEN);return x.length==y.length&&crypto.timingSafeEqual(x,y)};
const clean=(v,n=40)=>String(v).replace(/[^\p{L}\p{N} _.:\/-]/gu,'').slice(0,n);
const NUM=/^-?\d{1,15}(\.\d{1,6})?$/;
const bucket=(k,v)=>{v=Number(v);if(!Number.isFinite(v))return null;if(v<0)return k+':negative';const e=[0,1,10,100,1e3,5e3,1e4,25e3,5e4,1e5,1e6];let b=0;for(const x of e)if(v>=x)b=x;return k+':'+b+'+'};
const salt=()=>crypto.createHash('sha256').update('daily'+new Date().toISOString().slice(0,10)+SECRET).digest('hex');
const SEC={'x-content-type-options':'nosniff','x-frame-options':'DENY','referrer-policy':'no-referrer','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; connect-src 'self'; frame-ancestors 'none'"};
http.createServer((q,r)=>{const u=new URL(q.url,'http://x');
 if(u.pathname=='/api/stats'||u.pathname=='/export.csv'){if(!authed(q,u)){r.writeHead(401,{'content-type':'text/plain',...SEC});return r.end('token required')}}
 if(u.pathname=='/t.js'){r.writeHead(200,{'content-type':'text/javascript','access-control-allow-origin':'*'});return r.end(fs.readFileSync('tracker.js'))}
 if(u.pathname=='/e'&&q.method=='POST'){const ip=clientIp(q);if(limited(ip)){r.writeHead(429,{'retry-after':'60'});return r.end()}
  let b='',n=0,dead=0;q.on('data',c=>{if(dead)return;n+=c.length;if(n>MAXBODY){dead=1;r.writeHead(413,{connection:'close'});r.end();q.destroy();return}b+=c});q.on('end',()=>{if(dead)return;let row=null;try{if(/bot|crawl|spider|slurp|curl|wget|python-requests|headless|lighthouse|preview/i.test(q.headers['user-agent']||'')&&!process.env.ALLOW_BOTS){r.writeHead(204);return r.end()}const j=JSON.parse(b);
   if(!NAMES.has(j.n))throw 0;const site=String(j.s||'');if(!/^[\w.-]{1,40}$/.test(site)||(SITES&&!SITES.has(site)))throw 0;
   const path=/^\/[\w\-./%~]{0,119}$/.test(String(j.u))?String(j.u):'/(other)';
   // privacy: no IP/UA stored; visitor id = daily-rotating salted hash, never persisted raw
   const vid=crypto.createHash('sha256').update(salt()+ip+(q.headers['user-agent']||'')).digest('hex').slice(0,12);
   const vis=/^[a-z0-9]{8,32}$/.test(String(j.i||''))?crypto.createHash('sha256').update(salt()+vid+j.i).digest('hex').slice(0,10):'';
   let ref='';try{ref=j.r?new URL(j.r).hostname.slice(0,60):''}catch{}
   // property allowlist: text only for 'field' and 'offer'; any other key must be numeric (number or numeric string) and is stored as a range only
   const P={};if(j.p&&typeof j.p=='object')for(const [k,v] of Object.entries(j.p).slice(0,8)){if(!/^[A-Za-z_][A-Za-z0-9_]{0,29}$/.test(k))continue;
     if(k=='field'||k=='offer'){if(typeof v=='string'){const t=val(site,k,v);if(t)P[k]=t}}
     else if(typeof v=='number'||(typeof v=='string'&&NUM.test(v.trim()))){const bk=bucket(k,v);if(bk){const [a,c]=bk.split(':');P[a]=c}}}
   const props=Object.keys(P).length?JSON.stringify(P):null;
   row=[Date.now(),site,path,j.n,ref||'(direct)',Number(j.w)<640?'mobile':'desktop',vid,props,vis]}catch(e){}
   // invalid or filtered events get 204 (nothing to retry). A failed database write gets 500 so the failure is visible and logged.
   if(row){try{db.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)').run(...row)}catch(e){console.error('db write failed:',e.code||e.message);r.writeHead(500,{'access-control-allow-origin':'*','retry-after':'30'});return r.end()}}
   r.writeHead(204,{'access-control-allow-origin':'*'});r.end()});return}
 if(u.pathname=='/api/stats'){const s=u.searchParams.get('site')||'';const g=(sql,...a)=>db.prepare(sql).all(s,...a);const day=864e5,now=Date.now();
  const tot=g("select count(*) pv,count(distinct vid) visitors from ev where site=? and name='pageview'")[0];
  const day_=ts=>new Date(ts).toISOString().slice(0,10);const DAY={},SRCV={},DEVV={};
  const pv=g("select path,count(*) n,count(distinct vid) v from ev where site=? and name='pageview' group by path order by n desc");
  const cnt=n=>Object.fromEntries(g("select path,count(*) n from ev where site=? and name='"+n+"' group by path").map(e=>[e.path,e.n]));
  const ck=cnt('cta_click');
  // ordered funnel per visit: every pageview opens a new visit for that visitor and page; calc_start, calc_result and cta_click attach to the latest visit, in that order only
  const of={};const cur={};for(const e of g("select vid,vis,path,name,ref,dev,ts from ev where site=? and name in ('pageview','calc_start','calc_result','cta_click') order by ts,id")){const k=e.vid+'|'+(e.vis||'')+'|'+e.path,o=of[e.path]??={sess:0,start:0,res:0,cta:0};
   if(e.name=='pageview'){o.sess++;cur[k]={ref:e.ref,dev:e.dev};(DAY[day_(e.ts)]??={d:day_(e.ts),pv:0,calcs:0}).pv++;continue}const c=cur[k];if(!c)continue;
   // every figure below counts a finished visit once, however many calc_result events it sent
   if(e.name=='calc_start'&&!c.s){c.s=1;o.start++}else if(e.name=='calc_result'&&c.s&&!c.r){c.r=1;o.res++;(DAY[day_(e.ts)]??={d:day_(e.ts),pv:0,calcs:0}).calcs++;SRCV[c.ref]=(SRCV[c.ref]||0)+1;DEVV[c.dev]=(DEVV[c.dev]||0)+1}else if(e.name=='cta_click'&&c.r&&!c.c){c.c=1;o.cta++}}
  const series=Object.values(DAY).sort((a,b)=>a.d<b.d?-1:1);
  const O=p=>of[p]||{sess:0,start:0,res:0,cta:0};
  const pages=pv.map(p=>({path:p.path,n:p.n,v:p.v,start:O(p.path).start,calcs:O(p.path).res,clicks:ck[p.path]||0,use:+(O(p.path).res/Math.max(O(p.path).sess,1)*100).toFixed(1),calc:O(p.path).start>0,rev:+((ck[p.path]||0)*CPC).toFixed(2),rpk:+((ck[p.path]||0)*CPC/p.v*1000).toFixed(2)}));
  const fields=g("select path,json_extract(props,'$.field') f,count(*) n from ev where site=? and name='field_exit' group by path,f order by n desc limit 6");
  const src=g("select ref, count(*) n, count(distinct vid) v, sum(name='cta_click') k from ev where site=? and name in ('pageview','calc_result','cta_click') group by ref order by n desc").map(x=>{const pvn=g("select count(*) n from ev where site=? and name='pageview' and ref=? and path in (select distinct path from ev where site=? and name in ('calc_start','calc_result'))",x.ref,s)[0].n;return {ref:x.ref,n:g("select count(*) n from ev where site=? and name='pageview' and ref=?",x.ref)[0].n,calcs:SRCV[x.ref]||0,use:pvn?+((SRCV[x.ref]||0)/pvn*100).toFixed(1):0,clicks:x.k}});
  const dev=g("select dev,count(*) n from ev where site=? and name='pageview' group by dev").map(x=>({dev:x.dev,n:x.n,c:DEVV[x.dev]||0}));
  const buckets=g("select path,props,count(*) n from ev where site=? and name='calc_result' group by path,props order by n desc limit 8");
  const OV=Object.values(of),f={pv:OV.reduce((a,x)=>a+x.sess,0),start:OV.reduce((a,x)=>a+x.start,0),res:OV.reduce((a,x)=>a+x.res,0),cta:OV.reduce((a,x)=>a+x.cta,0)};
  // insights
  const ins=[];const wp=pages.filter(p=>p.n>=30&&p.calc);
  const bestRev=[...pages].sort((a,b)=>b.rev-a.rev)[0];if(bestRev&&bestRev.rev>0)ins.push({t:'good',m:`${bestRev.path} earns the most from offer clicks: $${bestRev.rev} (${bestRev.rpk} per 1,000 visitors). Keep the offer slot here.`});
  const worst=[...wp].sort((a,b)=>(a.calcs/a.n)-(b.calcs/b.n))[0];if(worst)ins.push({t:'warn',m:`${worst.path}: only ${worst.use}% of visitors finish a calculation. Check the form above the fold.`});
  const startDrop=[...wp].sort((a,b)=>((b.start-b.calcs)/Math.max(b.start,1))-((a.start-a.calcs)/Math.max(a.start,1)))[0];if(startDrop&&startDrop.start)ins.push({t:'warn',m:`${startDrop.path}: ${startDrop.start-startDrop.calcs} people start but do not finish (${Math.round((startDrop.start-startDrop.calcs)/startDrop.start*100)}% drop). Look for a confusing field or error.`});
  const bs=[...src].filter(x=>x.n>=15).sort((a,b)=>b.use-a.use)[0];if(bs)ins.push({t:'good',m:`Best source by quality: ${bs.ref} (${bs.use}% use a calculator). Write more content for this channel.`});
  const mob=dev.find(d=>d.dev=='mobile'),desk=dev.find(d=>d.dev=='desktop');if(mob&&desk){const mu=mob.c/(mob.n-mob.c),du=desk.c/(desk.n-desk.c);if(mu<du*.85)ins.push({t:'warn',m:`Mobile finishes calculations ${Math.round((1-mu/du)*100)}% less than desktop. Test the calculator on a phone.`})}
  const last=series.slice(-1)[0],prev=series.slice(-8,-1);if(last&&prev.length){const avg=prev.reduce((a,x)=>a+x.pv,0)/prev.length;const ch=Math.round((last.pv/avg-1)*100);ins.push({t:Math.abs(ch)>=30?(ch<0?'alert':'good'):'info',m:`Alert check: the latest day had ${last.pv} views vs ${Math.round(avg)} 7-day average (${ch>=0?'+':''}${ch}%).`})}
  if(fields.length)ins.push({t:'warn',m:`Most people quit at field "${fields[0].f}" on ${fields[0].path} (${fields[0].n} exits). Simplify or add a hint there.`});r.writeHead(200,{'content-type':'application/json','cache-control':'no-store',...SEC});return r.end(JSON.stringify({tot,series,pages,src,dev,buckets,fields,f,ins,cpc:CPC}))}
 if(u.pathname=='/export.csv'){const s=u.searchParams.get('site')||'';const rows=db.prepare('select ts,path,name,ref,dev,props from ev where site=? order by ts').all(s);const q=v=>{v=String(v??'');if(/^[=+\-@\t\r]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'};r.writeHead(200,{'content-type':'text/csv','cache-control':'no-store','content-disposition':'attachment; filename=calcpulse-'+s.replace(/[^\w.-]/g,'')+'.csv',...SEC});return r.end('time,path,event,source,device,details\n'+rows.map(x=>[new Date(x.ts).toISOString(),x.path,x.name,x.ref,x.dev,x.props].map(q).join(',')).join('\n'))}
 if(u.pathname=='/dash.js'||u.pathname=='/dash.css'){r.writeHead(200,{'content-type':u.pathname.endsWith('js')?'text/javascript':'text/css',...SEC});return r.end(fs.readFileSync(u.pathname.slice(1)))}
 if(u.pathname=='/'){r.writeHead(200,{'content-type':'text/html',...SEC});return r.end(fs.readFileSync('dash.html'))}
 r.writeHead(404);r.end()}).listen(Number(process.env.PORT||8090),'127.0.0.1');
