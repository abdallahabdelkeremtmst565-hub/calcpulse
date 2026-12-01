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
node --no-warnings server.mjs            # needs Node 22.5+ (node:sqlite)
PORT=8090 DB=./cp.db CPC=0.5 SECRET=change-me node --no-warnings server.mjs
```
Add to your site: `<script defer src="https://YOUR_HOST/t.js" data-site="your-site" data-host="https://YOUR_HOST"></script>`
Dashboard: `http://YOUR_HOST/?site=your-site`. Offer click: `calcpulse('cta_click',{offer:'name'})`.
Test: `npm test` (7 checks).

## Helper scripts
- `preview_proxy.py`: mirrors a live site locally and swaps its Umami script for CalcPulse, so you can test without changing the site.
- `qa_sweep.py`: drives real Chrome (remote debugging) through your calculator pages, types into the first field and reports which pages produce a result. Needs `websocket-client`.

## Status and limits
Early (v0.2). Tested with a smoke test and a sweep of 12 calculator pages on desktop and mobile emulation. No authentication on the dashboard or the stats API: put it behind your own proxy or network rule before exposing it. Set `SECRET` in production. Obvious bots (bot, crawler, headless, curl and similar user agents) are dropped; set ALLOW_BOTS=1 to keep them, for example when testing with headless Chrome. field_exit also fires on tab hide, not only page unload. Revenue figures are estimates from the payout you configure.

MIT licensed.
