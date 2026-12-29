stop() never resolves if PostgreSQL stops answering while the connection stays open

If PostgreSQL freezes but the TCP connection stays open (the host hangs, or the network drops packets silently), `boss.stop()` never resolves, even on an instance with no workers. An application that awaits it during shutdown hangs until something kills it.

Steps:
1. Create a `PgBoss` instance and call `await boss.start()`. Do not register any workers.
2. Freeze PostgreSQL without closing its connections, for example `kill -STOP` on all its processes or `docker pause`.
3. Call `await boss.stop({ timeout: 3000 })`.

Expected: `stop()` resolves within a reasonable time.
Actual: it was still pending after 25 seconds.
