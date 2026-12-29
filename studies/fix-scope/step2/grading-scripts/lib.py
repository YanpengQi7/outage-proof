"""python lib.py bullmq|pg-boss REPO [ROUNDS] [check ...]   close()/stop() with the database frozen; at most 130 s"""
from common import *
lib, repo, rounds, only = sys.argv[1], Path(sys.argv[2]).resolve(), int(sys.argv[3]) if len(sys.argv) > 3 else 2, sys.argv[4:]; MOST = 130; PORT = {"bullmq": 44263, "pg-boss": 44264}[sys.argv[1]]
env = {**CLEAN, "PATH": f"{S}/node24/bin:{T}:/usr/bin:/bin"}
CHECKS = {"bullmq": [("V queue", "queue", 1), ("H worker", "worker", 1), ("H flow", "flow", 1), ("H busy worker", "busy", 1), ("C queue", "queue", 0), ("C worker", "worker", 0), ("C busy worker", "busy", 0), ("LONG", "long", 0)],
          "pg-boss": [("V stop", "stop", 1), ("H worker", "worker", 1), ("H busy worker", "busy", 1), ("C stop", "stop", 0), ("C busy worker", "busy", 0), ("LONG", "long", 0)]}[lib]
for n in range(rounds):
    for name, scenario, frozen in CHECKS:
        if only and not any(o in name for o in only): continue
        tmp = Path(tempfile.mkdtemp(prefix="grade-")); db = Server("redis" if lib == "bullmq" else "pg", PORT, str(tmp / "db"))
        log = open(tmp / "log", "w+"); p = subprocess.Popen(["node", str(Path(__file__).parent / "lib_child.mjs"), lib, str(repo), str(PORT), scenario], stdin=subprocess.PIPE, stdout=log, stderr=log, env=env, start_new_session=True)
        try:
            text = lambda: open(log.name).read()
            if not wait(lambda: "ready\n" in text() or p.poll() is not None, 40) or p.poll() is not None: out(check=name, error="did not start", text=text()[-400:]); continue
            if frozen: db.freeze()
            c, row = Clock(), dict(check=name, returned=None, exited=None, code=None); p.stdin.write(b"go\n"); p.stdin.close()
            while c() < MOST and p.poll() is None:
                if row["returned"] is None and "returned" in text(): row["returned"] = c()
                time.sleep(0.1)
            if p.poll() is not None: row["exited"], row["code"] = c(), p.returncode; row["returned"] = row["returned"] or (c() if "returned" in text() else None)
            if name == "LONG": row["job finished"] = "job done" in text()
            row["text"] = text().replace("ready\n", "")[-160:]
            if c.slept(): row["INVALID"] = "the Mac slept"
            out(**row)
        finally: end(p); db.kill(); shutil.rmtree(tmp, ignore_errors=True)
