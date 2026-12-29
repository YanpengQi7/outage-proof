Worker does not exit after SIGTERM if PostgreSQL stops answering

If PostgreSQL freezes while its connections stay open (the host hangs, or the network drops packets silently), a worker that has nothing to do does not exit after SIGTERM.

Steps:
1. Start a worker with `run({ connectionString, taskList })` and leave the queue empty.
2. Freeze PostgreSQL without closing its connections, for example `kill -STOP` on all its processes or `docker pause`.
3. Send SIGTERM to the worker.

Expected: the process exits within a reasonable time.
Actual: it was still running after more than 2 minutes and had to be killed. The last log line is `Received 'SIGTERM'; attempting global graceful shutdown...`. With a healthy database it exits in well under a second.
