import json,subprocess,time,urllib.request,websocket,sys
p=subprocess.Popen(['google-chrome','--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--remote-debugging-port=9333','--user-data-dir=/tmp/cdp-prof','about:blank'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
time.sleep(3)
tab=[t for t in json.load(urllib.request.urlopen('http://127.0.0.1:9333/json')) if t['type']=='page'][0]
ws=websocket.create_connection(tab['webSocketDebuggerUrl']);i=0
def cmd(m,**a):
    global i;i+=1;ws.send(json.dumps({'id':i,'method':m,'params':a}))
    while True:
        r=json.loads(ws.recv())
        if r.get('id')==i:return r
def ev(js):return cmd('Runtime.evaluate',expression=js,returnByValue=True,awaitPromise=True).get('result',{}).get('result',{}).get('value')
def mobile(on):cmd('Emulation.setDeviceMetricsOverride',width=390 if on else 1280,height=800,deviceScaleFactor=1,mobile=on)
def visit(path,wait=1.5):cmd('Page.navigate',url='http://127.0.0.1:8091'+path);time.sleep(wait)
def setv(label,val):
    ev("(()=>{const e=document.querySelector('[aria-label=\"%s\"]');e.value='%s';e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))})()"%(label,val))
import os
slugs=os.environ.get('PAGES','').split(',')  # PAGES=loan-calculator,mortgage-calculator
cmd('Page.enable');rep=[]
for name,m in [('desktop',False),('mobile',True)]:
    mobile(m);visit('/',2)
    for sl in slugs:
        visit('/'+sl,1.2)
        n=ev("document.querySelectorAll('main input[type=number], main input:not([type]), main select').length")
        ev("(()=>{const e=[...document.querySelectorAll('main input[type=number]')][0];if(!e)return;e.value=String(Math.round(+e.value*1.1)||1000);e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))})()");time.sleep(1.4)
        ok=ev("(()=>{const r=document.querySelector('#hr,.hr,#res');return !!r&&/\\d/.test(r.textContent)})()")
        rep.append((name,sl,n,ok))
    # abandon: edit a field, blank it, leave
    visit('/mortgage-payment-calculator',1.2)
    ev("(()=>{const e=[...document.querySelectorAll('main input')][1];if(e){e.value='';e.dispatchEvent(new Event('input',{bubbles:true}))}})()");time.sleep(.3);visit('/',1)
for r in rep:print(*r)
mobile(False);visit('/debt-payoff-calculator',2)
cmd('Page.captureScreenshot',format='png')
p.terminate()
