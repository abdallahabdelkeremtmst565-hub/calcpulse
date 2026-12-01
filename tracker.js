(function(){var s=document.currentScript,h=s.getAttribute('data-host')||s.src.replace(/\/t\.js.*/,''),d=s.getAttribute('data-site')||location.hostname;
var M={'calculator-result':'calc_result','pdf-download':'cta_click','tile-click':'tile_click'};
// visit id: random per page load, kept only in memory (no cookie, no storage). It lets the server tell two overlapping visits apart.
var vi='';try{var a=new Uint8Array(8);crypto.getRandomValues(a);for(var k=0;k<8;k++)vi+=(a[k]%36).toString(36)}catch(e){vi=Math.random().toString(36).slice(2,10)}
var done=0;
function send(n,p){if(navigator.doNotTrack=='1')return;if(n=='calc_result')done=1;var b=JSON.stringify({i:vi,s:d,u:location.pathname.replace(/(.)\/$/,'$1'),r:document.referrer,n:n,p:p,w:innerWidth});
navigator.sendBeacon?navigator.sendBeacon(h+'/e',b):fetch(h+'/e',{method:'POST',body:b,keepalive:true})}
window.calcpulse=function(n,p){send(n,p)};
// drop-in for the Umami API: sites already calling umami.track(...) work unchanged
window.umami=window.umami||{track:function(n,p){if(typeof n=='string')send(M[n]||n,p)}};
send('pageview');
// zero-config funnel: calc_start on first interaction, field_exit if the visitor leaves before a result
var started=0,last='',orig=window.umami.track;
var lbl=function(e){return (e.getAttribute('aria-label')||e.name||e.id||e.placeholder||e.tagName).slice(0,40)};
window.umami.track=function(n,p){orig(n,p)};
function touch(e){var t=e.target;if(!t||!t.closest||!t.closest('main')||!/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName))return;last=lbl(t);if(!started){started=1;send('calc_start')}}
document.addEventListener('input',touch,true);document.addEventListener('change',touch,true);
function leave(){if(started&&!done&&last){send('field_exit',{field:last});started=0}}
// a real exit: the page is going away. A tab switch is not an exit: when hidden, wait 30s and cancel if the visitor comes back
var hid=0;addEventListener('pagehide',function(){clearTimeout(hid);leave()});
document.addEventListener('visibilitychange',function(){clearTimeout(hid);if(document.visibilityState=='hidden')hid=setTimeout(leave,30000)});
})();
