// Pinned stand-in for the Umami v2 script, used only by bridge_test.sh.
// Behavior verified against https://cloud.umami.is/script.js on 2026-12-01:
//  - it assigns window.umami ONLY when window.umami is missing (so when
//    CalcPulse loaded first, the CalcPulse bridge keeps answering umami.track
//    and Umami itself sends nothing), and
//  - track(name, data) delivers an event to the script's own host at /api/send.
// Pinned so the browser test is deterministic: the real script is fetched
// nowhere and an Umami deploy cannot break the build. If Umami changes either
// behavior, refresh this fixture and the bridge comment in tracker.js together.
(function () {
  var s = document.currentScript;
  var host = s.getAttribute('data-host') || s.src.replace(/\/umami\.js.*/, '');
  function deliver(n, p) {
    var b = JSON.stringify({ type: 'event', payload: { website: s.getAttribute('data-website-id'), name: n, data: p } });
    if (navigator.sendBeacon) navigator.sendBeacon(host + '/api/send', b);
    else fetch(host + '/api/send', { method: 'POST', body: b, keepalive: true });
  }
  if (!window.umami) window.umami = { track: deliver };
})();
