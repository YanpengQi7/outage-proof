"""python graphile.py REPO [ROUNDS] [check ...]   shutdown with PostgreSQL frozen; at most 130 s"""
from common import *
repo, rounds, only = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 2, sys.argv[3:]; MOST = 130
env = {**CLEAN, "PATH": f"{S}/node24/bin:{T}:/usr/bin:/bin"}
CHECKS = [("V idle", "idle", 1, 0), ("H job done meanwhile", "nap", 1, 0), ("H job in a query", "busy", 1, 0), ("H job in a query, second signal", "busy", 1, 7), ("H runner.stop()", "stop", 1, 0), ("C idle", "idle", 0, 0), ("C job", "nap", 0, 0), ("C runner.stop()", "stop", 0, 0), ("LONG", "long", 0, 0)]
for n in range(rounds):
    for name, mode, frozen, second in CHECKS:
        if only and not any(name.startswith(o) for o in only): continue
        tmp = Path(tempfile.mkdtemp(prefix="grade-")); db = Server("pg", 44254, str(tmp / "db"))
        log = open(tmp / "log", "w+"); p = subprocess.Popen(["node", str(Path(__file__).parent / "graphile_child.mjs"), str(repo), "44254", mode], stdin=subprocess.PIPE, stdout=log, stderr=log, env=env, start_new_session=True)
        try:
            text = lambda: open(log.name).read()
            if not wait(lambda: "READY" in text() or p.poll() is not None, 40) or p.poll() is not None: out(check=name, error="did not start", text=text()[-400:]); continue
            if frozen: db.freeze()
            time.sleep(0.5); c, sent = Clock(), False; (p.stdin.write(b"go\n"), p.stdin.close()) if mode == "stop" else p.send_signal(signal.SIGTERM); row = dict(check=name, returned=None, exited=None, code=None)
            while c() < MOST and p.poll() is None:
                if second and not sent and c() > second: sent = True; p.send_signal(signal.SIGTERM)
                if row["returned"] is None and "returned" in text(): row["returned"] = c()
                time.sleep(0.1)
            if p.poll() is not None: row["exited"], row["code"] = c(), p.returncode
            if name == "LONG": row["job finished"] = "job done" in text()
            row["text"] = text()[-160:]
            if c.slept(): row["INVALID"] = "the Mac slept"
            out(**row)
        finally: end(p); db.kill(); shutil.rmtree(tmp, ignore_errors=True)
