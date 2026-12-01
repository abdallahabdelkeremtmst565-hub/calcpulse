#!/usr/bin/env python3
# CalcPulse UX + performance harness. Synthetic data only; headless Chrome via CDP.
# Usage (from the repo root): python3 uxperf.py [seed|ux|perf|all]
import json, os, random, sqlite3, subprocess, sys, time, urllib.request

DB = '/tmp/uxperf-cp.db'
PORT = 8097
BASE = 'http://127.0.0.1:%d' % PORT
TOK = 'c9f1a4e28b7d4036951e8f2ab6c3d751'
SEC = '3d8a9f04c2e647b19a5d6e0f13829cb7'
random.seed(42)

SCHEMA = '''create table if not exists ev(
  id integer primary key, ts integer, site text, path text, name text,
  ref text, dev text, vid text, props text, vis text);
  create index if not exists i1 on ev(site, ts);'''

PATHS = ['/loan-calculator', '/mortgage-calculator', '/savings-calculator', '/bmi-calculator', '/']
REFS = ['(direct)', 'google.com', 'bing.com', 'newsletter.example', 'facebook.com', 'reddit.com']
FIELDS = ['rate', 'amount', 'term']

def seed_demo(cur):
    # 14 days of realistic traffic for site 'demo' (dashboard UX)
    now = int(time.time() * 1000)
    day = 86400000
    rows = []
    for d in range(14, -1, -1):
        base = now - d * day
        n = random.randint(25, 60)
        for i in range(n):
            vid = 'v%08x' % random.getrandbits(32)
            vis = 's%07x' % random.getrandbits(28)
            path = random.choice(PATHS)
            ref = random.choice(REFS)
            dev = 'mobile' if random.random() < 0.45 else 'desktop'
            ts = base + random.randint(0, day - 1)
            rows.append((ts, 'demo', path, 'pageview', ref, dev, vid, None, vis))
            if random.random() < 0.7:
                rows.append((ts + 3000, 'demo', path, 'calc_start', ref, dev, vid, None, vis))
                if random.random() < 0.65:
                    rows.append((ts + 9000, 'demo', path, 'calc_result', ref, dev, vid, '{"balance":"5000+"}', vis))
                    if random.random() < 0.2:
                        rows.append((ts + 12000, 'demo', path, 'cta_click', ref, dev, vid, '{"offer":"card-a"}', vis))
                elif random.random() < 0.5:
                    rows.append((ts + 8000, 'demo', path, 'field_exit', ref, dev, vid, '{"field":"%s"}' % random.choice(FIELDS), vis))
    cur.executemany('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)', rows)
    return len(rows)

def seed_perf(cur, n_events, n_refs):
    # n_events fresh pageview+funnel rows for site 'perf', spread over n_refs referrers
    now = int(time.time() * 1000)
    rows = []
    for i in range(n_events):
        vid = 'p%08x' % (i % 20000)
        vis = 'q%07x' % (i % 50000)
        path = PATHS[i % len(PATHS)]
        ref = 'ref%d.example' % (i % n_refs)
        dev = 'mobile' if i % 2 else 'desktop'
        ts = now - random.randint(0, 3 * 86400000)
        rows.append((ts, 'perf', path, 'pageview', ref, dev, vid, None, vis))
        if i % 3:
            rows.append((ts + 2000, 'perf', path, 'calc_start', ref, dev, vid, None, vis))
        if i % 5:
            rows.append((ts + 5000, 'perf', path, 'calc_result', ref, dev, vid, '{"balance":"1000+"}', vis))
        if not i % 11:
            rows.append((ts + 7000, 'perf', path, 'cta_click', ref, dev, vid, None, vis))
    cur.executemany('insert into ev(ts,site,path,name,ref,dev,vid,props,vis) values(?,?,?,?,?,?,?,?,?)', rows)
    return len(rows)

def cmd_seed():
    if os.path.exists(DB): os.remove(DB)
    con = sqlite3.connect(DB)
    cur = con.cursor()
    cur.executescript(SCHEMA)
    n1 = seed_demo(cur)
    n2 = seed_perf(cur, 25000, 400)   # ~90k rows total, 400 distinct refs
    con.commit(); con.close()
    print('seeded demo rows:', n1, 'perf rows:', n2)

def start_server():
    env = dict(os.environ, TOKEN=TOK, SECRET=SEC, PORT=str(PORT), DB=DB, STATS_CACHE_SECONDS='0', PATH_ALLOW='*', MAX_EVENTS_PER_VISITOR_DAY='0')
    p = subprocess.Popen(['node', '--no-warnings', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'server.mjs')],
                         env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         cwd=os.path.dirname(os.path.abspath(__file__)))
    time.sleep(1.2)
    return p

def stats_latency(site, runs=5):
    ts = []
    for _ in range(runs):
        t0 = time.time()
        req = urllib.request.Request(BASE + '/api/stats?site=' + site, headers={'authorization': 'Bearer ' + TOK})
        urllib.request.urlopen(req).read()
        ts.append((time.time() - t0) * 1000)
    return min(ts), sum(ts) / len(ts), max(ts)

def rss_mb(pid):
    with open('/proc/%d/status' % pid) as f:
        for line in f:
            if line.startswith('VmRSS'): return int(line.split()[1]) / 1024
    return -1

def cmd_perf():
    srv = start_server()
    try:
        out = {}
        out['tracker_bytes'] = len(urllib.request.urlopen(BASE + '/t.js').read())
        out['stats_demo_ms(min/avg/max)'] = ['%.0f/%.0f/%.0f' % stats_latency('demo')]
        out['stats_perf_90krows_400refs_ms(min/avg/max)'] = ['%.0f/%.0f/%.0f' % stats_latency('perf')]
        out['rss_after_big_stats_mb'] = round(rss_mb(srv.pid), 1)
        t0 = time.time()
        req = urllib.request.Request(BASE + '/export.csv?site=perf', headers={'authorization': 'Bearer ' + TOK})
        body = urllib.request.urlopen(req).read()
        out['csv_export_90k_ms'] = round((time.time() - t0) * 1000)
        out['csv_bytes'] = len(body)
        print(json.dumps(out, indent=1))
    finally:
        srv.terminate()

# ---------------- UX via CDP ----------------
def cmd_ux():
    import websocket
    srv = start_server()
    shotdir = os.path.expanduser('~/uxperf/shots'); os.makedirs(shotdir, exist_ok=True)
    chrome = subprocess.Popen(['google-chrome', '--headless=new', '--no-sandbox', '--disable-gpu',
                               '--disable-dev-shm-usage', '--remote-debugging-port=9334',
                               '--user-data-dir=/tmp/cp-ux-prof', 'about:blank'],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(3)
    try:
        tab = [t for t in json.load(urllib.request.urlopen('http://127.0.0.1:9334/json')) if t['type'] == 'page'][0]
        ws = websocket.create_connection(tab['webSocketDebuggerUrl']); i = 0
        def cmd(m, **a):
            nonlocal i; i += 1; ws.send(json.dumps({'id': i, 'method': m, 'params': a}))
            while True:
                r = json.loads(ws.recv())
                if r.get('id') == i: return r
        def ev(js):
            return cmd('Runtime.evaluate', expression=js, returnByValue=True, awaitPromise=True).get('result', {}).get('result', {}).get('value')
        def shot(name):
            r = cmd('Page.captureScreenshot', format='png')
            open(os.path.join(shotdir, name + '.png'), 'wb').write(__import__('base64').b64decode(r['result']['data']))
        cmd('Page.enable')
        findings = []
        def viewport(w, h, mobile):
            cmd('Emulation.setDeviceMetricsOverride', width=w, height=h, deviceScaleFactor=1, mobile=mobile)

        # 1. first-time flow: no token -> prompt
        viewport(1280, 900, False)
        cmd('Page.navigate', url=BASE + '/?site=demo'); time.sleep(1.5)
        r = ev("""(()=>{const inp=document.querySelector('input');if(!inp)return {prompt:false};
          return {prompt:true, type:inp.type, hasLabel:!!(inp.id&&document.querySelector('label[for='+inp.id+']'))||!!inp.closest('label'),
            placeholder:inp.placeholder||'', aria:inp.getAttribute('aria-label')||'',
            inForm:!!inp.closest('form'), text:document.body.textContent.slice(0,120)}})()""")
        findings.append(('first-visit token prompt', r)); shot('01-token-prompt')
        # Enter key submits?
        ev("document.querySelector('input').value='wrong-token-xyz'")
        ev("document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))")
        time.sleep(0.4)
        findings.append(('enter key in token field reloads/submits', ev("location.href")))
        # click Open with wrong token -> what feedback?
        ev("document.querySelector('button').click()"); time.sleep(1.5)
        findings.append(('wrong token feedback text', ev("document.body.textContent.slice(0,200)")))
        shot('02-wrong-token')
        # correct token
        ev("(()=>{const i=document.querySelector('input');if(i){i.value='%s';document.querySelector('button').click()}})()" % TOK)
        time.sleep(2)
        findings.append(('dashboard renders with token', ev("document.querySelectorAll('.card').length")))
        shot('03-dashboard-desktop')

        # 2. empty state
        cmd('Page.navigate', url=BASE + '/?site=empty'); time.sleep(1.5)
        findings.append(('empty state text', ev("document.body.textContent.replace(/\\s+/g,' ').slice(0,200)")))
        shot('04-empty-state')

        # 3. mobile
        viewport(390, 800, True)
        cmd('Page.navigate', url=BASE + '/?site=demo'); time.sleep(1.5)
        findings.append(('mobile horizontal overflow', ev("document.documentElement.scrollWidth > window.innerWidth")))
        shot('05-dashboard-mobile')

        # 4. Arabic/RTL
        viewport(1280, 900, False)
        cmd('Page.navigate', url=BASE + '/?site=demo&lang=ar'); time.sleep(2)
        findings.append(('arabic dir/lang', ev("[document.documentElement.dir, document.documentElement.lang]")))
        findings.append(('arabic table cell alignment', ev("getComputedStyle(document.querySelector('td')).textAlign")))
        shot('06-dashboard-arabic')

        # 5. dark mode
        cmd('Emulation.setEmulatedMedia', features=[{'name': 'prefers-color-scheme', 'value': 'dark'}])
        cmd('Page.navigate', url=BASE + '/?site=demo'); time.sleep(1.5)
        shot('07-dashboard-dark')
        cmd('Emulation.setEmulatedMedia', features=[{'name': 'prefers-color-scheme', 'value': 'light'}])

        # 6. fetch failure: kill server, reload
        srv.terminate()
        cmd('Page.navigate', url=BASE + '/?site=demo'); time.sleep(2)
        findings.append(('server-down page state', ev("document.body.textContent.replace(/\\s+/g,' ').slice(0,150)")))
        shot('08-server-down')
        srv2 = start_server()

        # 7. accessibility quick audit
        cmd('Page.navigate', url=BASE + '/?site=demo'); time.sleep(1.5)
        a11y = ev("""(()=>{
          const out={};
          out.htmlLang=document.documentElement.lang||'(missing)';
          out.thWithoutScope=[...document.querySelectorAll('th')].filter(t=>!t.scope).length;
          out.linksNoHref=[...document.querySelectorAll('a')].filter(a=>!a.getAttribute('href')).map(a=>a.textContent);
          out.svgNoRole=[...document.querySelectorAll('svg')].filter(s=>!s.getAttribute('role')&&!s.getAttribute('aria-label')).length;
          const el=getComputedStyle(document.querySelector('.k .card em')||document.body);
          out.emColor=el.color;
          out.focusOutline=(()=>{const b=document.querySelector('button,a');if(!b)return '(none)';const s=getComputedStyle(b);return s.outlineStyle})();
          return out})()""")
        findings.append(('a11y quick audit', a11y))
        # contrast helper: compute ratio of key color pairs
        contrast = ev("""(()=>{
          function lum(c){const m=c.match(/\\d+(\\.\\d+)?/g).map(Number);const f=v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)};return 0.2126*f(m[0])+0.7152*f(m[1])+0.0722*f(m[2])}
          function ratio(fg,bg){const a=lum(fg),b=lum(bg);return ((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)).toFixed(2)}
          const pairs={};
          const pick=(sel,prop)=>{const e=document.querySelector(sel);return e?getComputedStyle(e)[prop]:null};
          pairs.mutedOnCard=ratio(pick('h2','color'),pick('.card','backgroundColor'));
          pairs.emGreenOnCard=ratio(pick('.k .card em','color'),pick('.k .card','backgroundColor'));
          pairs.smallOnHeader=ratio('rgb(255, 255, 255)',pick('header','backgroundColor'));
          return pairs})()""")
        findings.append(('contrast ratios (AA normal text wants >=4.5)', contrast))
        print(json.dumps(findings, indent=1, ensure_ascii=False))
    finally:
        chrome.terminate()
        try: srv.terminate()
        except Exception: pass
        try: srv2.terminate()
        except Exception: pass

if __name__ == '__main__':
    what = sys.argv[1] if len(sys.argv) > 1 else 'all'
    if what in ('seed', 'all'): cmd_seed()
    if what in ('perf', 'all'): cmd_perf()
    if what in ('ux', 'all'): cmd_ux()
