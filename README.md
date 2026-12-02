# CalcPulse

Cookieless analytics built for calculator and tool sites. Zero dependencies, one Node server, one SQLite file, a 1 KB tracker.

Generic analytics tell you page views. A calculator site needs to know: who starts a calculation, who finishes, where they quit, which source brings people who actually use the tool, and which offer click pays.

## Screenshots
All screenshots use simulated demo data (the dashboard shows a "DEMO DATA" banner on demo sites). No real visitors or personal data.

| Light | Dark (follows the system setting) |
|---|---|
| ![Dashboard, light](docs/dashboard-light.svg) | ![Dashboard, dark](docs/dashboard-dark.svg) |

| Mobile | Arabic (right to left) | Empty state |
|---|---|---|
| ![Dashboard on a phone](docs/dashboard-mobile.svg) | ![Dashboard in Arabic](docs/dashboard-arabic.svg) | ![Empty state before the first visit](docs/empty-state.svg) |

Fresh renders (headless Chrome against a locally seeded demo site, plus one real sweep of the live Penny Path preview through a local mirror):

| Demo dashboard, desktop | Demo dashboard, mobile |
|---|---|
| ![Demo dashboard, desktop](docs/demo-dashboard-desktop.svg) | ![Demo dashboard, mobile](docs/demo-dashboard-mobile.svg) |

| Live-site sweep (real page, local mirror) | Measured speedup, v0.4 to v0.6 |
|---|---|
| ![Real calculator page tracked by CalcPulse](docs/live-site-sweep.svg) | ![Query times before and after](docs/perf-before-after.svg) |

## What it takes from other tools (all open source, credited)
- GoatCounter: tiny footprint, no cookies, one process.
- Umami: custom events with properties. CalcPulse answers the `umami.track(name, data)` API, so a site that already calls Umami works unchanged. The bridge works in every load order: CalcPulse first (until the page has finished loading (parsing and `defer` scripts included) no stub is installed, so the real Umami v2 installs itself and we wrap it: both receive `umami.track`; if no Umami appears, a stub answers after DOMContentLoaded, or after load when a `data-website-id` script tag exists), Umami first (we wrap its `track`, so calls reach both), and a late replacement of `window.umami` (a property setter bridges the new object the moment it is assigned; where `defineProperty` is not allowed on `window`, we re-bridge on load and at 250 ms / 1 s / 3 s, and an event in that small gap reaches Umami but can miss CalcPulse).
- Plausible: visitor id is a daily-rotating salted hash, never stored raw. No IP or user agent is saved.

## What it adds
- Zero-config funnel: `calc_start` on the first input, `calc_result`, `cta_click`.
- Drop-off by field: `field_exit` records which field the visitor last touched before leaving.
- Numeric inputs are stored as ranges only (balance 5200 becomes `balance:5000+`).
- Plain-language "What to do next" insights: best earning page, pages with low completion, biggest field drop-off, best source by quality, traffic alert vs the 7-day average.
- Earnings come only from tracked offer clicks times a payout you set (`CPC`). No invented ad revenue.
- Arabic/English dashboard (`?lang=ar`, RTL), CSV export (`/export.csv?site=...`), empty state, demo-data banner.

## Run
```
npm run genkey          # prints a fresh TOKEN and SECRET (uses crypto.randomBytes)
TOKEN=... SECRET=... TRUST_PROXY=1 node --no-warnings server.mjs   # Node 22.5+
```
Generate secrets, never invent them: people pick predictable strings (`--genkey` uses `crypto.randomBytes`; `openssl rand -hex 24` works too). As a floor, the server refuses to start unless `TOKEN` and `SECRET` are each at least 16 characters with at least 10 distinct characters, are not a repeated pattern or a common word (password, changeme, 12345...), and differ from each other. That check is only a floor: a long, mixed, hand-typed string can still be predictable. There are no defaults. The SQLite file is listed in `.gitignore`; never commit it.

| Variable | Default | Meaning |
|---|---|---|
| `TOKEN` | required | Needed for `/api/stats` and `/export.csv`, sent only as `Authorization: Bearer TOKEN`. It is never accepted in a URL. The dashboard asks for it and keeps it in `sessionStorage` for that tab. |
| `SECRET` | required | Salt for the daily visitor hash. |
| `TRUST_PROXY` | off | Set to `1` only behind a proxy that sets `X-Forwarded-For` itself, **and** only if the origin is firewalled so that nothing but the proxy can reach it, **or** you also set `PROXY_SECRET` (below). Otherwise anyone who reaches the origin directly can spoof `X-Forwarded-For` and bypass the rate limiter. With it off, the socket address is used and the header is ignored. |
| `RATE_PER_MIN` | 120 | Events accepted per client address per minute on `/e`; over that gets 429. A failed database write returns 500 (a stored event returns 204; a dropped event returns 202 with a JSON body). The counter lives in memory, per process: it resets on restart and is not shared between instances. |
| `FIELDS`, `OFFERS` | none (text values dropped) | Explicit comma lists of allowed values for the `field` and `offer` properties. A value not on the list is stored as `(other)`. With no list set, those text values are not stored at all. |
| `SITES` | any | Comma list of site ids to accept. |
| `EXTRA_EVENTS` | none | Extra event names to accept besides the built-in six. |
| `RETENTION_DAYS` | 90 | Events older than this are deleted at start and hourly. |
| `VID_RETENTION_DAYS` | 7 | After this many days an event's visitor ids are replaced by a per-row marker, so within-day pseudonyms never persist. This is a logical replacement in the live database, not physical erasure: freed SQLite pages and backups can still hold old hashes until you run `VACUUM` (or delete the file) and backups rotate. Visitor-level figures (visitors, funnel, use rate, earnings per 1,000 visitors) count only events inside this window, applied by timestamp in every query so expired events drop out immediately, not only after the hourly maintenance run; erased markers never count either. Pageview, source and device counts stay exact and all-time, and both sides of every rate sit in the same window. Bad values fall back to 7; values over `RETENTION_DAYS` are capped. |
| `PROXY_SECRET` | none (required with `TRUST_PROXY=1`) | The server refuses to start with `TRUST_PROXY=1` and no `PROXY_SECRET` (16+ characters). Your proxy sends it as `X-Proxy-Secret`; only those requests get `X-Forwarded-For` trusted. A direct hit is limited by its socket address and its forwarded header is ignored. |
| `MAX_PATHS` | 200 | Page paths kept per site. Intake takes up to 10x this many distinct paths a day (counted in `/api/health` when it stops), then the maintenance job keeps the busiest 200 of the last 7 days and folds the rest into `/(other)`, so junk paths that arrive first do not push real pages out. A site with more than 200 genuinely active pages should raise it. |
| `MAX_EVENTS_PER_SITE_DAY` | 20000 | Events stored per site per UTC day; the rest are dropped (counted in `/api/health`, logged, and the dashboard shows a "flood suspected" banner for an hour). Override per site with `SITE_EVENT_CAPS=shop:500000,blog:10000`. No single client may use more than `IP_SHARE_PCT` (default 5) percent of a site's cap. Raise both for a busy site. |
| `IP_SHARE_PCT` | 5 | Per-client share of a site's daily event cap (minimum 20 events). IPv6 clients are keyed by their /64 prefix everywhere (rate limit, this share, visitor hash) and also counted per /48, which gets 4x this share (8x the per-minute rate limit); full counter tables forget the quietest of the oldest 32 keys, not the oldest; visitors behind one shared address count together. |
| `MAX_FUNNEL_ROWS` | 200000 | The funnel is rolled up in SQL; at most this many of the newest in-window funnel events are read per stats call. Past that the dashboard figures cover the newest rows only and `/api/stats` carries `partial: true`. |
| `MAINTAIN_SECONDS` | 3600 | How often the hourly job runs: age purge, row cap, top-N referrer compaction, identifier erasure, VACUUM when over `MAX_DB_MB`. |
| `EVENT_STATUS_HEADER` | on (`0` turns it off) | Adds `X-CalcPulse-Event` to every event response: `stored`, `failed` (500, database write failed) or `dropped; reason=daily-cap\|intake-paused\|address-share\|rate-limit\|site-rate\|unknown-site\|bot\|invalid`. Dropped events answer 202 Accepted with `{"status":"dropped","reason":"..."}` (stored is 204; rate limits are 429, origin 403, size 413), so a stored event is never mistaken for a dropped one even with the header off, and a sender still does not retry; the header, and the counters in `/api/health` (`dropped`, `ipCapped`, `limited`, `siteLimited`, `rejectedSites`, `bots`, `invalid`, `failFast`), tell them apart. |
| `COUNTRY_HEADER` | unset | Name of a header your proxy or CDN sets to the visitor's 2-letter country (for example `CF-IPCountry`). Read only on requests that carry the proxy secret; stored as a 2-letter code for the export contract. |
| `MAX_EVENTS_PER_VISITOR_DAY` | 200 (0 = off) | Most events stored per visitor-day per site. Events are unverified browser input: anyone who knows a site id can send them, so this limits what one forger or one looping page can add. Dropped events are counted as `visitorCap` and reported with `EVENT_STATUS_HEADER`. |
| `SECURE_DELETE` | on (`0` turns it off) | Replaced and deleted values are zeroed inside the database file, so erased visitor ids do not stay readable in free space. Copies made before the erase (backups) are not changed. |
| `BOOT_LOCK_WAIT_S` | 10 (a value that is not a number falls back to 10 with a warning; same for `BUSY_TIMEOUT_MS`) | At start-up, how long to wait for a database another process holds locked before stopping with a clear message (exit code 1). |
| `BUSY_TIMEOUT_MS` | 50 | How long a database call waits for a lock held by another process (a backup tool, a shell). The event loop waits too, so keep it small. A maintenance cycle that still cannot get the lock is skipped and counted (`maintainFailed` in `/api/health`); the server keeps running. |
| `PATH_REDACT` | on | Path segments that look like personal data are stored as `:id`: an email or a query string hidden in the path (encoded `@ ? # = &`), 5+ digits, 1-6 letters then 3+ digits (`ORD-12345`, `id98765`), a UUID, 16+ hex characters, a 24+ character token with a digit, or an 8-23 character letters/digits mix (`a1b2c3d4e5`). Page names such as `/50-30-20-budget-calculator` or `/mortgage2024` are kept. A real query string (`?` or `#`) never reaches storage: the path becomes `/(other)`. Set `0` to keep paths as sent. |
| `PATH_MASK_AFTER` | unset | Names cannot be recognized by pattern. `PATH_MASK_AFTER=/users,/customers` stores the segment after those prefixes as `:name`. For anything else use `PATH_ALLOW`. |
| `PATH_ALLOW` | unset: no paths stored | Required to store page paths. Comma-separated prefixes, for example `/loan,/mortgage`; any other path is stored as `/(other)`. Spaces around entries (and around `*`) are ignored. A prefix matches the page itself, pages below it, and hyphenated siblings: `/loan` keeps `/loan`, `/loan/rates` and `/loan-calculators`, but not `/loans`. Unset stores no path at all (every page counts as `/(other)`, and start-up says so). `PATH_ALLOW=*` stores every path after pattern redaction; `PATH_DEPTH=1` then keeps only the first segment. |
| `WRITE_FAIL_PAUSE_S` | 60 | After a disk-full, locked or I/O error on a write, intake pauses for this many seconds and queued events are answered at once. |
| `AUTO_VACUUM_CONVERT` | on | A database created before v0.14 is converted once at start-up (one full VACUUM, needs about 1.2x the file in free disk). Afterwards the size pause is lifted by incremental vacuum in small chunks. `0` skips the conversion; a full VACUUM then runs at most once per `VACUUM_MIN_HOURS`. |
| `SITE_RATE_PER_MIN` | 3000 | Events per site per minute across all clients, on top of the per-address `RATE_PER_MIN` (429 when exceeded). |
| `MAX_DB_MB` | 512 | Intake pauses (and logs once) while the database file is larger than this. The maintenance job then runs `VACUUM` (at most once per `VACUUM_MIN_HOURS`, default 12, and only when free disk is at least 1.2x the file size; the duration is logged), so the pause lifts by itself once enough rows are gone. |
| `MAX_ROWS` | 1000000 | Past this many rows the oldest are deleted first at the maintenance run, so size is bounded as well as age. |
| `STATS_CACHE_SECONDS` | 30 | `/api/stats` is cached per site for this long (0 turns it off); the dashboard can lag by up to this. Slow requests (over 1 s) and hourly counters of 429s, rejected sites/origins, dropped events are logged to stderr. |
| `EXPORT_MAX_ROWS` | 200000 | The CSV export streams in chunks and stops at this many rows. |
| `MAX_REFS_PER_DAY` | 200 | Referrer hosts kept per site. Intake accepts up to 10x this many distinct hosts a day (half of those slots reserved for hosts seen on two or more earlier days); the maintenance job then keeps the top 200 by traffic (established hosts first) and folds the rest into `(other)`, so junk that arrives first does not win. The sources table shows the top 100. |
| `MAX_SITES` | 50 | When `SITES` is not set, the most distinct site ids the database will accept; events for new ids past the cap are dropped quietly. Always set `SITES` in production: it is the real fix, this cap only bounds the damage. |
| `ORIGINS` | any | Comma list of browser origins allowed to post events, matched as full normalized origins (`scheme://host[:port]`, default ports dropped, case-insensitive): `https://a.example`, `http://a.example` and `https://a.example:8443` are three different origins. A bad entry refuses startup. Checked against the `Origin` header: filters accidents and casual spam; a determined forger can send any header, so this is not proof of genuineness. |
| `CPC` | 0.5 | Assumed USD value of one offer click (an estimate, not income). |
| `PORT`, `DB` | 8090, `calcpulse.db` | Port and SQLite file. Listens on 127.0.0.1 only; put HTTPS in front. |
| `ALLOW_BOTS` | off | Keep bot and headless traffic (useful when testing). |

`GET /api/health` (Bearer token) returns the counters (429s, rejected sites and origins, dropped events, capped referrers and paths, compactions, vacuums), database size and whether intake is paused, for scraping.

**Production checklist:** set `SITES` and `ORIGINS`; behind a proxy set `TRUST_PROXY=1` plus `PROXY_SECRET` (or firewall the origin); rate-limit at the proxy; keep identifiers out of URLs.

Add to your site: `<script defer src="https://YOUR_HOST/t.js" data-site="your-site" data-host="https://YOUR_HOST"></script>`


## Export contract for the tool suite: `calcpulse-events/1`

`GET /api/export/events?site=SITE[&format=csv|json][&from=ISO|ms][&to=ISO|ms][&limit=N][&cursor=ID]` with `Authorization: Bearer TOKEN`. One row per event, exactly these columns in this order (never renamed or reordered within contract 1; a breaking change would be `calcpulse-events/2` on a new name):

| column | meaning |
| --- | --- |
| `session_id` | Pseudonymous visitor-day id: a keyed hash (16 hex) of the stored daily visitor id. The same visitor on the same UTC day shares it; it changes every day and cannot be reversed without `SECRET`. |
| `event` | `pageview`, `calc_start`, `calc_result`, `cta_click`, and so on. |
| `path` | The stored path, already redacted or allow-listed at intake (`PATH_REDACT`, `PATH_ALLOW`). |
| `ts` | UTC ISO 8601 with milliseconds. |
| `country` | Two-letter code, only when `COUNTRY_HEADER` is set (for example `CF-IPCountry`) and the request came through your proxy with the proxy secret; otherwise empty (CSV) or `null` (JSON). The IP is never stored. |

Retention: only events inside the `VID_RETENTION_DAYS` window with a live id are exported (erased ids and older events are left out, so an export never returns an id the stats no longer count). Responses carry `x-export-contract: calcpulse-events/1`. JSON is `{contract, columns, site, count, next_cursor, rows:[...]}`; CSV has the header row, quoted cells and formula-safe values. `limit` defaults to 10,000 (maximum `EXPORT_MAX_ROWS`, 200,000); when more rows exist the JSON `next_cursor` and the CSV `x-next-cursor` header give the value to pass as `cursor` for the next page. Events are ordered by arrival.

## Estimates and suspicious-event signals

Every earnings figure on the dashboard is an estimate and is labelled as one: it is clicks x your assumed payout (`CPC`), not money received. The "Suspicious-event signals" card lists, for the last `VID_RETENTION_DAYS` days: calculation results with no start (an event sequence a real page does not produce), visitors with more than `SUSPECT_EVENTS_PER_VISITOR` events (default 100), and, since the server started, what the intake refused (over the daily cap, over one address share, rate limited, unknown sites, rejected origins, write failures). The same numbers are in `signals` of `/api/stats`. They are hints, not proof: a determined forger can imitate real sequences (see the forgery section).

## Events and setup
Accepted events: `pageview` (automatic), `calc_start` (automatic on the first input inside `<main>`), `calc_result`, `cta_click`, `field_exit` (automatic when a visitor who started leaves without a result), `tile_click`.
- Result: call `calcpulse('calc_result', {balance: 5200})` when your calculator shows its answer. A site already calling `umami.track('calculator-result', data)` works unchanged. Both load orders reach CalcPulse and Umami's collector (tested in real Chrome with the pinned Umami v2 release). Limit: a call to `umami.track` before Umami has loaded fails, as it would without CalcPulse; an Umami script injected after page load (not in the HTML) after CalcPulse may find our stub and keep it, so load it in the HTML.
- Offer: call `calcpulse('cta_click', {offer: 'card-a'})` when a visitor clicks your offer or affiliate link.
- Numeric properties: only numbers or numeric strings are kept, and only as a range (5200 becomes `5000+`, negatives become `negative`). Any other value is dropped. Text is kept only for `field` and `offer`, limited to letters, digits and a few symbols, 40 characters. At most 8 properties per event.

## Funnel
Ordered per visit. Each `pageview` opens a new visit for that visitor and page. Later events attach to the latest visit: `calc_start` counts, then `calc_result` counts only after a start, then `cta_click` only after a result. Out-of-order events are ignored. Every figure (funnel, source, device, per-day completions) counts a finished visit once, however many `calc_result` events it sends. Each page load sends a random visit id that lives only in memory (no cookie, no storage); the server keeps a salted hash of it. So two tabs open at once, or two visits on the same day, are separate visits, not one merged funnel. A `calc_result` sent by any route (`calcpulse(...)`, `umami.track(...)`) marks that visit as finished, so leaving afterwards is not counted as a field exit. Charts, insights and rates never mix windows: the daily chart, the use rates (page, source, device) and the mobile comparison all count visits inside the identifier window; all-time figures (pageview totals, estimated earnings, the traffic alert) are labeled as such. The visitor id is a daily-rotating hash, so the same person on two days counts as two visitors, and a multi-day visitor figure is the sum of daily uniques: the hash cannot dedupe the same person across days. Earnings are estimates: the raw count of tracked offer clicks times the `CPC` payout you chose, not income.

`field_exit` records the last field touched when a visitor who started leaves without a result. It is sent when the page is unloaded (`pagehide`), or when the tab has stayed hidden for 30 seconds. Switching tabs and coming back is not an exit. Limit: a mobile browser that kills a backgrounded tab before the 30 seconds pass sends nothing, so exits are undercounted there.

## Privacy, retention and hosting logs

Optional country: off by default. With `COUNTRY_HEADER` set, a 2-letter country code supplied by your own proxy is stored with each event (no IP, no city). Leave it unset to store none.
- Stored per event: time, site id, page path, event name, referrer host, mobile or desktop, the daily visitor hash, and the allowlisted properties above. No IP address, user agent, cookie or free text is stored.
- The tracker sends the page path, and a path can carry personal data if the site puts it in the URL (`/user/ahmed`, `?email=...` in the path): keep identifiers out of your URLs, or they land in the stats and the CSV export.
- The visitor hash uses the IP and user agent only in memory, salted with `SECRET` and the date.
- Events are deleted after `RETENTION_DAYS`.
- The server writes no access log. Your reverse proxy, CDN or host probably does and will contain IP addresses: set its retention, or turn it off for `/e`.
- The collection endpoint `/e` is open by design (browsers post to it). It cuts off any body over 4 KB while reading (and rejects upfront when a too-large `Content-Length` is declared), checks the event name, site id and path, optionally checks the browser `Origin` (`ORIGINS`), and rate-limits per client address (`RATE_PER_MIN`). The limiter is in memory and per process; for real abuse protection also rate-limit at your proxy or CDN. Use HTTPS in front.

## Forgery risk (read this before trusting the numbers)
Anyone can POST made-up events to `/e`: there is no way to prove a browser event is genuine, and the allowlists, bot filter and rate limit only limit junk, they cannot prove truth. So:
- Treat every figure as directional, never billing-grade. Revenue numbers are click counts times a payout you chose.
- Set `SITES` and `ORIGINS` so random third parties cannot pollute your stats by accident.
- Put rate limiting at your proxy or CDN for real abuse; the built-in limiter is per process and resets on restart.
- Watch for outliers: a sudden spike in events from one source, path or day is a reason to investigate, not to celebrate.
- Dashboard output is HTML-escaped and served with a strict Content-Security-Policy: `script-src 'self'` and `style-src 'self'` (the dashboard has no inline script or style blocks; only style attributes for bar widths are allowed). CSV cells starting with `=`, `+`, `-` or `@` are prefixed so spreadsheets do not run them.

Test: `npm test` (185 checks: one-count-per-visit for source, device and day, weak secrets refused, event delivery incl. 500 on a failed database write, overlapping visits, completion by every call path, allowlists required, per-visit funnel, ranges, numeric strings, allowlists, bots, auth, token-not-in-URL, CSP, body size limit, rate limit, required secrets, retention, tab-switch exit logic, genkey secrets, ORIGINS allowlist, visitor-id erasure and the identifier cutoff by timestamp before and after maintenance, identifier-window normalization values, Umami bridge in every load order incl. late replacement and the defineProperty-refused fallback, golden differential output, ORIGINS edge cases). CI also runs `bridge_test.sh`: real headless Chrome delivers events with a pinned Umami v2 stand-in (`fixtures/umami.js`) and the real Umami v2 release file (`fixtures/umami-v2-release.js`, sha256-pinned, 2026-12-01) in both script orders, after a late replacement of `window.umami`, and on the defineProperty-refused fallback path, asserting exact delivery to BOTH CalcPulse and a stand-in Umami collector (`.github/workflows/test.yml`).

## Helper scripts
- `preview_proxy.py`: mirrors a live site locally and swaps its Umami script for CalcPulse, so you can test without changing the site.
- `qa_sweep.py`: drives real Chrome (remote debugging) through your calculator pages, types into the first field and reports which pages produce a result. Needs `websocket-client`.
- `bridge_test.sh` (six pages, including the real Umami v2 release file `fixtures/umami-v2-release.js`, pinned by sha256): loads the tracker and a pinned Umami v2 stand-in in headless Chrome in both script orders, after a late replacement of `window.umami`, and with `defineProperty` refused on `window`; fails the build unless every page delivers pageview, calc_start and calc_result to CalcPulse, and pages with a real Umami-side track also deliver to a stand-in Umami collector. Runs in CI on every push.

## Status and limits
Load (local, one core, synthetic events, 10 requests per simulated user): 10 users 355 req/s p99 71 ms; 200 users 1,229 req/s p99 308 ms; 1,000 users 1,729 req/s p99 1.15 s; 2,000 users 1,733 req/s p99 2.0 s; no errors. Events are written in batched transactions (v0.13; before it, 1,000 users topped out at 728 req/s with p99 12 s). One Node process is the ceiling: for more, put a CDN or queue in front.
Erasure and backups: `VID_RETENTION_DAYS` replaces visitor ids in the live database after the window, and the hourly job runs maintenance, so an id can persist up to the retention window plus one `MAINTAIN_SECONDS` interval (default 1 hour). Freed SQLite pages are reused or returned by incremental vacuum only when the file is over `MAX_DB_MB`, so old ids can remain in free pages until then. Backups and copies are outside CalcPulse: they keep ids until your own backup rotation deletes them, so set the rotation to your retention promise. Limits of path redaction: it recognizes id patterns, not meaning. A name or a short code that fits no pattern is stored as sent unless you list its parent with `PATH_MASK_AFTER` or allow-list pages with `PATH_ALLOW`. Events dropped while intake is paused (size cap, disk or lock error, daily cap) are answered 202 with a `dropped` body, not the 204 of a stored event; watch the `/api/health` counters. Paths are redacted at intake (see `PATH_REDACT`), so ids in URLs are never stored.
The dashboard shows Pageviews, Unique views (one per visitor per page, like GoatCounter's count per session per path; visitors are daily pseudonyms, so the same person on two days counts twice) and Visitors. Like Visitors, unique views exclude events past `VID_RETENTION_DAYS`.
Early (v0.21.2). The server finds `tracker.js` and the dashboard files next to `server.mjs`, so it can be started from any directory; it refuses to start, with a message, if one of them is missing. CI runs `npm test` and the real-Chrome bridge test on every push (`.github/workflows/test.yml`). Tested with a smoke test and a sweep of 12 calculator pages on desktop and mobile emulation. Obvious bots (bot, crawler, headless, curl and similar user agents) are dropped; set ALLOW_BOTS=1 to keep them, for example when testing with headless Chrome. Exits are undercounted on mobile browsers that kill background tabs. Revenue figures are estimates from the payout you configure.

MIT licensed.

Limits, v0.17: all figures come from unverified browser events (the dashboard says so; the stats payload carries `intake: "unverified-browser-events"`). "Unique" means one per visitor per day per page, not a person count. A write waiting on a lock can stall the event loop for up to `BUSY_TIMEOUT_MS` (50 ms by default) per write batch. In production set `PATH_ALLOW` (for example `/loan,/mortgage`) so only listed page prefixes are stored; start-up prints a notice when it is unset. Backups: keep them short-lived and delete old ones on your visitor-id retention schedule, because a backup made before an erase still holds the old ids.

v0.18: (1) `X-CalcPulse-Event` (`stored`, `dropped; reason=...`, `failed`) is now on by default, including the early 403 (origin) and 413 (too large) drops; `EVENT_STATUS_HEADER=0` turns it off. (2) Without `PATH_ALLOW`, only the first path segment is stored (`PATH_DEPTH`, default 1; 0 keeps full paths with pattern redaction). This is a default depth limit, not a page allowlist: use `PATH_ALLOW` to name the pages you want kept. (3) The stats payload reports offer clicks in the window and how many came from suspicious visitors (more than `SUSPECT_EVENTS_PER_VISITOR` events); the dashboard shows estimated earnings without them. Nothing is verified: the browser sends every event, so a forger can stay under the thresholds, and conversion and earnings figures stay estimates.

Threat model, status header: the drop reasons in `X-CalcPulse-Event` (rate-limit, origin, too-large, visitor-cap and so on) are sent to any anonymous sender. This discloses the intake rules by design, so a legitimate site can tell a dropped event from a stored one. Turn the header off with `EVENT_STATUS_HEADER=0` if you prefer not to show them. The limits themselves are not secret and do not depend on being hidden.

v0.19: (1) Earnings estimates come in pairs over the same window (the last `VID_RETENTION_DAYS` days, the window of the visitor counts): every click, and every click minus suspicious visitors (`rev`/`revF`, `rpk`/`rpkF`, `clicksW`/`clicksF` per page; two cards and two table columns on the dashboard). The displayed figures are tested against the payload. (2) `PATH_ALLOW` is required to store paths; without it no path is stored (`PATH_ALLOW=*` opts in to all). (3) Process-local limits are tighter by default (`MAX_EVENTS_PER_SITE_DAY` 20000, `SITE_RATE_PER_MIN` 3000). Database calls still run on the request event loop: each write batch can stall it for up to `BUSY_TIMEOUT_MS` (50 ms) when another process holds a lock, and one stats query can take longer on a large file (`maxStatsMs`). `/api/health` reports `loop_lag_ms` (p99 and max since start) so you can see the real stall; if it is too high for you, run behind a proxy that rate limits, lower `MAX_ROWS`, or keep the database small. Moving database work to a worker thread is not done. (4) The Umami bridge reaches both Umami and CalcPulse when CalcPulse loads first.

v0.20: (1) Event-loop stall: database calls still run on the request thread (not moved to a worker). A test holds an exclusive lock on the database from another process for about 2 s while 200 events arrive: `/api/health` answered within about 125 ms at worst and `loop_lag_ms.max` stayed near 110 ms, under the 400 ms the test asserts. Events during a lock may fail with 500 (`failed`), they do not queue without bound. (2) The Umami bridge is tested in real Chrome with the pinned real Umami release for: both plain, both `defer` in both orders, and `defer` CalcPulse with `async` Umami in both orders (ten pages, one event each at CalcPulse and at Umami). This found and fixed a real bug: with both scripts deferred and CalcPulse first, the stub was installed before Umami ran and kept Umami from initializing. (3) The filtered rate is defined: filtered clicks divided by the visitors left after removing suspicious ones (`vF`, `rpkF`); the gross rate divides all clicks by all visitors. The dashboard has a column for each. (4) `PATH_ALLOW` values are trimmed and prefix matching (including `/loan-calculators` for `/loan`) is documented and tested.

v0.20.1: (1) Dropped events answer 202 with `{"status":"dropped","reason":...}`; stored events answer 204; failures 500. (2) The bridge browser test has thirteen pages and controls network timing with a delay server for the Umami script (0 ms and 800 ms, async, in both orders with a deferred CalcPulse), and checks Umami readiness explicitly: the page waits for the real Umami (it has `identify()`, a stub does not) and reports ready-yes or ready-no to the collector, which the test asserts. Known limit, asserted: an Umami script injected after page load is not initialized (ready-no) because the stub is already there. (3) tracker tests for `readyState` interactive (defer) in three cases.

v0.21.0: (1) Dashboard queries now run in a worker thread (`stats.mjs`, `stats-worker.mjs`) on a read-only connection, so a slow stats call no longer blocks the thread that takes events. At most `STATS_QUEUE_MAX` (default 4) stats calls are in flight or waiting; more get `503` with `retry-after: 5`. Test: 150,000 stored events, five stats calls at once while 40 events are posted: all events stored (204), the queue answered 503 beyond its bound, health stayed under about 200 ms and loop lag under about 225 ms (asserted under 400 ms). Before this the same stats call held the request thread for its whole run (about 1.7 s here). The event write path (small batches, `BUSY_TIMEOUT_MS`) and the CSV/JSON exports (5,000-row pages) still run on the request thread; the lock test covers the write path. (2) The database is in WAL mode so the worker can read while events are written. **Backups:** copy the `-wal` and `-shm` files with the database, or use `sqlite3 calcpulse.db ".backup out.db"`; a copy of the main file alone can miss recent events. The hourly maintenance run ends with `wal_checkpoint(TRUNCATE)`, which moves erased pages into the main file and empties the `-wal` file; erased ids are therefore gone from the main file after that run, and `SECURE_DELETE` still zeroes freed pages. The `-wal` file counts toward `MAX_DB_MB`.

v0.21.1: if the stats worker dies hard, the server rejects every waiting stats call (they answer 500), starts a new worker, and counts it as `statsWorkerRestarts` in `/api/health`; busy slots do not leak, so `/api/stats` does not stay at 503. Test: six crashes in a row with a queue of 2, then stats answers 200 again. The crash hook only exists with `CP_TEST_HOOKS=1`, which is for tests only.

v0.21.2. The stats worker is supervised: it restarts with backoff (`STATS_WORKER_BACKOFF_MS`, default 100, doubling to 5 s), gives up after `STATS_WORKER_MAX_FAILURES` (default 5) and answers 503 for `STATS_WORKER_COOLDOWN_S` (60) before one new attempt; a stuck query is ended after `STATS_TIMEOUT_S` (120). Failures to construct the worker or post to it are caught, and every waiting call is rejected on every exit path. Health counters are now exact: `dropped` is the daily cap only, `intakePaused` counts drops while intake is paused, and `writeFailures` includes the failing row. The funnel cutoff is ordered by (ts, id), so timestamp ties are deterministic. Early 403, 413 and 429 answers carry the CORS header. Exports (`/export.csv` and the events export) now run in the stats worker, at most `EXPORTS_MAX` (2) at a time, else 503. Known limit: event writes and maintenance (retention, checkpoint) still run on the request thread, because a second writer connection would contend with event flushes; they are short batches. Tests cover a WAL checkpoint and an online backup (`VACUUM INTO`) with an open reader.
