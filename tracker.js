// CalcPulse tracker (~1 KB): pageview, zero-config funnel, field-exit, Umami bridge.
// Load: <script defer src="https://HOST/t.js" data-site="SITE" data-host="https://HOST"></script>
(function () {
  var script = document.currentScript;
  var host = script.getAttribute('data-host') || script.src.replace(/\/t\.js.*/, '');
  var site = script.getAttribute('data-site') || location.hostname;

  // Old Umami event names some sites still send.
  var LEGACY = { 'calculator-result': 'calc_result', 'pdf-download': 'cta_click', 'tile-click': 'tile_click' };

  // Visit id: random per page load, kept only in memory (no cookie, no storage).
  // It lets the server tell two overlapping visits apart.
  var vi = '';
  try {
    var a = new Uint8Array(8);
    crypto.getRandomValues(a);
    for (var k = 0; k < 8; k++) vi += (a[k] % 36).toString(36);
  } catch (e) { vi = Math.random().toString(36).slice(2, 10); }

  var done = 0; // a calc_result was sent: this visit finished, so leaving is not an exit
  function send(n, p) {
    if (navigator.doNotTrack == '1') return;
    if (n == 'calc_result') done = 1;
    var b = JSON.stringify({ i: vi, s: site, u: location.pathname.replace(/(.)\/$/, '$1'), r: document.referrer, n: n, p: p, w: innerWidth });
    if (navigator.sendBeacon) navigator.sendBeacon(host + '/e', b);
    else fetch(host + '/e', { method: 'POST', body: b, keepalive: true });
  }
  window.calcpulse = function (n, p) { send(n, p); };

  // Umami bridge: sites already calling umami.track(...) send the same events to
  // CalcPulse. Both script orders work, including a late replacement:
  //  - CalcPulse first: no stub is installed while the page is parsing, so the real Umami v2
  //    script (which only assigns window.umami when it is missing) installs itself and we wrap it
  //    through the setter: both receive umami.track. If no Umami shows up, a stub answers
  //    umami.track after parsing (after load when a data-website-id script tag exists).
  //    Limit: a call to umami.track before Umami has loaded fails, as it would without CalcPulse.
  //  - Umami first: we wrap its track so every call reaches Umami AND CalcPulse.
  //  - Late replacement (any script that assigns window.umami later): a property
  //    setter bridges the new object the moment it is assigned, so no event can
  //    fall between replacement and re-bridging. Where defineProperty is not
  //    allowed on window, we re-bridge on load and after 250 ms / 1 s / 3 s; an
  //    event in that small gap still reaches Umami but can miss CalcPulse.
  // __cp marks our own function so bridging never wraps it around itself.
  var uobj = window.umami; // a real Umami that loaded first, or undefined
  function bridgeInto(u) {
    if (!u) u = {};
    if (u.track && u.track.__cp) return u; // already bridged
    var prev = typeof u.track === 'function' ? u.track : null;
    var t = function (n, p) {
      if (typeof n === 'string') send(LEGACY[n] || n, p);
      if (prev) return prev.apply(this, arguments);
    };
    t.__cp = true;
    u.track = t;
    return u;
  }
  // Stub: used when no Umami ever shows up, so umami.track(...) calls still reach CalcPulse.
  // It is installed late (see below) because the real Umami v2 script keeps any existing
  // window.umami, and a stub installed first would stop it from ever sending its own events.
  function bridge(stub) {
    if (!window.umami && !stub) return;
    uobj = bridgeInto(window.umami); window.umami = uobj;
  }
  var accessor = false;
  try {
    Object.defineProperty(window, 'umami', {
      configurable: true,
      enumerable: true,
      get: function () { return uobj; },
      set: function (v) { uobj = bridgeInto(v); },
    });
    accessor = true;
  } catch (e) {}
  // 'interactive' covers defer scripts, which run after parsing but before DOMContentLoaded.
  var late = accessor && document.readyState !== 'complete';
  bridge(!late);
  if (late) {
    // Page not finished loading (parsing, or running deferred scripts): let a later Umami script load first. Without an Umami script tag the stub
    // goes in once parsing ends; with one (it may be async) it goes in on load, if Umami never came.
    var stubIn = function () { bridge(true); };
    document.addEventListener('DOMContentLoaded', function () {
      if (document.querySelector('script[data-website-id]')) window.addEventListener('load', stubIn); else stubIn();
    });
  }
  window.addEventListener('load', function () { bridge(true); });
  if (!accessor) for (var ms of [250, 1000, 3000]) setTimeout(bridge, ms, true);

  send('pageview');

  // Zero-config funnel: calc_start on the first interaction inside <main>,
  // field_exit if a visitor who started leaves before a result.
  var started = 0, last = '';
  function label(e) { return (e.getAttribute('aria-label') || e.name || e.id || e.placeholder || e.tagName).slice(0, 40); }
  function touch(e) {
    var t = e.target;
    if (!t || !t.closest || !t.closest('main') || !/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
    last = label(t);
    if (!started) { started = 1; send('calc_start'); }
  }
  document.addEventListener('input', touch, true);
  document.addEventListener('change', touch, true);

  function leave() { if (started && !done && last) { send('field_exit', { field: last }); started = 0; } }

  // A real exit means the page is going away. A tab switch is not an exit: when
  // hidden, wait 30 s and cancel if the visitor comes back.
  var hid = 0;
  addEventListener('pagehide', function () { clearTimeout(hid); leave(); });
  document.addEventListener('visibilitychange', function () {
    clearTimeout(hid);
    if (document.visibilityState == 'hidden') hid = setTimeout(leave, 30000);
  });
})();
