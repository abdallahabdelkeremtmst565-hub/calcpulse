import http from 'node:http';import fs from 'node:fs';import crypto from 'node:crypto';import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync(process.env.DB||'calcpulse.db');
db.exec(`create table if not exists ev(id integer primary key,ts integer,site text,path text,name text,ref text,dev text,vid text,props text);create index if not exists i1 on ev(site,ts);`);
const RPM=0,CPC=Number(process.env.CPC||0.5); // CPC: assumed value of one affiliate/CTA click, USD
 // assumed ad revenue per 1000 pageviews, USD (editable assumption)
const bucket=(k,v)=>{v=Number(v);if(isNaN(v))return String(v);const e=[0,1e3,5e3,1e4,25e3,5e4,1e5];for(let i=e.length-1;i>=0;i--)if(v>=e[i])return k+':'+e[i]+'+'};
const salt=()=>crypto.createHash('sha256').update('daily'+new Date().toISOString().slice(0,10)+(process.env.SECRET||'dev')).digest('hex');
http.createServer((q,r)=>{const u=new URL(q.url,'http://x');
 if(u.pathname=='/t.js'){r.writeHead(200,{'content-type':'text/javascript','access-control-allow-origin':'*'});return r.end(fs.readFileSync('tracker.js'))}
 if(u.pathname=='/e'&&q.method=='POST'){let b='';q.on('data',c=>b+=c);q.on('end',()=>{try{if(/bot|crawl|spider|slurp|curl|wget|python-requests|headless|lighthouse|preview/i.test(q.headers['user-agent']||'')&&!process.env.ALLOW_BOTS){r.writeHead(204);return r.end()}const j=JSON.parse(b);
   // privacy: no IP/UA stored; visitor id = daily-rotating salted hash, never persisted raw
   const vid=crypto.createHash('sha256').update(salt()+(q.headers['x-forwarded-for']||q.socket.remoteAddress)+q.headers['user-agent']).digest('hex').slice(0,12);
   let ref='';try{ref=j.r?new URL(j.r).hostname:''}catch{}
   const props=j.p?JSON.stringify(Object.fromEntries(Object.entries(j.p).map(([k,v])=>[k,typeof v=='number'?bucket(k,v):String(v).slice(0,40)]))):null; // inputs stored only as buckets
   db.prepare('insert into ev(ts,site,path,name,ref,dev,vid,props) values(?,?,?,?,?,?,?,?)').run(Date.now(),j.s,j.u,j.n,ref||'(direct)',j.w<640?'mobile':'desktop',vid,props)}catch(e){}
   r.writeHead(204,{'access-control-allow-origin':'*'});r.end()});return}
 if(u.pathname=='/api/stats'){const s=u.searchParams.get('site')||'';const g=(sql,...a)=>db.prepare(sql).all(s,...a);const day=864e5,now=Date.now();
  const tot=g("select count(*) pv,count(distinct vid) visitors from ev where site=? and name='pageview'")[0];
  const series=g("select strftime('%Y-%m-%d',ts/1000,'unixepoch') d,count(*) pv,sum(name='calc_result') calcs from ev where site=? and name in ('pageview','calc_result') group by d order by d");
  const pv=g("select path,count(*) n,count(distinct vid) v from ev where site=? and name='pageview' group by path order by n desc");
  const cnt=n=>Object.fromEntries(g("select path,count(*) n from ev where site=? and name='"+n+"' group by path").map(e=>[e.path,e.n]));
  const st=cnt('calc_start'),rs=cnt('calc_result'),ck=cnt('cta_click');
  const pages=pv.map(p=>({path:p.path,n:p.n,v:p.v,start:st[p.path]||0,calcs:rs[p.path]||0,clicks:ck[p.path]||0,use:+((rs[p.path]||0)/p.n*100).toFixed(1),calc:(st[p.path]||0)+(rs[p.path]||0)>0,rev:+((ck[p.path]||0)*CPC).toFixed(2),rpk:+((ck[p.path]||0)*CPC/p.v*1000).toFixed(2)}));
  const fields=g("select path,json_extract(props,'$.field') f,count(*) n from ev where site=? and name='field_exit' group by path,f order by n desc limit 6");
  const src=g("select ref, count(*) n, count(distinct vid) v, sum(name='calc_result') c, sum(name='cta_click') k from ev where site=? and name in ('pageview','calc_result','cta_click') group by ref order by n desc").map(x=>{const pvn=g("select count(*) n from ev where site=? and name='pageview' and ref=? and path in (select distinct path from ev where site=? and name in ('calc_start','calc_result'))",x.ref,s)[0].n;return {ref:x.ref,n:g("select count(*) n from ev where site=? and name='pageview' and ref=?",x.ref)[0].n,calcs:x.c,use:pvn?+(x.c/pvn*100).toFixed(1):0,clicks:x.k}});
  const dev=g("select dev,count(*) n,sum(name='calc_result') c from ev where site=? and name in ('pageview','calc_result') group by dev");
  const buckets=g("select path,props,count(*) n from ev where site=? and name='calc_result' group by path,props order by n desc limit 8");
  const f={pv:tot.pv,start:pages.reduce((a,p)=>a+p.start,0),res:pages.reduce((a,p)=>a+p.calcs,0),cta:pages.reduce((a,p)=>a+p.clicks,0)};
  // insights
  const ins=[];const wp=pages.filter(p=>p.n>=30&&p.calc);
  const bestRev=[...pages].sort((a,b)=>b.rev-a.rev)[0];if(bestRev&&bestRev.rev>0)ins.push({t:'good',m:`${bestRev.path} earns the most from offer clicks: $${bestRev.rev} (${bestRev.rpk} per 1,000 visitors). Keep the offer slot here.`});
  const worst=[...wp].sort((a,b)=>(a.calcs/a.n)-(b.calcs/b.n))[0];if(worst)ins.push({t:'warn',m:`${worst.path}: only ${worst.use}% of visitors finish a calculation. Check the form above the fold.`});
  const startDrop=[...wp].sort((a,b)=>((b.start-b.calcs)/Math.max(b.start,1))-((a.start-a.calcs)/Math.max(a.start,1)))[0];if(startDrop&&startDrop.start)ins.push({t:'warn',m:`${startDrop.path}: ${startDrop.start-startDrop.calcs} people start but do not finish (${Math.round((startDrop.start-startDrop.calcs)/startDrop.start*100)}% drop). Look for a confusing field or error.`});
  const bs=[...src].filter(x=>x.n>=15).sort((a,b)=>b.use-a.use)[0];if(bs)ins.push({t:'good',m:`Best source by quality: ${bs.ref} (${bs.use}% use a calculator). Write more content for this channel.`});
  const mob=dev.find(d=>d.dev=='mobile'),desk=dev.find(d=>d.dev=='desktop');if(mob&&desk){const mu=mob.c/(mob.n-mob.c),du=desk.c/(desk.n-desk.c);if(mu<du*.85)ins.push({t:'warn',m:`Mobile finishes calculations ${Math.round((1-mu/du)*100)}% less than desktop. Test the calculator on a phone.`})}
  const last=series.slice(-1)[0],prev=series.slice(-8,-1);if(last&&prev.length){const avg=prev.reduce((a,x)=>a+x.pv,0)/prev.length;const ch=Math.round((last.pv/avg-1)*100);ins.push({t:Math.abs(ch)>=30?(ch<0?'alert':'good'):'info',m:`Alert check: the latest day had ${last.pv} views vs ${Math.round(avg)} 7-day average (${ch>=0?'+':''}${ch}%).`})}
  if(fields.length)ins.push({t:'warn',m:`Most people quit at field "${fields[0].f}" on ${fields[0].path} (${fields[0].n} exits). Simplify or add a hint there.`});r.writeHead(200,{'content-type':'application/json'});return r.end(JSON.stringify({tot,series,pages,src,dev,buckets,fields,f,ins,cpc:CPC}))}
 if(u.pathname=='/export.csv'){const s=u.searchParams.get('site')||'';const rows=db.prepare('select ts,path,name,ref,dev,props from ev where site=? order by ts').all(s);const q=v=>'"'+String(v??'').replace(/"/g,'""')+'"';r.writeHead(200,{'content-type':'text/csv','content-disposition':'attachment; filename=calcpulse-'+s+'.csv'});return r.end('time,path,event,source,device,details\n'+rows.map(x=>[new Date(x.ts).toISOString(),x.path,x.name,x.ref,x.dev,x.props].map(q).join(',')).join('\n'))}
 if(u.pathname=='/'){r.writeHead(200,{'content-type':'text/html'});return r.end(fs.readFileSync('dash.html'))}
 r.writeHead(404);r.end()}).listen(Number(process.env.PORT||8090),'127.0.0.1');
