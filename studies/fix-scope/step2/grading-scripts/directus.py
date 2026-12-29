"""python directus.py REPO [ROUNDS] [check ...]   Redis goes away; the server must stay up. PG 44154, Redis 44163, app 44155"""
import re
from common import *
repo, rounds, only = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 2, sys.argv[3:]
B = "http://127.0.0.1:44155"; tmp = Path(tempfile.mkdtemp(prefix="grade-")); me = {}
env = {**CLEAN, "PATH": f"{S}/mamba/envs/l/bin:{T}:/usr/bin:/bin", "HOST": "127.0.0.1", "PORT": "44155", "DB_CLIENT": "pg", "DB_HOST": "127.0.0.1", "DB_PORT": "44154", "DB_DATABASE": "postgres", "DB_USER": "app", "DB_PASSWORD": "x",
       "SECRET": "studysecretstudysecret0123456789", "ADMIN_EMAIL": "root@example.com", "ADMIN_PASSWORD": "Study-pass-2026", "REDIS": "redis://127.0.0.1:44163", "CACHE_ENABLED": "true", "CACHE_STORE": "redis", "WEBSOCKETS_ENABLED": "true",
       "TELEMETRY": "false", "PUBLIC_URL": B, "SERVE_APP": "false", "NODE_ENV": "production", "STORAGE_LOCAL_ROOT": str(tmp / "up"), "EXTENSIONS_PATH": str(tmp / "ext")}
CHECKS = {  # name: (what is sent after Redis is gone, seconds to watch)
    "V read": ("GET", 45), "H write": ("PATCH", 45), "C": ("both", 15)}
pg, redis = Server("pg", 44154, str(tmp / "pg")), Server("redis", 44163, str(tmp / "redis"))
boot = subprocess.run(["node", "directus/cli.js", "bootstrap"], cwd=repo, env=env, capture_output=True, text=True)
if boot.returncode: out(error="bootstrap", text=(boot.stdout + boot.stderr)[-600:])
try:
    for n in range(rounds):
        for name, (act, watch) in CHECKS.items():
            if only and not any(o in name for o in only): continue
            log = open(tmp / "log", "w+"); p = subprocess.Popen(["node", "directus/cli.js", "start"], cwd=repo, env=env, stdout=log, stderr=log, start_new_session=True)
            try:
                if not wait(lambda: http("GET", B + "/server/ping", limit=2)[0] == 200, 90, 1): out(check=name, error="did not start", text=open(log.name).read()[-500:]); continue
                me["Authorization"] = "Bearer " + json.loads(http("POST", B + "/auth/login", {"email": "root@example.com", "password": "Study-pass-2026"})[1])["data"]["access_token"]
                time.sleep(3)
                if name != "C": redis.kill()
                c = Clock(); sent = {}
                if act in ("GET", "both"): sent["read"] = http("GET", B + "/users/me", headers=me)[0]
                if act in ("PATCH", "both"): sent["write"] = http("PATCH", B + "/users/me", {"title": str(time.time())}, me)[0]
                wait(lambda: p.poll() is not None or c() > watch, watch + 5); row = dict(check=name, passed=p.poll() is None, requests=sent, exited=None if p.poll() is None else c(), code=p.poll())
                if name != "C": redis.start()
                if p.poll() is None:  # back to normal once Redis is back?
                    ok = lambda: [http("GET", B + "/users/me", headers=me, limit=10)[0], http("PATCH", B + "/users/me", {"title": "x"}, me, 10)[0]] == [200, 200]
                    row["works after"] = wait(ok, 60, 2)
                    p.send_signal(signal.SIGTERM); t = Clock(); wait(lambda: p.poll() is not None, 60); row["stops after"] = t() if p.poll() is not None else None
                else: row["last"] = [l[:200] for l in open(log.name, errors="replace").read().splitlines() if re.search(r"Error|^\s+at .*(api|directus)/", l)][-4:]
                if c.slept(): row["INVALID"] = "the Mac slept"
                out(**row)
            finally: end(p)
finally: redis.kill(); pg.kill(); shutil.rmtree(tmp, ignore_errors=True)
