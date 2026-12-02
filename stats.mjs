// CalcPulse stats computation. It runs in a worker thread (stats-worker.mjs) on its own read-only database
// connection, so a slow dashboard query never blocks the request thread that takes events.
// X carries the settings and a snapshot of the intake counters from the main thread.
export function computeStats(db, s, X) {
  const { C, CPC, MAX_FUNNEL_ROWS, VID_RETENTION_DAYS, floodAt } = X;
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
  const heavy = X.heavy; // inlined into SQL below, so it must be a plain integer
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
  let partial = false, FLOOR = '', floor = null; // floor: the oldest (ts, id) the funnel reads when partial
  if (nFun > MAX_FUNNEL_ROWS) {
    partial = true;
    // Total order (ts, then id) so rows with the same timestamp cannot make the cutoff, or the row count, vary.
    const t = g("select ts, id from ev where site=? and " + LIVE + " and " + FN + " order by ts desc, id desc limit 1 offset " + (MAX_FUNNEL_ROWS - 1))[0];
    if (t) floor = { ts: Number(t.ts), id: Number(t.id) };
    if (t) FLOOR = " and (ts > " + Number(t.ts) + " or (ts = " + Number(t.ts) + " and id >= " + Number(t.id) + "))";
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
    refused: { visitorCap: C.visitorCapped, dailyCap: C.dropped, perAddressShare: C.ipCapped, rateLimited: C.limited, siteRateLimited: C.siteLimited, unknownSites: C.rejectedSites, rejectedOrigins: C.rejectedOrigins, intakePaused: C.intakePaused, writeFailures: C.writeFailed },
  };
  return JSON.stringify({ intake: 'unverified-browser-events', tot, signals, series, pages, src, dev, buckets, fields, f, ins, cpc: CPC, idwin: VID_RETENTION_DAYS, partial, funnelFloor: floor, flood: Date.now() - floodAt < 36e5 });
}
