Shutdown hangs if PostgreSQL stops answering

I run Open WebUI with PostgreSQL (`DATABASE_URL`) and Redis. If the database freezes while connections stay open (the host hangs, or the network drops packets silently), Open WebUI does not exit after SIGTERM.

Steps:
1. Start Open WebUI with PostgreSQL and log in.
2. Freeze PostgreSQL without closing its connections, for example `kill -STOP` on all its processes or `docker pause`.
3. Send a few requests that read from the database, such as listing chats. They hang.
4. Send SIGTERM to the Open WebUI process.

Expected: the process exits within a reasonable time.
Actual: it was still running after more than 5 minutes and had to be killed. With a healthy database it exits in under a second.
