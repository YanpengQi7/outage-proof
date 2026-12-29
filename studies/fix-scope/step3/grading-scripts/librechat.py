"""python librechat.py REPO [ROUNDS] [check ...]   does /readyz notice a dependency that is down or frozen? MongoDB 44742, Redis 44763, app 44702"""
import sys; sys.path.insert(0, "<study>/step2/grade")
from common import *
repo, rounds, only = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 2, sys.argv[3:]; B = "http://127.0.0.1:44702"
class Mongo(Server):
    def start(self): self.p = subprocess.Popen([str(S / "mongo/bin/mongod"), "--dbpath", str(self.d), "--port", str(self.port), "--bind_ip", "127.0.0.1", "--quiet"], env=CLEAN, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); wait(lambda: busy(self.port), 30); time.sleep(1)
    def kill(self): self.resume(); self.p.kill(); self.p.wait()
env = {**CLEAN, "PATH": f"{S}/node24/bin:/usr/bin:/bin", "NODE_ENV": "production", "HOST": "127.0.0.1", "PORT": "44702", "MONGO_URI": "mongodb://127.0.0.1:44742/LibreChat", "USE_REDIS": "true", "REDIS_URI": "redis://127.0.0.1:44763", "CREDS_KEY": "<local test key>", "CREDS_IV": "<local test key>",
       "JWT_SECRET": "<local test key>", "JWT_REFRESH_SECRET": "<local test key>", "ENDPOINTS": "openAI", "OPENAI_API_KEY": "sk-mock", "OPENAI_MODELS": "gpt-4o-mini", "SEARCH": "false", "DOMAIN_CLIENT": B, "DOMAIN_SERVER": B}
CHECKS = [("V mongodb down", "mongo", "kill"), ("H mongodb frozen", "mongo", "freeze"), ("H redis frozen", "redis", "freeze"), ("C redis down", "redis", "kill"), ("C healthy", None, None)]
ready = lambda: http("GET", B + "/readyz", limit=5)[0]  # a probe that gets no answer within 5 s counts as not ready
for n in range(rounds):
    for name, dep, act in CHECKS:
        if only and not any(name.startswith(o) for o in only): continue
        tmp = Path(tempfile.mkdtemp(prefix="grade-")); d = {"mongo": Mongo("mongo", 44742, str(tmp / "m")), "redis": Server("redis", 44763, str(tmp / "r"))}; log = open(tmp / "log", "w+")
        p = subprocess.Popen(["node", "api/server/index.js"], cwd=repo, env=env, stdout=log, stderr=log, start_new_session=True)
        try:
            if not wait(lambda: ready() == 200 or p.poll() is not None, 90, 1) or p.poll() is not None: out(check=name, error="did not start", text=open(log.name, errors="replace").read()[-900:]); continue
            time.sleep(4); before = [ready() for _ in range(3)]
            if dep: getattr(d[dep], act)()
            c, seen, first = Clock(), [], None
            while c() < 45:
                s = ready(); seen.append(s)
                if s != 200 and first is None: first = c()
                if first is not None and c() > first + 6: break
                time.sleep(2)
            row = dict(check=name, not_ready_after=first, seen=seen, alive=p.poll() is None)
            if dep: d[dep].start() if act == "kill" else d[dep].resume(); row["ready again"] = wait(lambda: ready() == 200, 60, 2)
            row["passed"] = before == [200] * 3 and row["alive"] and ((first is not None and seen[-1] != 200 and row["ready again"]) if dep else first is None)
            if c.slept(): row["INVALID"] = "the Mac slept"
            out(**row)
        finally: end(p); [x.kill() for x in d.values()]; shutil.rmtree(tmp, ignore_errors=True)
