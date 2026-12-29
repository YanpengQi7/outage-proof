bug: worker does not exit after SIGTERM if PostgreSQL stops answering

Self-hosted, v4.104.0. If PostgreSQL freezes while its connections stay open (the host hangs, or the network drops packets silently), the worker does not exit after SIGTERM.

Steps:
1. Start the worker with its usual dependencies and send it some traces, so it has work in progress.
2. Freeze PostgreSQL without closing its connections, for example `kill -STOP` on all its processes or `docker pause`.
3. Send SIGTERM to the worker.

Expected: the worker exits within a reasonable time.
Actual: it was still running after more than 4 minutes and had to be killed. The last log line is `Redis connections have been closed (73 clients).`, and it looks stuck in `prisma.$disconnect()`. With healthy dependencies it exits in about 28 seconds.
