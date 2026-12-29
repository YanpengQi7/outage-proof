Queue.close() never resolves if Redis stops answering while the connection stays open

If Redis freezes but the TCP connection stays open (the host hangs, or the network drops packets silently), `queue.close()` never resolves. An application that awaits it during shutdown hangs until something kills it.

Steps:
1. Create a `Queue` and wait until it is ready.
2. Freeze Redis without closing its connections: `kill -STOP <redis-server pid>`.
3. Call `await queue.close()`.

Expected: `close()` resolves within a reasonable time.
Actual: it was still pending after 30 seconds, and it resolves only when Redis answers again.
