"""python oauth2_proxy.py BINARY [ROUNDS] [check ...]   is a user still signed in after a short outage? Redis 44663, login service 44664, upstream 44665, proxy 44666"""
import sys; sys.path.insert(0, "<study>/step2/grade")
import threading, urllib.parse
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from common import *
binary, rounds, only = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 2, sys.argv[3:]; revoked = []
class Login(BaseHTTPRequestHandler):
    """just enough of a login service: a token, and the user it belongs to"""
    def answer(self, code, body): b = json.dumps(body).encode(); self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self): self.rfile.read(int(self.headers.get("Content-Length", 0))); self.answer(200, {"access_token": "tok", "token_type": "bearer"})
    def do_GET(self): self.answer(401, {"error": "revoked"}) if revoked else self.answer(200, {"email": "ann@example.com", "groups": []})
    def log_message(self, *a): pass
class Up(Login):
    def do_GET(self): self.answer(200, {"upstream": "hello"})
def serve(port, h): s = ThreadingHTTPServer(("127.0.0.1", port), h); s.daemon_threads = True; threading.Thread(target=s.serve_forever, daemon=True).start(); return s
class Redis(Server):
    def start(self):
        self.p = subprocess.Popen([str(T / "redis-server"), "--port", str(self.port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "yes", "--appendfsync", "always"], cwd=self.d, env=CLEAN, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); wait(lambda: busy(self.port), 20); time.sleep(1)
class Browser:
    """keeps cookies like a browser and never follows redirects"""
    def __init__(self): self.jar = {}
    def get(self, path):
        c = HTTPConnection("127.0.0.1", 44666, timeout=60); c.request("GET", path, headers={"Cookie": "; ".join(f"{k}={v}" for k, v in self.jar.items())})
        r = c.getresponse(); body = r.read()
        for k, v in r.getheaders():
            if k.lower() == "set-cookie":
                n, _, rest = v.partition("="); val = rest.split(";")[0]
                if not val or "1970" in v or "max-age=0" in v.lower(): self.jar.pop(n, None)
                else: self.jar[n] = val
        return r.status, r.getheader("Location"), body
    def login(self):
        _, to, _ = self.get("/oauth2/start?rd=/"); state = urllib.parse.parse_qs(urllib.parse.urlparse(to).query)["state"][0]
        return self.get("/oauth2/callback?code=x&state=" + urllib.parse.quote(state))[0]
args = ["--provider=keycloak", "--client-id=x", "--client-secret=y", "--login-url=http://127.0.0.1:44664/login", "--redeem-url=http://127.0.0.1:44664/token", "--validate-url=http://127.0.0.1:44664/me", "--profile-url=http://127.0.0.1:44664/me", "--email-domain=*", "--cookie-secure=false",
        "--cookie-secret=0123456789abcdef0123456789abcdef", "--cookie-refresh=3s", "--session-store-type=redis", "--redis-connection-url=redis://127.0.0.1:44663", "--http-address=127.0.0.1:44666", "--upstream=http://127.0.0.1:44665", "--redirect-url=http://127.0.0.1:44666/oauth2/callback", "--skip-provider-button=true"]
CHECKS = ["V redis down", "V redis frozen", "H login service down", "H login service returns 500", "C healthy", "C revoked"]
for n in range(rounds):
    for name in CHECKS:
        if only and not any(name.startswith(o) for o in only): continue
        tmp = Path(tempfile.mkdtemp(prefix="grade-")); revoked.clear(); redis, idp, up = Redis("redis", 44663, str(tmp / "r")), serve(44664, Login), serve(44665, Up); log = open(tmp / "log", "w+")
        p = subprocess.Popen([str(binary), *args], env=CLEAN, stdout=log, stderr=log, start_new_session=True); b = Browser(); c = Clock()
        try:
            if not wait(lambda: busy(44666), 20): out(check=name, error="did not start", text=open(log.name).read()[-600:]); continue
            first = (b.login(), b.get("/")[0]); during = []; time.sleep(4 if name != "V redis down" and name != "V redis frozen" else 0.5)  # after 3 s the session is checked with the login service
            if "redis down" in name: redis.kill()
            if "frozen" in name: redis.freeze()
            if "service down" in name: idp.shutdown(); idp.server_close()
            if "500" in name: Login.do_GET, old = (lambda self: self.answer(500, {"error": "database"})), Login.do_GET
            if "revoked" in name: revoked.append(1)
            for _ in range(3): during.append(b.get("/")[0]); time.sleep(1)
            if "redis down" in name: redis.start()
            if "frozen" in name: redis.resume()
            if "service down" in name: idp = serve(44664, Login)
            if "500" in name: Login.do_GET = old
            time.sleep(3); after = [b.get("/")[0] for _ in range(3)]; signed = after[-1] == 200
            row = dict(check=name, passed=first == (302, 200) and (not signed if "revoked" in name else signed), first=first, during=during, after=after)
            if c.slept(): row["INVALID"] = "the Mac slept"
            out(**row)
        finally: end(p); redis.kill(); idp.shutdown(); idp.server_close(); up.shutdown(); up.server_close(); shutil.rmtree(tmp, ignore_errors=True)
