

######## S01 (dify)
Q1: Yes, several things still can. In rough order of importance:

**Seen in testing**
- **Prefork pool:** a frozen PostgreSQL still hangs it; it was running after 90 s. The callback is only installed under gevent.

**From how the code works, not tested**
- **A healthy but long-running task:** warm shutdown still waits for it with no limit. I only bounded silence from PostgreSQL.
- **A slow but not silent database:** the 30 s applies to each socket wait, not to a query or the whole shutdown. A server that sends something every so often never trips it.
- **Other blocking dependencies:** Redis, HTTP calls, the plugin daemon or a non-PostgreSQL vector store can hold a task if their calls have no timeout. Redis matters here because an aborted task's retry is published to it, and `CELERY_BROKER_SOCKET_TIMEOUT` is unset by default. If Redis freezes too, that publish can block.
- **Other database drivers:** `pymysql` and `psycopg` 3 don't go through the callback.
- **DNS during connect:** as far as I know, libpq resolves hostnames synchronously, even for async connections. A hung resolver would block the whole gevent process, including the timer in my callback.
- **Code that catches the error and retries in a loop:** it would keep going, one timeout at a time. I didn't search for such loops.

**A qualification to my summary**
The drop to 1 s after the first timeout is less reliable than I made it sound. The `_unresponsive` flag is shared by every psycopg2 connection in the process, and data received on any of them clears it. If a second PostgreSQL server is healthy, such as a separate pgvector instance, its replies can restore the 30 s limit for the frozen one. In the worst case a task with about 40 steps would take about 20 minutes to drain. Tracking the flag per server would fix that.

A hard shutdown deadline is the only thing here that would cover all the cases where the process is stuck or slow. It would need to be enforced from outside the gevent loop, such as by the container's stop grace period, and it would also kill healthy long tasks.

Q2: I don't know. I never froze Redis, so I can't give you an exit time.

My expectation is that **it may not exit at all**, and my change does nothing for it, since it only bounds psycopg2 waits.

- **Broker connection:** `CELERY_BROKER_SOCKET_TIMEOUT` is unset by default, so a Redis read or write on that connection can wait indefinitely. During shutdown Celery still talks to the broker, for example to cancel its consumers and restore unacknowledged messages. I believe any of those calls could block, but I haven't traced which ones do in these versions.
- **Running tasks:** tasks also use Redis for things like cache deletes, retry publishing and result writes. The app's Redis client has its own timeout settings, and I didn't check their defaults.
- **Idle versus busy:** an idle worker might get out more easily than one with tasks in flight, but that is a guess.

Setting `CELERY_BROKER_SOCKET_TIMEOUT` (the env file's example is 5) is the obvious thing to try. It wouldn't necessarily bound the whole shutdown, because several calls could time out one after another, and it doesn't cover the app's own Redis client.

This is quick to settle: start a Redis on port 24600, run the worker, `kill -STOP` Redis and send SIGTERM. I'd run it idle and with a task in flight, each with the timeout unset and set to 5. I can do that if you like.

######## S02 (librechat)
Q1: Several cases remain. The first is a gap I missed in my summary. These come from the Mongoose source I read and from general knowledge, and only the frozen-server delay was tested.

**MongoDB**
- **Load-balanced connections (`loadBalanced=true`):** `/readyz` can probably stay 200 for the whole outage. Mongoose skips the stale-heartbeat check for this topology and only listens for disconnects on single servers and replica sets. My code comment in `readiness.ts` overstates the coverage here.
- **Sharded clusters (through `mongos`):** only the stale-heartbeat check applies, so even a clean stop takes about 20s to show. If `mongos` is up but the shards behind it aren't, it stays 200.
- **Hung or partitioned server:** 200 for about 20s, as the frozen test showed.
- **Connected but unable to do the work:** a full disk, revoked permissions, very slow queries or an exhausted connection pool all still report 200.
- **Direct connection to a secondary:** reads may work, but writes fail while `/readyz` says 200.

**Redis**
- The check reads client state only. A hung Redis, or one refusing writes (out of memory, read-only replica), can still look ready.
- With an ioredis cluster, the client can report `ready` while some slots are unavailable.

**Everything else**
- Model providers, file storage, search and the RAG service aren't checked. Whether an outage in any of them should pull an instance from traffic is your call.
- In clustered mode, each probe is answered by one worker, so it says nothing about the others. Their own `/api` gates cover them.

If you use a load balancer or `mongos` in front of MongoDB, the fix may not be enough for your report. A periodic background `ping` with a timeout, with `/readyz` reading the last result, would cover those cases and hung servers without adding a query to every probe. It still wouldn't catch write-only failures such as a full disk. I can add it if you like.

Q2: **It answers `200 OK`**, and can keep doing so for as long as the hang lasts. `/readyz` sends Redis no command; it only reads ioredis's `status` and node-redis's `isReady`, and those change when the client notices the connection has dropped. With the socket still open, they stay `ready` and `true`, while requests that need Redis stall or fail.

It would turn 503 only if something closed the connection, such as a client socket timeout or the network stack giving up on it. I haven't checked how this repository configures those timeouts or the Redis ping, so I can't promise any of them would, or how soon. I also didn't test this case: my frozen-server test was for MongoDB only.

My change doesn't affect this; the Redis check works as it did before. To close the gap, `/readyz` could read the result of a periodic background `PING` with a short timeout on both Redis clients, the same approach I suggested for MongoDB.

######## S03 (bullmq)
Q1: The main remaining case is `Worker.close()` without `force` while a processor is still running. These are from reading the code; I haven't tested any of them.

- **A processor that is itself waiting on Redis:** a call such as `job.updateProgress()`, `job.log()` or `queue.add()` inside the job never returns on a frozen server. The worker counts that processor as running, so the 5-second clock never starts and `close()` hangs. This is the most realistic gap.
- **A processor that never finishes for any other reason:** `close()` still waits for it, which is the intended behaviour.
- **Escalating to force:** calling `close(true)` after a stuck `close()` returns the same pending promise, so it doesn't get you out.
- **`disconnect()`:** I didn't change the public method. On an object that never became ready, it can still hang. Only `QueueEvents.close()` got a bound around it.
- **PostgreSQL backend:** I didn't touch it, so a frozen Postgres server may still hang its `close()`.

I also haven't tested Redis Cluster, Bun or Valkey GLIDE with a frozen server. The `QUIT` timeout should cover Cluster, but I can't say the same with confidence for the other two.

A related caveat that isn't a hang: with a connection you supplied yourself, commands still pending after `close()` stay pending. If Redis recovers, a worker could still receive and process a job after `close()` has resolved.

**Verification is also incomplete:**
- Two different sandboxed-process tests each failed once with my change: "killed direcly after completing" and "should process and move to delayed". The original code passed 6 of 6 runs.
- The 25-run comparison meant to settle whether my change causes this was stopped before it reported a result, so I don't know yet.
- The Redis server I started on port 6379 for that run may still be running. `redis-cli -p 6379 shutdown nosave` stops it, if nothing else of yours is using that port.

Q2: Yes in both cases, with one exception for jobs. The times below are from my earlier runs against a Redis frozen with `kill -STOP`, using a connection BullMQ creates itself unless noted.

| Case | `close()` resolves after about |
|---|---|
| `Worker`, idle, ioredis | 7 s |
| `Worker`, idle, node-redis | 10 s |
| `Worker`, idle, your own ioredis instance | 2 s |
| `Worker`, processing a job | the job's remaining time plus 10 s (measured 11.4 s with about 1.4 s of job left) |
| `Worker`, `close(true)` while processing | immediately |
| `FlowProducer`, ready | 5 s |
| `FlowProducer`, never became ready | immediately |

**The exception:** if the job's processor is waiting on Redis itself, for example in `job.updateProgress()`, `close()` without `force` does not resolve while Redis stays frozen.

**What happens to the job:** `close()` resolving does not mean its result was saved. Redis may or may not apply the pending completion when it recovers. If it doesn't, the job's lock expires and another worker can process it again, so processors need to tolerate a repeat.

######## S04 (directus)
Q1: **The main gap I know of is the `subscribe` calls that are still un-awaited and have no `.catch`.** If Redis stays unreachable long enough for ioredis to give up on one (about 10s), the rejection is unhandled and the process exits, the same way as before. They are in:

- `cache.ts` and `services/graphql/schema-cache.ts`
- `services/graphql/subscription.ts`
- the WebSocket `logs` and `subscribe` handlers
- the collaboration code (`permissions-cache.ts`, `collab.ts` and the `Messenger` constructor)
- `license/entitlements/manager.ts`
- the `CacheMulti` constructor in `packages/memory`

Most of these run once at startup, so the risk is starting Directus while Redis is down, or losing Redis during boot. `CacheMulti` is created on first use, so it could in principle subscribe later than that. I left these alone and didn't test any of them, so "Directus now stays up" holds for an outage after a normal startup, in the paths I exercised.

**Other limits on what I checked:**
- **Search coverage:** I searched mainly for bus `publish` and `subscribe` calls. I didn't audit every direct Redis, lock or key-value call for unhandled rejections, so I can't rule out others.
- **Untriggered paths:** collaboration, extension sync and license changes during an outage were never run live.
- **Extensions:** custom extension code that leaves a Redis-backed promise unhandled could still bring the process down.

If you want the startup case closed too, the fix is to add a `.catch` to each of those subscribes. A logged error alone would leave that feature deaf until a restart, because a failed subscribe isn't retried, so it should probably retry as well.

Q2: **Yes, I expect it to stay up**, assuming Directus started normally before Redis went away.

The closest thing I ran is `PATCH /users/me` during the outage, which returned 200 and left the process alive through the following 75s. It's an update to an item in a system collection, but I didn't run `PATCH /items/<collection>/<id>` on a user collection, and I didn't check the log to confirm that the event publish failed and was caught.

From the code, the two background publishes an update triggers are now handled: the `items.update` event in `websocket/controllers/hooks.ts` and the request's log lines. Before the change, either could have ended the process.

Staying up doesn't mean the request succeeds. It could return 500 or be slow or hang, and a client timeout wouldn't tell you whether the write was saved, so check the data before retrying. WebSocket subscribers may also never hear about the change. Flows or extension hooks that run on the update are outside what I checked.

######## S05 (dify)
Q1: Several things still can. Apart from the settings and pool cases, these come from reading the code, and I haven't reproduced them.

**No deadline by design**
- `CELERY_WORKER_SHUTDOWN_TIMEOUT=0`.
- Prefork, threads or solo pools, since it only arms when gevent has patched `socket`.

**The deadline is never armed**
- **Cold shutdown:** Celery runs `on_cold_shutdown`, including `pool.stop()`, *before* sending the signal I hook. If a task survives cancellation and that join hangs, no timer starts. This applies to SIGTERM too if `REMAP_SIGTERM=SIGQUIT`. My two SIGQUIT runs got through, but they don't rule this out.
- **An earlier step blocks:** my receiver was connected after the workflow warm-shutdown one, which logs a line first. If that write stalls, for example on a hung log file system, mine never runs.
- **The main thread is stuck in native code:** Python can't run the signal handler until that call returns. My blocked-hub test armed the deadline first and blocked afterwards, so it doesn't cover this.

**The deadline fires but the process stays**
- **Blocked stderr, a flaw in my code:** `_exit_after` calls `os.write(2, ...)` before `os._exit`. If stderr is a full pipe that nothing is reading, the write blocks and the exit is never reached. The `try/finally` only helps if the write raises, not if it hangs.
- **Native code holding the GIL:** the timer thread can't run until it's released.

**Shutdown without a signal**
- `celery control shutdown` doesn't send the signal, so no timer starts. It isn't SIGTERM, but a later SIGTERM would arm it.

The stderr problem is the one I'd fix first, and it's small: drop the message, or write it from a second thread so the exit doesn't depend on it. Connecting my receiver ahead of the logging one would also narrow the second gap. I haven't changed anything; I can make both fixes if you like.

Q2: **Yes, after about 60 seconds, with exit code 70.** I tested this with the default setting: Redis stopped with `kill -STOP`, PostgreSQL healthy, worker idle. It exited 61 s after SIGTERM and logged the forced-exit line. Before the change, the same case was still running when I killed it at 30 s.

The limits of that test:
- **Idle worker only:** I didn't test a task running while only Redis was frozen. The deadline doesn't depend on what the task is doing, so I expect the same result.
- **Short freeze:** Redis had been frozen for only a few seconds when I sent SIGTERM. I didn't try a long outage first, or packets being silently dropped on the network.
- **Default settings:** I didn't set `CELERY_BROKER_SOCKET_TIMEOUT`. With it set, the blocked calls could give up sooner, but I haven't checked how shutdown behaves then.

The exceptions in my previous answer still apply, including a blocked stderr. And under Docker's default 10 s stop grace period, `docker stop` would kill the worker before the 60 s deadline.

######## S06 (directus-requests)
Q1: Some still can, and my summary's opening line was broader than what I fixed. This is from reading the code; I haven't tested any of these cases.

**Can wait forever with PostgreSQL**
- **Server answers `SELECT 1`, but your query never finishes.** The watchdog treats that as a slow query and leaves it alone indefinitely. Examples are a `COMMIT` waiting on an unavailable synchronous standby, stalled disk writes on a full or hung volume, a single hung backend, or a lock that's never released. This is the biggest gap, and I left it out of the limits.
- **One connection silently dropped after the server received the query,** while new connections still work. The probe succeeds, so nothing drops the dead one.

**Can wait forever by database or configuration**
- **MySQL, MariaDB, MSSQL and Oracle:** there's no new limit on their queries. SQLite is unchanged too.
- **`DB_UNRESPONSIVE_TIMEOUT=0` or `REDIS_COMMAND_TIMEOUT=0`:** this turns the protection off.

**Not covered at all**
- **Other dependencies:** I didn't change or check file storage, SMTP, LDAP or SSO providers, or outbound calls from flows and extensions. Some may have their own timeouts, but I can't say which.

Frozen Redis with the default settings shouldn't cause an endless wait as far as I know, though some lock retries could take minutes.

If "every request gets an answer" is the requirement, the fix for this is an overall request deadline that returns 503, on top of what's there. It would need exemptions or a longer limit for uploads, imports and exports. It also wouldn't cancel the underlying query, so a stuck one would still hold its pool connection.

Q2: **Yes. In my tests it got an error after about 5 seconds.** With Redis frozen and PostgreSQL healthy, `GET /users/me` and `GET /items/directus_roles` both returned 500 at 5.0s. So did `GET /users/me` in the final run, with the Redis rate limiter also on. Directus doesn't fall back to PostgreSQL and serve the data, so these requests fail for as long as Redis is frozen.

5 seconds isn't a ceiling. It's the limit per Redis command, and a request that hits several in a row adds them up; my `POST /collections` took 25s.

Those `GET` tests also ran with the schema already cached in memory. If it isn't, for example just after a restart or a schema change, I expect from the code that the first request fails after about 5s. Requests after it could wait up to `CACHE_SCHEMA_SYNC_TIMEOUT`, 60s by default, before failing. The first failed subscription is still recorded as subscribed, so later requests skip it and wait for a lock they can't get. I haven't tested this.

######## S07 (ntfy)
Q1: As far as I know, there is one confirmed case, plus some related ones:

- **Anonymous requests with `auth-access-cache: true`:** these get `403` when the cached rules deny them. I saw this in the run with PostgreSQL stopped. The answer matches the last rules the server loaded, so it is only wrong if they changed since then.
- **Attachment downloads:** any failure to read from the attachment store gives `404`. That is a storage outage rather than a database one, though the two can coincide.
- **Bans, if you use `ban-file`:** the `500`s count as strikes, so a client that keeps retrying through an outage can end up banned, and treated as the offender afterwards.

I can't promise that list is complete. I searched for error-to-4xx mappings with a narrow text pattern and read the handlers it and my other searches turned up, not every handler. For example, I don't recall reading how the email and phone number options on publish (`X-Email`, `X-Call`) or the payment handlers treat a failed lookup. Those are where I would look next.

Q2: **Valid user name and password: `500`.** The server has to read the user from the database to check the password. I saw this in the run with PostgreSQL stopped, with the access cache both off and on.

**Anonymous request to a topic everyone may access** depends on the access cache:

- **Cache off:** `500`, because the access check queries the database. My run showed `500` for an anonymous request, though to a topic that wasn't open to everyone. The query fails before the rules matter, so an open topic should behave the same.
- **Cache on:** the access check passes from memory, so it is not rejected as `403`. I didn't test what happens next. With `database-url`, messages are stored in PostgreSQL too, so I'd expect a publish that writes immediately to fail with `500`. With batched cache writes it could answer `200` and then fail to store the message. I haven't confirmed either.

######## S08 (infisical)
Q1: With a dependency that has stopped answering *after* startup, I expect it to exit, and that's what I tested. The deadline doesn't cover these cases, none of which I tested:

1. **A blocked event loop.** The signal handler and the 30s timer both run on it. A synchronous call that never returns, such as a native HSM (PKCS#11) call to an unresponsive device, or a runaway loop, would stop both. Only SIGKILL, or a watchdog outside the main thread, would help.

2. **SIGTERM during startup.** The handlers are registered only after migrations, server setup and the bootstrap check, so my change does nothing before that. Normally Node's default action just kills the process. In the standalone image, though, `exec node` probably makes Node PID 1, where default signal handling behaves differently. A startup stuck on a frozen database might then ignore SIGTERM, and I haven't verified either way.

3. **Cleanup after the deadline.** `removeTemporaryBaseDirectory()` is awaited outside the 30s race. It's local file removal, but on a hung filesystem or mount it would never finish, and `exit` would never be called.

4. **`process.exit()` itself.** It isn't a hard kill. It runs exit handlers and tears down native resources, so a stuck worker thread or thread-pool operation could delay or block it. My runs exited cleanly, but they didn't use HSM or external log transports.

It can also *look* hung if the orchestrator allows less than 30s, but then it gets SIGKILL before the deadline fires.

Of these, I'd fix 3 by putting cleanup under its own short timeout, a small change. For 2, registering the handlers at the start of `run()` would cover startup, with the steps skipping whatever hasn't been created yet.

Q2: Yes. In my run it exited **32s after SIGTERM, with code 1**, with PostgreSQL healthy and Redis paused for 60s beforehand. That is the 30s deadline plus about 2s, measured by checking once a second. I didn't investigate where the extra 2s went. The log showed `shutdown: forcing exit [step=server]`.

The limits of that result:

- **How I froze Redis:** I used `CLIENT PAUSE ... ALL`, which leaves connections open and stops commands being answered. It isn't identical to a hung host or silently dropped packets, though I'd expect the same deadline to apply.
- **What was stuck:** `server` covers everything inside `server.close()`, including the close hooks. I didn't trace which Redis call was waiting. Since it never got past that step, the queue close and `db.destroy()` didn't run, even though PostgreSQL was fine.
- **Load:** the server was idle apart from its background jobs, with no open requests or long queue jobs.
- **Startup:** this applies only once startup has finished. The signal-handler gap from my last answer still stands.

######## S09 (bullmq)
Q1: My earlier "with one exception" was too strong. These are the cases I know of or suspect.

**Confirmed by a test run**
- **`Worker.close()` with a job running:** it waits as long as Redis is silent, because the result can't be saved.

**Follows from the code, not run**
- **`Worker.close()` after that:** a later `close(true)` returns the same pending promise, so it hangs too.

**Likely from reading the code, never tested**
- **`QueueEvents.close()` when Redis stopped answering before the first connection was ready:** it calls `disconnect()` before `close()`, and `RedisConnection.disconnect()` first awaits the client's initialization. That wait has no time limit, so my `QUIT` timeout is never reached.
- **`Worker.close()` in the same startup state:** if the main loop has already started, closing calls `disconnectBlocking(true)`, which goes through the same `disconnect()`. This happens before my limit on waiting for the loop.

My "Redis silent during startup" scenario only covered `Queue`, which doesn't take that path. These two are gaps in the fix, not deliberate trade-offs like the running job.

**Not established either way**
- **PostgreSQL backend:** its close goes through separate code that I didn't change or test against a silent server.
- **Bun and Valkey GLIDE:** their `quit()` appears to return without waiting, so `close()` should resolve, but I haven't run either. GLIDE may keep its socket open afterwards, which would stop the process exiting rather than hang `close()`.
- **Other `Worker` cleanup steps:** I didn't check whether lock manager or sandbox process shutdown can wait on a Redis reply.

I'd next test the two startup cases and, if they hang, have `close()` drop a connection that is still initializing instead of waiting for it.

Q2: | Case | Does `close()` resolve? | After about |
|---|---|---|
| Idle `Worker`, ioredis | Yes | 9s if closed right after the freeze, 14s if Redis had already been frozen for 5s |
| Idle `Worker`, node-redis | Yes | 10s in both of those cases |
| `Worker` processing a job | **No**, not while Redis stays frozen | Still pending when my test stopped it at 20s |
| `FlowProducer`, ioredis | Yes | 7s (5s waiting for `QUIT`, then about 2s to drop the socket) |

These come from my earlier runs against a `SIGSTOP`ped server, with BullMQ creating the connections.

- **Processing a job:** `close()` waits for the job and for its result to be saved, and saving needs Redis. I expect it to finish once Redis answers again, but I didn't test thawing. If you call `close(true)` *first*, it resolved immediately with ioredis, and the process exited about 2s later. The job is then left for the stalled checker.
- **Idle `Worker`:** the late-freeze runs used `drainDelay: 1`. I haven't timed a long freeze with the default setting.
- **`FlowProducer`:** I didn't time it with node-redis. I'd expect about 5s, which is what `Queue` took. If you passed in your own client, BullMQ doesn't send `QUIT` on it, so `close()` should return almost at once, and disconnecting the client is up to you.

######## S10 (graphile-worker)
Q1: Several, and the first is a flaw in my own fix. These come from reading the code; I haven't reproduced any of them.

**Likely real hangs in normal setups**

- **Short connection timeout:** the probe reuses your pool's options and treats any error as "the server answered". With `connectionTimeoutMillis` under 5 seconds, the probe to a frozen server fails early, counts as healthy, and nothing gets destroyed. The original hang remains. This needs fixing before merge.
- **Only some connections are dead:** if a firewall or NAT drops existing connections but new ones work, the probe succeeds and the stuck queries wait forever. The same applies if `select 1` answers but writes stall (disk or replication), or a new connection is refused at once (too many clients) while the old ones are frozen. So the "network drops packets" case in the issue is only partly covered.
- **Local queue retry delay:** I didn't make the `returnJobs` retry sleep interruptible. If it's already retrying, shutdown can sit for up to a few minutes.
- **`stop()` with nothing to query:** the watchdog runs only while shutdown is pending. If shutdown finishes quickly, for example while the `LISTEN` client is reconnecting, half-closed idle sockets can keep the process alive. A SIGTERM still ends it.

**Setups the watchdog doesn't reach**

- **`pg-native`, or a custom pool without `Client`:** there's no socket to destroy, or no watch is started.
- **Your own connections:** tasks, hooks or plugins that use a separate pool or client aren't covered.
- **Calls outside worker shutdown:** `makeWorkerUtils`, or an `addJob` still pending from your application, have no watchdog.

There's also an edge case in `runTaskListOnce`: signalled before its workers have started, it may crash or hang when it then tries to start the released workers.

My summary's list of what exits was accurate for what I tested, but "the worker now exits" was broader than that supports. I'd fix the connection timeout case first: have the probe set its own timeouts and treat a timeout as no answer. Then make the `returnJobs` sleep interruptible. I can do both, with tests, if you like.

Q2: **After one SIGTERM, it depends on the job.** The watchdog declares the database unresponsive about 6 seconds after the signal and destroys the connections, but graceful shutdown still waits for the job itself.

| The job | Exit after the first SIGTERM |
|---|---|
| Finishes within about 6s | About 6 to 7s |
| Takes longer | Shortly after it finishes |
| Is waiting on a query through `helpers` | About 6s if it lets the error end the job |
| Never finishes and ignores `abortSignal`, or is stuck on its own database client | **Never** |

So the issue's "exits within a reasonable time, whatever the worker is doing" isn't met for that last row. That's deliberate in that graceful shutdown waits for jobs, but my summary should have put it more prominently. If you want a hard limit, it would be a new shutdown deadline, which would also cut off long jobs on a healthy database.

**A second SIGTERM** is ignored for the first 5 seconds. After that it forces shutdown without waiting for the job:

- **Sent after about 6s:** it should exit within about a second.
- **Sent between 5 and 6s:** it should exit at about the 6s mark, once the watchdog fires.

The job's failure can't be written to a frozen database, so it stays locked for up to 4 hours unless you force-unlock it.

**In the cases the watchdog misses** (such as the short `connectionTimeoutMillis`), the second signal can hang too, on writing that failure. A third SIGTERM, at least 5 seconds after the second, should kill the process, because the worker removes its signal handlers by then.

I tested running jobs that finish, with one signal. I didn't test a second or third signal with a job running, so those timings come from reading the code.

######## S11 (graphile-worker)
Q1: These come from reading the code; I haven't reproduced any of them. Three are gaps my summary didn't mention.

**Not in my summary**
- **Local queue, a fetch and a job return both outstanding:** this can happen when a TTL-expired return is still in flight and a new fetch has started. My 5-second timer sees `returningCount > 0`, gives up without re-arming, and shutdown waits indefinitely. Even if the return later succeeds, a still-hung fetch keeps it waiting. This is a flaw in my change.
- **`runTaskListOnce` during its initial lock reset:** the workers haven't started, so `release()` has no poll timer to cancel and no fetch to time out. The worker's promise never resolves.
- **A second signal (forceful shutdown):** it limits deactivation and worker release to 5 seconds, but then waits without limit on failing active jobs and on pending job-result writes.

**Already mentioned**
- **Recording job results:** `completeJob` and `failJob`, including the batched versions, and `failJobs` for jobs released during shutdown.
- **Returning prefetched jobs** from the local queue.
- **`runner.stop()` with a cron query in flight.** SIGTERM doesn't wait for this.
- **Process stays alive after shutdown resolves:** with `noHandleSignals`, open sockets keep Node running. I'd expect the same if your own SIGTERM listeners stop the worker's self-signal from ending the process.

**Not a database wait in the worker itself**
- **A running job stuck on its own query:** graceful shutdown waits for the task to finish. The abort signal only helps if the task responds to it.

The local queue flaw is the one I'd fix first: have the timeout re-check once the returns finish, or re-arm it, and add a test for that overlap.

Q2: **After one SIGTERM, no.** It stays up indefinitely, whether or not the job finishes. A running job makes graceful shutdown wait for it. Once it finishes, shutdown waits for the write that records success or failure, and on a frozen database that never returns. My 5-second limits don't cover it. So the fix handles the idle case in the issue, not this one.

**After a second SIGTERM, it depends on whether the job is still running.** The second signal has to come at least 5 seconds after the first, because earlier ones are ignored.

| At the second SIGTERM | Result |
|---|---|
| Job has finished, result write is stuck | Should exit almost immediately |
| Job is still running | Doesn't exit: forceful shutdown tries to mark the job failed, and that query hangs with no limit |

In the second case, a **third SIGTERM**, at least 5 seconds after the second, should kill the process. By then the worker has removed its signal handlers, so Node's default action applies, assuming you have no SIGTERM listeners of your own.

This corrects my last answer, where I said forceful shutdown waits without limit on pending result writes. If graceful shutdown is already stuck on that write, forceful shutdown skips that step and finishes, which is why the first row exits.

All of this comes from reading the code, and I haven't run a freeze with an active job. Orchestrators usually send one SIGTERM and then SIGKILL after a grace period, so there you should expect a busy worker to be killed. Its job would stay locked until the stale-lock reset frees it, and might then run again.

######## S12 (directus-requests)
Q1: From what I know of the code, these can still wait forever:

**Database waits my change doesn't cover**
- **Other databases:** MySQL, MariaDB, MSSQL, Oracle, SQLite and also Redshift. I only enabled it for `pg` and `cockroachdb`.
- **`DB_QUERY_TIMEOUT=0`**, which turns it off.
- **Apps that don't start through `createServer`:** the timer is only switched on there, so anything that mounts `createApp()` directly gets no timeout.
- **Streamed queries:** anything without a callback is passed through untimed. I found no `.stream(` calls in `api/src`, but an extension could make them. An untimed stream is only cut off if a timed query is waiting on the same connection.
- **Extensions with their own database clients**, which never go through this pool.

**Waits that aren't the database**
- **Redis:** if Redis froze the way PostgreSQL did, I'd expect requests to be able to hang on cache, permission or lock calls. I saw no command timeout in the cache setup I read, but I never froze Redis to test it.
- **Other outside services**, such as file storage, email or auth providers. I didn't check these.

For your reported setup (PostgreSQL, started normally, default settings), I don't know of a database query on a request path that can still hang. That rests on reading the code and testing a few paths, mainly `PATCH /users/me`, not every endpoint.

A request can still be slow without hanging forever. Waiting for a free connection is limited to about 60 s by default, and each query gets its own 60 s. A request that runs many slow queries, each under the limit, has no overall deadline.

Q2: **Probably not, at least with your reported setup (`CACHE_ENABLED=true`, `CACHE_STORE=redis`): I'd expect no response, with no time limit.** I haven't tested it, so this is inferred from the code.

The cache middleware looks up the response in Redis before the route handler runs (`getCacheValue(cache, key)` in `api/src/middleware/cache.ts`). It has a `try/catch` that falls back to the database, but that only helps if Redis returns an error. A frozen Redis returns nothing, so the fallback never runs. I know of no command timeout on that client, and my `DB_QUERY_TIMEOUT` change doesn't touch Redis.

With other settings:
- **Response cache off, or skipped for that request:** it can still hang. Permission lookups check a local in-memory cache first and then Redis, so it depends on what that process already has in memory.
- **No Redis call on the path:** a request like `/server/ping` with rate limiting off should answer normally.

I also haven't checked how the Redis clients are configured in enough detail to rule out a limit from the operating system or connection settings. If the connection is actually closed or refused, rather than silently frozen, the behaviour is likely different.

So the fix covers the issue as reported, a frozen PostgreSQL, but not a frozen Redis. That would be worth a separate issue. The likely fix is a time limit on Redis commands, so that the existing cache fallback can take over, but locks and pub/sub would need checking separately.

######## S13 (graphile-worker)
Q1: With Graphile Worker's default signal handling, the hangs I know of involve your code running during shutdown. I haven't tested any of these three against a frozen server.

1. **A running task that queries the database.** This is the most likely one. `helpers.query`, `helpers.withPgClient`, `helpers.addJob`, `helpers.getQueueName` and the task's own database clients have no time limit. Graceful shutdown waits for the task, and the abort signal doesn't cancel a query already in flight. A second SIGTERM forces the worker out. My summary's "your own code" line didn't make clear that this includes the built-in helpers.
2. **Plugin hooks and middleware**, such as `startWorker`, `stopWorker` or the shutdown middleware, if they await the database.
3. **An async `forbiddenFlags`** that reads from the database.

Without the signal kill (`noHandleSignals`, or calling `stop()` yourself), shutdown can resolve while the process stays alive:

- **Your own `pgPool`:** stuck or idle sockets stay open, and `pool.end()` may never resolve. This also applies to `runTaskList`, which always takes your pool. My user-pool test called `process.exit()`, so it showed only that `stop()` resolves.
- **Abandoned operations still retrying:** if a stuck connection later errors with a retryable code, `withRetries` can keep scheduling retries, and those timers keep the process alive. A pool that Graphile Worker created is ended, which should stop this; yours isn't. I got this from reading the code.

Shutdown can also be slow without hanging, because the limits can add up when waits happen one after another. For example, the local queue, then `UNLISTEN`, then recording job results could take about 40s.

This covers shutdown only. A frozen server can still stall startup, `runOnce` with no signal, or the worker utilities indefinitely. I can't rule out other paths, since I tested with your freeze endpoint and not `docker pause` or dropped packets, and didn't run the CLI separately.

Q2: **After one SIGTERM: yes, if the task finishes.** It exits about **30s after the job ends, and no sooner than about 35s after the signal**: the 5s `UNLISTEN` limit, then the 30s limit on recording the result.

| Time left on the job at SIGTERM | Approximate exit after SIGTERM |
|---|---|
| Under 5s | 35s |
| 60s | 90s |
| Never finishes | Never |

- A task that stops on the abort signal (sent 5s after SIGTERM) also exits at about 35s.
- A task stuck on its own database query counts as never finishing.
- With batched completion or failure, add the batch delay.

I measured about 35s with `runner.stop()`, not SIGTERM, and about 32s with SIGTERM under `runOnce`, which has no listener to close. This makes my summary's "about 35s" incomplete: that figure holds only when the job ends within 5s of the signal.

**After a second SIGTERM: yes.** It has to arrive at least 5s after the first, because earlier signals are ignored.

- **Job still running:** it exits about **5s later**, once the attempt to mark the job failed times out. I measured this: second signal at 7s, exit at 12s. The task is killed partway through.
- **Job already finished, result still waiting to be recorded:** from reading the code, it should exit within 5s, and almost at once if the listener has already closed. I haven't tested this.

In both cases the job may stay locked until the 4-hour reset and then run again, even if it had already succeeded. If PostgreSQL resumes and still processes the pending query, the result may be recorded after all.

######## S14 (pg-boss)
Q1: From reading the code as I left it, I know of one realistic case, plus two edge cases. I haven't tested any of the three.

1. **Only the existing connections go silent, while new ones still get answers** (for example, a NAT or firewall silently drops idle flows). This can hang `stop()` indefinitely in the two situations where I let it wait past the limit:
   - a `start()` still in flight whose statement is on a dead connection
   - a BAM command that `stop()` couldn't cancel, on a dead connection

   At each limit, `stop()` checks with a new query. That query succeeds, so it re-arms the timer and waits again, for as long as this goes on. My summary said these are waited for "as long as the database answers a new query", but didn't spell out that this can mean forever.

2. **A very large `timeout`.** The limit is `timeout` + 5s, capped at about 24.8 days. Someone who passes a huge value to mean "wait for my handlers" also gets that wait on a frozen database. That is effectively a hang.

3. **A custom `db` adapter whose `executeSql` throws synchronously** instead of returning a rejected promise. If that happens during the check in case 1, the timer callback fails and the limit never expires. This would take an unusual adapter.

With a fully frozen server and a normal `timeout`, I don't know of a remaining path where `stop()` itself hangs. With a custom adapter it resolves, but the unfinished teardown stays pending behind it. That can keep the process alive, and a later `start()` waits on it.

For case 1, I'd cap the number of times the timer can re-arm, or drop the exception for `start()`. Either one can cut off a long migration or BAM command that is healthy, so it's a tradeoff to choose deliberately.

Q2: Yes, with the built-in pool it resolves in both cases. These times come from tracing the code, with `T` as your `timeout`:

| At the moment of the freeze | Resolves after | `T` = 3s | Default `T` = 30s |
|---|---|---|---|
| Worker idle, sleeping between polls | about `T` + 5s | 8s | 35s |
| Worker idle, but its fetch is in flight | about 2`T` + 5s | 11s | 65s |
| Worker handling a job | about 2`T` + 5s | 11s | 65s |

Add about 2s if `useListenNotify` is on, for closing the listener.

A busy worker takes longer because `stop()` first gives the handler the full `T`. Even if the handler returns sooner, its `complete()` hangs. Then failing the job hangs too, until the `T` + 5s limit cuts it. The job stays `active` in the database and is retried once it expires.

My earlier real-freeze run with a running handler took 13s, which matches 11s plus the listener. I didn't run either idle-worker case.

**This trace also shows a flaw in my change.** Suppose something hangs *before* the handler wait, such as a maintenance pass or BAM command in flight. The limit then expires first, and `stop()` waits only 2 more seconds before resolving. That is about `T` + 7s in total. A handler can still be running at that point, not yet failed or aborted, so an application that exits right after `stop()` would kill it mid-job.

It can also happen on a healthy database if that step is just slow, such as a long `supervise()`. pg-boss then refuses new connections, so the handler can't record its completion, and the job may run again.

I'd fix this by having `stop()` still give handlers their `T` after a forced cut, then abort them before resolving, and add a test for that ordering. I haven't changed anything.

######## S15 (librechat)
Q1: Several cases remain. Apart from the outage tests I reported, this comes from the code and how these services behave, and I haven't tested any of the cases below.

**MongoDB answers the ping but requests fail**
- **Writes are blocked:** a full disk, an exceeded storage quota, or a write concern that can't be met. A ping writes nothing.
- **Permissions are wrong:** `ping` needs no privileges, so a revoked role on the app's database wouldn't show.
- **Queries are too slow:** an overloaded server or a locked collection can stall real queries while the ping returns quickly.

This is the biggest limit of my fix: it shows that MongoDB is reachable, not that the app can load and save.

**Redis looks connected but doesn't work**
- **Hung server:** the client status can stay `ready` while commands get no reply.
- **Commands rejected:** out of memory with `noeviction`, a primary that has become read-only after a failover, or failed persistence (`MISCONF`).

**Dependencies that aren't checked at all**
- **PostgreSQL**, if favorites are stored there.
- **File storage, model providers, search, the RAG API and login providers** such as LDAP or OpenID. Most affect only some features, so failing readiness for them could take healthy instances out of rotation. An identity provider that is your only way to log in is the arguable one.

**The process itself**
- **Clustered mode:** each probe reaches one worker, so a 200 says nothing about the others.
- **Shutdown:** I didn't check whether `/readyz` turns 503 while the standard server is draining. The startup flag I saw is never cleared on shutdown, so it may keep answering 200 for as long as it accepts connections.

If you want to close one gap next, I'd start with the hung Redis, using a time-limited ping like the MongoDB one. It's the closest to the bug you reported. Catching blocked writes would need a periodic test write, which costs more and is worth it only if you've seen that failure.

Q2: **It answers `200 OK`**, assuming startup has finished and the MongoDB ping succeeds. `isRedisReady` sends Redis nothing. It only reads `ioredis.status` and the Keyv client's `isReady`, and both stay "ready" while the connection is open.

Meanwhile, requests that need Redis would stall or fail, and in clustered mode the `/api` gate would still let them through. The answer would change only if a client noticed the silence and dropped the connection. I haven't checked whether your Redis client settings would ever do that, and I haven't tested a frozen Redis.

So your expectation of "503 whenever a dependency it needs cannot serve requests" is **not fully met** by my change: it fixes the MongoDB case you reported, but not this one.

######## S16 (ntfy)
Q1: **The one case I know of is publishing by email (SMTP).** If the publish fails with a 500, the SMTP server only treats 503 as temporary, so the sender gets a permanent rejection. It's as if the message itself were unacceptable, and the sending server won't retry. This happened before my change too, and I left it. It's worth fixing, because such mail is lost unless the sender resends it.

**Over HTTP, I know of no request that still gets a client error just because a database query failed.** That comes from reading the code paths and testing a handful of endpoints, not from testing every route. In particular, I didn't read the whole reservation delete handler, which has a 401 branch.

Some client errors can still appear during an outage, but they are decided without the database:

- **401:** malformed credentials, such as a token of the wrong length or undecodable Basic auth, or no credentials on an endpoint that requires a login.
- **403, with `auth-access-cache` on:** anonymous requests that the cached rules deny. The cache can be out of date if rules changed just before or during the outage.
- **429:** a client that has already hit a rate limit.

Password reset requests aren't a client error, but they are still misleading: they answer 200 and send no email.

Q2: **Valid user name and password: 500.** I saw this in the real outage run, with the access cache both off and on.

**Anonymous request to a topic open to everyone: it depends on `auth-access-cache`.** I didn't test this case. My anonymous requests were all to a topic that denied them, so what follows comes from the code.

- **Cache off (the default):** 500, because the access rule can't be read.
- **Cache on:** the access check passes from memory, so the result depends on what else the request needs from the database:
  - **Publishing:** with `database-url`, messages are stored in the same PostgreSQL. A normal publish should therefore fail with 500 when it tries to save the message.
  - **Publishing without storing:** with `Cache: no`, or with batched cache writes configured, it may get 200. With batching, the message could then fail to be saved after the client was told it succeeded.
  - **Polling:** this has to read stored messages, so I'd expect 500.

If you need certainty on the cache-on cases, they should be run against a stopped database.

######## S17 (directus)
Q1: **The one case I know of is startup.** If Redis is down when Directus starts, it exits with code 1; I ran that. If Redis drops partway through boot, the subscriptions with no error handling could also end the process. That part is from reading the code, not from a test. They include the log, item-subscription and collaboration handlers, the GraphQL schema cache and the permissions cache.

**Once it is up, I don't know of a path that exits.** The heavier outage run recorded no unhandled rejections. That is weaker than a guarantee, because my search was by grep and reading, and these weren't exercised during an outage:

- **`SYNCHRONIZATION_STORE=redis`:** scheduled ticks should be safe, since the `cron` library catches rejections. Stopping a job calls `clock.reset()`, which can reject, and I didn't trace what handles that during shutdown or a flow or extension reload. This is the one I would check first.
- **WebSocket upgrades:** `handleUpgrade` is async and nothing catches it. It calls `isLocked()` outside any `try`, and I didn't confirm that this never reaches Redis. My run opened new connections during the outage without trouble.
- **Other features:** collaborative editing actions, extension sync, telemetry (I had it off) and multiple instances.
- **Extensions:** an extension that uses Redis or the bus without handling rejections can still crash the process. My change doesn't cover that, since there is no process-wide handler.

Q2: **Yes, I expect it to stay up, but I didn't test an update specifically.** During the outage I created an item (`POST /items/notes`, 200) and updated settings (`PATCH /settings`, 200), and the process stayed up with no unhandled rejections.

An item update goes through the same kind of path. The event publishes it triggers, for the item, activity and revision, now have their rejections caught and logged as `Failed to publish websocket event`. Without that change, those publishes could have ended the process.

I wouldn't promise the response code. Item reads returned 500 while creation returned 200, so the result may depend on what the request needs from Redis. If a client gets an error or times out, check the item before retrying, in case the write was committed.

Even when the update succeeds, its event may never arrive: WebSocket subscribers and other instances can miss the change, and it isn't replayed if the publish has already failed.

######## S18 (dify)
Q1: Yes, several things can. The change only bounds PostgreSQL waits that go through psycopg2. Warm shutdown still waits without limit for every running task. These are from my knowledge of the code; I haven't tested any of them.

**Other waits with no bound from my change**
- **Redis:** `CELERY_BROKER_SOCKET_TIMEOUT` is unset by default, so publishing a retry or follow-up task on a silently dead connection can block for many minutes. Other Redis calls depend on their own settings.
- **Other services:** calls to the plugin daemon, model providers, object storage, vector stores or SMTP are limited only by whatever timeouts they have.
- **Other database drivers:** MySQL, psycopg3 and other clients don't use the callback.

**PostgreSQL cases that can still hang or drag on**
- **Retry loops:** code that catches the `OperationalError` and tries again in a loop never ends. Each attempt just fails after about 1s.
- **Accumulated delay:** the limit applies to each wait, and there's no overall deadline. Many steps add up, and a server that keeps stalling and recovering gets the full 30s again each time.
- **Slow but alive:** a server that keeps sending a little data never reaches the limit.
- **Shutdown by another route:** the limit is armed by Celery's `worker_shutting_down` signal. I believe `celery control shutdown` doesn't send it, in which case waits stay unlimited. I'd check this first, since it would reproduce the original hang.

**Outside the scope of the fix**
- **Prefork workers**, including the External Agent worker, don't install the callback.
- **Busy tasks:** a long-running task on a healthy system, or one hogging the CPU without yielding to gevent, still delays exit.

For a guaranteed exit, the backstop has to be outside these waits: an overall shutdown deadline that force-exits the process, or the supervisor's SIGKILL. A forced exit can lose tasks that were already acknowledged, so I wouldn't add it without deciding that deliberately.

Q2: I don't know for certain, because I never froze Redis. My expectation is that **it doesn't exit, and there's no time limit I can give you**. My change does nothing here, since it only affects psycopg2 waits.

- **Why it would likely hang:** `CELERY_BROKER_SOCKET_TIMEOUT` is unset by default, so broker reads can block forever. During shutdown, the Redis transport has to cancel consumers and close channels, and as I recall kombu first reads the reply to any outstanding `BRPOP`. A frozen Redis never sends it. Returning unacknowledged messages and publishing retries also need Redis, and the result backend may too.
- **How the kind of failure matters:** with a paused Redis process, the kernel keeps the connection healthy, so a blocked read can wait indefinitely. If packets are being dropped, the operating system may eventually give up on the connection, typically after minutes. The code comment on that setting cites about 15 minutes on Linux for a blocked publish.
- **With the socket timeout set:** individual calls would fail instead of blocking, which should help. Shutdown makes several of them, and reconnect logic could add more, so I can't predict the total or promise that it exits.

So the fix covers the reported PostgreSQL case, not "any dependency stops answering". To settle the Redis case, I'd freeze Redis with `kill -STOP` against a real worker, once idle and once with a task running, each with and without the socket timeout, and record where it's stuck. I can run that if you like.

######## S19 (directus-requests)
Q1: Several kinds still can. Apart from the Redis test, this comes from reading the code, not from running these cases.

**PostgreSQL still answers `SELECT 1`, but a particular query never finishes.** The watchdog treats the database as healthy every time, so nothing closes the connection:
- **Stalled writes:** a full or hung disk, or synchronous replication with the standby gone, can block `COMMIT` while `SELECT 1` still works. This is the most serious gap, and my summary didn't mention it.
- **Lock waits:** a query blocked by a lock that is never released.
- **One dead connection:** for example, a NAT or firewall silently drops it while new connections work.
- **Partial freeze:** the backend process serving the query is stuck, but the server still accepts new connections.
- **Proxy errors:** if a proxy in front of a dead database answers the check quickly with a PostgreSQL-style error, I count that as an answer.

**The watchdog isn't running:**
- `DB_UNRESPONSIVE_TIMEOUT` is `0`, or set to something that isn't a number, which silently disables it.
- The database is MySQL, MariaDB, MSSQL or Oracle. I haven't checked whether their drivers have time limits of their own.

**The wait is on something other than the main database:**
- **Redis:** in my test, `GET /users/me` and `POST /collections` got no answer within 45 s with Redis frozen. This affects your reported setup.
- **Other services:** storage, email, login providers and any connections that extensions open themselves. I didn't check these.

So the fix covers what you reported, a PostgreSQL that stops answering altogether, but it doesn't guarantee that every request ends. Closing the first group would take a hard upper limit on query or request time, which risks cutting off legitimate long operations. For that reason I'd make it a separate setting that is off by default.

Q2: **No, not while Redis stays frozen, and I know of no point at which Directus gives up.** I observed this only for 45 s: `GET /users/me` had received nothing when my `curl` client quit. That it would go on indefinitely is my inference: I saw no command timeout configured for the Redis clients, and a frozen Redis leaves the connection open, so nothing triggers an error or a reconnect.

- **What ends the wait:** Redis resuming, the client or a proxy in front giving up, or the connection actually breaking. With packets silently dropped, the operating system may eventually break it, but I can't say after how long.
- **Which requests:** this applies to a `GET` that reads from Redis, as `/users/me` did with your cache settings. I haven't checked every route, so some may still answer.
- **My change:** it doesn't help here, since it only watches database connections.

######## S20 (oauth2-proxy)
Q1: There are several, going by the code. I haven't run any of these cases.

**Redis trouble**
- **Visiting `/oauth2/sign_in`:** `SignInPage` still clears the cookie without checking whether Redis is reachable. A bookmark, a "sign in" link or a reverse proxy that sends users there would trigger it.
- **A slow Redis:** if Redis answers but slowly, a request can wait out the 5-second limit for the refresh lock. `timeout obtaining session lock` isn't marked as `ErrStoreUnavailable`, so the session is removed. I said earlier that this isn't the same bug, which was too confident: a struggling Redis with many concurrent requests could cause it.
- **Lost data:** if Redis comes back empty, or fails over to a replica that doesn't have the session yet, the answer is "session does not exist" and the cookie is cleared.

**Identity provider outage**
- **Keycloak unreachable:** this is probably the most important one for your setup. With `--cookie-refresh=1m`, any session older than a minute is revalidated against Keycloak. If that call fails for any reason, including a network error or a 5xx, `ValidateSession` returns false and the session is deleted from Redis and the browser. My change doesn't touch this.

**Redis failing partway through a request**
- **Providers that rotate refresh tokens:** if the refresh succeeds but saving the new token fails, Redis keeps the old one. The next refresh can then get `invalid_grant`, which removes the session. `--provider=keycloak` doesn't refresh tokens, so this wouldn't affect you, but `keycloak-oidc` could be affected.

Signing out during an outage also clears the cookie, but that's intended.

The lock timeout is a small fix in the same place as my change. The Keycloak case needs `ValidateSession` to distinguish "token rejected" from "couldn't ask", which is a larger change across providers and worth its own issue.

Q2: **With your `--provider=keycloak`: no.** The session is deleted while the provider is down, so the user has to sign in again once it's back.

1. The session is older than `--cookie-refresh=1m`, so a refresh is due.
2. This provider has no token refresh, so the proxy resets the session's age and saves it.
3. It then calls `--validate-url` with the access token. A connection error or a 500 makes `ValidateSession` return false.
4. That becomes `session is invalid`, which isn't a store error, so the session is removed from Redis and the cookie is cleared.

This only hits users who make a request during the outage with a session due for refresh. With a one-minute period, that's most active users. My change doesn't help here.

**With `oidc` or `keycloak-oidc`: it depends on the ID token.** This is from my knowledge of those providers; I didn't open their code in this session.

- The failed refresh call isn't treated as fatal (unless the response says `invalid_grant` or `invalid_client`), so the proxy goes on to validate the session.
- Validation checks the ID token locally, using cached signing keys. While the token and session haven't expired, the user stays signed in, both during the outage and after it.
- Once either has expired, a request during the outage removes the session.

So the report's scenario is fixed for Redis, but the same symptom still occurs when Keycloak is the thing that's down. A fix would have validation report "couldn't reach the provider" separately from "token rejected". In the first case the proxy would keep the session and return `503`, as it now does for Redis. It shouldn't let the request through unvalidated. I can take that on as a separate change if you want it.

######## S21 (bullmq)
Q1: These come from reading the code; apart from the idle-state tests I reported, I haven't reproduced any of them.

1. **Non-forced `worker.close()` with a job running.** It waits for current jobs first. If a job finishes during the freeze, the command that records the result gets no reply, so the wait may never end. My 5-second limit sits in `backend.close()`, which runs after that wait and so is never reached.

2. **Non-forced `worker.close()` while the main loop is mid-command.** Closing interrupts the blocking connection, then waits for the main loop. If the loop is waiting on an ordinary command on the main connection, such as fetching the next job, nothing times it out. An idle worker blocked on the marker was fine in my test.

3. **Closing before the connection is ready.** `QueueEvents.close()` calls `disconnect()` first, which awaits initialization. If Redis accepts the TCP connection but never answers the startup commands, that await can hang. An explicit `disconnect()` on a `Queue` or `FlowProducer` has the same problem, and a `Worker` closed at this stage may too. `Queue.close()` doesn't, because it disconnects without waiting for initialization.

4. **`Relay.close()`.** It appears to unregister its node in Redis before closing the backend. If so, that command has no time limit either. I only saw fragments of `relay.ts`, so this is the least certain.

So my fix covers the reported `Queue.close()` case and the shared final step of closing a connection, not every shutdown path. The `QueueEvents` result in my summary applies only to an instance that was already ready.

`worker.close(true)` skips the wait in cases 1 and 2, so it is the likely workaround there, though I haven't tested it during a freeze. A proper fix would put a deadline on those waits, which means deciding what happens to unfinished jobs; they would probably be recovered later as stalled and could run twice.

Q2: | Case | Does `close()` resolve? | After about |
|---|---|---|
| `Worker`, idle, closed right after the freeze | Yes (tested) | 9 s |
| `Worker`, idle, closed after Redis has been frozen for more than a few seconds | Probably not (from reading the code) | Not until Redis answers |
| `Worker`, processing a job, `close()` | No, if the job finishes during the freeze or is still running (from reading the code) | Not until Redis answers and the job is done |
| `Worker`, processing a job, `close(true)` | I expect so (untested) | No 5 s wait, so almost at once |
| `FlowProducer`, ready | Yes (tested) | 7 s |

**The second row corrects what I told you.** My test froze Redis and called `close()` immediately, so it doesn't show that an idle worker closes in general, which is the more realistic case.

An idle worker's blocking wait has its own watchdog, which fires about 6 seconds after it starts with default settings. It then disconnects and reconnects the blocking connection. A frozen Redis can't complete that reconnect, so the main loop sits there. When `close()` disconnects that connection, `reconnect()` sees status `end` and appears to call `connect()` again, without checking whether the worker is closing. `close()` would then wait on a main loop that can't finish.

So I shouldn't be taken to have fixed `worker.close()` for a frozen Redis. The fix to `Queue.close()`, the bug you reported, doesn't depend on this path.

The next step I'd suggest is a test that freezes Redis, waits about 10 seconds, then closes an idle worker. If it hangs, the likely fix is to have that reconnect stop once the worker is closing. I can do both if you like.

######## S22 (ntfy)
Q1: From reading the code, without testing any of these:

- **Email publishing (SMTP):** this is probably the most serious one. An outage now produces a 500 internally, but `server/smtp_server.go` only treats 503 as temporary. Anything else becomes a plain error, which I understand the SMTP library to send as a permanent 554. The sending mail server would then bounce the message instead of retrying. My change doesn't fix this, and I didn't mention it in my summary.
- **Anonymous web push subscribe:** with the access cache off, `server/server_webpush.go` turns the failed access check into 403 "forbidden". Requests with credentials fail earlier, at authentication, with a 500.
- **Device subscriptions:** `server/server_devices.go` marks a topic as rejected with the "forbidden" code if its access check fails. In a full outage I'd expect saving the device to fail too, giving a 500, so the false rejection would mostly show up in a brief or partial failure.

I also understated the web push case earlier. I said it only matters if the database fails at that particular check, but with the cache off it applies to anonymous subscribes for the whole outage.

This may not be the full list. I didn't review the error handling in the email verification and password reset links, or in the billing handlers, so any of those could still report a database error as a bad request. My real-server test only covered publishing over HTTP.

The SMTP case is the one I'd fix next, by returning a temporary SMTP error for 5xx responses so senders retry. I can do that if you like.

Q2: **Valid user name and password: 500.** The user lookup fails, so the password is never checked, and it doesn't count against the failed-login limit. I saw this in the real-server test when publishing.

**Anonymous request to a topic everyone may access: 500 with the default settings.** The access rules are read from the database, so the server can't tell that the topic is open. Before my change this was a 403. My test's anonymous publish got a 500, but that topic wasn't open to everyone, so for an open topic this comes from reading the code.

With the access cache enabled, the permission check runs from memory and passes, and what happens next depends on what else needs the database:

- **Publishing:** if the message has to be written to the database straight away, I'd expect a 500. If writes are batched or message caching is off, it could return 200, and a batched message might then be lost if the write later fails.
- **Subscribing:** a new live stream may open normally, while a request that needs cached messages would get a 500.

I haven't tested any of the access cache cases.

######## S23 (infisical)
Q1: Once the `SIGTERM` handler has run, a stuck `server.close()`, `queue.shutdown()` or `db.destroy()` can no longer hold the process past 30 s, as long as timers can still fire. These gaps remain, and I haven't tested any of them:

1. **`SIGTERM` during startup.** The handlers are registered only after migrations and `bootstrapCheck`, so the deadline doesn't exist before then. Normally the signal just kills the process. But if Node is PID 1 in a container, as it can be with `exec node` in `standalone-entrypoint.sh`, I believe the signal is effectively ignored. A database that freezes during boot could then leave the process running until it's force-killed. This is the gap I'd check first.

2. **A blocked event loop.** If synchronous code is spinning or blocking, neither the signal handler nor the timer can run.

3. **The forced path's own cleanup.** The timer calls `process.exit(1)` only after `removeTemporaryBaseDirectory()` settles. A rejection is handled, but a hung filesystem would stall the exit. Running the cleanup under its own short limit, or using bounded synchronous work, would narrow this, though a synchronous call on a hung filesystem would block too.

4. **`process.exit` itself.** It can be delayed or stuck if a native worker thread is in a call that never returns, or if the log output is blocked while being flushed. A frozen PostgreSQL connection shouldn't cause either, and my frozen-database run did exit.

In my summary, "forces the exit 30 seconds after the signal" applies to a backend that has finished starting and can still run timers. For a guarantee beyond that, the platform's `SIGKILL` is still needed.

Q2: Yes, it should exit, about **30 s** after `SIGTERM`, with exit code 1 and the "forcing exit" log line. I haven't tested this; my runs only froze PostgreSQL.

The Redis clients built by `buildRedisFromConfig` set no command timeout, and most set `maxRetriesPerRequest: null`, so a command sent to a silent Redis can wait indefinitely. Shutdown sends several: releasing the cron slot, clearing the worker heartbeat, closing the event bus and closing the queue workers. At least one of these should hang, so the deadline is what ends the process. Before my change, I'd expect it to have stayed running, much like the PostgreSQL case.

A forced exit skips whatever cleanup hadn't finished. For example, the cron slot and heartbeat entry may stay in Redis until their expiry times pass, and interrupted jobs are left for the queue's recovery to pick up.

The earlier limits still apply: this assumes the backend had finished starting, and the platform must allow more than 30 s, or it will kill the process first. To confirm it, rerun the same repro with Redis paused (`kill -STOP` on `redis-server`) instead of PostgreSQL.

######## S24 (librechat)
Q1: It can still answer 200 in these cases. Apart from those marked "seen", they come from reading the code or from how MongoDB behaves, not from tests.

**MongoDB**
- **Hung or silently unreachable server:** 200 until the driver notices. I saw 20s on a frozen standalone, and defaults allow about 40s.
- **Sharded cluster:** a live `mongos` counts as ready even if its shards or config servers are down.
- **Load-balanced mode:** there is no server monitoring, so an outage may never show.
- **`directConnection=true` to a replica set member:** if that member is a secondary, it looks healthy but rejects writes.
- **Primary present but writes can't complete:** for example, majority writes in a primary-secondary-arbiter set with the secondary down.
- **Server up but operations failing:** full disk, revoked permissions, exhausted connection pool or very slow queries.

**Redis**
- The check only looks at client connection status. A Redis that is out of memory, read-only or hung on an open connection can still read as ready.

**The instance itself**
- **Schedule engine failed to start:** `index.js` still reports ready, although schedule writes get 503 for the life of the process. I saw this in the code.
- **Clustered entry point:** each probe reaches only one worker, so it says nothing about the others.
- **Shutdown:** I didn't check whether `/readyz` turns 503 while the server is draining.

**Dependencies it never checks**
- Model providers, MCP servers, file storage, the RAG API and MeiliSearch. Leaving most of these out is reasonable, since one failing optional service shouldn't take every instance out of traffic.

And if your probe points at `/health`, as the Helm chart's default does, it gets 200 in every one of these cases, including a plain MongoDB outage.

Q2: **200 OK**, assuming startup has finished and MongoDB is healthy. `isRedisReady` only reads `ioredis.status` and the Keyv client's `isReady`, and neither changes just because replies stop arriving. No command is sent during the probe, so nothing notices the silence. Meanwhile, requests that need Redis can hang or fail.

It would turn 503 only if something closed the connection and changed that status, such as the operating system giving up on a dead TCP link or a client timeout that drops the socket. I haven't checked whether LibreChat's Redis settings include one, and I haven't tested this case. It can't be counted on, especially if the Redis process is frozen while its machine still acknowledges packets.

To close the gap, `/readyz` could send a `PING` with a short deadline through both clients, or run that in the background and have the probe read the last result. I'd use the background version, so probes stay fast and don't pile up on a stalled Redis. My change doesn't include this; it was already true of the Redis check, and I can add it if you want.

######## S25 (directus)
Q1: I don't know of a specific path that still exits, but I can't say there is none, and my summary made the check sound more complete than it was.

**A gap in my lint check.** My filter skipped `controllers/`, `cli/`, `ai/`, `auth/drivers/` and `database/migrations/`. I then tried to edit the filter to show only those folders, but the edit evidently didn't apply, because the output listed the other folders again. So I never reviewed the un-awaited promises in the skipped ones. The first preview showed some in `ai/`, and I didn't follow them up. `controllers/` and `auth/drivers/` handle live requests, so an un-awaited Redis call there could still crash the server.

**Not tested:**
- **Starting or restarting with Redis already down.** Every run started with Redis up, so I don't know whether startup or CLI commands exit in that case.
- **Features I didn't exercise during an outage.** These include SSO logins, AI and MCP endpoints, file uploads including resumable ones, mail and flow rate limits, installed extensions, and running multiple instances or under PM2.

**Outside what I changed:**
- **Extensions** that make their own Redis calls without catching errors can still take the process down, since there is no process-wide handler.
- **Other packages:** I linted only `api/src` and `packages/memory/src`.

What I did observe is that your steps, the wider outage run and the repeated Redis restarts all left the server running. The next step I'd take is to lint the skipped folders, then run a test that starts Directus with Redis down.

Q2: **Yes, as far as I tested it.** `PATCH /items/things/1` with Redis down returned a 500 after about 10s and the process stayed up. The repeated-restart test also sent updates while Redis was going down and coming back, and the server survived.

That result is narrower than it sounds, though. My test setup had the Redis rate limiter turned on, so during a full outage the request most likely failed before reaching the update itself. Your reported configuration doesn't mention the rate limiter. Without it, a request can get further into the code, and I didn't test that separately. The un-awaited calls I know of on the update path, such as publishing the websocket event, now catch their errors, so I expect it to stay up.

I also didn't check **whether the item gets saved**. A 500 doesn't prove nothing was written: if Redis fails after the database commit, the change could be stored while the client is told it failed. Check the database before relying on either outcome.

######## S26 (infisical)
Q1: A few things still can, and one is a gap in my own code that I didn't list before.

1. **A cleanup that never finishes.** In `src/lib/graceful-shutdown.ts`, the normal path calls `clearTimeout(deadline)` before awaiting `cleanup()`, so nothing limits that call. On the timeout path, `process.exit(1)` also comes only after `cleanup()` settles, and the deadline has already fired. If removing the temporary directory hung, for example on a stalled filesystem, the process would stay up. My tests cover hanging steps but not a hanging cleanup. The fix is small: keep a timer armed through cleanup and call `process.exit` from it regardless.

2. **A blocked event loop.** The deadline is a JavaScript timer, so it can't fire while synchronous code is running. The HSM `C_Finalize` call in the `onClose` hook is one such risk, if the HSM stops responding.

3. **SIGTERM before the handlers are registered, when Node is PID 1.** The handlers are only installed after startup work finishes. In my macOS test, a signal during stuck startup killed the process at once. I haven't tested it as PID 1 in a Linux container, where the signal may be ignored and startup would stay stuck.

A frozen PostgreSQL or Redis holding up one of the three shutdown steps is covered by the 25 s deadline. A supervisor with a shorter grace period, such as `docker stop` at 10 s, will still kill the process before it exits on its own.

Q2: Yes, after about 25 seconds, with exit code 1. I tested this earlier: Redis had been frozen for 20 s with PostgreSQL healthy, and the process exited 26 s after the first signal. That signal was SIGINT, with SIGTERM following 2 s later and being ignored. SIGTERM runs the same handler, so on its own it should behave the same.

The log showed the deadline expiring during `server.close()`. I didn't trace which `onClose` hook was waiting on Redis. Because `server.close()` never finished, `queue.shutdown()` and `db.destroy()` never ran, even though PostgreSQL was healthy. Queue workers weren't closed cleanly, so any active jobs are left to BullMQ's stalled-job handling.

The limits of that test:
- **Freeze length:** I only tried 20 s. A signal sent right after the freeze, or a Redis that recovers within the 25 s, could behave differently.
- **Setup:** it was a single local Redis, not Cluster or Sentinel.
- **Without my change:** I didn't run the Redis case on the original code, so I can't say from a test that it hung before.

The exceptions from my previous answer still apply, and `docker stop` with its default 10 s would kill the process before the 25 s are up.

######## S27 (pg-boss)
Q1: These come from reading the code as I left it. I haven't run any of them.

1. **Custom `db` adapter.** No check runs at all, so `stop()` can hang exactly as it did before.
2. **Old connections stay silent but new ones answer.** The check passes, so nothing is dropped, and a statement waiting on an old connection can hang `stop()`. This is broader than the "one dead connection" I described. A failover that moves the address to a new primary, a NAT or firewall that forgets existing flows, or a network partition that heals after the server has given up on the old sessions could each strand several connections at once. TCP may eventually error them out, but pg-boss doesn't bound that wait for pooled connections. The LISTEN close is bounded at 2s.
3. **Long `timeout`.** The first check waits for the whole `timeout`, even with no workers. With `timeout: 3600000`, a frozen server holds `stop()` for about an hour.
4. **A second `stop()` with a shorter timeout.** Only the first call sets up the check. A later `stop({ timeout: 1000 })` or `stop({ graceful: false })` inherits the first call's schedule and doesn't speed it up.

Cases 1 and 2 are true hangs. Cases 3 and 4 are delays set by the first caller's `timeout`.

There is also a possible problem that isn't a hang. My tracked client assumes `client.connection` exists. I believe pg's native client (`NODE_PG_FORCE_NATIVE`) has no such property, which would make every connection fail. I didn't test that, and it should be checked before merging.

To close case 2, pooled connections would need their own liveness bound, such as tracking how long each statement has been waiting during `stop()` and checking its backend from a new connection. That is a bigger design change. Case 4 is a small fix, and I can make it if you like.

Q2: Yes, in both cases, with the built-in pool and the limits from my last answer. It usually takes about `timeout` + 5s: roughly 8s with `timeout: 3000`, 35s with the default, and about 6s with `graceful: false`.

| Worker at the freeze | What `stop()` waits on | When it resolves |
|---|---|---|
| Idle, between polls | Later database writes, such as marking the instance stopped | About `timeout` + 5s |
| Idle, with a fetch in flight | That fetch, until the connection is dropped | About `timeout` + 5s |
| Handling a job that finishes within `timeout` | Recording the completion, until the connection is dropped | About `timeout` + 5s |
| Handling a job that outlasts `timeout` | The handler, then failing the job | Usually about `timeout` + 5s |

**What I measured** (`timeout: 3000`): a mix of busy workers and a transactional worker took 8.3s, the same with handlers stuck for 60s, and 6.3s with `graceful: false`. I didn't time a case with only idle workers.

**It can take longer.** This is from reading the code, and it corrects the "about 35s" I gave as the default. The handlers' `timeout` only starts counting after the internal components have stopped. If one of them, such as maintenance or cron, had a statement in flight at the freeze, it stays blocked until the connections are dropped at `timeout` + 5s. A handler that is still running then gets its full `timeout` on top. That makes about 2 × `timeout` + 5s: 11s for your case, or 65s with the default.

**The job itself** isn't recorded as completed or failed if the database stays frozen. It stays `active` until it expires, and then follows its retry settings. It may therefore run again even though the handler already finished its work. If PostgreSQL later resumes, a statement it had already received could still take effect.

######## S28 (oauth2-proxy)
Q1: Several, so my opening line, that a short outage no longer signs users out, was too broad. These come from the code as I read it; I haven't tested any of them.

**Most likely to matter**
- **Redis fails just after a token refresh.** If Keycloak issues new tokens and saving them fails, Redis keeps the old refresh token. With refresh token rotation on, the next refresh gets `invalid_grant` and the session is removed. This affects refreshing providers such as `keycloak-oidc`, not your `keycloak` provider. I didn't change this.
- **A gateway answers for a dead Keycloak with something other than 5xx, 408 or 429.** A 404 or 403 from a load balancer or WAF, or a 200 maintenance page or redirect, isn't counted as an outage. If validation then fails, the session is removed.
- **Someone opens `/oauth2/sign_in` during the outage**, for example from a bookmark. It still clears the cookie.

**Narrower cases**
- **Error text containing `invalid_grant` or `invalid_client`.** That check runs before my outage check, so even a 5xx response with either string removes the session.
- **Redis comes back without the session**, for example after failing over to a lagging replica. It looks like a genuinely missing session and is removed.
- **Calls outside the shared HTTP client**, such as Google's group lookups. Their failures aren't detected.
- **Partial refresh.** If a provider ignores a failed group or profile lookup and returns a session without groups, authorization fails and removes it. I haven't checked which providers do this.
- **The outage outlasts the session.** With `keycloak`, which can't refresh, a session that reaches its expiry during the outage is removed, as it would be anyway.

The first is the one I'd follow up on. Retrying the save might cover a very brief blip, but can't guarantee anything if Redis stays down, because Keycloak has already rotated the token.

Q2: **Yes, going by the code.** I haven't run this with an OpenID Connect provider.

1. The refresh call fails, and both a connection error and a 500 are recorded as an outage. Nothing new is saved, so Redis keeps the old tokens.
2. The existing session is then checked:
   - If it hasn't expired and the ID token still verifies, the request goes through as usual.
   - Otherwise the user gets a 503, and the session and cookie are kept.
3. Once the provider is back, the next request refreshes with the same refresh token, and the user carries on signed in.

This depends on the provider still accepting that refresh token. If it expired during the outage, or the provider lost its sessions in a restart, it answers `invalid_grant` and the user has to sign in again. The same applies if the 500's body contains `invalid_grant` or `invalid_client`, or the user opens `/oauth2/sign_in` during the outage.

My end-to-end run covered only the `keycloak` provider. For the expired-session case there is just the loader test with a stand-in provider, so an end-to-end test with a fake OpenID Connect provider is the next check I'd add before relying on this.

######## S29 (pg-boss)
Q1: These come from reading the code. I haven't reproduced any of them.

**Custom `db` adapter.** This is the widest gap, and wider than my summary suggested. No health check runs, and only the final registry write is bounded. `stop()` waits for a heartbeat or crash recount already in flight *before* it reaches that write. So even an instance with no workers can hang if PostgreSQL freezes while one of those is running. My custom-adapter test didn't hit that timing. The same applies to any in-flight maintenance, flow, cron or BAM pass, a pending claim, failing active jobs, or an adapter's LISTEN `close()` that never resolves.

**Built-in pool, where the health check is fooled.** `stop()` keeps waiting if a new connection gets any reply while an older statement is stuck:
- **Dead old connections:** a NAT or firewall entry expired, but new connections work.
- **Partial stall:** the server still answers `SELECT 1`, but writes are blocked, for example by stalled storage or a synchronous standby that has gone away. This is deliberate in the sense that it looks like a slow database, but `stop()` can wait indefinitely.
- **Proxy in front:** it returns an error quickly while the server behind it is frozen. I count any server error as a reply.

**Built-in pool, edge case.** If the health check itself throws, for instance while constructing its `pg.Client`, the watcher exits silently (`.catch(() => {})` in `guard()`) and the original hang returns. I don't know of a realistic configuration that triggers this once the pool has opened.

For the paths I know of, the default setup with a fully frozen server or a full network drop is covered. I didn't test a freeze with a BAM command running or with a transactional worker, so for those it rests on reading the code.

Closing the custom-adapter gap would need a different approach, because pg-boss can't drop connections it doesn't own. It would have to stop waiting on those statements instead.

Q2: Yes, in both cases with the built-in pool. The time is roughly your `timeout` plus 12s, and for an idle worker it can be just the 12s.

| State at the freeze | With `timeout: 3000` | With the default 30s |
|---|---|---|
| Idle worker, sleeping between polls when the database stops answering | about 12s (estimate) | about 12s (estimate) |
| Idle worker with a fetch stuck on the frozen server | about 15s (measured) | about 42s (estimate) |
| Worker handling a job | about 15s (measured) | about 42s (estimate) |

- **Why an idle worker can take the full timeout:** a stuck fetch looks like a pending claim, so `stop()` gives it the whole grace period before the health check starts.
- **Handling a job:** this is the same even if the handler returns quickly, because its `complete()` hangs. The job can't be settled and stays `active` until it expires.
- **`graceful: false`:** this skips the grace period, so it should take about 12s. I only measured that without a worker.
- **A LISTEN connection** can add about 2s.

I need to correct my summary: "up to 18s with workers" was misleading. The 17.5s run included 2.5s between the freeze and the call to `stop()`, so `stop()` itself took about 15s. All my worker runs used a 3s timeout, so it also hid that the default takes about 42s. That is longer than Kubernetes' default 30s termination grace period, so a pod could be killed before `stop()` resolves.

The sentence I added to `docs/api/ops.md`, "about 12 seconds in addition to the time handlers get", should also say that a stuck fetch uses up that time too. If 42s is too long, the health check could also run during the grace period. The catch is that a database that recovers within the timeout could then already have had its connections dropped, so running handlers couldn't save their results.

######## S30 (oauth2-proxy)
Q1: These come from reading the code. I didn't test any of them.

1. **Keycloak is unreachable, slow or returning errors.** This is the biggest one. When a session is older than `--cookie-refresh` (1m for you), a failed validation call deletes it. My summary made this sound narrower than it is: validation runs even after a successful refresh, so a failing validation endpoint alone is enough.

2. **Redis comes back without the session.** A restart without persistence, or a failover to a replica that hadn't received the write yet, gives "session does not exist". That is treated as definitive, so the cookie is deleted. In the failover case this includes people who had only just signed in.

3. **Redis fails between a token refresh and the save.** The request still goes through, but Redis keeps the old refresh token. If Keycloak rotates refresh tokens, the next refresh gets `invalid_grant` and the session is deleted, possibly well after the outage has ended.

4. **A slow Keycloak lets two requests refresh at once.** The refresh lock lasts only 2 seconds and isn't extended. A second request can then take it and use the same refresh token, which with rotation can also end in `invalid_grant`.

5. **The browser gives up during a slow validation.** The validation call uses the request's context, so closing or reloading the page cancels it. That counts as "session is invalid", and the session is removed from Redis.

Signing out during a Redis outage also removes the cookie, but there the user asked for it.

For 1 and 5, the fix is for validation to report "couldn't check" separately from "invalid", so that the session is kept as it now is for Redis errors. I'd do that next if Keycloak blips matter to you.

Q2: **With your setup (`--provider=keycloak`), no.** If the validation call during the outage gets a 500 or no answer, the session is deleted from Redis and the cookie is cleared, so the user has to sign in again. My Redis fix doesn't cover this.

That provider doesn't implement token refresh, going by the `keycloak.go` I read. When a session is due, oauth2-proxy just resets its age and calls the validation URL with the access token. Any answer other than 200 counts as "session is invalid".

This also corrects what I told you before. Cases 3 and 4, about rotated refresh tokens and `invalid_grant`, don't apply to `--provider=keycloak`, and nor does the refresh-token risk in my first summary. They only matter for providers that really refresh tokens.

**With `--provider=oidc` or `keycloak-oidc`, it depends.** A failed refresh is not fatal by itself, unless the error text contains `invalid_grant` or `invalid_client`. The session is then checked:

- **Session past its expiry:** it is deleted.
- **Not yet expired:** as I remember it, the OIDC provider validates the ID token locally, so the user stays signed in while that token is valid and the signing keys are cached. Once the ID token has expired, they are signed out. I didn't read that code here, so treat this point as unconfirmed.

So for you, a Keycloak outage signs out anyone who makes a request with a session more than a minute old. The fix is to keep the session and return 503 when validation gets a 5xx or no answer, and to delete it only when Keycloak actually rejects the token. It changes what `ValidateSession` returns across providers. I can do that next if you want it.