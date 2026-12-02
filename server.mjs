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
import { fileURLToPath } from 'node:url';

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
if (TRUST_PROXY && PROXY_SECRET.length < 16) {
  console.error('Refusing to start: TRUST_PROXY=1 needs PROXY_SECRET (16+ characters), sent by your proxy as X-Proxy-Secret. Without it anyone who can reach this port directly can spoof X-Forwarded-For.');
  process.exit(1);
}
// Upper bound on distinct site ids when SITES is not set, so junk ids cannot grow
// the database without limit. New ids past the cap are dropped quietly.
const MAX_SITES = Number(process.env.MAX_SITES || 50);
// Distinct referrer hosts accepted per site per UTC day; later new ones are stored
// as '(other)'. Bounds what a referrer flood can add to the source table.
const MAX_REFS = Number(process.env.MAX_REFS_PER_DAY || 200);
const MAX_FUNNEL_ROWS = Number(process.env.MAX_FUNNEL_ROWS || 200000); // newest in-window funnel events read per stats call
const MAX_PATHS = Number(process.env.MAX_PATHS || 200);               // distinct page paths per site; the rest become '/(other)'
const MAX_EVENTS_DAY = Number(process.env.MAX_EVENTS_PER_SITE_DAY || 20000); // events stored per site per UTC day
// Per-site override of that cap: SITE_EVENT_CAPS=shop:500000,blog:10000
const SITE_CAPS = Object.fromEntries((process.env.SITE_EVENT_CAPS || '').split(',').filter(Boolean).map(x => { const [k, v] = x.split(':'); return [k.trim(), Number(v)]; }).filter(([k, v]) => k && v > 0));
const capFor = site => SITE_CAPS[site] ?? MAX_EVENTS_DAY;
const MAX_DB_MB = Number(process.env.MAX_DB_MB || 512);              // intake pauses while the database file is larger
const SITE_RATE = Number(process.env.SITE_RATE_PER_MIN || 3000);      // events per site per minute, all clients together
const STATS_TTL = Number(process.env.STATS_CACHE_SECONDS ?? 30) * 1000; // 0 disables the stats cache
let floodAt = 0; // last time a flood defence tripped (dropped, per-site limit, per-address share)
import { monitorEventLoopDelay } from 'node:perf_hooks';
// Event-loop delay since start (database calls run on this thread), shown in /api/health as loop_lag_ms.
const loopLag = monitorEventLoopDelay({ resolution: 10 }); loopLag.enable();
const C = { visitorCapped: 0, bots: 0, invalid: 0, pathsCompacted: 0, refsCapped: 0, pathsCapped: 0, refsCompacted: 0, vacuums: 0, ipCapped: 0, limited: 0, siteLimited: 0, rejectedSites: 0, rejectedOrigins: 0, dropped: 0, slowStats: 0, maxStatsMs: 0, failFast: 0};
// Intake accepts up to 10x MAX_REFS_PER_DAY distinct hosts per day (a soft ceiling that
// bounds growth); the hourly compaction (compactRefs) then keeps only the top
// MAX_REFS_PER_DAY by traffic, established hosts first, and folds the rest into
// '(other)'. So the first hosts to arrive do not win: the busiest ones do, and a junk
// flood is folded away again. Half of the intake slots are reserved for "established" hosts: referrers seen on at least
// two earlier days. A flood of brand-new hosts can fill only the other half, so real
// traffic sources keep their own rows.
const dayRefs = new Map(); // 'site|day' -> { set, est, fresh } (rebuilt from the database after a restart)
const refKey = (site, ref) => {
  const day = new Date().toISOString().slice(0, 10), k = site + '|' + day;
  let st = dayRefs.get(k);
  if (!st) {
    for (const old of dayRefs.keys()) if (!old.endsWith('|' + day)) dayRefs.delete(old);
    const from = Date.parse(day + 'T00:00:00Z');
    const set = new Set(db.prepare('select distinct ref from ev where site=? and ts>=?').all(site, from).map(e => e.ref));
    const est = new Set(db.prepare("select ref from ev where site=? and ts<? group by ref having count(distinct strftime('%Y-%m-%d', ts/1000, 'unixepoch')) >= 2 limit 1000").all(site, from).map(e => e.ref));
    let fresh = 0; for (const x of set) if (!est.has(x)) fresh++;
    st = { set, est, fresh };
    dayRefs.set(k, st);
  }
  if (st.set.has(ref)) return ref;
  if (st.set.size >= MAX_REFS * 10) { C.refsCapped++; return '(other)'; }
  if (!st.est.has(ref)) {
    if (st.fresh >= MAX_REFS * 5) { C.refsCapped++; return '(other)'; }
    st.fresh++;
  }
  st.set.add(ref);
  return ref;
};
// One client address may use at most IP_SHARE_PCT percent of a site's daily event cap.
const IP_SHARE = Number(process.env.IP_SHARE_PCT || 5) / 100;
let ipDay = '', ipCounts = new Map();
// Full counter tables forget the quietest of the 32 oldest keys, not simply the oldest:
// a heavy sender keeps its count while one-off addresses are the ones that make room.
const evictLow = m => {
  let lowK, lowN = Infinity, i = 0;
  for (const [k, n] of m) { if (n < lowN) { lowK = k; lowN = n; } if (++i >= 32) break; }
  m.delete(lowK);
};
// An IPv6 /64 key ('a:b:c:d::/64') also counts toward its /48 ('a:b:c::/48'), which gets a larger limit.
const key48 = ip => ip.endsWith('::/64') ? ip.split(':').slice(0, 3).join(':') + '::/48' : null;
const SHARE48 = Math.min(1, IP_SHARE * 4);
const ipOver = (site, ip) => {
  const day = new Date().toISOString().slice(0, 10);
  if (day != ipDay) { ipDay = day; ipCounts = new Map(); }
  const hit = (k, share) => {
    if (!ipCounts.has(k) && ipCounts.size >= 50000) evictLow(ipCounts);
    const n = (ipCounts.get(k) || 0) + 1;
    ipCounts.set(k, n);
    return n > Math.max(20, capFor(site) * share);
  };
  const a = hit(site + '|' + ip, IP_SHARE), k48 = key48(ip);
  return (k48 ? hit(site + '|' + k48, SHARE48) : false) || a;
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
// A number from the environment: anything that is not a finite number >= 0 falls back with a warning.
const numEnv = (name, dflt) => {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return n;
  console.error('Warning: ' + name + '="' + v + '" is not a number >= 0; using ' + dflt + '.');
  return dflt;
};
// One visitor-day (the daily pseudonym) may store at most MAX_EVENTS_PER_VISITOR_DAY events per site
// (default 200, 0 = off). Events are unverified browser input, so this limits what one forger,
// or one broken page in a loop, can add to the figures.
const VISITOR_CAP = Math.floor(numEnv('MAX_EVENTS_PER_VISITOR_DAY', 200));
let vDay = '', vCounts = new Map();
const visitorOver = (site, vid) => {
  if (!VISITOR_CAP) return false;
  const day = new Date().toISOString().slice(0, 10);
  if (day != vDay) { vDay = day; vCounts = new Map(); }
  const k = site + '|' + vid;
  if (!vCounts.has(k) && vCounts.size >= 100000) evictLow(vCounts);
  const n = (vCounts.get(k) || 0) + 1;
  vCounts.set(k, n);
  return n > VISITOR_CAP;
};
// At start-up nothing is being served yet, so the database may be waited for (BOOT_LOCK_WAIT_S,
// default 10 s) while another process holds it; after that the server stops with a clear message.
try {
db.exec('pragma busy_timeout = ' + Math.round(numEnv('BOOT_LOCK_WAIT_S', 10) * 1000));
// Deleted and replaced values are overwritten with zeros inside the file (SECURE_DELETE=0 turns this off), so erased visitor ids do not linger in free space.
if (process.env.SECURE_DELETE !== '0') db.exec('pragma secure_delete = on');
db.exec(`create table if not exists ev(
  id integer primary key, ts integer, site text, path text, name text,
  ref text, dev text, vid text, props text);
  create index if not exists i1 on ev(site, ts);
  create index if not exists i2 on ev(site, name, ts);
  create index if not exists i3 on ev(site, ref);`);
try { db.exec('alter table ev add column cc text') } catch (e) { if (/locked|busy/i.test(String(e.message))) throw e; } // optional 2-letter country, added in v0.16
try { db.exec('alter table ev add column vis text') } catch (e) { if (/locked|busy/i.test(String(e.message))) throw e; } // visit id hash, added in v0.5 (fails harmlessly when it exists)
} catch (e) {
  console.error('Cannot start: the database ' + (process.env.DB || 'calcpulse.db') + ' could not be opened for writing (' + (e.message || e) + '). Another process (a backup, a shell, a second CalcPulse) may be holding it; stop that and start again.');
  process.exit(1);
}
db.exec('pragma busy_timeout = ' + Math.round(numEnv('BUSY_TIMEOUT_MS', 50))); // short wait (default 50 ms) for transient locks while serving; the event loop is blocked meanwhile, so keep it small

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
// Row cap: past MAX_ROWS the oldest rows go first, so size is bounded as well as age.
const MAX_ROWS = Number(process.env.MAX_ROWS || 1000000);
const evictOldest = () => {
  const n = db.prepare('select count(*) n from ev').get().n;
  if (n > MAX_ROWS) {
    db.prepare('delete from ev where id in (select id from ev order by id limit ?)').run(n - MAX_ROWS);
    console.error('MAX_ROWS=' + MAX_ROWS + ' exceeded: dropped the ' + (n - MAX_ROWS) + ' oldest rows.');
  }
};
// Same idea as referrers: intake takes up to 10x MAX_PATHS distinct paths a day, then
// the maintenance run keeps the busiest MAX_PATHS (last 7 days) and folds the rest
// into '/(other)', so junk paths that arrived first do not push real pages out.
const compactPaths = () => {
  const from = Date.now() - 7 * 864e5;
  for (const { site } of db.prepare('select distinct site from ev').all()) {
    const rows = db.prepare("select path, count(*) n from ev where site=? and ts>=? and path != '/(other)' group by path order by n desc, path").all(site, from);
    if (rows.length <= MAX_PATHS) continue;
    const fold = db.prepare("update ev set path='/(other)' where site=? and path=?");
    for (const x of rows.slice(MAX_PATHS)) { fold.run(site, x.path); C.pathsCompacted++; }
  }
  sitePaths.clear();
};
const compactRefs = () => {
  const from = Date.now() - 7 * 864e5;
  for (const { site } of db.prepare('select distinct site from ev').all()) {
    const rows = db.prepare("select ref, count(*) n, count(distinct strftime('%Y-%m-%d', ts/1000, 'unixepoch')) dd from ev where site=? and ts>=? and ref not in ('(other)','(direct)') group by ref").all(site, from);
    if (rows.length <= MAX_REFS) continue;
    rows.sort((x, y) => (y.dd >= 2) - (x.dd >= 2) || y.n - x.n || (x.ref < y.ref ? -1 : 1));
    const fold = db.prepare("update ev set ref='(other)' where site=? and ref=?");
    for (const x of rows.slice(MAX_REFS)) { fold.run(site, x.ref); C.refsCompacted++; }
  }
  dayRefs.clear(); // intake slots are rebuilt from what is left
};
// The file does not shrink when rows are deleted. When it is over the size cap after
// the age and row purges, VACUUM it so the pause lifts without a manual step.
let lastVacuum = 0, vacBusy = false;
const require_dir = f => f.includes('/') ? f.slice(0, f.lastIndexOf('/')) || '/' : '.';
const freeDisk = f => { const x = fs.statfsSync(require_dir(f)); return x.bavail * x.bsize; };
// One-time conversion at start-up, before any traffic: a database made before v0.14 has
// auto_vacuum off and needs one full VACUUM to switch on incremental mode. New files start in it.
const dbFile = process.env.DB || 'calcpulse.db';
try {
  if (db.prepare('pragma auto_vacuum').get().auto_vacuum === 0 && process.env.AUTO_VACUUM_CONVERT !== '0') {
    if (db.prepare('select count(*) n from ev').get().n === 0) { db.exec('pragma auto_vacuum = 2; vacuum'); }
    else if (freeDisk(dbFile) >= fs.statSync(dbFile).size * 1.2) {
      const t0 = Date.now(); db.exec('pragma auto_vacuum = 2; vacuum');
      console.error('Converted the database to incremental vacuum in ' + (Date.now() - t0) + ' ms (one time).');
    } else console.error('Incremental vacuum conversion skipped: not enough free disk. Full VACUUM stays rate-limited.');
  }
} catch (e) { console.error('Incremental vacuum conversion failed:', e.message); }
// When the file is over the size cap after the purges, give the free pages back in small
// chunks (1000 pages each, the loop yields between chunks so requests are served meanwhile).
// A database that could not be converted falls back to a full VACUUM, at most once per
// VACUUM_MIN_HOURS and only with enough free disk.
const vacuumIfFull = async (sync) => {
  checkDbSize();
  if (!dbFull || vacBusy) return;
  vacBusy = true;
  try {
    if (db.prepare('pragma auto_vacuum').get().auto_vacuum === 2) {
      const t0 = Date.now(); let chunks = 0;
      while (dbFull && db.prepare('pragma freelist_count').get().freelist_count > 0) {
        db.exec('pragma incremental_vacuum(1000)'); chunks++; checkDbSize();
        if (!sync) await new Promise(r => setImmediate(r));
      }
      C.vacuums++; console.error('Incremental vacuum: ' + chunks + ' chunks, ' + (Date.now() - t0) + ' ms');
    } else {
      const minGap = Number(process.env.VACUUM_MIN_HOURS ?? 12) * 36e5;
      if (Date.now() - lastVacuum < minGap) return;
      const need = fs.statSync(dbFile).size * 1.2;
      if (freeDisk(dbFile) < need) { console.error('VACUUM skipped: not enough free disk (' + Math.round(need / 1048576) + ' MB needed).'); return; }
      const t0 = Date.now();
      db.exec('VACUUM'); C.vacuums++; lastVacuum = Date.now();
      console.error('VACUUM took ' + (Date.now() - t0) + ' ms');
    }
  } catch (e) { console.error('vacuum failed:', e.message); }
  finally { vacBusy = false; }
  checkDbSize();
};
if (!(process.env.PATH_ALLOW || '').trim()) console.error('Notice: PATH_ALLOW is not set, so no page paths are stored: every page is counted as /(other). List the pages to keep (PATH_ALLOW=/loan,/mortgage), or set PATH_ALLOW=* to store all paths after redaction.');
let logged = {};
let maintainFailed = 0;
const maintain = first => {
  // A locked or failing database must skip this cycle, never end the process.
  try { purgeOld(); evictOldest(); compactRefs(); compactPaths(); eraseOldIds(); vacuumIfFull(first).catch(e => console.error('vacuum failed:', e.message)); }
  catch (e) { maintainFailed++; C.maintainFailed = maintainFailed; console.error('maintenance skipped this cycle:', e.code || e.message); }
  const delta = {};
  for (const k of Object.keys(C)) if (C[k] != (logged[k] || 0) && k != 'maxStatsMs') delta[k] = C[k] - (logged[k] || 0);
  if (Object.keys(delta).length) console.error('since last run: ' + JSON.stringify(delta));
  logged = { ...C };
};

// ---- rate limiting (in memory, per process) -------------------------------------
// Optional country: only when COUNTRY_HEADER names a header your own proxy/CDN sets (for example
// CF-IPCountry) and the request carries the proxy secret. Stored as a 2-letter code, never the IP.
const COUNTRY_HEADER = (process.env.COUNTRY_HEADER || '').toLowerCase();
const countryOf = q => {
  if (!COUNTRY_HEADER || !fromProxy(q)) return null;
  const v = String(q.headers[COUNTRY_HEADER] || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(v) && v != 'XX' && v != 'T1' ? v : null;
};
const fromProxy = q => {
  if (!TRUST_PROXY) return false;
  const a = Buffer.from(String(q.headers['x-proxy-secret'] || '')), b = Buffer.from(PROXY_SECRET);
  return a.length == b.length && crypto.timingSafeEqual(a, b);
};
// IPv6 clients are keyed by their /64 prefix: one subscriber usually owns a whole /64
// and can rotate through all its addresses, so per-address limits would be useless.
// IPv4 (and IPv4-mapped IPv6) addresses are used as they are.
const ipKey = ip => {
  ip = String(ip || '').replace(/^::ffff:/i, '').replace(/%.*$/, '');
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map(x => (x || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
};
const clientIp = q => ipKey(fromProxy(q)
  ? (String(q.headers['x-forwarded-for'] || '').split(',').pop().trim() || q.socket.remoteAddress)
  : q.socket.remoteAddress);
const dayCounts = new Map(); // 'site|day' -> events stored today (rebuilt from the database after a restart)
const today = () => new Date().toISOString().slice(0, 10);
const dayCount = site => {
  const day = today(), k = site + '|' + day;
  if (!dayCounts.has(k)) {
    for (const old of dayCounts.keys()) if (!old.endsWith('|' + day)) dayCounts.delete(old);
    dayCounts.set(k, db.prepare('select count(*) n from ev where site=? and ts>=?').get(site, Date.parse(day + 'T00:00:00Z')).n);
  }
  return dayCounts.get(k);
};
const bumpDay = site => dayCounts.set(site + '|' + today(), dayCount(site) + 1);
// Slots are reserved when an event is queued, not when it is stored: events that arrive
// together, before the batch is written, count against the daily cap right away.
const pending = new Map();
const reserved = site => dayCount(site) + (pending.get(site) || 0);
const release = site => pending.set(site, Math.max(0, (pending.get(site) || 1) - 1));
// Paths can carry personal data (an email in a URL, an order or user id, a reset token).
// Segments that look like that are stored as ':id' (set PATH_REDACT=0 to keep paths as sent).
// PATH_ALLOW=/loan,/mortgage keeps only paths starting with one of those prefixes (the rest become '/(other)').
const PATH_REDACT = process.env.PATH_REDACT !== '0';
// PATH_ALLOW is required to store any path: unset stores none (every page becomes '/(other)'); PATH_ALLOW=* keeps all paths
// (pattern redaction still applies).
const PATH_ALLOW_RAW = (process.env.PATH_ALLOW || '').trim();
const PATH_ALLOW_ALL = PATH_ALLOW_RAW === '*';
const PATH_ALLOW = PATH_ALLOW_RAW && !PATH_ALLOW_ALL ? PATH_ALLOW_RAW.split(',').map(x => x.trim()).filter(Boolean) : null;
// What counts as an id: an encoded @ ? # = & (an email or a query string hidden in the path),
// 5+ digits, 1-6 letters then 3+ digits (ORD-12345, id98765), 16+ hex, a UUID, a 24+ character token (letters, digits, underscore) with a
// digit, or an 8-23 character mix that switches between letters and digits 3+ times (a1b2c3d4e5).
// Real page names such as /50-30-20-budget-calculator or /mortgage2024 are kept.
const swaps = x => (x.match(/\d[a-z]|[a-z]\d/gi) || []).length;
const idSeg = x => /%(40|25(40|3f|23|3d|26)|3f|23|3d|26)/i.test(x) || /^\d{5,}$/.test(x) || /^[a-z]{1,6}[-_]?\d{3,}$/i.test(x) || /^[0-9a-f]{16,}$/i.test(x) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x) || (/^\w{24,}$/.test(x) && /\d/.test(x)) || (/^[a-z0-9]{8,23}$/i.test(x) && swaps(x) >= 3);
// Names cannot be recognized. PATH_MASK_AFTER=/users,/customers stores the segment after those prefixes as ':name'.
const PATH_MASK_AFTER = process.env.PATH_MASK_AFTER ? process.env.PATH_MASK_AFTER.split(',').map(x => x.trim().replace(/^\/|\/$/g, '')).filter(Boolean) : [];
// With PATH_ALLOW=* , PATH_DEPTH=1 would keep only the first segment (/users/jane/loans -> /users); default 0 keeps full paths.
const PATH_DEPTH = Math.floor(numEnv('PATH_DEPTH', 0));
const redactPath = p => {
  if (p === '/(other)') return p;
  if (!PATH_ALLOW && !PATH_ALLOW_ALL) return '/(other)';
  if (PATH_ALLOW && !PATH_ALLOW.some(a => p === a || p.startsWith(a.endsWith('/') ? a : a + '/') || p.startsWith(a + '-'))) return '/(other)';
  if (PATH_ALLOW_ALL && PATH_DEPTH) p = '/' + p.split('/').filter(Boolean).slice(0, PATH_DEPTH).join('/');
  if (!PATH_REDACT) return p;
  const seg = p.split('/');
  return seg.map((x, i) => i > 0 && PATH_MASK_AFTER.includes(seg[i - 1]) && x ? ':name' : idSeg(x) ? ':id' : x).join('/');
};
const sitePaths = new Map(); // 'site|day' -> Set of paths seen today (the cap expires every UTC day)
const pathKey = (site, path) => {
  const day = today(), k = site + '|' + day;
  let set = sitePaths.get(k);
  if (!set) {
    for (const old of sitePaths.keys()) if (!old.endsWith('|' + day)) sitePaths.delete(old);
    set = new Set(db.prepare('select distinct path from ev where site=? and ts>=?').all(site, Date.parse(day + 'T00:00:00Z')).map(e => e.path));
    sitePaths.set(k, set);
  }
  if (set.has(path)) return path;
  if (set.size >= MAX_PATHS * 10) { C.pathsCapped++; return '/(other)'; }
  set.add(path);
  return path;
};
let dbFull = false, failUntil = 0;
const checkDbSize = () => {
  try {
    const f = process.env.DB || 'calcpulse.db';
    const mb = fs.statSync(f).size / 1048576;
    const was = dbFull; dbFull = mb > MAX_DB_MB || Date.now() < failUntil;
    if (dbFull && !was) console.error('Database is ' + Math.round(mb) + ' MB, over MAX_DB_MB=' + MAX_DB_MB + ': intake paused until it shrinks (lower RETENTION_DAYS, VACUUM, or raise the cap).');
  } catch {}
};
maintain(true);
setInterval(maintain, Number(process.env.MAINTAIN_SECONDS || 3600) * 1000).unref(); // hourly
let knownSites = null; // loaded lazily; kept in memory afterwards
const siteAllowed = site => {
  if (SITES) return SITES.has(site);
  knownSites ??= new Set(db.prepare('select distinct site from ev').all().map(e => e.site));
  if (knownSites.has(site)) return true;
  if (knownSites.size >= MAX_SITES) return false;
  knownSites.add(site);
  return true;
};
let hits = new Map(), siteHits = new Map();
setInterval(() => { hits = new Map(); siteHits = new Map(); }, 6e4).unref(); // one-minute window
// Over 20,000 addresses in a window: forget the oldest one instead of wiping every
// counter (a wipe would let an attacker reset everyone's limit by flooding addresses).
const bump = (m, key, max) => {
  if (!m.has(key) && m.size >= 20000) evictLow(m);
  const n = (m.get(key) || 0) + 1;
  m.set(key, n);
  return n > max;
};
const limited = ip => { const a = bump(hits, ip, RATE), k48 = key48(ip); return (k48 ? bump(hits, k48, RATE * 8) : false) || a; };
const siteLimited = site => bump(siteHits, site, SITE_RATE);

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
const INS = db.prepare('insert into ev(ts, site, path, name, ref, dev, vid, props, vis, cc) values(?,?,?,?,?,?,?,?,?,?)');
let queue = [], flushing = false;
// EVENT_STATUS_HEADER=1 adds X-CalcPulse-Event to every event response: `stored`, `failed`
// (database write failed, 500) or `dropped; reason=...`, so a sender can tell a stored event
// from one the server refused (stored is 204, dropped is 202).
const STATUS_HDR = process.env.EVENT_STATUS_HEADER !== '0'; // on by default; EVENT_STATUS_HEADER=0 turns it off
const sh = v => STATUS_HDR ? { 'x-calcpulse-event': v, 'access-control-expose-headers': 'x-calcpulse-event' } : {};
const done = (r, ok) => {
  if (ok) r.writeHead(204, { 'access-control-allow-origin': '*', ...sh('stored') });
  else r.writeHead(500, { 'access-control-allow-origin': '*', 'retry-after': '30', ...sh('failed') });
  r.end();
};
const flush = () => {
  flushing = false;
  const batch = queue; queue = [];
  let ok = false;
  try {
    db.exec('begin');
    for (const [row] of batch) INS.run(...row);
    db.exec('commit');
    ok = true;
  } catch (e) { try { db.exec('rollback'); } catch {} }
  if (ok) { for (const [row, r] of batch) { release(row[1]); bumpDay(row[1]); done(r, true); } return; }
  const FATAL = /FULL|BUSY|LOCKED|READONLY|IOERR|DISK|CANTOPEN/i;
  let failFast = false;
  for (const [row, r] of batch) { // the batch failed: find out which rows really fail
    release(row[1]);
    if (failFast) { C.failFast++; done(r, false); continue; }
    try { INS.run(...row); bumpDay(row[1]); done(r, true); }
    catch (e) {
      console.error('db write failed:', e.code || e.message);
      // Disk full or locked: every other row would fail the same way. Answer the rest at once
      // and pause intake (like the size cap) for WRITE_FAIL_PAUSE_S seconds.
      if (FATAL.test(String(e.code || '') + ' ' + String(e.message || ''))) { failFast = true; dbFull = true; failUntil = Date.now() + Number(process.env.WRITE_FAIL_PAUSE_S || 60) * 1000; console.error('Disk or lock error: intake paused for a minute.'); setTimeout(checkDbSize, Number(process.env.WRITE_FAIL_PAUSE_S || 60) * 1000 + 50).unref(); }
      done(r, false);
    }
  }
};
// A dropped event answers 202 Accepted (received, not stored) with a small JSON body, so it can never be mistaken for a
// stored one (204). The X-CalcPulse-Event header repeats the reason when it is on (default).
const dropped = (r, why) => {
  r.writeHead(202, { 'access-control-allow-origin': '*', 'content-type': 'application/json', ...sh('dropped; reason=' + why) });
  r.end(JSON.stringify({ status: 'dropped', reason: why }));
};
const enqueue = (row, r) => { pending.set(row[1], (pending.get(row[1]) || 0) + 1); queue.push([row, r]); if (!flushing) { flushing = true; setImmediate(flush); } };
function handleEvent(q, r) {
  const ip = clientIp(q);
  if (limited(ip)) { C.limited++; r.writeHead(429, { 'retry-after': '60', ...sh('dropped; reason=rate-limit') }); return r.end(); }
  if (ORIGINS) {
    let o = '';
    try { o = normOrigin(String(q.headers.origin || '')) } catch {}
    if (!ORIGINS.has(o)) { C.rejectedOrigins++; r.writeHead(403, sh('dropped; reason=origin')); return r.end(); }
  }
  // Fast reject before reading when the client declares a too-large body.
  if (Number(q.headers['content-length'] || 0) > MAXBODY) { r.writeHead(413, { connection: 'close', ...sh('dropped; reason=too-large') }); return r.end(); }

  let body = '', size = 0, dead = false;
  q.on('data', chunk => {
    if (dead) return;
    size += chunk.length;
    if (size > MAXBODY) { dead = true; r.writeHead(413, { connection: 'close', ...sh('dropped; reason=too-large') }); r.end(); q.destroy(); return; }
    body += chunk;
  });
  q.on('end', () => {
    if (dead) return;
    let row = null, limitedSite = false, why = 'invalid';
    try {
      if (/bot|crawl|spider|slurp|curl|wget|python-requests|headless|lighthouse|preview/i.test(q.headers['user-agent'] || '') && !process.env.ALLOW_BOTS) {
        C.bots++; return dropped(r, 'bot');
      }
      const j = JSON.parse(body);
      if (!NAMES.has(j.n)) throw 0;
      const site = String(j.s || '');
      if (!/^[\w.-]{1,40}$/.test(site)) throw 0;
      if (!siteAllowed(site)) { C.rejectedSites++; why = 'unknown-site'; throw 0; }
      if (siteLimited(site)) { C.siteLimited++; floodAt = Date.now(); limitedSite = true; why = 'site-rate'; throw 0; }
      let path = /^\/[\w\-./%~]{0,119}$/.test(String(j.u)) ? String(j.u) : '/(other)';
      path = pathKey(site, redactPath(path));
      if (dbFull || reserved(site) >= capFor(site)) { C.dropped++; floodAt = Date.now(); why = dbFull ? 'intake-paused' : 'daily-cap'; throw 0; }
      if (ipOver(site, ip)) { C.ipCapped++; floodAt = Date.now(); why = 'address-share'; throw 0; }
      const vid = crypto.createHash('sha256').update(salt() + ip + (q.headers['user-agent'] || '')).digest('hex').slice(0, 12);
      if (visitorOver(site, vid)) { C.visitorCapped++; why = 'visitor-cap'; throw 0; }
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
      row = [Date.now(), site, path, j.n, refKey(site, ref || '(direct)'), Number(j.w) < 640 ? 'mobile' : 'desktop', vid, props, vis, countryOf(q)];
    } catch (e) {}
    if (limitedSite) { r.writeHead(429, { 'retry-after': '60', ...sh('dropped; reason=site-rate') }); return r.end(); }
    // Invalid or filtered events get 202 with status dropped (nothing to retry). A failed database
    // write gets 500 so the failure is visible and logged.
    if (row) {
      // Queued and written in one transaction per turn of the event loop: under load many
      // events share one commit. The response is sent only after the write succeeded.
      return enqueue(row, r);
    }
    if (why == 'invalid') C.invalid++;
    return dropped(r, why);
  });
}

// ---- dashboard data ------------------------------------------------------------------
const statsCache = new Map(); // site -> { t, body }
function handleStats(q, r, u) {
  const s = u.searchParams.get('site') || '';
  const hit = STATS_TTL > 0 && statsCache.get(s);
  if (hit && Date.now() - hit.t < STATS_TTL) {
    r.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return r.end(hit.body);
  }
  const t0 = Date.now();
  const g = (sql, ...a) => db.prepare(sql).all(s, ...a);
  const day = 864e5;
  // Visitor-level figures count only events whose timestamp is inside the identifier
  // window, applied in the query itself: an expired row is out of these figures
  // immediately, not only after the hourly maintenance run replaces its identifiers.
  // Erased markers are excluded too. (The cutoff is a number built from Date.now(),
  // so inlining it is safe.)
  const LIVE = "ts >= " + (Date.now() - VID_RETENTION_DAYS * 864e5) + " and vid not like 'erased-%'";
  // uniq = unique views: one per visitor (daily pseudonym) per page, like GoatCounter's one count per session per path.
  const tot = g("select count(*) pv, count(distinct case when " + LIVE + " then vid end) visitors, count(distinct case when " + LIVE + " then vid || '|' || path end) uniq from ev where site=? and name='pageview'")[0];
  const dayName = ts => new Date(ts).toISOString().slice(0, 10);
  const DAY = {}, SRCV = {}, DEVV = {};
  // Chart series: pageviews and completions both come from the identifier window,
  // so the two lines describe the same traffic (completions come from the windowed
  // funnel below). The traffic alert uses all-time daily pageviews instead: it
  // compares days with days, so it must not lose history to the window.
  const dayRows = w => g("select strftime('%Y-%m-%d', ts/1000, 'unixepoch') d, count(*) n from ev where site=? and name='pageview'" + (w ? " and " + LIVE : "") + " group by d order by d");
  for (const e of dayRows(true)) DAY[e.d] = { d: e.d, pv: e.n, calcs: 0 };
  const allDays = dayRows(false).map(e => ({ d: e.d, pv: e.n }));
  // Visitors over SUSPECT_EVENTS_PER_VISITOR events in the window are suspicious.
  const heavy = Math.floor(numEnv('SUSPECT_EVENTS_PER_VISITOR', 100)); // inlined into SQL below, so it must be a plain integer
  const HEAVYVIDS = "vid in (select vid from ev where site=? and " + LIVE + " group by vid having count(*) > " + heavy + ")";
  // v = visitors in the window; vf = the same without suspicious visitors (the denominator of the filtered rate).
  const pv = g("select path, count(*) n, count(distinct case when " + LIVE + " then vid end) v, count(distinct case when " + LIVE + " and not " + HEAVYVIDS + " then vid end) vf from ev where site=? and name='pageview' group by path order by n desc limit 200", s);
  const cnt = n => Object.fromEntries(g("select path, count(*) n from ev where site=? and name='" + n + "' group by path").map(e => [e.path, e.n]));
  const ck = cnt('cta_click');
  // Offer clicks inside the identifier window: the click base of the per-1,000-
  // visitors figure, so its window matches the visitor count it is divided by.
  // Same window, suspicious visitors (over SUSPECT_EVENTS_PER_VISITOR events) removed.
  const ckf = Object.fromEntries(g("select path, count(*) n from ev where site=? and name='cta_click' and " + LIVE + " and not " + HEAVYVIDS + " group by path", s).map(e => [e.path, e.n]));
  const ckw = Object.fromEntries(g("select path, count(*) n from ev where site=? and name='cta_click' and " + LIVE + " group by path").map(e => [e.path, e.n]));
  // Ordered funnel per visit, rolled up in SQL: every pageview opens a new visit for
  // that visitor and page; calc_start, calc_result and cta_click attach to the latest
  // visit, in that order only (a result counts only after a start, a click only after
  // that result). Every figure counts a finished visit once, however many calc_result
  // events it sent. The database does the per-visit work with window functions and
  // returns one row per (page, source, device, result day) instead of one per event.
  // Budget: at most MAX_FUNNEL_ROWS of the newest in-window funnel events are read;
  // past that the figures cover only those newest rows and the payload says partial.
  const FN = "name in ('pageview','calc_start','calc_result','cta_click')";
  const nFun = g("select count(*) n from ev where site=? and " + LIVE + " and " + FN)[0].n;
  let partial = false, FLOOR = '';
  if (nFun > MAX_FUNNEL_ROWS) {
    partial = true;
    const t = g("select ts from ev where site=? and " + LIVE + " and " + FN + " order by ts desc limit 1 offset " + (MAX_FUNNEL_ROWS - 1))[0];
    if (t) FLOOR = " and ts >= " + Number(t.ts);
  }
  const of = {};
  const O0 = p => of[p] ??= { sess: 0, start: 0, res: 0, cta: 0 };
  for (const x of g(`
    with e as (
      select vid, coalesce(vis,'') vis, path, name, ref, dev, ts,
             row_number() over (partition by vid, coalesce(vis,''), path order by ts, id) rn
      from ev where site=? and ${LIVE} and ${FN}${FLOOR}),
    v as (
      select *, sum(name='pageview') over (partition by vid, vis, path order by rn) vn from e),
    w as (
      select *, min(case when name='calc_start' then rn end) over (partition by vid, vis, path, vn) s_rn from v where vn > 0),
    w2 as (
      select *, min(case when name='calc_result' and rn > s_rn then rn end) over (partition by vid, vis, path, vn) r_rn from w),
    seg as (
      select path, max(case when name='pageview' then ref end) ref, max(case when name='pageview' then dev end) dev,
             max(s_rn is not null) st,
             min(case when name='calc_result' and rn > s_rn then ts end) rts,
             max(case when name='cta_click' and rn > r_rn then 1 else 0 end) cta
      from w2 group by vid, vis, path, vn)
    select path, ref, dev, strftime('%Y-%m-%d', rts/1000, 'unixepoch') d,
           count(*) sess, sum(st) st, sum(rts is not null) res, sum(cta) cta
    from seg group by path, ref, dev, d`)) {
    const o = O0(x.path);
    o.sess += x.sess; o.start += x.st; o.res += x.res; o.cta += x.cta;
    if (x.res) {
      (DAY[x.d] ??= { d: x.d, pv: 0, calcs: 0 }).calcs += x.res;
      SRCV[x.ref] = (SRCV[x.ref] || 0) + x.res;
      DEVV[x.dev] = (DEVV[x.dev] || 0) + x.res;
    }
  }
  const series = Object.values(DAY).sort((a, b) => a.d < b.d ? -1 : 1);
  const O = p => of[p] || { sess: 0, start: 0, res: 0, cta: 0 };
  const pages = pv.map(p => ({
    path: p.path, n: p.n, v: p.v, w: O(p.path).sess, start: O(p.path).start, calcs: O(p.path).res,
    clicks: ck[p.path] || 0, use: +(O(p.path).res / Math.max(O(p.path).sess, 1) * 100).toFixed(1),
    calc: O(p.path).start > 0,
    // All four estimate figures use the same window as the visitor count (the last VID_RETENTION_DAYS days).
    // The first pair counts every click, the second leaves out suspicious visitors. Estimates, not income.
    clicksW: ckw[p.path] || 0, clicksF: ckf[p.path] || 0,
    rev: +((ckw[p.path] || 0) * CPC).toFixed(2), revF: +((ckf[p.path] || 0) * CPC).toFixed(2),
    rpk: p.v ? +((ckw[p.path] || 0) * CPC / p.v * 1000).toFixed(2) : 0, vF: p.vf, rpkF: p.vf ? +((ckf[p.path] || 0) * CPC / p.vf * 1000).toFixed(2) : 0, // filtered clicks / visitors without the suspicious ones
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
  const src = g("select ref, count(*) n, sum(name='cta_click') k from ev where site=? and name in ('pageview','calc_result','cta_click') group by ref order by n desc, ref limit 100")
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
  if (bestRev && bestRev.rev > 0) ins.push({ t: 'good', m: `${bestRev.path} earns the most from offer clicks: $${bestRev.rev} estimated in the last ${VID_RETENTION_DAYS} day(s) ($${bestRev.revF} with suspicious visitors left out), $${bestRev.rpk} estimated per 1,000 visitors over the same days. Keep the offer slot here.` });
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

  // Signals of forged or odd events (inside the visitor-id window), plus what the intake refused since the server started.
  const signals = {
    resultsWithoutStart: g("select coalesce(sum(r), 0) n from (select sum(name='calc_result') r, sum(name='calc_start') st from ev where site=? and " + LIVE + " group by vid, path having st = 0 and r > 0)")[0].n,
    heavyVisitors: g("select count(*) n from (select vid from ev where site=? and " + LIVE + " group by vid having count(*) > " + heavy + ")")[0].n,
    heavyThreshold: heavy,
    clicksWindow: g("select count(*) n from ev where site=? and name='cta_click' and " + LIVE)[0].n,
    clicksFromHeavy: g("select count(*) n from ev where site=? and name='cta_click' and " + LIVE + " and vid in (select vid from ev where site=? and " + LIVE + " group by vid having count(*) > " + heavy + ")", s)[0].n,
    refused: { visitorCap: C.visitorCapped, dailyCap: C.dropped, perAddressShare: C.ipCapped, rateLimited: C.limited, siteRateLimited: C.siteLimited, unknownSites: C.rejectedSites, rejectedOrigins: C.rejectedOrigins, writeFailures: C.failFast },
  };
  const body = JSON.stringify({ intake: 'unverified-browser-events', tot, signals, series, pages, src, dev, buckets, fields, f, ins, cpc: CPC, idwin: VID_RETENTION_DAYS, partial, flood: Date.now() - floodAt < 36e5 });
  const ms = Date.now() - t0;
  C.maxStatsMs = Math.max(C.maxStatsMs, ms);
  if (ms > 1000) { C.slowStats++; console.error('slow /api/stats for site ' + s + ': ' + ms + ' ms'); }
  if (STATS_TTL > 0) { if (statsCache.size > 200) statsCache.clear(); statsCache.set(s, { t: Date.now(), body }); }
  r.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  r.end(body);
}

// ---- CSV export (raw events for one site) -------------------------------------------
// ---- stable export contract for the tool suite: calcpulse-events/1 -----------------------------
// Columns, in this order, never renamed or reordered within contract 1:
//   session_id  pseudonymous visitor-day id (keyed hash of the stored daily id; changes every UTC day)
//   event       pageview, calc_start, calc_result, cta_click, ...
//   path        as stored (already redacted/allow-listed at intake)
//   ts          UTC ISO 8601 with milliseconds
//   country     2-letter code when COUNTRY_HEADER is configured, else empty (CSV) / null (JSON)
// Only events inside the visitor-id retention window with a live id are exported.
const EXPORT_COLUMNS = ['session_id', 'event', 'path', 'ts', 'country'];
function handleEventExport(q, r, u) {
  const p = u.searchParams, s = p.get('site') || '';
  const bad = (code, msg) => { r.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); r.end(JSON.stringify({ error: msg })); };
  if (!/^[\w.-]{1,60}$/.test(s)) return bad(400, 'site is required');
  const format = p.get('format') || 'csv';
  if (format != 'csv' && format != 'json') return bad(400, 'format must be csv or json');
  const t = k => { const v = p.get(k); if (v == null || v === '') return null; const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v); return Number.isFinite(n) ? n : NaN; };
  const from = t('from'), to = t('to'), after = Number(p.get('cursor') || 0);
  if (Number.isNaN(from) || Number.isNaN(to) || !Number.isInteger(after) || after < 0) return bad(400, 'from/to must be ISO dates or milliseconds, cursor a number');
  const cap = Number(process.env.EXPORT_MAX_ROWS || 200000);
  const limit = Math.min(cap, Math.max(1, Number(p.get('limit') || 10000) || 10000));
  const live = Date.now() - VID_RETENTION_DAYS * 864e5;
  const rows = db.prepare("select id, ts, name, path, vid, cc from ev where site=? and id>? and ts>=? and ts<=? and vid is not null and vid not like 'erased-%' order by id limit ?")
    .all(s, after, Math.max(from ?? 0, live), to ?? Date.now() + 864e5, limit + 1);
  const more = rows.length > limit; if (more) rows.pop();
  const sid = v => crypto.createHmac('sha256', SECRET).update('export|' + v).digest('hex').slice(0, 16);
  const out = rows.map(x => ({ session_id: sid(x.vid), event: x.name, path: x.path, ts: new Date(x.ts).toISOString(), country: x.cc || null }));
  const next = more ? rows[rows.length - 1].id : null;
  const h = { 'cache-control': 'no-store', 'x-export-contract': 'calcpulse-events/1', ...(next ? { 'x-next-cursor': String(next) } : {}) };
  if (format == 'json') {
    r.writeHead(200, { 'content-type': 'application/json', ...h });
    return r.end(JSON.stringify({ contract: 'calcpulse-events/1', columns: EXPORT_COLUMNS, site: s, count: out.length, next_cursor: next, rows: out }));
  }
  const cell = v => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  r.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename=calcpulse-events-' + s + '.csv', ...h });
  r.end(EXPORT_COLUMNS.join(',') + '\n' + out.map(x => EXPORT_COLUMNS.map(c => cell(x[c])).join(',')).join('\n') + (out.length ? '\n' : ''));
}
function handleExport(q, r, u) {
  const s = u.searchParams.get('site') || '';
  // Streamed in chunks of 5,000 rows, at most EXPORT_MAX_ROWS (default 200,000), so a
  // big site never builds one giant string in memory. Newest rows come last.
  const cap = Number(process.env.EXPORT_MAX_ROWS || 200000);
  // CSV cells starting with =, +, - or @ are prefixed so spreadsheets do not run them.
  const cell = v => {
    v = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
    return '"' + v.replace(/"/g, '""') + '"';
  };
  r.writeHead(200, {
    'content-type': 'text/csv', 'cache-control': 'no-store',
    'content-disposition': 'attachment; filename=calcpulse-' + s.replace(/[^\w.-]/g, '') + '.csv',
  });
  r.write('time,path,event,source,device,details\n');
  const stmt = db.prepare('select id, ts, path, name, ref, dev, props from ev where site=? and id>? order by id limit 5000');
  let last = 0, sent = 0;
  const pump = () => {
    if (r.destroyed) return;
    const rows = stmt.all(s, last);
    if (!rows.length || sent >= cap) return r.end();
    const take = rows.slice(0, cap - sent);
    last = rows[rows.length - 1].id; sent += take.length;
    const ok = r.write(take.map(x => [new Date(x.ts).toISOString(), x.path, x.name, x.ref, x.dev, x.props].map(cell).join(',')).join('\n') + '\n');
    if (ok) setImmediate(pump); else r.once('drain', pump);
  };
  pump();
}

// ---- static files: read once, served gzipped when the client accepts it ---------
const STATIC = {};
// Static files are looked up next to server.mjs, never in the current directory, so the
// server works when started from anywhere. A missing file stops start-up with a clear message.
const ROOT = fileURLToPath(new URL('.', import.meta.url));
for (const f of ['tracker.js', 'dash.html', 'dash.js', 'dash.css']) {
  if (!fs.existsSync(ROOT + f)) { console.error('Cannot start: ' + f + ' is missing from ' + ROOT + ' (server.mjs must stay in the same folder as tracker.js, dash.html, dash.js and dash.css).'); process.exit(1); }
}
const sendStatic = (q, r, name, type, extra = {}) => {
  const f = STATIC[name] ??= { raw: fs.readFileSync(ROOT + name), z: null };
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
  if (u.pathname == '/api/stats' || u.pathname == '/export.csv' || u.pathname == '/api/export/events' || u.pathname == '/api/health') {
    if (!authed(q)) { r.writeHead(401, { 'content-type': 'text/plain', ...SEC_HEADERS }); return r.end('token required'); }
  }
  if (u.pathname == '/t.js') return sendStatic(q, r, 'tracker.js', 'text/javascript', { 'access-control-allow-origin': '*' });
  if (u.pathname == '/e' && q.method == 'POST') return handleEvent(q, r);
  if (u.pathname == '/api/health') {
    let mb = 0; try { mb = fs.statSync(process.env.DB || 'calcpulse.db').size / 1048576; } catch {}
    r.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return r.end(JSON.stringify({ ok: true, version: '0.20.1', uptime_s: Math.round(process.uptime()), db_mb: +mb.toFixed(2), intake_paused: dbFull, loop_lag_ms: { p99: +(loopLag.percentile(99) / 1e6).toFixed(1), max: +(loopLag.max / 1e6).toFixed(1) }, counters: C }));
  }
  if (u.pathname == '/api/stats') return handleStats(q, r, u);
  if (u.pathname == '/export.csv') return handleExport(q, r, u);
  if (u.pathname == '/api/export/events') return handleEventExport(q, r, u);
  if (u.pathname == '/dash.js' || u.pathname == '/dash.css')
    return sendStatic(q, r, u.pathname.slice(1), u.pathname.endsWith('js') ? 'text/javascript' : 'text/css', SEC_HEADERS);
  if (u.pathname == '/') {
    r.writeHead(200, { 'content-type': 'text/html', ...SEC_HEADERS });
    return r.end(fs.readFileSync(ROOT + 'dash.html'));
  }
  r.writeHead(404);
  r.end();
}).listen(PORT, '127.0.0.1');
