# CalcPulse

Cookieless analytics built for calculator and tool sites. Zero dependencies, one Node server, one SQLite file, a 1 KB tracker.

Generic analytics tell you page views. A calculator site needs to know: who starts a calculation, who finishes, where they quit, which source brings people who actually use the tool, and which offer click pays.

## What it takes from other tools (all open source, credited)
- GoatCounter: tiny footprint, no cookies, one process.
- Umami: custom events with properties. CalcPulse answers the `umami.track(name, data)` API, so a site that already calls Umami works unchanged.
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
TOKEN=choose-a-long-random-string SECRET=another-random-string node --no-warnings server.mjs   # Node 22.5+
```
Settings (environment variables):
| Variable | Default | Meaning |
|---|---|---|
| `TOKEN` | random, printed at start | Required for the dashboard data, `/api/stats` and `/export.csv`. Send `Authorization: Bearer TOKEN`, or open `/?site=ID&token=TOKEN` once (the page keeps it for the tab and removes it from the address bar). |
| `SECRET` | `dev` | Salt for the daily visitor hash. Set it. |
| `SITES` | any | Comma list of site ids to accept, for example `SITES=my-site`. |
| `EXTRA_EVENTS` | none | Extra event names to accept besides the built-in six. |
| `RETENTION_DAYS` | 90 | Events older than this are deleted at start and hourly. |
| `CPC` | 0.5 | Assumed USD value of one offer click (an estimate, not income). |
| `PORT`, `DB` | 8090, `calcpulse.db` | Port and SQLite file. Listens on 127.0.0.1 only; put HTTPS in front. |
| `ALLOW_BOTS` | off | Keep bot and headless traffic (useful when testing). |

Add to your site: `<script defer src="https://YOUR_HOST/t.js" data-site="your-site" data-host="https://YOUR_HOST"></script>`

## Events and setup
Accepted events: `pageview` (automatic), `calc_start` (automatic on the first input inside `<main>`), `calc_result`, `cta_click`, `field_exit` (automatic when a visitor who started leaves without a result), `tile_click`.
- Result: call `calcpulse('calc_result', {balance: 5200})` when your calculator shows its answer. A site already calling `umami.track('calculator-result', data)` works unchanged.
- Offer: call `calcpulse('cta_click', {offer: 'card-a'})` when a visitor clicks your offer or affiliate link.
- Numeric properties: only numbers or numeric strings are kept, and only as a range (5200 becomes `5000+`, negatives become `negative`). Any other value is dropped. Text is kept only for `field` and `offer`, limited to letters, digits and a few symbols, 40 characters. At most 8 properties per event.

## Funnel
The funnel is ordered per visitor and page: a visitor counts at "Started" only if the `calc_start` came after their `pageview`, at "Got result" only if the result came after the start, and at "Clicked offer" only if the click came after the result. Out-of-order events are not counted. A visitor is a daily-rotating hash, so one person on two days counts twice. Earnings use the raw count of offer clicks times `CPC`.

## Privacy, retention and hosting logs
- Stored per event: time, site id, page path, event name, referrer host, mobile or desktop, the daily visitor hash, and the allowlisted properties above. No IP address, user agent, cookie or free text is stored.
- The visitor hash uses the IP and user agent only in memory, salted with `SECRET` and the date.
- Events are deleted after `RETENTION_DAYS`.
- The server writes no access log. Your reverse proxy, CDN or host probably does and will contain IP addresses: set its retention, or turn it off for `/e`.
- Do not expose the server without HTTPS and a `TOKEN`. The collection endpoint `/e` is open by design (browsers post to it) and is limited by size, event allowlist, path and site checks; it has no rate limit, so rate-limit it at your proxy.
- Dashboard output is HTML-escaped and served with a strict Content-Security-Policy. CSV cells starting with `=`, `+`, `-` or `@` are prefixed so spreadsheets do not run them.

Test: `npm test` (15 checks: ordered funnel, ranges, numeric strings, bots, auth, escaping).

## Helper scripts
- `preview_proxy.py`: mirrors a live site locally and swaps its Umami script for CalcPulse, so you can test without changing the site.
- `qa_sweep.py`: drives real Chrome (remote debugging) through your calculator pages, types into the first field and reports which pages produce a result. Needs `websocket-client`.

## Status and limits
Early (v0.3). Tested with a smoke test and a sweep of 12 calculator pages on desktop and mobile emulation. Dashboard, stats and CSV need a token. No rate limit on `/e`. Obvious bots (bot, crawler, headless, curl and similar user agents) are dropped; set ALLOW_BOTS=1 to keep them, for example when testing with headless Chrome. field_exit also fires on tab hide, not only page unload. Revenue figures are estimates from the payout you configure.

MIT licensed.
