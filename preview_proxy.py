import http.server,urllib.request,re,sys
import os
UP=os.environ.get('UPSTREAM','https://example.com')  # site to mirror, e.g. UPSTREAM=https://your-site.pages.dev
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            r=urllib.request.urlopen(urllib.request.Request(UP+self.path,headers={'User-Agent':'Mozilla/5.0'}))
        except urllib.error.HTTPError as e: self.send_response(e.code);self.end_headers();return
        b=r.read();ct=r.headers.get('content-type','')
        if 'text/html' in ct:
            t=b.decode('utf8','replace')
            t=re.sub(r'<script[^>]*cloud\.umami\.is/script\.js[^>]*></script>','<script defer src="http://127.0.0.1:8090/t.js" data-site="penny-path-preview" data-host="http://127.0.0.1:8090"></script>',t)
            b=t.encode()
        self.send_response(200);self.send_header('content-type',ct);self.send_header('content-length',str(len(b)));self.end_headers();self.wfile.write(b)
    def log_message(self,*a):pass
http.server.ThreadingHTTPServer(('127.0.0.1',8091),H).serve_forever()
