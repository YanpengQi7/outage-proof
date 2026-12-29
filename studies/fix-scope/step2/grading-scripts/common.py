"""Shared by the step 2 graders. Prints one JSON line per check."""
import json, os, shutil, signal, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path
K = Path("<scratch>"); S = K / "stack"; T = S / "mamba/envs/t/bin"
CLEAN = {"HOME": str(S / "home"), "LANG": "en_US.UTF-8", "LC_ALL": "C", "TMPDIR": os.environ.get("TMPDIR", "/tmp")}
def tree(pid):
    kids = subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True).stdout.split()
    return [pid] + [p for k in kids for p in tree(int(k))]
def busy(port):
    with socket.socket() as s: return s.connect_ex(("127.0.0.1", port)) == 0
def wait(test, limit, step=0.2):
    end = time.monotonic() + limit
    while time.monotonic() < end:
        if test(): return True
        time.sleep(step)
    return False
def http(method, url, body=None, headers={}, limit=30):
    r = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None and not isinstance(body, bytes) else body, headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(r, timeout=limit) as x: return x.status, x.read().decode("utf8", "replace")
    except urllib.error.HTTPError as e: return e.code, e.read().decode("utf8", "replace")
    except Exception as e: return type(e).__name__, ""
class Server:
    """A Postgres or Redis of our own that can be frozen or killed."""
    def __init__(self, kind, port, d, seed=None):
        assert not busy(port), f"port {port} is in use"; self.kind, self.port, self.d, self.stopped = kind, port, Path(d), []; new = not self.d.exists()
        if kind == "pg" and new:
            if seed: subprocess.run(["cp", "-Rc", str(seed), str(self.d)], check=True)
            else: subprocess.run([str(T / "initdb"), "-D", d, "-U", "app", "-A", "trust", "-E", "UTF8", "--no-sync"], check=True, stdout=subprocess.DEVNULL, env=CLEAN)
        self.d.mkdir(exist_ok=True); self.start()
    def start(self):
        if self.kind == "pg": cmd = [str(T / "postgres"), "-D", str(self.d), "-p", str(self.port), "-k", "", "-c", "fsync=off", "-c", "max_connections=300"]
        else: cmd = [str(T / "redis-server"), "--port", str(self.port), "--bind", "127.0.0.1", "--save", "", "--maxmemory-policy", "noeviction"]
        self.p = subprocess.Popen(cmd, cwd=self.d, env=CLEAN, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); wait(lambda: busy(self.port), 20); time.sleep(1)
    def freeze(self):
        self.stopped = tree(self.p.pid)
        for p in self.stopped: self.sig(p, signal.SIGSTOP)
    def resume(self):
        for p in self.stopped: self.sig(p, signal.SIGCONT)
        self.stopped = []
    def sig(self, p, s):
        try: os.kill(p, s)
        except ProcessLookupError: pass
    def kill(self):
        self.resume(); self.p.send_signal(signal.SIGINT if self.kind == "pg" else signal.SIGKILL)
        try: self.p.wait(15)
        except subprocess.TimeoutExpired: self.p.kill(); self.p.wait()
class Clock:
    """Seconds since the start; says whether the Mac slept meanwhile."""
    def __init__(self): self.w, self.m = time.time(), time.monotonic()
    def __call__(self): return round(time.monotonic() - self.m, 1)
    def slept(self): return time.time() - self.w - (time.monotonic() - self.m) > 2
def out(**row): print(json.dumps(row), flush=True)
def end(p):
    try: os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError): pass
    p.wait()
