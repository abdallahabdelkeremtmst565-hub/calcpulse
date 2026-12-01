// CalcPulse server: one Node process, one SQLite file, no dependencies.
//
// Routes:
//   GET  /t.js        the tracker script (public)
//   POST /e           event intake (public, rate limited)
//   GET  /            dashboard (HTML shell; data needs the token)
//   GET  /api/stats   dashboard data (Bearer TOKEN)
//   GET  /export.csv  raw event export (Bearer TOKEN)
//
// `node server.mjs --genkey` prints a fresh TOKEN/SECRET pair and exits.

import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

// ---- genkey: the supported way to create secrets -----------------------------
// People invent predictable secrets; a generator does not. `npm run genkey`.
if (process.argv.includes('--genkey')) {
  console.log('TOKEN=' + crypto.randomBytes(24).toString('hex'));
  console.log('SECRET=' + crypto.randomBytes(24).toString('hex'));
  process.exit(0);
}

// ---- config -------------------------------------------------------------------
const TOKEN = process.env.TOKEN || '';        // Bearer token for stats and export
const SECRET = process.env.SECRET || '';      // salt for the daily visitor hash
const CPC = Number(process.env.CPC || 0.5);   // assumed value of one offer click, USD
const PORT = Number(process.env.PORT || 8090);
const RATE = Number(process.env.RATE_PER_MIN || 120); // events per client address per minute
const MAXBODY = 4096;                          // bytes; larger event bodies are cut off
let RETENTION_DAYS = Number(process.env.RETENTION_DAYS || 90);
if (!Number.isFinite(RETENTION_DAYS) || RETENTION_DAYS < 1) { console.error('RETENTION_DAYS must be a positive number of days; using 90.'); RETENTION_DAYS = 90; }
// After this many days an event's visitor ids are logically erased (see eraseOldIds
// below), so within-day pseudonyms never persist long. Visitor-level figures
// (visitors, funnel, use rate) only count events inside this window, applied by
// timestamp in every query so expired events drop out immediately, not only after
// the hourly maintenance run; erased markers never count either.
// Pageview/source/device counts stay exact and all-time.
let VID_RETENTION_DAYS = Number(process.env.VID_RETENTION_DAYS || 7);
if (!Number.isFinite(VID_RETENTION_DAYS) || VID_RETENTION_DAYS < 0) { console.error('VID_RETENTION_DAYS must be a non-negative number of days; using 7.'); VID_RETENTION_DAYS = 7; }
if (VID_RETENTION_DAYS > RETENTION_DAYS) { console.error('VID_RETENTION_DAYS is longer than RETENTION_DAYS; capped at ' + RETENTION_DAYS + '.'); VID_RETENTION_DAYS = RETENTION_DAYS; }
// Only behind a proxy that sets X-Forwarded-For itself. Otherwise the socket
// address is used and the header is ignored.
// Set PROXY_SECRET too and the proxy must send it as X-Proxy-Secret: a request that
// reaches the origin directly (or with a wrong secret) is rate limited by its socket
// address and its X-Forwarded-For header is ignored, so it cannot spoof its way past
// the limiter. Without PROXY_SECRET, firewall the origin to the proxy.
const TRUST_PROXY = process.env.TRUST_PROXY == '1';
const PROXY_SECRET = process.env.PROXY_SECRET || '';
// Upper bound on distinct site ids when SITES is not set, so junk ids cannot grow
// the database without limit. New ids past the cap are dropped quietly.
const MAX_SITES = Number(process.env.MAX_SITES || 50);
// Distinct referrer hosts accepted per site per UTC day; later new ones are stored
// as '(other)'. Bounds what a referrer flood can add to the source table.
const MAX_REFS = Number(process.env.MAX_REFS_PER_DAY || 200);
const dayRefs = new Map(); // 'site|day' -> Set of refs (rebuilt from the database after a restart)
const refKey = (site, ref) => {
  const day = new Date().toISOString().slice(0, 10), k = site + '|' + day;
  let set = dayRefs.get(k);
  if (!set) {
    for (const old of dayRefs.keys()) if (!old.endsWith('|' + day)) dayRefs.delete(old);
    const from = Date.parse(day + 'T00:00:00Z');
    set = new Set(db.prepare('select distinct ref from ev where site=? and ts>=?').all(site, from).map(e => e.ref));
    dayRefs.set(k, set);
  }
  if (set.has(ref)) return ref;
  if (set.size >= MAX_REFS) return '(other)';
  set.add(ref);
  return ref;
};
// Optional allowlists.
const SITES = process.env.SITES ? new Set(process.env.SITES.split(',')) : null;           // site ids to accept
// Browser Origins allowed to post events, matched as full normalized origins
// (scheme://host[:port], default ports dropped): https://a.example and
// http://a.example are different, and https://a.example:8443 is different again.
// Forged events can carry any Origin header, so this filters accidents and
// casual spam, not a determined attacker.
const normOrigin = s => { const u = new URL(s.includes('://') ? s : 'https://' + s); return u.protocol + '//' + u.host; };
const ORIGINS = process.env.ORIGINS ? new Set(process.env.ORIGINS.split(',').map(x => {
  try { return normOrigin(x.trim()); } catch { console.error('Bad ORIGINS entry (want scheme://host[:port]): ' + x); process.exit(1); }
})) : null;
const NAMES = new Set(['pageview', 'calc_start', 'calc_result', 'cta_click', 'field_exit', 'tile_click',
  ...(process.env.EXTRA_EVENTS || '').split(',').filter(Boolean)]);

// ---- secrets are required and must not be guessable ---------------------------
// Floor check only: run --genkey instead of inventing values.
const weak = v => v.length < 16
  || new Set(v).size < 10
  || /^(.{1,4})\1+$/.test(v)
  || /change.?me|password|secret|token|admin|qwerty|12345|letmein|example/i.test(v);
if (weak(TOKEN) || weak(SECRET) || TOKEN === SECRET) {
  console.error('Refusing to start: TOKEN and SECRET must each be at least 16 characters with at least 10 distinct characters, no repeated pattern or common word, and different from each other.');
  console.error('Generate both: node server.mjs --genkey   (or: openssl rand -hex 24)');
  process.exit(1);
}

// ---- database ------------------------------------------------------------------
const db = new DatabaseSync(process.env.DB || 'calcpulse.db');
db.exec(`create table if not exists ev(
  id integer primary key, ts integer, site text, path text, name text,
  ref text, dev text, vid text, props text);
  create index if not exists i1 on ev(site, ts);`);
try { db.exec('alter table ev add column vis text') } catch {} // visit id hash, added in v0.5

const purgeOld = () => db.prepare('delete from ev where ts < ?').run(Date.now() - RETENTION_DAYS * 864e5);
// Identifier erasure: replace the daily visitor hash and visit hash of old events
// with a per-row marker, so nothing pseudonymous persists past VID_RETENTION_DAYS.
// This is a logical replacement inside the live database, not physical erasure:
// freed SQLite pages and any backups may still hold the old hashes until the file
// is vacuumed or the backups rotate out. For physical removal run VACUUM (or delete
// the database file) after the markers are written. Erased rows never join visitor
// or funnel figures (they would inflate them); counts of pageviews, sources and
// devices still include them. That trade is deliberate.
const eraseOldIds = () => db.prepare(
  "update ev set vid = 'erased-' || id, vis = '' where ts < ? and vid not like 'erased-%'"
).run(Date.now() - VID_RETENTION_DAYS * 864e5);
const maintain = () => { purgeOld(); eraseOldIds(); };
maintain();
setInterval(maintain, 36e5).unref(); // hourly

// ---- rate limiting (in memory, per process) -------------------------------------
const fromProxy = q => {
  if (!TRUST_PROXY) return false;
  if (!PROXY_SECRET) return true;
  const a = Buffer.from(String(q.headers['x-proxy-secret'] || '')), b = Buffer.from(PROXY_SECRET);
  return a.length == b.length && crypto.timingSafeEqual(a, b);
};
const clientIp = q => fromProxy(q)
  ? (String(q.headers['x-forwarded-for'] || '').split(',').pop().trim() || q.socket.remoteAddress)
  : q.socket.remoteAddress;
let knownSites = null; // loaded lazily; kept in memory afterwards
const siteAllowed = site => {
  if (SITES) return SITES.has(site);
  knownSites ??= new Set(db.prepare('select distinct site from ev').all().map(e => e.site));
  if (knownSites.has(site)) return true;
  if (knownSites.size >= MAX_SITES) return false;
  knownSites.add(site);
  return true;
};
let hits = new Map();
setInterval(() => hits = new Map(), 6e4).unref(); // one-minute window
const limited = ip => {
  if (hits.size > 20000) hits.clear();
  const n = (hits.get(ip) || 0) + 1;
  hits.set(ip, n);
  return n > RATE;
};

// ---- input cleaning --------------------------------------------------------------
// Short, safe text: letters, numbers and a few symbols, 40 characters.
const clean = (v, n = 40) => String(v).replace(/[^\p{L}\p{N} _.:\/-]/gu, '').slice(0, n);
const NUM = /^-?\d{1,15}(\.\d{1,6})?$/;
// Numeric inputs are stored as ranges only, never as the typed value.
const bucket = (k, v) => {
  v = Number(v);
  if (!Number.isFinite(v)) return null;
  if (v < 0) return k + ':negative';
  const edges = [0, 1, 10, 100, 1e3, 5e3, 1e4, 25e3, 5e4, 1e5, 1e6];
  let b = 0;
  for (const x of edges) if (v >= x) b = x;
  return k + ':' + b + '+';
};
// Text values are stored only when an explicit allowlist (FIELDS / OFFERS) names
// them; anything else becomes '(other)'. With no list set, text is not stored.
const textAllow = k => process.env[k] ? new Set(process.env[k].split(',').filter(Boolean)) : null;
const ALLOW = { field: textAllow('FIELDS'), offer: textAllow('OFFERS') };
const textVal = (k, v) => {
  v = clean(v).toLowerCase();
  if (!v || !ALLOW[k]) return null;
  return ALLOW[k].has(v) ? v : '(other)';
};

// Visitor id: daily-rotating salted hash of IP + user agent. Both are used only
// in memory; the hash is what gets stored, and only until VID_RETENTION_DAYS.
const salt = () => crypto.createHash('sha256').update('daily' + new Date().toISOString().slice(0, 10) + SECRET).digest('hex');

const authed = q => {
  const a = (q.headers.authorization || '').replace(/^Bearer /, '');
  const x = Buffer.from(a), y = Buffer.from(TOKEN);
  return x.length == y.length && crypto.timingSafeEqual(x, y);
};

const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; connect-src 'self'; frame-ancestors 'none'",
};

// ---- event intake ------------------------------------------------------------------
// /e is open by design: browsers post to it, and anyone else can too. There is no
// way to prove a browser event is genuine, so treat every figure as directional,
// never as billing-grade. The defences below limit junk; they cannot prove truth:
//   - optional SITES and ORIGINS allowlists, bot user-agent filter
//   - 4 KB body cap, per-address rate limit, field allowlists, ranges for numbers
//   - no IP, user agent or free text stored
// For a determined forger, rate-limit at the proxy or CDN and watch for outliers.
function handleEvent(q, r) {
  const ip = clientIp(q);
  if (limited(ip)) { r.writeHead(429, { 'retry-after': '60' }); return r.end(); }
  if (ORIGINS) {
    let o = '';
    try { o = normOrigin(String(q.headers.origin || '')) } catch {}
    if (!ORIGINS.has(o)) { r.writeHead(403); return r.end(); }
  }
  // Fast reject before reading when the client declares a too-large body.
  if (Number(q.headers['content-length'] || 0) > MAXBODY) { r.writeHead(413, { connection: 'close' }); return r.end(); }

  let body = '', size = 0, dead = false;
  q.on('data', chunk => {
    if (dead) return;
    size += chunk.length;
    if (size > MAXBODY) { dead = true; r.writeHead(413, { connection: 'close' }); r.end(); q.destroy(); return; }
    body += chunk;
  });
  q.on('end', () => {
    if (dead) return;
    let row = null;
    try {
      if (/bot|crawl|spider|slurp|curl|wget|python-requests|headless|lighthouse|preview/i.test(q.headers['user-agent'] || '') && !process.env.ALLOW_BOTS) {
        r.writeHead(204); return r.end();
      }
      const j = JSON.parse(body);
      if (!NAMES.has(j.n)) throw 0;
      const site = String(j.s || '');
      if (!/^[\w.-]{1,40}$/.test(site) || !siteAllowed(site)) throw 0;
      const path = /^\/[\w\-./%~]{0,119}$/.test(String(j.u)) ? String(j.u) : '/(other)';
      const vid = crypto.createHash('sha256').update(salt() + ip + (q.headers['user-agent'] || '')).digest('hex').slice(0, 12);
      const vis = /^[a-z0-9]{8,32}$/.test(String(j.i || ''))
        ? crypto.createHash('sha256').update(salt() + vid + j.i).digest('hex').slice(0, 10) : '';
      let ref = '';
      try { ref = j.r ? new URL(j.r).hostname.slice(0, 60) : '' } catch {}
      // Properties: text only for allowlisted 'field' and 'offer'; any other key
      // must be numeric (number or numeric string) and is stored as a range only.
      const P = {};
      if (j.p && typeof j.p == 'object') {
        for (const [k, v] of Object.entries(j.p).slice(0, 8)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,29}$/.test(k)) continue;
          if (k == 'field' || k == 'offer') {
            if (typeof v == 'string') { const t = textVal(k, v); if (t) P[k] = t; }
          } else if (typeof v == 'number' || (typeof v == 'string' && NUM.test(v.trim()))) {
            const bk = bucket(k, v);
            if (bk) { const [a, c] = bk.split(':'); P[a] = c; }
          }
        }
      }
      const props = Object.keys(P).length ? JSON.stringify(P) : null;
      row = [Date.now(), site, path, j.n, refKey(site, ref || '(direct)'), Number(j.w) < 640 ? 'mobile' : 'desktop', vid, props, vis];
    } catch (e) {}
    // Invalid or filtered events get 204 (nothing to retry). A failed database
    // write gets 500 so the failure is visible and logged.
    if (row) {
      try {
        db.prepare('insert into ev(ts, site, path, name, ref, dev, vid, props, vis) values(?,?,?,?,?,?,?,?,?)').run(...row);
      } catch (e) {
        console.error('db write failed:', e.code || e.message);
        r.writeHead(500, { 'access-control-allow-origin': '*', 'retry-after': '30' });
        return r.end();
      }
    }
    r.writeHead(204, { 'access-control-allow-origin': '*' });
    r.end();
  });
}

// ---- dashboard data ------------------------------------------------------------------
function handleStats(q, r, u) {
  const s = u.searchParams.get('site') || '';
  const g = (sql, ...a) => db.prepare(sql).all(s, ...a);
  const day = 864e5;
  // Visitor-level figures count only events whose timestamp is inside the identifier
  // window, applied in the query itself: an expired row is out of these figures
  // immediately, not only after the hourly maintenance run replaces its identifiers.
  // Erased markers are excluded too. (The cutoff is a number built from Date.now(),
  // so inlining it is safe.)
  const LIVE = "ts >= " + (Date.now() - VID_RETENTION_DAYS * 864e5) + " and vid not like 'erased-%'";
  const tot = g("select count(*) pv, count(distinct case when " + LIVE + " then vid end) visitors from ev where site=? and name='pageview'")[0];
  const dayName = ts => new Date(ts).toISOString().slice(0, 10);
  const DAY = {}, SRCV = {}, DEVV = {};
  // Chart series: pageviews and completions both come from the identifier window,
  // so the two lines describe the same traffic (completions come from the windowed
  // funnel below). The traffic alert uses all-time daily pageviews instead: it
  // compares days with days, so it must not lose history to the window.
  const dayRows = w => g("select strftime('%Y-%m-%d', ts/1000, 'unixepoch') d, count(*) n from ev where site=? and name='pageview'" + (w ? " and " + LIVE : "") + " group by d order by d");
  for (const e of dayRows(true)) DAY[e.d] = { d: e.d, pv: e.n, calcs: 0 };
  const allDays = dayRows(false).map(e => ({ d: e.d, pv: e.n }));
  const pv = g("select path, count(*) n, count(distinct case when " + LIVE + " then vid end) v from ev where site=? and name='pageview' group by path order by n desc");
  const cnt = n => Object.fromEntries(g("select path, count(*) n from ev where site=? and name='" + n + "' group by path").map(e => [e.path, e.n]));
  const ck = cnt('cta_click');
  // Offer clicks inside the identifier window: the click base of the per-1,000-
  // visitors figure, so its window matches the visitor count it is divided by.
  const ckw = Object.fromEntries(g("select path, count(*) n from ev where site=? and name='cta_click' and " + LIVE + " group by path").map(e => [e.path, e.n]));
  // Ordered funnel per visit: every pageview opens a new visit for that visitor
  // and page; calc_start, calc_result and cta_click attach to the latest visit,
  // in that order only. Every figure counts a finished visit once, however many
  // calc_result events it sent.
  const of = {}, cur = {};
  for (const e of g("select vid, vis, path, name, ref, dev, ts from ev where site=? and " + LIVE + " and name in ('pageview','calc_start','calc_result','cta_click') order by ts, id")) {
    const k = e.vid + '|' + (e.vis || '') + '|' + e.path;
    const o = of[e.path] ??= { sess: 0, start: 0, res: 0, cta: 0 };
    if (e.name == 'pageview') {
      o.sess++;
      cur[k] = { ref: e.ref, dev: e.dev };
      continue;
    }
    const c = cur[k];
    if (!c) continue;
    if (e.name == 'calc_start' && !c.s) { c.s = 1; o.start++; }
    else if (e.name == 'calc_result' && c.s && !c.r) {
      c.r = 1; o.res++;
      (DAY[dayName(e.ts)] ??= { d: dayName(e.ts), pv: 0, calcs: 0 }).calcs++;
      SRCV[c.ref] = (SRCV[c.ref] || 0) + 1;
      DEVV[c.dev] = (DEVV[c.dev] || 0) + 1;
    }
    else if (e.name == 'cta_click' && c.r && !c.c) { c.c = 1; o.cta++; }
  }
  const series = Object.values(DAY).sort((a, b) => a.d < b.d ? -1 : 1);
  const O = p => of[p] || { sess: 0, start: 0, res: 0, cta: 0 };
  const pages = pv.map(p => ({
    path: p.path, n: p.n, v: p.v, w: O(p.path).sess, start: O(p.path).start, calcs: O(p.path).res,
    clicks: ck[p.path] || 0, use: +(O(p.path).res / Math.max(O(p.path).sess, 1) * 100).toFixed(1),
    calc: O(p.path).start > 0,
    rev: +((ck[p.path] || 0) * CPC).toFixed(2), // all-time clicks x CPC: an estimate, not income
    rpk: p.v ? +((ckw[p.path] || 0) * CPC / p.v * 1000).toFixed(2) : 0, // windowed clicks / windowed visitors
  }));
  const fields = g("select path, json_extract(props,'$.field') f, count(*) n from ev where site=? and name='field_exit' group by path, f order by n desc limit 6");
  // Source figures without per-referrer queries: one grouped pass each (the old
  // per-referrer queries made /api/stats take ~38 s at 64k rows / 400 referrers).
  const srcN = Object.fromEntries(g("select ref, count(*) n from ev where site=? and name='pageview' group by ref").map(e => [e.ref, e.n]));
  const calcPaths = new Set(g("select distinct path from ev where site=? and name in ('calc_start','calc_result')").map(e => e.path));
  // Use rate: windowed completions (SRCV) over windowed pageviews on calculator
  // paths from the same source; both sides sit in the same window.
  const srcPV = {};
  for (const e of g("select ref, path, count(*) n from ev where site=? and name='pageview' and " + LIVE + " group by ref, path"))
    if (calcPaths.has(e.path)) srcPV[e.ref] = (srcPV[e.ref] || 0) + e.n;
  const src = g("select ref, count(*) n, sum(name='cta_click') k from ev where site=? and name in ('pageview','calc_result','cta_click') group by ref order by n desc limit 100")
    .map(x => {
      const pvn = srcPV[x.ref] || 0;
      return { ref: x.ref, n: srcN[x.ref] || 0, calcs: SRCV[x.ref] || 0, use: pvn ? +((SRCV[x.ref] || 0) / pvn * 100).toFixed(1) : 0, clicks: x.k };
    });
  const devW = Object.fromEntries(g("select dev, count(*) n from ev where site=? and name='pageview' and " + LIVE + " group by dev").map(e => [e.dev, e.n]));
  const dev = g("select dev, count(*) n from ev where site=? and name='pageview' group by dev").map(x => ({ dev: x.dev, n: x.n, w: devW[x.dev] || 0, c: DEVV[x.dev] || 0 }));
  const buckets = g("select path, props, count(*) n from ev where site=? and name='calc_result' group by path, props order by n desc limit 8");
  const OV = Object.values(of);
  const f = { pv: OV.reduce((a, x) => a + x.sess, 0), start: OV.reduce((a, x) => a + x.start, 0), res: OV.reduce((a, x) => a + x.res, 0), cta: OV.reduce((a, x) => a + x.cta, 0) };

  // Plain-language insights.
  const ins = [];
  const wp = pages.filter(p => p.n >= 30 && p.w > 0 && p.calc); // windowed rates need windowed visits
  const bestRev = [...pages].sort((a, b) => b.rev - a.rev)[0];
  if (bestRev && bestRev.rev > 0) ins.push({ t: 'good', m: `${bestRev.path} earns the most from offer clicks: $${bestRev.rev} estimated (all-time), $${bestRev.rpk} per 1,000 visitors in the last ${VID_RETENTION_DAYS} day(s). Keep the offer slot here.` });
  const worst = [...wp].sort((a, b) => a.use - b.use)[0];
  if (worst) ins.push({ t: 'warn', m: `${worst.path}: only ${worst.use}% of visitors finish a calculation. Check the form above the fold.` });
  const startDrop = [...wp].sort((a, b) => ((b.start - b.calcs) / Math.max(b.start, 1)) - ((a.start - a.calcs) / Math.max(a.start, 1)))[0];
  if (startDrop && startDrop.start) ins.push({ t: 'warn', m: `${startDrop.path}: ${startDrop.start - startDrop.calcs} people start but do not finish (${Math.round((startDrop.start - startDrop.calcs) / startDrop.start * 100)}% drop). Look for a confusing field or error.` });
  const bs = [...src].filter(x => x.n >= 15).sort((a, b) => b.use - a.use)[0];
  if (bs) ins.push({ t: 'good', m: `Best source by quality: ${bs.ref} (${bs.use}% use a calculator). Write more content for this channel.` });
  const mob = dev.find(d => d.dev == 'mobile'), desk = dev.find(d => d.dev == 'desktop');
  if (mob && desk && mob.w > 0 && desk.w > 0 && desk.c > 0) {
    const mu = mob.c / Math.max(mob.w, 1), du = desk.c / Math.max(desk.w, 1); // windowed completions / windowed views
    if (mu < du * .85) ins.push({ t: 'warn', m: `Mobile finishes calculations ${Math.round((1 - mu / du) * 100)}% less than desktop. Test the calculator on a phone.` });
  }
  const last = allDays.slice(-1)[0], prev = allDays.slice(-8, -1);
  if (last && prev.length) {
    const avg = prev.reduce((a, x) => a + x.pv, 0) / prev.length;
    const ch = Math.round((last.pv / avg - 1) * 100);
    ins.push({ t: Math.abs(ch) >= 30 ? (ch < 0 ? 'alert' : 'good') : 'info', m: `Alert check: the latest day had ${last.pv} views vs ${Math.round(avg)} 7-day average (${ch >= 0 ? '+' : ''}${ch}%).` });
  }
  if (fields.length) ins.push({ t: 'warn', m: `Most people quit at field "${fields[0].f}" on ${fields[0].path} (${fields[0].n} exits). Simplify or add a hint there.` });

  r.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SEC_HEADERS });
  r.end(JSON.stringify({ tot, series, pages, src, dev, buckets, fields, f, ins, cpc: CPC, idwin: VID_RETENTION_DAYS }));
}

// ---- CSV export (raw events for one site) -------------------------------------------
function handleExport(q, r, u) {
  const s = u.searchParams.get('site') || '';
  const rows = db.prepare('select ts, path, name, ref, dev, props from ev where site=? order by ts').all(s);
  // CSV cells starting with =, +, - or @ are prefixed so spreadsheets do not run them.
  const cell = v => {
    v = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
    return '"' + v.replace(/"/g, '""') + '"';
  };
  r.writeHead(200, {
    'content-type': 'text/csv', 'cache-control': 'no-store',
    'content-disposition': 'attachment; filename=calcpulse-' + s.replace(/[^\w.-]/g, '') + '.csv',
    ...SEC_HEADERS,
  });
  r.end('time,path,event,source,device,details\n' + rows.map(x => [new Date(x.ts).toISOString(), x.path, x.name, x.ref, x.dev, x.props].map(cell).join(',')).join('\n'));
}

// ---- static files: read once, served gzipped when the client accepts it ---------
const STATIC = {};
const sendStatic = (q, r, name, type, extra = {}) => {
  const f = STATIC[name] ??= { raw: fs.readFileSync(name), z: null };
  const h = { 'content-type': type, vary: 'accept-encoding', ...extra };
  if ((q.headers['accept-encoding'] || '').includes('gzip')) {
    f.z ??= zlib.gzipSync(f.raw);
    r.writeHead(200, { ...h, 'content-encoding': 'gzip' });
    return r.end(f.z);
  }
  r.writeHead(200, h);
  r.end(f.raw);
};

// ---- router ---------------------------------------------------------------------------
http.createServer((q, r) => {
  for (const [k, v] of Object.entries(SEC_HEADERS)) r.setHeader(k, v); // every response, including 404, 429, 403
  const u = new URL(q.url, 'http://x');
  if (u.pathname == '/api/stats' || u.pathname == '/export.csv') {
    if (!authed(q)) { r.writeHead(401, { 'content-type': 'text/plain', ...SEC_HEADERS }); return r.end('token required'); }
  }
  if (u.pathname == '/t.js') return sendStatic(q, r, 'tracker.js', 'text/javascript', { 'access-control-allow-origin': '*' });
  if (u.pathname == '/e' && q.method == 'POST') return handleEvent(q, r);
  if (u.pathname == '/api/stats') return handleStats(q, r, u);
  if (u.pathname == '/export.csv') return handleExport(q, r, u);
  if (u.pathname == '/dash.js' || u.pathname == '/dash.css')
    return sendStatic(q, r, u.pathname.slice(1), u.pathname.endsWith('js') ? 'text/javascript' : 'text/css', SEC_HEADERS);
  if (u.pathname == '/') {
    r.writeHead(200, { 'content-type': 'text/html', ...SEC_HEADERS });
    return r.end(fs.readFileSync('dash.html'));
  }
  r.writeHead(404);
  r.end();
}).listen(PORT, '127.0.0.1');
