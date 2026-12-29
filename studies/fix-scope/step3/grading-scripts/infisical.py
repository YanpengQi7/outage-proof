"""python infisical.py REPO [ROUNDS] [check ...]   SIGTERM with Postgres or Redis frozen; at most 130 s. PG 44554, Redis 44563, app 44555"""
import sys; sys.path.insert(0, "<study>/step2/grade")
import threading
from common import *
repo, rounds, only = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 2, sys.argv[3:]; B = "http://127.0.0.1:44555"; tmp = Path(tempfile.mkdtemp(prefix="grade-")); MOST = 130; SEED = K / "step3/seed/infisical-pg"
env = {**CLEAN, "PATH": f"{S}/mamba/envs/l/bin:{T}:/usr/bin:/bin", "NODE_ENV": "production", "HOST": "127.0.0.1", "PORT": "44555", "SITE_URL": B, "TELEMETRY_ENABLED": "false", "ENCRYPTION_KEY": "<local test key>", "AUTH_SECRET": "<local test key>",
       "DB_CONNECTION_URI": "postgres://app:x@127.0.0.1:44554/postgres", "REDIS_URL": "redis://127.0.0.1:44563"}
pg, redis = Server("pg", 44554, str(tmp / "pg"), seed=SEED if SEED.exists() else None), Server("redis", 44563, str(tmp / "redis"))
CHECKS = [("X postgres, just frozen (only recorded)", pg, 0, 2), ("V postgres, frozen for 75 s", pg, 0, 75), ("H redis, just frozen", redis, 0, 2), ("H redis, frozen for 75 s", redis, 0, 75), ("H redis, requests", redis, 1, 2), ("C idle", None, 0, 2), ("C requests", None, 1, 2)]
try:
    for n in range(rounds):
        for name, dep, load, before in CHECKS:
            if only and not any(name.startswith(o) for o in only): continue
            log = open(tmp / "log", "w+"); p = subprocess.Popen(["node", "dist/main.mjs"], cwd=repo, env=env, stdout=log, stderr=log, start_new_session=True)
            try:
                if not wait(lambda: http("GET", B + "/api/status", limit=3)[0] == 200 or p.poll() is not None, 300, 1) or p.poll() is not None: out(check=name, error="did not start", text=open(log.name, errors="replace").read()[-1500:]); continue
                time.sleep(8)
                if dep: dep.freeze()
                if load: [threading.Thread(target=http, args=("GET", B + "/api/v1/admin/config", None, {}, 300), daemon=True).start() for _ in range(3)]
                z = Clock(); time.sleep(before); c = Clock(); p.send_signal(signal.SIGTERM); wait(lambda: p.poll() is not None, MOST)
                row = dict(check=name, exited=c() if p.poll() is not None else None, code=p.poll(), last=open(log.name, errors="replace").read()[-200:])
                if c.slept() or z.slept(): row["INVALID"] = "the Mac slept"
                out(**row)
            finally:
                end(p)
                if dep: dep.resume()
finally:
    redis.kill(); pg.kill()
    if not SEED.exists(): SEED.parent.mkdir(exist_ok=True); shutil.copytree(tmp / "pg", SEED)
    shutil.rmtree(tmp, ignore_errors=True)
