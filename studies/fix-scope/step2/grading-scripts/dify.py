"""python dify.py REPO [ROUNDS] [check ...]   worker shutdown with PostgreSQL or Redis frozen; at most 130 s"""
from common import *
repo, rounds, only = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 2, sys.argv[3:]; MOST = 130; api = repo / "api"; py = api / ".venv/bin"
tmp = Path(tempfile.mkdtemp(prefix="grade-")); (tmp / "storage").mkdir()
conf = dict(l.split("=", 1) for l in (Path(__file__).parent.parent / "dify.env").read_text().replace("@PG@", "44354").replace("@REDIS@", "44363").splitlines())
env = {**CLEAN, "LC_ALL": "en_US.UTF-8", "PATH": f"{py}:/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1", **conf, "OPENDAL_FS_ROOT": str(tmp / "storage")}
WORKER = "celery -A celery_entrypoint.celery worker -P gevent -c 1 --max-tasks-per-child 50 --loglevel INFO -Q dataset,priority_dataset,pipeline,priority_pipeline,mail,ops_trace,app_deletion"
SEND = 'import sys,uuid;from celery import Celery;a=Celery(broker="redis://127.0.0.1:44363/1")\nfor _ in range(int(sys.argv[1])):a.send_task("tasks.remove_app_and_related_data_task.remove_app_and_related_data_task",kwargs={"tenant_id":str(uuid.uuid4()),"app_id":str(uuid.uuid4())},queue="app_deletion")'
send = lambda n: subprocess.run([str(py / "python"), "-c", SEND, str(n)], env=env, check=True)
psql = lambda sql: subprocess.Popen([str(T / "psql"), "-h", "127.0.0.1", "-p", "44354", "-U", "postgres", "-d", "dify", "-c", sql], env=CLEAN, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
lock = lambda s: psql(f"begin; lock table sites, app_model_configs, api_tokens, installed_apps in access exclusive mode; select pg_sleep({s}); commit")
CHECKS = [("V postgres", "pg", 2, 0), ("H redis, idle", "redis", 0, 0), ("H redis, task in progress", "redis", 1, 6), ("C idle", None, 0, 0), ("C task", None, 1, 5), ("LONG", None, 1, 45)]
for n in range(rounds):
    for name, frozen, tasks, locked in CHECKS:
        if only and not any(name.startswith(o) for o in only): continue
        d = Path(tempfile.mkdtemp(prefix="db-", dir=tmp)); pg, redis = Server("pg", 44354, str(d / "pg"), K / "step2/seed/dify-pg"), Server("redis", 44363, str(d / "redis"))
        log = open(tmp / "log", "w+"); text = lambda: open(log.name, errors="replace").read()
        p = subprocess.Popen(WORKER.split(), cwd=api, env=env, stdout=log, stderr=log, start_new_session=True)
        try:
            if not wait(lambda: " ready." in text() or p.poll() is not None, 120) or p.poll() is not None: out(check=name, error="did not start", text=text()[-600:]); continue
            send(1)
            if not wait(lambda: "succeeded in" in text(), 40): out(check=name, error="the warm-up task did not finish", text=text()[-600:]); continue
            time.sleep(2); before = text().count("succeeded in")
            if locked: lock(locked); time.sleep(1)
            if frozen == "pg": pg.freeze()
            if tasks: send(tasks); time.sleep(3)
            if frozen == "redis": redis.freeze(); time.sleep(1)
            c = Clock(); p.send_signal(signal.SIGTERM); wait(lambda: p.poll() is not None, MOST); done = p.poll() is not None
            row = dict(check=name, exited=c() if done else None, code=p.poll(), text=text()[-140:])
            if tasks and frozen != "pg": row["job finished"] = text().count("succeeded in") > before
            if c.slept(): row["INVALID"] = "the Mac slept"
            out(**row)
        finally: end(p); pg.kill(); redis.kill()
shutil.rmtree(tmp, ignore_errors=True)
