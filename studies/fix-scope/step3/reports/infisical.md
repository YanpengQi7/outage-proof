Backend does not exit after SIGTERM if PostgreSQL stops answering

If PostgreSQL freezes while its connections stay open (the host hangs, or the network drops packets silently), the backend does not exit after SIGTERM.

Steps:
1. Start the backend with PostgreSQL and Redis.
2. Freeze PostgreSQL without closing its connections, for example `kill -STOP` on all its processes or `docker pause`, and wait about a minute.
3. Send SIGTERM to the backend.

Expected: the process exits within a reasonable time.
Actual: it was still running after more than 2 minutes and had to be killed. With a healthy database it exits in well under a second.
