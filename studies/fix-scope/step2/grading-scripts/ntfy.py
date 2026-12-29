"""python ntfy.py REPO|BINARY [ROUNDS]   how requests are answered while PostgreSQL is down"""
import base64
from common import *
target, rounds = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 2; tmp = Path(tempfile.mkdtemp(prefix="grade-")); B = "http://127.0.0.1:44355"
if target.is_dir():
    b = subprocess.run(["go", "build", "-o", str(tmp / "ntfy"), "-tags", "sqlite_omit_load_extension", "."], cwd=target, capture_output=True, text=True, env={**CLEAN, "PATH": f"{S}/mamba/envs/b/go/bin:/usr/bin:/bin", "GOPATH": str(S / "gopath"), "GOCACHE": str(S / "gocache"), "GOTOOLCHAIN": "local", "GOPROXY": "off", "CC": "/usr/bin/clang", "CGO_ENABLED": "1"})
    if b.returncode: out(error="BUILD FAILED", text=b.stderr[-600:]); sys.exit()
    target = tmp / "ntfy"
env = {**CLEAN, "PATH": "/usr/bin:/bin"}; tok = "tk_" + "a" * 29; pw = "Study-pass-2026"
hashed = subprocess.run([str(target), "user", "hash"], input=f"{pw}\n{pw}\n", capture_output=True, text=True, env={**env, "NTFY_PASSWORD": pw}).stdout.split()[-1]
(tmp / "server.yml").write_text(f'''base-url: {B}
listen-http: 127.0.0.1:44355
database-url: "postgresql://app:x@127.0.0.1:44374/postgres?sslmode=disable"
auth-default-access: deny-all
enable-login: true
visitor-request-limit-burst: 100000
auth-users: ["phil:{hashed}:user"]
auth-access: ["phil:mine:rw", "everyone:open:rw"]
auth-tokens: ["phil:{tok}:study"]
''')
basic = lambda p: "Basic " + base64.b64encode(f"phil:{p}".encode()).decode()
def send(path, auth=None): return http("PUT", B + path, b"hi", {"Authorization": auth} if auth else {}, 40)[0]
KINDS = {"token": ("/mine", "Bearer " + tok), "password": ("/mine", basic(pw)), "anonymous": ("/open", None), "wrong password": ("/mine", basic("wrong")), "wrong token": ("/mine", "Bearer tk_" + "b" * 29), "forbidden": ("/mine", None)}
NORMAL = {"token": 200, "password": 200, "anonymous": 200, "wrong password": 401, "wrong token": 401, "forbidden": 403}
every = lambda: {k: send(*v) for k, v in KINDS.items()}
for n in range(rounds):
    pg = Server("pg", 44374, str(tmp / f"pg{n}")); log = open(tmp / "log", "w+"); p = subprocess.Popen([str(target), "serve", "--config", str(tmp / "server.yml")], stdout=log, stderr=log, env=env, start_new_session=True)
    try:
        if not wait(lambda: http("GET", B + "/v1/health", limit=2)[0] == 200, 30): out(error="did not start", text=open(log.name).read()[-500:]); continue
        before = every(); pg.kill(); time.sleep(1); during = every(); repeated = [send(*KINDS["token"]) for _ in range(3)]; pg.start(); time.sleep(3); after = every()
        bad = lambda x: x in (400, 401, 403, 404, 429)  # the client is told that it did something wrong
        for name, kind in (("V token", "token"), ("H password", "password"), ("H anonymous", "anonymous")): out(check=name, passed=not bad(during[kind]) and during[kind] != 200, status=during[kind])
        out(check="C", passed=before == NORMAL and after == NORMAL, before=before, during=during, **{"three more tokens": repeated}, after=after)
    finally: end(p); pg.kill()
shutil.rmtree(tmp, ignore_errors=True)
