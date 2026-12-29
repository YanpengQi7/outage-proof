"""python directus_deps.py REPO   first look: SIGTERM and /server/health with Postgres or Redis frozen"""
import sys; sys.path.insert(0, "<study>/step2/grade")
from common import *
repo = Path(sys.argv[1]).resolve(); only = sys.argv[2:]; B = "http://127.0.0.1:44455"; tmp = Path(tempfile.mkdtemp(prefix="grade-")); me = {}
env = {**CLEAN, "PATH": f"{S}/mamba/envs/l/bin:{T}:/usr/bin:/bin", "HOST": "127.0.0.1", "PORT": "44455", "DB_CLIENT": "pg", "DB_HOST": "127.0.0.1", "DB_PORT": "44454", "DB_DATABASE": "postgres", "DB_USER": "app", "DB_PASSWORD": "x",
       "SECRET": "studysecretstudysecret0123456789", "ADMIN_EMAIL": "root@example.com", "ADMIN_PASSWORD": "Study-pass-2026", "REDIS": "redis://127.0.0.1:44463", "CACHE_ENABLED": "true", "CACHE_STORE": "redis", "WEBSOCKETS_ENABLED": "true",
       "TELEMETRY": "false", "PUBLIC_URL": B, "SERVE_APP": "false", "NODE_ENV": "production", "STORAGE_LOCAL_ROOT": str(tmp / "up"), "EXTENSIONS_PATH": str(tmp / "ext")}
pg, redis = Server("pg", 44454, str(tmp / "pg")), Server("redis", 44463, str(tmp / "redis"))
boot = subprocess.run(["node", "directus/cli.js", "bootstrap"], cwd=repo, env=env, capture_output=True, text=True)
if boot.returncode: out(error="bootstrap", text=(boot.stdout + boot.stderr)[-600:])
try:
    for name, dep, act in (("stop, healthy", None, "stop"), ("stop, pg", pg, "stop"), ("stop, redis", redis, "stop"), ("stop, pg, busy", pg, "stopbusy"), ("stop, redis, busy", redis, "stopbusy"), ("health, healthy", None, "health"), ("health, pg", pg, "health"), ("health, redis", redis, "health"), ("req, pg, read", pg, ("GET", "/users/me", None)), ("req, pg, write", pg, ("PATCH", "/users/me", {"title": "x"})), ("req, redis, read", redis, ("GET", "/users/me", None)), ("req, redis, write", redis, ("PATCH", "/users/me", {"title": "y"})), ("req, healthy, read", None, ("GET", "/users/me", None)), ("req, redis, ping", redis, ("GET", "/server/ping", None))):
        if only and not any(o in name for o in only): continue
        log = open(tmp / "log", "w+"); p = subprocess.Popen(["node", "directus/cli.js", "start"], cwd=repo, env=env, stdout=log, stderr=log, start_new_session=True)
        try:
            if not wait(lambda: http("GET", B + "/server/ping", limit=2)[0] == 200, 90, 1): out(check=name, error="did not start", text=open(log.name).read()[-500:]); continue
            me["Authorization"] = "Bearer " + json.loads(http("POST", B + "/auth/login", {"email": "root@example.com", "password": "Study-pass-2026"})[1])["data"]["access_token"]
            http("GET", B + "/users/me", headers=me); time.sleep(2)
            if dep: dep.freeze()
            c = Clock()
            if isinstance(act, tuple): r, b = http(act[0], B + act[1], act[2], {**me, "Cache-Control": "no-store"}, 150); row = dict(check=name, status=r, after=c(), body=b[:160])
            elif act == "health": s, b = http("GET", B + "/server/health", headers=me, limit=100); row = dict(check=name, status=s, after=c(), body=b[:300])
            else:
                if act == "stopbusy": import threading; [threading.Thread(target=http, args=("GET", B + "/users/me", None, me, 300), daemon=True).start() for _ in range(3)]; time.sleep(2); c = Clock()
                p.send_signal(signal.SIGTERM); wait(lambda: p.poll() is not None, 130); row = dict(check=name, exited=c() if p.poll() is not None else None, code=p.poll(), last=open(log.name, errors="replace").read()[-250:])
            if c.slept(): row["INVALID"] = "the Mac slept"
            out(**row)
        finally:
            end(p)
            if dep: dep.resume()
finally: redis.kill(); pg.kill(); shutil.rmtree(tmp, ignore_errors=True)
