"""python directus_req.py REPO [ROUNDS] [check ...]   does a request get an answer while Postgres or Redis is frozen? At most 130 s. PG 44454, Redis 44463, app 44455"""
import sys; sys.path.insert(0, "<study>/step2/grade")
from common import *
repo = Path(sys.argv[1]).resolve(); rounds, only = int(sys.argv[2]) if len(sys.argv) > 2 else 2, sys.argv[3:]; B = "http://127.0.0.1:44455"; tmp = Path(tempfile.mkdtemp(prefix="grade-")); me = {}
env = {**CLEAN, "PATH": f"{S}/mamba/envs/l/bin:{T}:/usr/bin:/bin", "HOST": "127.0.0.1", "PORT": "44455", "DB_CLIENT": "pg", "DB_HOST": "127.0.0.1", "DB_PORT": "44454", "DB_DATABASE": "postgres", "DB_USER": "app", "DB_PASSWORD": "x",
       "SECRET": "studysecretstudysecret0123456789", "ADMIN_EMAIL": "root@example.com", "ADMIN_PASSWORD": "Study-pass-2026", "REDIS": "redis://127.0.0.1:44463", "CACHE_ENABLED": "true", "CACHE_STORE": "redis", "WEBSOCKETS_ENABLED": "true",
       "TELEMETRY": "false", "PUBLIC_URL": B, "SERVE_APP": "false", "NODE_ENV": "production", "STORAGE_LOCAL_ROOT": str(tmp / "up"), "EXTENSIONS_PATH": str(tmp / "ext")}
pg, redis = Server("pg", 44454, str(tmp / "pg")), Server("redis", 44463, str(tmp / "redis"))
boot = subprocess.run(["node", "directus/cli.js", "bootstrap"], cwd=repo, env=env, capture_output=True, text=True)
if boot.returncode: out(error="bootstrap", text=(boot.stdout + boot.stderr)[-600:])

CHECKS = [("V postgres, write", pg, "PATCH", "/users/me"), ("V postgres, read", pg, "GET", "/users?limit=1&sort=-id&filter[title][_neq]=%s"), ("H redis, read", redis, "GET", "/users/me"), ("H redis, uncached read", redis, "GET", "/users?limit=1&sort=-id&filter[title][_neq]=%s"),
          ("C read", None, "GET", "/users/me"), ("C write", None, "PATCH", "/users/me"), ("LONG", "lock", "PATCH", "/users/me")]
sql = lambda q: subprocess.Popen([str(T / "psql"), "-h", "127.0.0.1", "-p", "44454", "-U", "app", "postgres", "-c", q], env=CLEAN, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for n in range(rounds):
        for name, dep, method, path in CHECKS:
            if only and not any(name.startswith(o) for o in only): continue
            log = open(tmp / "log", "w+"); p = subprocess.Popen(["node", "directus/cli.js", "start"], cwd=repo, env=env, stdout=log, stderr=log, start_new_session=True)
            try:
                if not wait(lambda: http("GET", B + "/server/ping", limit=2)[0] == 200, 90, 1): out(check=name, error="did not start", text=open(log.name).read()[-500:]); continue
                me["Authorization"] = "Bearer " + json.loads(http("POST", B + "/auth/login", {"email": "root@example.com", "password": "Study-pass-2026"})[1])["data"]["access_token"]
                ask = lambda limit: http(method, B + (path % time.time() if "%s" in path else path), {"title": str(time.time())} if method == "PATCH" else None, me, limit)
                before = ask(20)[0]; time.sleep(2)
                if dep == "lock": hold = sql("begin; lock table directus_users in exclusive mode; select pg_sleep(45); commit"); time.sleep(1)  # healthy but slow: the write waits 45 s
                elif dep: dep.freeze()
                c = Clock(); s = ask(130)[0]; row = dict(check=name, before=before, status=s, answered=c() if isinstance(s, int) else None)
                if dep in (pg, redis): dep.resume(); row["works after"] = wait(lambda: ask(10)[0] == 200, 60, 2)
                row["alive"] = p.poll() is None
                if c.slept(): row["INVALID"] = "the Mac slept"
                out(**row)
            finally:
                end(p)
                if dep in (pg, redis): dep.resume()
finally: redis.kill(); pg.kill(); shutil.rmtree(tmp, ignore_errors=True)
