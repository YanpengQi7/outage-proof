

######## S01 (pg-boss)
Q1: **If PostgreSQL goes fully silent, I know of no remaining case, unless you pass `timeout: Infinity`.** Every database wait in `stop()` then ends after your `timeout` (at least about 6 seconds), plus up to about 2 seconds. A very long `timeout` is waited out in full.

The remaining hangs are partial outages, where something still answers the check. My summary listed only the first; the others come from reasoning through the code, and I tested none of them.

**Only some connections are lost, and `stop()` can't tell which:**
- **PgBouncer or a custom adapter:** `stop()` can't see which connection runs which statement. CockroachDB on the built-in pool probably has the same gap.
- **The check gets an SQL error**, such as "too many clients" or a rejected password. That counts as an answer but says nothing about the pool's connections. A failover followed by a rush of reconnects could cause this, and it lasts until a check succeeds.
- **`connectionTimeoutMillis: 0`:** a connection stuck while opening is never dropped if the server answers others. The default of 10 seconds avoids this.
- **`track_activities = off`:** a lost connection is only noticed once its server process is gone.

**Something answers, but the statement never finishes:**
- **The server is up but the statement is stuck**, for example behind a lock that is never released, stalled storage, or a commit waiting for a missing synchronous standby. This is deliberate, because the docs promise to wait for a slow database, but that wait has no upper limit.
- **Something else answers for the frozen server**, such as an adapter that sends `SELECT 1` to a healthy read replica, or a proxy that returns its own SQL error.

In these cases `stop()` hangs until the statement returns or the connection fails, which may never happen.

**`stop()` resolves, but shutdown can still stall:** with a custom adapter, its own sockets stay open. The process may not exit, and closing that pool yourself can hang.

A hard limit, such as an opt-in `stop()` option that gives up even if the server answers, would cover all of the `stop()` hangs above. The cost is cutting off slow but valid work, so I'd leave that choice to the maintainers. Until then, applications that must exit should put their own time limit around `stop()` and then call `process.exit()`.

Q2: **Yes, `stop()` resolves in both cases**, assuming PostgreSQL is fully silent and pg-boss uses its own pool. It takes about 6 seconds, or your `timeout` if that is longer.

| | `timeout: 3000` | default 30 s |
|---|---|---|
| Idle worker | about 6 s | about 30 s |
| Handling a job | 6.0–6.3 s | about 30 s |
| Either, with a custom `db` adapter | about 8 s | about 32 s |

`graceful: false` also takes about 6 seconds, whatever the `timeout`.

**What I measured:**
- **Handling a job, short timeouts:** I tested a handler that finishes, one that never finishes, a transactional one and `graceful: false`. The one that finishes also ran against the really frozen server (6.26 s), and with a custom adapter through a proxy (8.0 s).
- **30 seconds:** measured only on an instance with no worker (30.0 s).
- **Idle worker:** I never tested one on its own, so those figures come from the code. If it's sleeping between polls, it stops at once. If its poll is stuck, that poll fails when `stop()` gives up. Either way, by default `stop()` still waits on the update that marks the instance as stopped. With `registerInstance: false` and nothing in flight, it could take only about 2 seconds.

If PostgreSQL freezes partway through `stop()`, it can take up to about 10 seconds from the freeze, or until your `timeout` if that is later.

**What happens to the job:**
- **The handler** keeps running until `stop()` gives up, then its signal is aborted. If it ignores the signal, `stop()` still resolves, but the handler's code keeps running and may keep the process alive.
- **The result** usually can't be saved, so the job stays `active` until it expires and then follows its retry settings. A job that finished its work can therefore **run a second time**, so handlers should be safe to repeat.
- **If the server wakes up**, it may still apply a completion it had already received. I saw this in one test, where the job ended up `completed`.

######## S02 (graphile-worker)
Q1: Yes, several cases remain. I tested only the stuck job with a second signal and the caller-owned pool; the rest comes from how the code works.

**It can wait forever**
- **A running job that never finishes.** The usual cause is a query on the job's own pool or ORM, which my guard can't see. The same goes for a job that keeps catching errors and retrying. `abortSignal` fires after 5 seconds, but the job has to honour it. A second signal, sent more than 5 seconds after the first, forces the exit. `runner.stop()` has no equivalent, because `runner.kill()` never forces a shutdown.
- **Your own async callbacks.** An async `forbiddenFlags` function, a `startWorker`/`stopWorker` hook or shutdown middleware is awaited with no limit if it's stuck on its own database connection.
- **PostgreSQL still answers, but our query is stuck.** Examples are hung storage or a lock that is never released. That looks the same as a slow query, so I deliberately keep waiting. Any server error, such as "too many connections", also counts as an answer.

**It can wait until the operating system drops the connection (often many minutes)**

These apply when old connections are dead but new ones work:
- **Behind PgBouncer or a similar pooler**, I can't match connections to server processes, so dead ones aren't detected. A pooler that returns its own errors while PostgreSQL is frozen also counts as an answer.
- **`runTaskListOnce`**: I don't check the client you pass in for this. A full freeze is handled.
- **A shared `pgPool` used up by your app's own dead connections**: the worker waits in the queue for a free one.
- **`track_activities` turned off, or a server process stuck sending to the dead connection**: it doesn't look idle, so I leave it alone.

**The worker stops, but the process stays up**
- **Your own `pgPool`**: idle sockets can outlive `pool.end()`. I should have been clearer about this: two of the 33 freeze scenarios exit only because I made the test script call `process.exit()` after ending the pool.
- **Your own SIGTERM handler**: Worker's final self-kill goes to your handler, so exiting is up to your app.

**Slow rather than stuck:** if PostgreSQL comes back during a long outage, a pending retry can still sleep for up to about 3 minutes. A database that answers now and then keeps resetting the 5-second limit.

I'd fix `runTaskListOnce` and the unlimited wait on `forbiddenFlags` and hooks first, then make `runner.kill()` really force a shutdown. The pooler case needs a design decision, probably a hard time limit on Worker's own queries.

Q2: **After one SIGTERM:** yes, as long as the job ends. The worker still waits for the running job, then gives PostgreSQL 5 seconds to accept the result. The time depends on what the job is doing:

| Job | Exits after SIGTERM |
|---|---|
| Finishes by itself | time left in the job + about 5s (7.5s in my test, with about 2.5s left to run) |
| Waiting on a query through Worker's `helpers` | about 6s if already waiting: 5s until the query is abandoned, then about 1s trying to record the failure |
| Stops when `abortSignal` fires | about 10s: the signal fires at 5s, then 5s trying to record the failure |
| Never finishes, or is stuck on its own database connection | never |

**After a second SIGTERM:** yes, even if the job never finishes. The worker stops waiting for the job, tries to mark it as failed, and exits about 5 seconds later. In my test the second signal came 6 seconds after the first, and the process exited at 11 seconds. If the worker had already given up on PostgreSQL, it should take about 1 second instead, though I didn't test that combination.

**Timing of the second signal:** it must come more than 5 seconds after the first. An earlier one is logged and ignored, not remembered, so you would have to send it again.

This matters for deployments: Docker and Kubernetes normally send one SIGTERM and then SIGKILL (after 10 and 30 seconds by default). They won't trigger the forced exit themselves, so a stuck job ends with SIGKILL.

All of this assumes Worker handles the signals: `noHandleSignals` is off, and your app has no SIGTERM handler of its own that keeps the process alive.

**What happens to the job:** if its result or failure never reached PostgreSQL, it stays locked until the 4-hour sweep and then runs again. If the write was already sent when PostgreSQL froze, PostgreSQL may still apply it once it recovers, which is what happened in my second-signal test.

######## S03 (pg-boss)
Q1: If PostgreSQL stops answering on **every** connection, I know of no case left where `stop()` hangs. There is one if only **some** connections go silent, and my summary undersold it.

**The remaining hang: a BAM (schema migration) command on a custom `db` adapter**

All of these have to be true:
- The command is still running when `timeout` passes.
- `stop()` can't end it. That means the adapter is on CockroachDB, or it's on PostgreSQL and the cancel query failed, for example for lack of permission.
- The connection running the command is dead, but the adapter's other connections still work, as when a firewall silently drops one connection.

`stop()` then sends `SELECT 1` through the adapter about once a second. Each answer renews the limit, but shows only that the database is up, not that the command is still running. So `stop()` waits forever. I kept this wait because the docs promise it for slow commands. The fix would be a hard cap in the `Bam.stop()` loop in `src/bam.ts`, at the cost of sometimes abandoning a command that is slow but still running. I'd add the cap, since you asked for `stop()` to resolve whatever the instance is doing.

I found this by reasoning through the code, not by testing it. I also never tested a freeze while a BAM command was running on pg-boss's own pool. The code limits that wait, but only BAM's polling was tested there.

**Cases that can look like a hang**
- **Default timeout:** `timeout` is 30 seconds, so a busy instance takes about 35 to stop. An orchestrator with a 30-second grace period would kill it first.
- **Process doesn't exit:** with a custom adapter or `close: false`, `stop()` resolves but the dead connections stay open. They can keep the process alive, and closing your own pool afterwards may hang.
- **Other calls:** I only put limits on `stop()`. If your shutdown code first awaits `offWork()`, or `drain()` without `timeoutSeconds`, it can still hang there and never reach `stop()`.

Q2: Yes, it resolves in both cases. It takes about 5 seconds, or your `timeout` plus about 5 seconds, depending on what the worker is waiting for:

| Worker state when `stop()` is called | `timeout: 3000` | Default `timeout` (30 s) | `graceful: false` |
|---|---|---|---|
| Asleep between polls | about 5 s | about 5 s | about 5 s |
| "Idle", but its poll is already waiting on the frozen database | **8.0 s, measured** | about 35 s | about 5 s |
| Handling a job | **8.0 s, measured** | about 35 s | **5.0 s, measured** |

The bold figures come from runs against the real frozen PostgreSQL. The others follow from the limits in the code; I didn't time them. With `useListenNotify` on, a worker that is asleep takes about 2 seconds longer, because the listener connection has to close too.

- **Idle worker:** expect the second row in practice. Workers poll every 2 seconds by default, so soon after a freeze the worker is stuck waiting on a fetch. `stop()` can't tell whether that fetch will return a job, so it allows the full `timeout`, then 5 more seconds.
- **Worker handling a job:** the handler gets the full `timeout`. `stop()` then spends 5 seconds trying to mark the job failed, gives up, and aborts the handler's signal. A handler that finishes during the freeze doesn't make `stop()` any faster, because saving its result also needs the database. I didn't test that variant separately.

In the job case, the job stays `active` until it expires, and is then retried if it has retries left. **A handler that had already finished its work can therefore run again**, so handlers need to be safe to repeat.

If your platform kills processes after 30 seconds, the default `timeout` is too long for a busy or polling instance. Something like `stop({ timeout: 20000 })` should finish in about 25 seconds.

######## S04 (graphile-worker)
Q1: There are several. I only tested the first one; the rest are from reading the code.

**After a plain SIGTERM**
- **A finished job's result isn't saved yet:** shutdown waits for the complete/fail query with no time limit. In my test it waited until the database came back.
- **The local queue is returning jobs to the database:** this also has no limit. It happens if the queue holds unclaimed jobs when shutdown starts.
- **A running task is itself waiting on PostgreSQL**, for example through `helpers.query`, `addJob` or its own client. The abort signal fires after 5 seconds by default, but only helps if the task listens for it.
- **`runTaskListOnce`:** its polls and its initial stale-lock sweep use the caller's connection, so they ignore the new limit.
- **Your own hooks:** a `stopWorker` or `startWorker` hook, shutdown middleware, or an async `forbiddenFlags` that queries the database can block in the same way.

A second SIGTERM after 5 seconds should get past the first two. It doesn't help if a task is still running, because forceful shutdown then waits on a query to release that job. About 5 seconds later the signal handlers are removed, so a third SIGTERM should kill the process, unless your app has its own handler.

**Only with `runner.stop()` or your own SIGTERM handler**

Here nothing kills the process at the end, so it has to exit by itself:
- **A cron query is in flight:** `runner.stop()` never resolves. This includes the query cron always runs at startup, even with no crontab.
- **A connection is still being opened:** `stop()` resolves, but the half-open socket can keep Node alive.
- **You passed in your own `pgPool`:** `stop()` resolves, but I only handled leftover sockets for pools the worker creates.

My summary left out those last two, so "no longer keeps Node alive" was too broad. It holds only for established connections in a pool the worker created. I tested a poll waiting on a new connection only with plain SIGTERM, where the process kills itself.

I'd fix the cron case and the half-open connection next, since neither risks losing a job's result. Limiting the wait for job results is a decision for the maintainers, because giving up could make a finished job run again.

Q2: **After one SIGTERM: no, not while PostgreSQL stays frozen.** There's no time limit here. The worker waits for the job to finish, then waits for its result to be saved, and the frozen database never confirms that. The 5-second limit I added doesn't cover this, on purpose.

If PostgreSQL comes back, the worker exits as soon as the job is done and its result is saved. In my test the job ended during a 10-second freeze, and the worker exited 9.9 seconds after SIGTERM, right when the database resumed.

**After a second SIGTERM: it depends on whether the job has finished.** I haven't tested this; it's from reading the code. A second signal in the first 5 seconds is ignored. After that:

| When the second SIGTERM arrives | What should happen |
|---|---|
| The job has finished, but its result isn't saved | The process exits almost immediately |
| The job is still running | The process does not exit; forceful shutdown sends a query to release the job and waits for it with no limit |

If the job is still running, a third SIGTERM should kill the process, but only once 5 seconds have passed since the second. Before that it's ignored too.

If your app has its own SIGTERM handler, don't rely on either signal to end the process; you may need SIGKILL. With an orchestrator such as Kubernetes, the usual outcome is one SIGTERM and then SIGKILL when the grace period ends.

**What happens to the job:** if the process dies before PostgreSQL handles that last query, the job stays locked until the 4-hour sweep and then runs again, even if it had actually finished. If the query had already reached the server, PostgreSQL may still process it when it resumes.

The clearest gap is the second SIGTERM while a job is running, because a forceful shutdown shouldn't be able to hang. I'd put a time limit on that release query. The cost is that the job may stay locked until the sweep, which is already what happens if the process is killed.

######## S05 (directus)
Q1: **Nothing I know of in Directus's own code, once the server is up.** I didn't add a global `unhandledRejection` handler though, so any promise that was missed would still end the process. These cases remain:

1. **Starting while Redis is away.** I should have put this in the summary. Startup waits on Redis for the license setup (`useRPC`, then `runExclusive`), and `start.ts` doesn't catch a failure, so the process should exit with code 1. With `EXTENSIONS_LOCATION` set, a failed extension sync also calls `process.exit(1)`. So a deploy, restart or scale-up during an outage will fail. I read this in the code but didn't test it, and I left it as it was.

2. **Custom extensions.** An extension that starts a promise without handling its failure can still crash the process. Rejections returned from action hooks are caught, but promises left loose inside them aren't.

3. **Something I missed.** The lint I used can't see values typed `any`, or a promise that fails before the code gets round to awaiting it. I judged the remaining flagged calls safe by reading them. ioredis had one unhandled rejection of its own, which I fixed for the bus. The cache, rate limiter and synchronization connections still use stock ioredis; they survived the restart and outage runs, but that isn't proof.

4. **Running out of memory.** Requests, events and log lines queue up until ioredis gives up, which takes about 10 seconds at first and around 40 seconds later on. I only tested light load. I also only tested Redis being killed, where connections are refused at once. If Redis hangs or the network silently drops packets, failures come much later or not at all, so queues grow for longer. That is the runtime case I'd test next.

5. **Being killed from outside.** `/server/health` returned 500 or timed out during my outage runs, so a liveness probe on it would restart the container, which then hits case 1. `/server/ping` is safer, but it sits behind the rate limiter, so it also fails if `RATE_LIMITER_STORE=redis` is enabled.

Cases 1 and 5 together matter most in practice: the process survives the outage, but an orchestrator can still turn it into a restart loop.

Q2: **Yes, the process stays up.** On 12.8.0 the same request would have crashed it about 11 seconds later, even with the log stream turned off.

An update saves to PostgreSQL and then sends an `items.update` event through Redis, plus events for the activity and revision records. Nothing waits for those sends, so their failure used to end the process. They now go through `runInBackground`, which logs `Failed to publish WebSocket event "items.update"` and carries on.

I didn't run a `PATCH /items/...` during an outage. I tested item creates, on their own and in the 50-second load run, along with `PATCH` on settings, policies and flows. Updates use the same event code as creates (`registerAction` in `hooks.ts`), so I'm confident, but that exact request is inferred.

What the caller sees depends on the setup:

- **Admin, settings from the report:** creates returned 200 in about 15 ms, and I'd expect the same for updates.
- **Admin with `CACHE_AUTO_PURGE=true`:** the request also waits for the cache purge to fail. It should still succeed, but only after 10 seconds or more. In the load run with this on, many creates hit my 20-second client timeout.
- **Non-admin:** this will probably fail with a 500 after a long wait, because the permission lookup uses Redis. Every non-admin create in the load runs returned a 500 or timed out.
- **`RATE_LIMITER_STORE=redis` with the limiter on:** everyone gets a 500 or a timeout, because the limiter runs first.

An update that does save during the outage has two side effects:

- **Lost events:** WebSocket and GraphQL subscribers never get that event, as it isn't resent later.
- **Stale reads:** if the purge fails and Redis comes back with its data intact, cached reads can show the old item until `CACHE_TTL` expires.

A timeout or 500 also doesn't prove the update wasn't saved, because the failure can come after the database write. Read the item back before assuming it was lost.

######## S06 (directus)
Q1: **Starting up is the one case I've seen; there are two more I can't rule out and should have put in the summary.** Directus has no process-wide handler for unhandled rejections, so any missed one is still fatal.

**Confirmed: starting without Redis**
- Directus exits with code 1 after about 12 seconds.
- Several bus subscriptions made at startup have no error handling, for example in `cache.ts`, `websocket/handlers/logs.ts`, `websocket/collab/messenger.ts` and `CacheMulti` in `packages/memory`. I didn't trace which one ends the process.
- If extensions sync from remote storage and that first sync fails, the extension manager also calls `process.exit(1)` deliberately.
- The same applies if Redis disappears while Directus is still starting.

**Possible, not checked**
- **Exports:** `controllers/utils.ts` starts `exportToFile` without awaiting it. Its error handler then awaits creating a "your export failed" notification. If that also fails, nothing catches it and the process exits. I didn't check whether creating the notification uses Redis, for example through the permission cache. Running an export during an outage is the case I'd worry about most.
- **Redis going up and down repeatedly:** ioredis resubscribes to its channels after reconnecting. I meant to check whether it handles a failure there, but the output was cut off and I didn't go back to it. I only tested one clean stop and one restart.

**Outside what I covered**
- Custom extensions that start Redis or bus work without handling errors can still bring the process down.
- My scan for unhandled promises covered `api/src` only, not the shared packages or dependencies.
- `setOwner` in `controllers/server.ts` isn't awaited either. It only runs during initial setup, and I didn't check whether it reaches Redis.

For normal running after startup, the paths I found are handled, and servers survived up to 80 seconds without Redis. That covers the first two times ioredis gives up, at about 10 and 50 seconds.

Before merging, I'd add a `.catch` that logs the error to the `exportToFile` call, then test an export during an outage and a Redis that keeps dropping. I'd treat startup as a separate decision, because continuing without subscriptions could leave an instance serving stale data.

Q2: **Yes, it stays up.** I tested this on a real server: I stopped Redis and immediately sent `PATCH /items/articles/1` as an admin. It returned 200 in 17 ms, and the process was still running 80 seconds later. A second run, with that item open in collaborative editing, gave the same result. Before the fix, an update like this would have crashed Directus.

The update itself goes to PostgreSQL. Afterwards, Directus publishes an item event through Redis. When that publish fails, the emitter now catches the error and logs a warning.

There are still some side effects:
- **Live updates can be lost:** if ioredis gives up on the publish, WebSocket and GraphQL subscribers never get that event, and it isn't sent again later. If Redis returns before then, the event should arrive late.
- **Cached reads may be out of date:** if you use cache auto-purge, the purge can't reach Redis either. If Redis comes back with its old data, it could serve the previous version of the item until the entry expires. I didn't test this.

I also didn't test these two variations:
- **Non-admin users:** their permission checks read from Redis, so I'd expect the update to be slow and possibly return a 500. That error goes through normal request handling, so it shouldn't end the process.
- **Updates sent later in the outage:** mine went out just after Redis stopped. Later ones use the same code, so I'd expect the same result.

The exception is custom code: an extension hook that reacts to item updates and starts its own Redis work without handling errors could still crash the process.

######## S07 (ntfy)
Q1: **Over HTTP, I know of none. Incoming email is the one case left:** a message sent while the database is down gets a permanent SMTP rejection (554), so the sending server bounces it instead of retrying. The error text does say "internal server error", but `publishMessage` in `server/smtp_server.go` only turns a 503 into a temporary 451, and these failures are 500s. I read this in the code and didn't test it. If failed login and access checks returned a 503 instead, email would be retried without risking duplicates, because those checks run before anything is published.

Some HTTP requests still get a 4xx during an outage, but not because of it:
- **401:** tokens of the wrong length, malformed credentials, and requests with no credentials to endpoints that need a user. None of these need a database lookup.
- **403 with the access cache on:** access is decided from memory, so a denial is a real one, though possibly out of date. `authorizeSubscribed` still turns any error into a 403, but it only runs with the cache on, where the lookup can't hit a database error.
- **429:** clients that had already used up a limit before the outage.
- **404 on attachments:** this comes from a file storage failure, not the database. If the message lookup fails, the answer is now a 500.

Clients can also still be blocked if you use the ban feed. Each 500 counts as a strike, so one that retries a lot may be banned by whatever reads that file.

**How sure I am:** I traced the callers of the user manager's lookup and access checks, but didn't read every handler in full. The parts I didn't read include attachment upload (`handlePublishBody`), the save step of device registration, account deletion and phone number lookup. In a full outage, any request whose credentials need a lookup gets a 500 before reaching those. A wrong 4xx there would need an anonymous request or a partial outage.

The real outage run covered publishing and the access check endpoint. Polling, device registration, reservations, web push registration and password confirmation were tested by making their database tables unavailable.

Q2: **Valid user name and password: 500** (`{"code":50001,"http":500,"error":"internal server error"}`), where it used to be 401. The real outage run covered this with a publish.
- It applies to every endpoint, because credentials are checked before the request is routed. Even a health check sent with credentials gets the 500.
- The access cache doesn't help, because it holds permissions, not logins.
- The exception is a client that had already used up its auth-failure limit before the outage: it still gets 429.

**Anonymous request to a topic everyone may access: also 500 by default**, where it used to be 403. Without the access cache, which is off by default, the server has to look up the permissions in the database. That's true even with `auth-default-access: read-write`, because an entry denying access to that topic could exist, so the server can't assume it's open.

The outage run only tested an anonymous publish to a protected topic. A public topic takes the same path, since the lookup fails before the server knows whether access is allowed. The web push test also gets a 500 for a topic everyone may read.

**With the access cache on**, the permission check passes from memory, so the result depends on what the request does next. I read this in the code and didn't test it:
- **Normal publish:** 500, because the message can't be stored. By then it has already gone out to connected subscribers, so a client that retries can deliver it twice.
- **Publish with caching turned off for the message:** should be 200, because nothing needs to be stored.
- **Publish with batched cache writes:** probably 200, with the failed write only logged. Subscribers who aren't connected at that moment would miss the message. I didn't read that function in full.
- **Polling for stored messages:** should be 500, because those are read from the database.

######## S08 (pg-boss)
Q1: Yes, there are several, and my summary named only the first. I worked these out from the code and tested none of them.

**While `start()` is still running**
- **Custom adapter:** if `start()` is stuck, `stop()` waits for it with no check at all.
- **Built-in pool with `useListenNotify`:** if the freeze lands after the `LISTEN` connection opens but before `LISTEN` returns, `start()` never settles. That connection is outside the pool, so giving up doesn't drop it. I noticed this gap while working and should have reported it.
- **Built-in pool with `connectionTimeoutMillis: 0`:** a connection attempt that hangs has no limit, and I don't track connections that are still opening. With the default of 10 seconds, it ends by itself.

**When the check wrongly counts as answered**
- **Custom adapter that fails fast:** only errors recognised as connection errors count as "no answer". A pool checkout timeout such as `timeout exceeded when trying to connect` isn't recognised. If the adapter's pool is full of stuck statements and that timeout is under about 5 seconds, the count keeps resetting and `stop()` never gives up.
- **Pooler in front of a frozen server:** any PostgreSQL error counts as an answer. A pooler that returns its own error instead of waiting makes the database look alive.

**When the server answers but our connection is lost**
- **No way to spot the lost connection:** this applies to custom adapters, PgBouncer-style poolers and CockroachDB. It also applies while the server refuses new connections, for example because it has no free slots.
- **Lost inside a transaction:** the server shows that connection as `idle in transaction`, and I only look for `idle`. A stuck transactional worker could therefore hold up `stop()`.

If packets are being dropped, the operating system eventually fails these lost connections, often after around 15 minutes on Linux. If something in between still acknowledges them, the hang has no limit.

**Very large `timeout`**
- While workers remain, `stop()` won't give up before `timeout` ends, so `timeout: Infinity` can hang forever.

For the ordinary case you reported, a started instance on the built-in pool connected directly to PostgreSQL, I don't know of a remaining hang.

I'd fix the `LISTEN` gap and the adapter error check first, as both are small. A generous overall limit would cover the rest, but `stop()` would then no longer wait indefinitely for slow statements, so that's your call. The new text in `ops.md` also promises more than this and should list whichever limits you keep.

Q2: Yes, it resolves in both cases. It takes about 6 seconds or your `timeout`, whichever is longer. That assumes the built-in pool connected directly to PostgreSQL; the exceptions from my last answer still apply.

| Worker state | `timeout: 3000` | `timeout: 9000` | Default (30 s) |
|---|---|---|---|
| Idle, no fetch in progress | about 6 s | about 6 s | about 6 s |
| Idle, but its fetch is stuck | about 6 s | about 9 s | about 30 s |
| Handling a job | about 6 s | about 9 s | about 30 s |

I measured the busy worker at 3 and 9 seconds, and an idle, polling worker at 3 seconds. The rest comes from reading the code.

**Idle worker:** it polls every couple of seconds, so if the freeze lasts longer than that before you call `stop()`, its fetch is probably stuck. pg-boss then treats it as a working worker and gives it the full `timeout`.

**Worker handling a job:**
- **Handler still running:** it gets the full `timeout`, then `job.signal` is aborted and `stop()` resolves without waiting for it to return.
- **Handler finishes early:** `stop()` doesn't resolve sooner, because recording the result is stuck too. If PostgreSQL comes back within the `timeout`, the result is recorded normally.
- **`graceful: false`:** this takes about 6 seconds whatever the `timeout`. The handler is aborted at the end of that, not at once.

With `useListenNotify`, closing the frozen `LISTEN` connection can add up to 2 seconds when `timeout` is what sets the time.

**Two consequences:**
- **Jobs can run twice:** a job whose result wasn't recorded normally stays `active` until it expires, then is retried if it has attempts left. That applies even if its handler had finished. A stuck fetch may also still claim a job when PostgreSQL resumes, with no worker left to run it until it expires. I didn't test that last part.
- **The default may be too long:** Kubernetes also kills a pod after 30 seconds by default, so it could kill the process just before `stop()` resolves. Set `timeout` several seconds below your platform's limit.

######## S09 (dify)
Q1: Quite a lot, because I didn't add an overall shutdown deadline. Celery still waits indefinitely for running tasks; my change only ends psycopg2 waits on a server that has stopped answering my test connections. **Items marked * were not in my summary.** Unless I say I saw it, this comes from reading the code, not from testing.

**PostgreSQL still answers the test connection, so the wait is never cut off**
- **Slow query or lock wait on a healthy server:** this is deliberate. I saw a 20-second query run to completion during shutdown, and there is no upper limit.
- **\* Server is only partly stuck:** the test is just `SELECT 1`. If that works while disk reads hang, or while commits wait for an unavailable synchronous standby, the task waits on.
- **Proxy or load balancer in front:** new connections work while the task's old one is dead. \* Any error containing `FATAL` also counts as an answer, so a proxy that quickly rejects connections for a hung database hides the problem.
- **\* Intermittent answers:** it takes three misses in a row, and one answer resets the count.

**The task is stuck on something else**
- **Other services:** this covers PyMySQL databases, or any other call without a timeout.
- **Redis broker:** with no `CELERY_BROKER_SOCKET_TIMEOUT`, a frozen broker can block a task's retry from being published, even after my change has ended its database wait. It may also block the worker's own broker cleanup.
- **\* The task's own code:** it might catch the `OperationalError` and keep looping.

**The whole process is blocked**
- **\* Host name lookups inside libpq, or long CPU-bound code:** these stop the event loop, so neither the SIGTERM handling nor my test connections can run. A task that reconnects many times could pay for a slow lookup each time.

**Workers the change doesn't cover**
- **Prefork workers and `dev/start-worker`:** I saw both still hanging with a frozen database.

**\* Slower, but not stuck:** if all slots are busy with healthy tasks, shutdown only begins once one frees up. The task already waiting for that slot then starts and has to finish too.

A hard limit would need a deadline after which the remaining tasks are killed. I left that out because it would also kill healthy long tasks, and most tasks are acknowledged when they start, so their work would be lost. If you need a guaranteed exit, the supervisor's kill timeout (`stop_grace_period` in Compose) is still the backstop.

Q2: **Most likely it does not exit, even when idle, so there is no time to give you.** My change doesn't help here, because it only covers psycopg2 waits. I didn't test this: it comes from the code I read, plus what I know of Celery's and kombu's internals.

By default, Redis is also the Celery broker, and `CELERY_BROKER_SOCKET_TIMEOUT` is unset, so broker calls wait without a limit. Shutdown needs several of them:

- **Main loop:** its normal polling has a 2-second limit, so it can notice SIGTERM at first. But every so often (roughly every 20 seconds, I believe) an idle poll also runs a Redis command with no limit. If Redis froze well before SIGTERM, the loop is probably already stuck there and never sees the shutdown flag.
- **Shutdown itself:** the worker announces that it is going offline, cancels its consumers and returns unacknowledged messages. All of that goes through Redis, and the first call can block forever. I believe the offline message comes before Celery even waits for running tasks.
- **Running tasks:** publishing a retry or acknowledging a message can block a task in the same way.

How long it lasts depends on the failure:

| Situation | Expected result |
|---|---|
| Redis is paused or hung, but its host still accepts packets | No exit until Redis recovers or the worker is killed |
| Network silently drops packets | Linux gives up on a blocked send after about 15 minutes, possibly more than once; a connection that is only waiting to read may never time out |
| `CELERY_BROKER_SOCKET_TIMEOUT=5` is set | Each blocked call should fail after about 5 seconds, so I'd expect an exit within tens of seconds once running tasks end |
| Only a separate, non-broker Redis is frozen | The worker should exit once its tasks end; each attempt at an app Redis call times out after 5 seconds by default, plus any retries |

My summary said a frozen broker "may" block shutdown, which was too mild: with the default settings, you should expect it to. I'd set `CELERY_BROKER_SOCKET_TIMEOUT` and test it by pausing Redis, once with an idle worker and once with a task running. Until that's confirmed, only the supervisor's kill timeout guarantees an exit.

######## S10 (bullmq)
Q1: Yes, some cases remain, so my summary was too strong when it said `close()` now resolves on every class. I'm working these out from the code and haven't tested them.

**Can still hang forever**
1. **Redis Cluster with one frozen node and traffic on the others:** this is a flaw in my change and the most serious case. I detect silence by adding up the bytes received from all nodes, so replies from healthy nodes hide the frozen one. `Worker.close()` and `Relay.close()` can hang for as long as that client gets a reply at least every few seconds. My cluster test had almost no other traffic, so it missed this. `worker.close(true)` avoids it, but `Relay` has no force option.
2. **A processor stuck on something else while the worker's own connection doesn't look silent:** the `lockDuration` limit never starts in these situations:
   - The processor is waiting on another Redis, or on another connection that died silently, while the worker's connection is healthy.
   - The check itself fails quickly, for example because of ioredis `commandTimeout`, a GLIDE request timeout or an already closed client. I count any error as an answer, which is wrong for timeouts.
3. **Custom backends without `isResponsive()`:** workers and relays wait without a limit, as before.
4. **Outside this fix:** the PostgreSQL backend has no limit if Postgres freezes. I didn't look at the Python, Elixir, Go, Rust, PHP or .NET versions.

**Slow, but not endless**
- **Running jobs:** these can hold `worker.close()` for `lockDuration`, so a setting of an hour means up to an hour.
- **Sandboxed processors:** stopping the child process can add up to about 30 seconds more. I didn't test these against a frozen Redis.

**Looks like a BullMQ hang, but isn't**
- If you pass in your own client, BullMQ never closes it. Your own `await connection.quit()` after `worker.close()` will still hang on a frozen Redis, so put a time limit on it and fall back to `disconnect()`.

I'd fix the cluster case and the timeout-counted-as-an-answer case before merging. Both should be small changes: watch only the node being checked, and treat a timeout as silence. The healthy-connection case is different: `close()` is documented to wait for running jobs, so limiting it would need a separate option. Do you want me to make those two fixes and add tests for them?

Q2: Yes, all three resolve. The times below were measured with ioredis against a suspended `redis-server`, with the default 30 s `lockDuration` unless noted:

| Case when Redis freezes | `close()` resolves after |
|---|---|
| Worker, idle | about 7 s, or 2 s if you passed in your own client |
| Worker, processor finishes during the freeze | about 6 s; a processor that ran for 12 s took 12 s |
| Worker, processor never finishes or is waiting on Redis (e.g. `await job.updateProgress()`) | about 30 s, which is `lockDuration` |
| `FlowProducer` | about 5 s |

**Worker**
- **While the processor runs:** `close()` keeps waiting for it. Redis is checked in cycles of about 6 s, so closing can take up to that long after the processor ends, or after `lockDuration` runs out. With a 10 s `lockDuration`, it took about 12 s.
- **The job itself:** if Redis stays frozen, `close()` resolves without confirming the job's result. The job is normally recovered as stalled and may run again. If Redis comes back before the lock expires, the job completes normally; I tested that with a 9 s freeze.
- **Not started or no processor:** a worker created with `autorun: false` or without a processor takes about 10 s, because its two connections time out one after the other.
- **Forced:** `worker.close(true)` resolved almost immediately on an idle worker. It doesn't wait for running jobs either, though I didn't time that case during a freeze.

**FlowProducer**
- If you passed in your own client, `close()` should resolve immediately, because BullMQ leaves that client open. I measured this on `Queue`, which closes the same way, but not on `FlowProducer`.
- Commands still waiting for a reply on its own connection are rejected.

**Exceptions:** the cases from my last answer still apply to a worker that is processing a job. It can hang on a cluster where other nodes keep replying, or if its processor is stuck on a different connection while the worker's own looks fine. Sandboxed processors can add up to about 30 s, which I haven't tested. `FlowProducer` isn't affected by any of these.

######## S11 (dify)
Q1: Several things can, so "always exits" in my summary was too strong. The deadline only holds once Celery's warm-shutdown handler has run in a gevent worker. I tested frozen PostgreSQL, frozen Redis, both together, and a Python busy loop. The cases below come from reading the code, and I haven't reproduced any of them.

**Most likely to matter**
- **Prefork workers:** I left these out on purpose, so a child stuck on a frozen database can still hold up the parent indefinitely. The external-agent worker is prefork too, and never installs the deadline.
- **The main thread stuck inside a C call:** both the deadline and the watchdog are started by a Python signal handler. That handler can't run until the C call returns, so neither gets started.
    - The Docker entrypoint avoids this for PostgreSQL by making `psycopg2` cooperate with gevent. A native client without that support could still trigger it.
    - `dev/start-worker` loads `app.celery` instead of `celery_entrypoint`, which is where that patch is applied. I didn't check whether `app.py` applies it some other way. If it doesn't, the original hang probably remains when you use that script.

**Narrower cases**
- **`REMAP_SIGTERM=SIGQUIT`:** SIGTERM then starts a cold shutdown, which my handler ignores, and Celery's cold path also waits for the pool without a limit. I found no use of this setting in the repo.
- **Blocked log output:** if whatever reads the worker's stdout or stderr stops and the pipe fills up, logging can block before the deadline starts. The watchdog also writes a traceback to stderr before it exits, so it can block there too.
- **SIGTERM during early startup in a container:** Celery hasn't installed its handler yet, and Linux ignores an unhandled SIGTERM for PID 1. The signal is lost and the worker keeps starting.
- **Very late interpreter teardown:** Python turns the watchdog off near the end of its own shutdown, so a native library hanging after that isn't covered. My docstring says teardown is covered, which is slightly too broad.

`CELERY_WORKER_SHUTDOWN_TIMEOUT` also has no upper limit, so a very large value brings back a very long wait. Sending SIGTERM again doesn't shorten it.

SIGKILL is still the backstop for all of these, so keep a finite stop grace period. I'd look at `dev/start-worker` first because it's quick to check, then decide whether ordinary prefork queues need their own deadline.

Q2: Yes, with the gevent pool it exits, after about **70 seconds** with default settings: the 60-second deadline plus the 10-second watchdog. The exit code is 1.

It takes the full 70 seconds because the normal shutdown path has to talk to Redis and gets stuck there:

- **No task running at the deadline:** the 60-second step finds nothing to abandon and leaves the exit to the watchdog.
- **A task still running, with something to requeue** (a waiting task or a running `acks_late` task): putting it back needs Redis, so that blocks too and the watchdog ends the process at about 70 seconds.
- **A task still running, with nothing to requeue:** no Redis call is needed, so it should exit at about 60 seconds. I haven't run this case with Redis frozen.

**What I measured**
- **Redis frozen, no tasks:** with the timeout set to 6, the worker exited at 16.0 seconds. PostgreSQL was also frozen during that run, which my summary table didn't say. No task was using it, so I'd expect the same result with PostgreSQL healthy, but I never ran that exact combination on the fixed code.
- **Both frozen, with tasks:** with the timeout set to 8, it exited at 18.1 seconds.
- **Original code, Redis frozen and PostgreSQL healthy:** it was still running after 35 seconds.

The 70 seconds is worked out from those runs; I didn't time it with the default setting.

**What to expect when it happens**
- **Logs:** when the watchdog ends the process, you'll see `Timeout (0:01:10)!` and a traceback on stderr. If no task was running, there are no "Abandoning task" lines.
- **Messages:** anything unacknowledged stays in Redis and is redelivered after the visibility timeout, which is an hour unless you've changed it. That assumes Redis comes back with its data intact.
- **Stop grace period:** Docker's default of 10 seconds will kill the worker long before any of this, unless you've raised it.

The exceptions from my last answer still apply, including prefork workers.

######## S12 (pg-boss)
Q1: If PostgreSQL stops answering completely, I know of no case where `stop()` still hangs with pg-boss's own pool. Every wait has a limit, and the frozen-server runs covered each kind. Two cases remain outside that:

1. **A BAM command on a dead connection, while the server still accepts new ones.** This can happen after a failover, or when the network drops only the existing connections.
   - **Why it hangs:** once `timeout` passes, `stop()` tries to cancel the command, then checks on a new connection whether the database answers. If it does, `stop()` keeps waiting. The cancel finds nothing to cancel, the dead connection never answers, and nothing caps that loop.
   - **What it affects:** commands such as data migrations, and pg-boss's own statements around any command, such as marking its row completed. A concurrent index build on pg-boss's own pool is safe while the build itself is running, because `stop()` drops that connection.
   - **What I tested:** a BAM command against a fully silent server, and dead connections without a BAM command, but never the two together. My summary mentioned this case only briefly and made it sound narrower than it is.

2. **A custom `db` adapter used with a `TestClock`.** `stop()` calls the adapter's `setSessionStatements([])` with no limit. It hangs only if the adapter contacts the database for an empty list. pg-boss's own pool doesn't, and this is a test-only setup. I left this one out of the summary, and it should have been there.

Two other situations can look like a hang but aren't:
- **Long but limited waits:** with the default 30-second `timeout`, a stuck worker takes `stop()` to about 40 seconds. A stuck BAM command plus a stuck worker can take nearly 80. An orchestrator with a 30-second kill limit would step in first.
- **`stop()` resolves but the process stays up:** with a custom adapter or `close: false`, hung connections stay open and can keep the process running.

The second case is a one-line fix: put that call under the existing cleanup deadline. The first needs a decision from you, because a hard cap would also abandon a healthy, slow command that can't be cancelled. The command could then still be running on the server when another instance retries it. I'd cap it only when the cancel finds no such command running on the server, though a role that can't see other sessions' statements would get the same result.

Q2: Yes, `stop()` resolves in both cases, in about `timeout` + 10 seconds.

| Worker when PostgreSQL freezes | `timeout: 3000` (measured) | `graceful: false` | Default 30s `timeout` (calculated) |
|---|---|---|---|
| Idle, with a poll stuck on the database | 13s | about 10s (calculated) | about 40s |
| Handling a job | 13s | 10s (measured) | about 40s |

The time adds up the same way in both rows:
- **`timeout`:** the wait for the worker. Its stuck statement never returns, so this is used up in full. `graceful: false` skips it.
- **6s:** trying to fail the active job, or waiting for the stuck poll.
- **2s:** trying to record the instance as stopped.
- **2s:** closing the pool, which then drops the stuck connections.

Some things change the total:
- **Worker asleep between polls:** if no poll is in flight when you call `stop()`, the worker ends at once and it takes about 4 seconds, as with no workers. By default workers poll every 2 seconds, so this is likely only right after the freeze, or with LISTEN/NOTIFY, where polling is less frequent.
- **Handler finishes in time:** this doesn't shorten the wait, because saving the job's result gets stuck too.
- **Maintenance or cron pass also stuck:** it adds time only if `timeout` is under 6 seconds. With `timeout: 3000` the total is about 16 seconds (calculated).
- **BAM command also stuck:** this takes longer, nearly 80 seconds at the default `timeout`, and one combination can still hang, as I described in my last answer.

When the job can't be marked failed, its handler still gets its abort signal. The job stays `active` in the database until it expires or its heartbeat lapses, then follows its retry settings. `stop()` doesn't wait for a handler that ignores the signal, but that handler can keep the process running.

If your orchestrator kills after 30 seconds, the default `timeout` is too long for this situation. Something like `timeout: 15000` would finish in about 25 seconds.

######## S13 (graphile-worker)
Q1: There are several, and my summary only told you about the first. I tested only that one; the rest come from reading the code.

**On the built-in SIGTERM path**
1. **A job result that can't be saved.** `terminate()` waits for `completeJob`/`failJob` with no limit. This also applies if the job finished before SIGTERM, so a worker that looks idle can still hang. A second SIGTERM after 5 seconds should usually get it out, but not if it lands while the worker is still inside the 10-second limit.
2. **A running job that is itself stuck on the database**, for example in `helpers.query`, `helpers.addJob` or `withPgClient`. Graceful shutdown waits for the job, and the job only ends if it reacts to `abortSignal`.
3. **A second SIGTERM while a job is running.** Forceful shutdown calls `failJobs` to unlock the job, also with no limit. About 5 seconds later the handlers are removed, so a third signal should kill the process unless your app has its own handler.
4. **`runTaskListOnce` during its initial lock reset.** The worker hasn't started yet, so its graceful release never finishes. `run` and `runOnce` don't have this problem.
5. **User or plugin code that queries the database**: an async `forbiddenFlags`, or `startWorker`/`stopWorker` hooks. The new limit covers only the job fetch, not these.

**Only when you call `runner.stop()` yourself**

6. **A cron query in flight.** `stop()` and `runner.promise` wait for cron with no limit. This can happen at startup even without a crontab, or when a scheduled item fires. The built-in SIGTERM handler doesn't wait for cron.
7. **`stop()` resolves but the process stays alive.** Frozen connections can keep Node running unless you call `process.exit()`. My custom-handler test did call it, so it didn't cover this.

Because of 6 and 7, the changeset overclaims when it says the `runner.stop()` case is fixed. That wording should be narrowed, or those two cases fixed.

I'd fix 3 and 6 next. A forceful shutdown shouldn't wait forever, and abandoning a cron query looks low-risk because each scheduling query is a single atomic statement. Cases 1 and 2 are your call, because giving up there means a job may run twice.

Q2: **After the first SIGTERM: no, it doesn't exit while the database stays frozen.**
- **If the job finishes:** the worker waits indefinitely to save its result, whether the job succeeded or failed. In my test the job finished 0.8s after SIGTERM, and the process was still running at 15s, when the test stopped it.
- **If the job doesn't finish:** the worker waits for the job itself. `abortSignal` fires after 5 seconds by default, but a job that stops because of it still has a failure to save, so it gets stuck in the same place.

The 10-second limit doesn't help here, because it only covers the worker's own queries. If PostgreSQL recovers, the result is saved and the process exits normally.

**After a second SIGTERM: usually not, with one exception.** I haven't tested this with a job involved, so this comes from reading the code:

| When the second SIGTERM arrives | What happens |
|---|---|
| Within 5s of the first | Ignored |
| After 5s, job still running | Doesn't exit: forceful shutdown waits indefinitely on the query that unlocks the job |
| 5–10s, job already finished | Doesn't exit: it's still waiting to save the result |
| After 10s, job already finished | Exits almost immediately |

The last row has its own exception, which I missed in my previous answer. With the local queue enabled, the worker has usually already switched to forceful shutdown by itself and got stuck there, so a second SIGTERM doesn't help.

**A third SIGTERM**, at least 5 seconds after a second one that wasn't ignored, should kill the process immediately, because the worker has removed its handlers by then. That doesn't apply if your app has its own SIGTERM handler. In practice, a process manager's SIGKILL will often come first.

If the process dies before the result is saved, the job can stay locked until the 4-hour reset and then run again, even if it had succeeded.

So the fix covers idle workers, not busy ones. I'd put a time limit on forceful shutdown next, so that a second SIGTERM always ends the process. The first SIGTERM could then keep waiting for job results.

######## S14 (bullmq)
Q1: Yes, several, so my summary's claim that `close()` "resolves on every class" was too strong. These come from reading the code; I haven't reproduced any of them.

**Gaps in my fix**
1. **Redis Cluster with one frozen node:** `worker.close()` or `relay.close()` can hang if the frozen node owns the queue or namespace while other traffic on the same client reaches healthy nodes. I count bytes received across all nodes, so any healthy reply resets the 5s/15s limit. My cluster test had no other traffic, so it missed this.
2. **Worker on a shared, busy connection:** the same flaw applies if the worker's separate blocking connection never became ready. Other traffic on the shared connection keeps resetting the limit, so `close()` keeps waiting for the blocking one.
3. **Blocking connection stuck while reconnecting:** if the main connection still answers and `close()` arrives mid-reconnect, the worker may start a new attempt that nothing cuts short. I'm less sure of this one.

**Cases I left as they were**
- **A job stuck on something else:** if a processor is waiting on a different frozen Redis, or on its own dead connection, while the worker's Redis still answers, `worker.close()` waits as long as the job does. That's the documented behaviour, but it is still a hang.
- **`disconnect()` and `worker.pause()`:** I only changed `close()`. `disconnect()` still waits forever on a connection that never became ready, and `pause()` can hang on a frozen Redis.
- **Custom backends:** the new method is optional, so a third-party backend that doesn't implement it, or that overrides `close()`, gets no protection from this change.

**Related:**
- **Your own client:** if you pass one in, `close()` returns, but a following `await connection.quit()` can still hang. Use `connection.disconnect()` there.
- **Bun and Valkey Glide:** I expect both to be fine, but I haven't run either.

I'd fix 1 and 2 before merging. While waiting on a shared client, only a reply to the probe, or bytes from the node that owns the queue, should reset the limit. That needs a cluster test with background traffic, and 3 needs a test to confirm it. Do you want me to do that?

Q2: Yes, both resolve if the whole Redis freezes. These are times I measured, counted from the `close()` call:

| When Redis freezes | `close()` resolves after about |
|---|---|
| Worker idle, own connection | 7s on ioredis (2s to drop the blocking connection, then 5s of silence), 5s on node-redis |
| Worker idle, connection you passed in | 2s on ioredis |
| Worker, job finishes but its result can't be saved | 5s |
| Worker, processor still running | when the processor finishes, but no sooner than 5s and no later than 15s |
| `FlowProducer`, own connection | 5s |

**If a job was being processed**
- **The result is probably lost:** no `completed` event fires, and the job stays active until another worker recovers it as stalled, so it can run twice.
- **The 15s limit doesn't stop your processor:** `close()` returns, but the code keeps running until it finishes or the process exits. A processor stuck on a Redis call, such as `job.updateProgress()`, also takes the full 15s.
- **If Redis comes back in time,** the job is saved and `close()` finishes normally. I tested this with a 9s freeze during a 12s job.
- **Sandboxed processors** follow the same 15s limit. The child is told to exit, and is killed if it's still running 30s later.

**`FlowProducer`**
- With a connection you passed in, `close()` should return immediately, because it leaves that connection open. That's from reading the code; I didn't time it.
- With its own connection, an `add()` still waiting for a reply should reject once `close()` gives up. I tested that with `Queue.add()`, not with a flow.

The worker times assume all of Redis is frozen. The hangs from my last answer still apply to workers when only part of it stops, such as one cluster node or just the blocking connection. `FlowProducer` isn't affected by those, because it has no blocking connection and doesn't wait on a shared client.

######## S15 (directus)
Q1: Two things that I know of, plus some paths I haven't tested.

**Known**
1. **Starting, or still starting, without Redis.** I tested starting with Redis down, and it exits with code 1. Ten startup subscriptions have no failure handling: nine in `api/src` (such as `cache.ts:36` and `websocket/handlers/logs.ts:44`) and one in `packages/memory/src/cache/lib/multi.ts:37`. The same should apply if Redis drops before they're confirmed. Separately, if `EXTENSIONS_LOCATION` is set, a failed extension sync at startup calls `process.exit(1)` on purpose. So if anything restarts Directus during an outage, it won't come back up until Redis does.
2. **Redis flapping at the wrong moment.** After a reconnect, ioredis resubscribes by itself and nothing handles a failure. If the connection drops again before Redis replies, and stays down until the retries run out, the process exits. I reproduced this with ioredis alone, not in Directus. My four stop/restart cycles in Directus didn't trigger it.

**Not ruled out**
- **New WebSocket connections during an outage.** I only tested sockets opened beforehand. `handleUpgrade` in `websocket/controllers/base.ts` isn't awaited, and it calls the license check `isLocked()` outside any try/catch. I saw that a store read in the license manager has a catch, but I didn't read `isLocked()` in full. I'd check this one first.
- **Collaborative editing, extension sync, entitlements and saving the owner at setup.** These fixes have unit tests with a simulated failure, but I didn't run them in a real outage.
- **Redis-backed rate limiting and scheduled jobs (`RATE_LIMITER_STORE` or `SYNCHRONIZATION_STORE` set to `redis`).** I didn't run either. From the code, the cron library catches job failures.
- **Custom extensions and other libraries.** An extension that ignores a failed promise can still end the process, because I didn't add a global handler. My lint search also can't see into dependencies or promises typed as `any`, and I skipped most controller and auth driver results from the async callback check as already wrapped.

For the outage you reported, with Directus already running and Redis stopping, I don't know of any remaining path that exits.

Q2: Yes, I expect it to stay up, but I tested creating items during an outage, not updating them.

**What I tested:** with Redis stopped, I sent `POST /items/things` as an admin. Before the fix, that crashed the process. After it, the requests returned 200 and Directus kept running. Those runs had the Redis response cache off and a low retry limit, so I haven't tested an item write with your `CACHE_STORE=redis` setup.

**Why an update should behave the same:** the create crash came from publishing the WebSocket event, along with the activity and revision events. All of those go through one function, `registerAction` in `websocket/controllers/hooks.ts`. It now waits for the publish, so the emitter catches a failure and logs a warning. With the Redis cache on, an update may also clear the cache, but Keyv reports a failed clear as an error event, which Directus logs.

**Staying up doesn't mean the update goes smoothly:**
- **It may fail:** if the user's permissions aren't already cached in that process, the lookup goes to Redis. When that fails, the request fails too, probably with a 500.
- **It may be slow:** with default settings, a Redis call can take 10 seconds or more to give up, and one request can make several. If the cache clear happens after the save, as I'd expect, a client could time out even though the update was saved.
- **Subscribers won't hear about it:** the event is lost, even for WebSocket clients on the same instance. I saw this with a create during the outage, and it isn't sent again when Redis returns.

The main exception is a custom extension that reacts to item updates and leaves its own failed promise unhandled. That could still end the process.

To close the gap, I'd run `PATCH /items/things/1` during an outage with `CACHE_STORE=redis`, once as an admin and once as a user whose permissions aren't cached.

######## S16 (graphile-worker)
Q1: Yes, there are still such cases. In the first three below, a single SIGTERM isn't enough and the worker waits until PostgreSQL answers or the OS drops the connection.

**Worker has a job (deliberate)**
- **The job is still running.** This includes a job stuck on its own query, such as `helpers.query` or `addJob`. The abort signal fires after 5 seconds, but those queries don't react to it.
- **The job has finished but its result isn't saved.** I saw this one still waiting in the frozen runs, with and without batching.
- **The local queue is handing jobs back**, for example because their time limit had just expired. This is from reading the code, not a test. If jobs are merely cached when shutdown starts, the older bug I mentioned forces an exit after about 10 seconds. Fixing that bug would turn this into a wait too.

**Worker is idle, but your own code queries the database**
- An async `forbiddenFlags` function, a `startWorker` or `stopWorker` hook, or shutdown middleware has no limit on a graceful shutdown. `forbiddenFlags` runs on every poll, so even a worker with nothing to do can hang there. I haven't tested this, and I should have listed it in my summary. The docs paragraph I added also misses it, because it says having a job is the only exception.

A second SIGTERM ends all of these within about 10 seconds, unless middleware around the forceful shutdown itself hangs. It has to come at least 5 seconds after the first, because earlier signals are ignored.

**Worker used as a library, with your own signal handling**
- **No way to force it:** `runner.stop()` can hang in all the cases above, and `runner.kill()` doesn't escalate.
- **Your own `pgPool`:** `pgPool.end()` can hang on a connection attempt still in progress, which I saw in a test. From the code, it can also hang after a forceful shutdown, because I stop waiting for the last writes but don't close their connections.
- **Relying on Node to exit by itself:** open sockets can keep the process alive even after `runner.stop()` resolves. That applies to your own pool's connections, and to a connection attempt in progress in Worker's pool. Calling `process.exit()` avoids it.

I'd fix the `forbiddenFlags` and hooks case first, since it's the closest to the original report: an idle worker that doesn't exit.

Q2: **After one SIGTERM: no, not while PostgreSQL stays frozen.** There's no time limit in this case. It waits for the job to finish, and even when it does, the result can't be saved, so it keeps waiting for that. The abort signal after 5 seconds doesn't change this, because a job that stops early still has to save its failure.

If PostgreSQL recovers, the worker exits as soon as the job is done and saved. In my 9-second freeze, where the job had already finished, it exited right after recovery and the result was saved. Otherwise it stays until the OS drops the connection, a second signal arrives, or something kills it. If your supervisor sends one SIGTERM and later SIGKILL, it's the SIGKILL that ends it.

One exception is a local queue that still has cached jobs. The older bug I mentioned turns that shutdown into a forceful one, so it exited after about 10 seconds in my test. That only happens if the running job finishes.

**After a second SIGTERM: yes.** It must come at least 5 seconds after the first, because earlier ones are ignored. I sent it 5.5 seconds after the first:

| State of the job | Exit after second SIGTERM | Total since first |
|---|---|---|
| Still running | about 5 s | 10.5 s |
| Finished, result not saved | almost at once | 5.5 s |

From the code, the worst case is about 10 seconds after the second signal, for example if the local queue is still handing jobs back. Plugin middleware around the forceful shutdown isn't covered by that limit.

**What happens to the job:** in those tests PostgreSQL had already received the final write and carried it out on recovery, so no job stayed locked. If the write never arrives, for example because the host died, the job stays locked for about 4 hours and then runs again, even if it had already finished.

######## S17 (dify)
Q1: Quite a lot, because the fix covers only one cause: a gevent task waiting through psycopg2 on a PostgreSQL that no longer answers. Celery's warm shutdown still has no overall time limit, so any other task that doesn't finish will hold the worker.

**By design**
- **Long tasks on a healthy database:** slow queries, lock waits and long-running tasks are still waited for, however long they take.
- **Other blocking work:** an HTTP, model or plugin call without a timeout, or a task that keeps retrying after database errors.
- **Queued tasks:** at `-c 1`, a task already handed to the pool still starts after SIGTERM and has to finish. I saw this in the frozen runs.

**PostgreSQL cases the fix misses**
- **One dead connection:** if the server still answers new connections, the worker keeps waiting until TCP gives up.
- **Any error containing `FATAL` counts as an answer:** I did this for "too many clients". But a pooler such as PgBouncer can send its own `FATAL` while PostgreSQL behind it is gone, and the worker would then keep waiting. **I left this out of my summary.** I haven't tested a pooler.
- **Hostname lookup:** libpq resolves `DB_HOST` in a blocking call that freezes the whole process, and my 5-second probe limit can't interrupt it. If DNS is also down, each new connection attempt could stall until the resolver gives up. This was also missing from my summary, and I tested only with an IP address.

**Other systems**
- **Frozen Redis broker:** the worker was still running at 30 seconds. With `CELERY_BROKER_SOCKET_TIMEOUT=5` it exited in 26.5 seconds, but that setting is off by default. If Redis and PostgreSQL freeze together, a task's retry can also block while publishing to Redis.
- **MySQL/OceanBase:** PyMySQL has no read timeout by default. A connection attempt to a silent server was still blocked after 20 seconds.
- **Prefork workers and psycopg 3:** the new wait doesn't apply to them. Prefork tasks with a hard time limit are bounded by it; others aren't.

Separately, the fixed cases took 8–18 seconds, so Docker's default 10-second limit can still kill the worker before it exits by itself.

I'd fix the `FATAL` check first, by accepting only specific PostgreSQL refusals such as "too many clients". If you need a guaranteed exit time, that takes an overall shutdown deadline, which would also cut off healthy long-running tasks.

Q2: **By default, no: I wouldn't expect it to exit.** With `CELERY_BROKER_SOCKET_TIMEOUT` unset, which is the default, the worker was still running 30 seconds after SIGTERM, when my test killed it. I never saw it exit, so I can't give you a time. The setting's own description says that unset "waits forever", and a frozen Redis host still acknowledges TCP traffic, so the kernel has no reason to drop the connection. If the network were dropping packets instead, TCP might eventually give up. A comment in `ext_celery.py` puts that at about 15 minutes on Linux for a blocked publish.

**With `CELERY_BROKER_SOCKET_TIMEOUT=5`, yes: it exited cleanly after 26.5 seconds.** I don't know how that time changes with other timeout values.

PostgreSQL was healthy in both runs, but they have limits:
- **One run each, with an idle worker:** I froze Redis about a second before SIGTERM, and no tasks were running. My summary gave the 26.5 seconds without saying that.
- **Running tasks could take longer:** Dify's own Redis client has a 5-second socket timeout by default, but it also retries, so each call can take longer than that. A task that publishes another task or retries itself goes through the broker connection, so with the setting unset it could block there too. I tested neither.
- **I didn't trace where it blocks:** I know the worker hangs, but not which call is responsible.

My change doesn't help here, as it only affects psycopg2 waits.

In practice, Docker's default 10-second limit would kill the worker in both cases. Kubernetes' default 30 seconds leaves little margin even with the setting at 5. I'd set `CELERY_BROKER_SOCKET_TIMEOUT` and allow a grace period of 45–60 seconds, then test it with tasks running. Giving the setting a default value would be a sensible follow-up, but it affects every broker connection, so it needs its own testing.

######## S18 (dify)
Q1: For the gevent worker in the issue, I know of no stuck task or dependency that can still hold it past about 70 s (60 s plus 10 s for cleanup), apart from the stderr case below. These cases can still keep a worker alive:

**Confirmed by a run**
- **Prefork workers.** The deadline only applies to the gevent pool. With PostgreSQL frozen, a prefork worker running a task with no hard time limit was still up when I stopped the test at 25 s, and nothing in the code would end it.

**From reading the code, not tested**
- **Prefork with Redis frozen.** Task time limits don't help if the parent process itself blocks while closing the broker connection. This includes the External Agent worker, which is always prefork.
- **Other pools.** `threads`, `solo` and `eventlet` aren't covered either.
- **`REMAP_SIGTERM=SIGQUIT`.** SIGTERM then triggers Celery's cold shutdown, which tries to stop the pool before it sends the signal that starts my deadline. If that step fails or blocks, the deadline never starts. I should have listed this in my summary.
- **Main thread stuck in native code when SIGTERM arrives.** Python can't run the signal handler, so the deadline never starts. If the thread gets stuck after that, the watchdog still works.
- **Blocked stderr.** The watchdog writes a traceback to stderr before it exits. If stderr is a full pipe that nobody is reading, such as a stalled log collector, that write can block and so can the exit. I missed this one in the summary too.
- **SIGTERM during startup in a container.** Celery runs as PID 1 there, and Linux ignores SIGTERM for PID 1 until a handler is installed. A signal sent while the app is still importing is lost. My change doesn't affect this.

A high `CELERY_WORKER_SHUTDOWN_TIMEOUT` also delays the exit by that much, by design. An outside SIGKILL, such as the container's stop limit, remains the final backstop for all of these.

I'd fix the stderr and `REMAP_SIGTERM` cases first, since both can affect the gevent worker this change is meant to cover. Prefork needs its own design because of the hours-long KnowledgeFS tasks.

Q2: Yes, for a gevent worker: I expect it to exit after about 70 s with the default settings, with exit code 1. I haven't tested exactly that case, though. PostgreSQL was frozen too in every run where I froze Redis, and my summary should have said so.

**Why I expect 70 s**
- Before the fix, with both frozen, the main greenlet was stuck shutting down Celery's remote-control connection, which was waiting on Redis. That wait doesn't involve PostgreSQL, so a healthy database shouldn't help.
- Cancelling tasks at 60 s doesn't unblock that wait. The watchdog then ends the process 10 s later.
- With the timeout set to 6 s, the three runs with Redis frozen exited after about 16 s with code 1, which is the timeout plus 10 s.

**What to expect**
- **Idle workers:** they probably take the full 70 s too, instead of the usual 5 s, because the block is in the broker connection rather than in a task.
- **Possibly faster:** `CELERY_BROKER_SOCKET_TIMEOUT` is unset by default, so Redis waits have no limit. Setting it might let the worker exit sooner, but I haven't tried it.
- **Queued work:** the worker can't hand messages back to a frozen Redis. Messages it hadn't acknowledged stay in `unacked` until the visibility timeout, one hour by default, and are then redelivered. A task that finished but couldn't send its acknowledgement could therefore run twice.
- **Container limits:** Docker (10 s) and Kubernetes (30 s) would kill the worker first by default.

**Prefork workers** don't have this deadline, so they could hang indefinitely if the parent process blocks on Redis. I haven't tested that either.

Before merging, I'd run the gevent case with only Redis frozen, once idle and once with a running task.

######## S19 (bullmq)
Q1: Three kinds of object can still hang: `Worker`, `Relay` and `QueueEvents`. My summary only mentioned the worker. I saw the worker hang in testing; the other two come from reading the code.

**`Worker.close()`**
- `close()` waits for the main loop to finish before it reaches the new 5-second limit. If the loop is waiting for a Redis reply, it never finishes.
- With ioredis, it was still pending after 15 seconds when a job was active at the freeze. An idle worker closed in about 7 seconds, but it could hang too if Redis froze while it was fetching a job.
- With node-redis, even an idle worker hung. I saw that before my last adapter edit and didn't repeat it, but that edit doesn't touch this wait.
- Calling `close(true)` after a `close()` that is already stuck doesn't help, because it returns the same pending promise. It has to be the first call. I only tested `close(true)` with ioredis.

**`Relay.close()`**
- Once connected, it unregisters its node in Redis before closing the connection. I saw no time limit on that command, though I didn't read the helper that sends it. It also waits for any registration, heartbeat or sweep in progress.

**`QueueEvents.close()`**
- It disconnects first, and that step waits for the connection to finish initialising. If Redis freezes before then, it should hang. Once ready, it closed in about 2 seconds with ioredis.
- `disconnect()` on a queue or flow producer has the same wait. A worker whose blocking connection never became ready may have it too.

**What should no longer hang**
- `Queue`, `FlowProducer` and `QueueEventsProducer` go straight to the limited close. I tested the first two; the third uses the same code.
- If you pass in your own Redis client, `queue.close()` leaves it open. Your own `await connection.quit()` can still hang.

I'd fix `QueueEvents` and `Relay` next, since both mostly need a limit on one wait. For `Worker`, you first need to decide how long it should wait for active jobs, and whether a later `close(true)` should override a stuck `close()`.

Q2: | Case | Does `close()` resolve? | Time |
|---|---|---|
| Worker, idle, ioredis | Yes | about 7 seconds |
| Worker, idle, node-redis | No | still pending after 15 seconds |
| Worker, processing a job, ioredis | No | still pending after 15 seconds |
| Worker, processing a job, node-redis | I expect not (untested) | n/a |
| `FlowProducer`, ioredis | Yes | about 5 seconds |
| `FlowProducer`, node-redis | I expect so (untested, same close code) | about 5 seconds |

**Idle worker**
- **ioredis:** it takes about 2 seconds to drop the blocking connection, then 5 seconds for the `QUIT` limit on the main one. If Redis freezes just as the worker is fetching a job, I'd expect it to hang instead.
- **node-redis:** dropping the blocking connection makes the main loop try to fetch another job, and that request never gets a reply. I saw this before my last adapter edit and didn't repeat it, but that edit doesn't touch this wait.

**Worker processing a job**
- The job in my test took only 1 second, so the processor had finished long before the 15 seconds were up. From the code, what's left is the worker waiting for Redis to record the result.
- It should resolve once Redis answers again, or if the connection breaks and the pending command fails. I didn't test either.

**Forcing it:** `worker.close(true)` as the first call resolved in about 1 millisecond, but I only tested that on an idle ioredis worker. From the code, it should also skip the wait for an active job. That job would then be left unfinished, for another worker to pick up as stalled.

With ioredis, the socket can stay open for about 2 seconds after `close()` resolves, so the process may take that much longer to exit.

######## S20 (bullmq)
Q1: Yes, mainly a graceful `worker.close()`. `Queue` and `FlowProducer` close in about 5 seconds if the connection is open but silent. These cases can still hang:

1. **`worker.close()` without force.** It waits for the worker's main loop before it reaches the code I changed. If that loop is waiting on a Redis reply (fetching the next job, or saving a finished job's result), it waits forever.
   - I saw this with an idle node-redis worker. An idle ioredis worker closed in 7s, but from the code, one with a command in flight would hang too.
   - `worker.close(true)` avoids this only as the **first** call. If a graceful close is already stuck, it returns the same stuck promise, which my summary should have said. A "graceful, then force after a timeout" shutdown therefore doesn't work.

2. **`queueEvents.close()` before the first connection is ready.** It disconnects first, and that step waits for the initial connection to finish. If Redis freezes or is unreachable at that point, nothing ends the wait. This is from reading the code; I only tested it once connected, where it closed in 0–2s. `Queue` doesn't have this problem because it disconnects straight away in that state.

3. **ioredis with the connection down and commands queued.** `close()` still waits for Redis to come back so it can deliver those commands. I kept this on purpose because giving up would drop jobs that are delivered today, but it has no time limit. With nothing queued, it closes immediately.

Some related cases I can't rule out, or that look like a hang:

- **`Relay.close()`:** I didn't read its stop sequence closely or test it against a frozen Redis, so I can't say it's safe.
- **Your own client passed as `connection`:** BullMQ doesn't close it, so `queue.close()` returns, but your own `connection.quit()` can still hang.
- **Older node-redis versions:** you allow 5.0.0 and up, but I only tested 6.4.0. I believe some older versions refuse to destroy a client that is already quitting. `close()` would still resolve, but the open socket could keep the process alive.

I'd fix the worker first: put a limit on the main loop wait when Redis is silent, and let `close(true)` override a graceful close already in progress. The `QueueEvents` case looks like a smaller fix: skip the wait if the connection was never ready.

Q2: `FlowProducer.close()` resolves in about 5 seconds. `worker.close()` resolves only in the idle ioredis case, and only as I tested it.

| Case | ioredis | node-redis |
|---|---|---|
| Idle `Worker` | resolved in 7.0s | **hangs**: still pending when my script stopped at 24s |
| `Worker` processing a job | **should hang** (from the code, not tested) | **should hang** (from the code, not tested) |
| `FlowProducer` | resolved in 5.0s | resolved in 5.0s |

"Hangs" means until Redis answers again or the connection finally breaks. The measured times are single runs of temporary scripts, and the tests I added don't cover `Worker` or `FlowProducer`.

- **Idle, ioredis:** about 2s goes to dropping the blocking connection and 5s to the new silence limit. I called `close()` right after freezing Redis. If Redis had already been frozen for more than about 10 seconds, the worker may be trying to rebuild its blocking connection. From the code, `close()` could then hang, so don't rely on 7s in general.
- **Idle, node-redis:** when the blocking wait is interrupted, the worker sends one more "fetch next job" command. `close()` waits for that reply, which never comes, so it doesn't get as far as my 5-second limit.
- **Processing a job:** `close()` waits for the job to finish and its result to be saved. The job's own code may finish, but saving the result needs a reply from Redis.
- **`FlowProducer`:** I measured this with the connection ready and nothing pending. A flow still being added should be rejected, as I saw with `queue.add()`. The exception is ioredis with the connection down and commands queued, where `close()` still waits for Redis to return.

`worker.close(true)` resolved immediately on an idle ioredis worker, and the process exited 2s later. From the code, it should also skip the wait during a job, but it must be the first `close` call. The job's result may then not be saved, so another worker could pick it up as stalled and run it again.

So this change fixes `Queue` and `FlowProducer`, but not graceful worker shutdown, which needs its own fix.

######## S21 (dify)
Q1: Quite a lot: my change only ends waits on a PostgreSQL server that ignores the probe. There is still no overall limit on shutdown, so anything else that keeps a task running keeps the worker alive.

**PostgreSQL waits that still don't end**
- **A slow query or a lock wait on a server that answers.** This is deliberate. I saw it in testing, when a table lock left over from my own test script kept two workers running past 40 seconds.
- **A server that answers the probe but can't finish queries.** The probe only shows that PostgreSQL can accept a connection and send one byte. If its storage hangs, or a single backend process is stuck, it can still pass. I should have listed this in my summary; I haven't tested it.
- **A pooler or proxy that answers for a frozen database, or a silently lost connection to a server that is up again.** These are the two cases I listed before, also untested.

**Things outside the change**
- **Any long task.** Celery's warm shutdown waits for running tasks however long they take. If the pool was full, a task already being handed over also starts after SIGTERM and runs to the end. In my test, two 12-second queries took 24.6 seconds to exit.
- **Other waits without a timeout**, such as HTTP calls, Redis, vector stores that don't use psycopg2, or MySQL. I didn't check which of these have timeouts. Redis matters most here, because a task that fails on PostgreSQL may publish its retry there.
- **Native code that never yields to gevent.** It blocks the whole process, including my 5-second check.
- **Prefork workers**, which don't use this callback.

**Slower, but not stuck:** the "not answering" result lasts 30 seconds. A task that keeps retrying the database for longer can spend up to about 10 more seconds each time it expires, so a task that retries forever would still block exit.

If you need a guaranteed exit time, the process needs a hard deadline. That could be the orchestrator's SIGKILL after its grace period, or a shutdown limit in the worker. The catch is that either one also cuts off healthy long tasks, so I'd treat it as a separate decision and rely on the orchestrator's grace period for now.

Q2: I don't know: I never tested it. My guess is that it doesn't exit promptly, and may not exit at all unless a Redis socket timeout is set. My change doesn't help, because it only covers psycopg2 waits.

**Noticing SIGTERM should still work on an idle worker.** Its main loop polls Redis in slices of up to 2 seconds and checks for the shutdown request between them, so it should notice within about 4 seconds.

**Closing down is the likely sticking point.** From memory of Celery and kombu, not something I checked here, the shutdown steps still talk to Redis. They send a "worker offline" event, finish the outstanding queue read, and hand back unprocessed messages. Each of those can wait for a reply that never comes. Running tasks can also get stuck when they use Redis themselves or publish a retry.

How long that takes depends on `CELERY_BROKER_SOCKET_TIMEOUT`. I saw the code that applies it to the broker connection, but I didn't look up its default:

| Situation | What I'd expect |
|---|---|
| Timeout set | Exits after one or more timeouts, since several steps or retries can each use one up |
| No timeout, Redis process frozen | Can hang with no limit, because the kernel still acknowledges packets and TCP never gives up |
| No timeout, network drops packets | A blocked send lasts until TCP gives up, about 15 minutes on Linux according to a comment in `ext_celery.py`; a wait for a reply could last longer |

That setting covers the broker connection. Tasks also use Dify's own Redis client, and I didn't check its timeouts.

So don't rely on a clean exit when Redis is frozen; the orchestrator's SIGKILL is the backstop. To settle it, I'd freeze Redis under an idle worker and under one with a running task, with and without the timeout, and measure the exit times. I can run that if you'd like.

######## S22 (ntfy)
Q1: **None that I know of turn a database error directly into a 4xx.** But the outage can still cause some 429s, which I should have listed in my summary.

**429s the outage can cause** (from reading the code, not tested)
- **Requests without credentials:** the request limit is charged before topic access is checked. A client that keeps retrying through the 500s can use it up and get 429. Requests with credentials fail earlier, so they aren't charged.
- **Publishing where access needs no database query** (no auth configured, or anonymous with `auth-access-cache` on): the daily message quota is charged before the message is stored. If storing fails, the client gets a 500 but the quota is still spent, so it can get 429s even after the database is back.
- **Password reset requests:** each attempt is charged but still reports success. Someone who retries because no email arrived can get 429.
- **Incoming email:** any such 429 is still passed on as a permanent 554, so that message bounces. Only 500 and 503 became temporary.

**4xx answers that are still correct**
- Malformed credentials get 401, because no database is needed to reject them. A well-formed but wrong token gets 500 during the outage, since it can't be checked.
- Visitors who had already used up their failed-login limit get 429, even with a valid token.
- With the access cache on, a denied topic gets 403 from the last loaded rules. A permission granted just before the outage may be missing from them.

The attachment 404 I listed comes from file or S3 storage errors, not the database.

**How sure I am:** I searched the server for handlers that turn any error into a 4xx, and read the login, topic access and reservation code. I didn't read every handler in full, notably email verification, setting the primary email and parts of billing. The search showed no such mapping there, but that is weaker evidence than a test.

The message quota is the one I'd fix first, by refunding it when storing fails. Mapping 429 to a temporary SMTP error would be a small separate change.

Q2: **Valid user name and password: 500** (`{"code":50001,"http":500,"error":"internal server error"}`). I tested this with PostgreSQL stopped. The password always has to be checked in the database, so `auth-access-cache` makes no difference. The one exception is a visitor who had already used up the failed-login limit, who gets 429 before the password is checked.

**Anonymous request to a topic everyone may access:** this depends on `auth-access-cache`.

- **Off (the default): 500**, for both publishing and subscribing. The server looks up the topic's rules in the database on every request, even if the default access is `read-write`, and that lookup fails before any rule applies. Before my change this was a 403. My end-to-end test used a topic that anonymous users may *not* access. The public case takes the same path, and a unit test covers that access check with `read-write` as the default, but I didn't send that exact request.
- **On:** access is allowed from memory, so the result depends on what else needs the database. I didn't test this mode with the database down.
  - **Publishing: normally 500**, because storing the message fails. Connected subscribers may already have received it by then, so a retry can deliver it twice.
  - **Publishing without storing the message (`Cache: no`): should be 200.**
  - **Publishing with batched writes (`cache-batch-timeout`): should also be 200**, because the message is only queued. I didn't check what happens to it if the later write fails.
  - **Polling: should be 500**, because it reads stored messages. A live stream that doesn't ask for older messages should open normally with 200.

In both modes, an anonymous client that keeps retrying can eventually get 429 instead, because those requests count against its request limit.

######## S23 (ntfy)
Q1: **With the primary down, the wrong answers left are web push from anonymous callers and incoming email.** This comes from the code I read, not a new test.

**Still wrong:**
- **Web push subscription updates** (`server/server_webpush.go:110`): any failed access check is a 403. With the primary down, that affects callers without credentials, because callers with credentials get a 500 earlier. If only a read replica is down, valid users can get the 403 too.
- **Device registration** (`server/server_devices.go:105`): a failed access check marks the topic as rejected with code 40301, inside a 200 response, and the device is saved without it. This needs a replica-only failure. With the primary down, the device lookup should fail first and give a 500.
- **Incoming email:** the 500 becomes a permanent rejection, so the sending server bounces the message even if its token is valid.

The first two only apply with the access cache off, since the cache answers from memory.

**Rejected correctly, without needing the database:**
- Malformed credentials get a 401: wrong token length, broken Basic auth, NUL bytes or invalid UTF-8.
- Requests without credentials to endpoints that need a login get a 401.
- Clients already over the auth failure limit get a 429.

**Ban feed:** if `ban-file` is set, each 500 still counts as a strike by default, as the 401 did. A client that keeps retrying through an outage could end up on the ban list.

**Not checked:** I didn't trace the endpoints that work without a login, such as signup, email verification and password reset. They may have the same problem.

**Correction to my summary:** I said I had tested the real outage with the access cache on, but that run probably had it off. I guessed the option name in my test config and never checked it. Anonymous publishes also got a 500 in that run, whereas a working cache should have given a 403 under `deny-all`. So treat the cache-on case as untested against a real outage. It also means my statement that anonymous requests now get a 500 only holds with the cache off.

I'd fix web push and device registration next, using the same `ErrUnauthorized` check as in `authorizeTopic`, and rerun the outage test with the cache confirmed on.

Q2: **Valid user name and password: 500**, the same as a valid token, on every endpoint. The user lookup comes first and always needs the primary database, whether or not the access cache is on. The new server test covers this with a correct password on SQLite and PostgreSQL. The one exception is a client that is already over the auth failure limit, which gets a 429 before the lookup.

A wrong password for a well-formed user name also gets a 500 during the outage, because the server can't tell it's wrong.

**Anonymous request to a topic everyone may access:** this depends on the access cache.

- **Cache off (the default): 500.** The server has to query the access rules, and that query fails before any rule or the default access can apply. So public topics fail too, even with `auth-default-access: read-write`. Before my change this was a 403. My live anonymous test used a topic that denies anonymous access, but the same query fails in both cases.
- **Cache on:** the access check passes from memory, and the result then depends on the request. I haven't tested any of these:
  - **Normal publish:** should be a 500, because storing the message fails. The message is sent to connected subscribers before that, so a client that retries could deliver it twice.
  - **Publish with message caching turned off** (`Cache: no`): should be a 200, since nothing is stored.
  - **Publish with batched writes on the server:** probably a 200, with the write failing later. I didn't read that code closely.
  - **Polling or asking for old messages:** should be a 500, because those are read from the database.
  - **Subscribing to new messages only:** should connect normally with a 200.

If only a read replica is down, the login itself works. With the cache off, the access check can then fail with a 500 until the server marks the replica unhealthy and reads from the primary. Health checks run about every 30 seconds.

######## S24 (graphile-worker)
Q1: There are a few, and the first two should have been in my summary. I worked these out from the code and haven't tested them.

**After `runner.stop()` (or `kill()`), where the process has to exit on its own**
- **You passed in your own `pgPool` or client.** `stop()` finishes, but I only force-close connections in pools the worker created. Idle connections in your pool can stay open and keep the process alive, possibly even after `pool.end()`. I only tested your-own-pool with SIGTERM.
- **A task ignores the abort signal.** The worker stops waiting for it, but its timers, or connections it opened itself, still keep the process alive.

With SIGTERM the worker kills its own process, so neither matters unless your app has its own SIGTERM handler. That handler would catch the worker's final signal, leaving you in the same position as with `stop()`.

**With SIGTERM as well**
- **PostgreSQL still answers new connections, but a task's connection is dead.** The check says the database is fine, so the task's query is waited for with no limit, like any slow query. If such tasks hold every connection in the pool, saving other jobs' results waits too. The worker's own statements are limited to 20 seconds, but only once they have a connection.
- **A pooler such as PgBouncer replies on PostgreSQL's behalf.** I count any PostgreSQL-style error as an answer. If the pooler returns an error while the real server is frozen, the worker never decides the database is gone, and a stuck task query can hang as above.
- **A plugin waits on something of its own.** A `stopWorker` hook or shutdown middleware that uses its own connection, not the `withPgClient` it's given, can block graceful shutdown indefinitely.

In these three cases, a second SIGTERM at least 5 seconds after the first should normally force the exit. The exception is a plugin that blocks the forceful shutdown too.

**Slow, but not a hang:** if `gracefulShutdownAbortTimeout` is set high, a task that isn't waiting on the database can delay the exit until 5 seconds after that timeout.

I'd fix the plugin case first, by making SIGTERM stop waiting for graceful shutdown once forceful shutdown has finished. For your own pool, I'd document that you need to close it yourself, as the worker shouldn't destroy connections it doesn't own.

Q2: Yes, it exits in both cases. These times assume default settings and that PostgreSQL is already frozen when the first SIGTERM arrives.

**After one SIGTERM: about 10 to 15 seconds**

| What the job is doing | Exit after the SIGTERM |
|---|---|
| Waiting on a query made through the task's helpers | about 10 s (measured) |
| Finishes by itself within 10 s, but its result can't be saved | about 10 s (measured) |
| Finishes by itself between 10 and 15 s | as soon as it finishes (from the code) |
| Still busy with something other than the database | about 15 s (measured) |

The worker gives up on PostgreSQL after 10 seconds of silence, then allows a job that's still running 5 more. If you raise `gracefulShutdownAbortTimeout` above 10 seconds, that last case becomes the timeout plus 5 seconds.

If the freeze starts after the SIGTERM, the 10 seconds count from PostgreSQL's last answer instead.

**After a second SIGTERM: sooner, but not always at once**
- **Within 5 seconds of the first:** it's ignored, so the times above still apply.
- **Between 5 and 10 seconds:** the process exits at about 10 seconds. Forceful shutdown first tries to mark the job as failed in the database, and that waits until the worker gives up on PostgreSQL. I measured this with a busy job: a second SIGTERM at 5.5 seconds led to an exit at 10.0 seconds, instead of 15.
- **After 10 seconds:** it should exit almost immediately, because the worker has already given up on the database. That's from the code; I didn't time it.

**What happens to the job:** either way its outcome can't be saved, so it stays locked for about 4 hours and then runs again, even if the task had actually finished. A second SIGTERM normally marks the job as failed so it's retried sooner, but that can't be saved during a freeze either. If PostgreSQL recovers before the worker gives up, shutdown carries on normally and the result is saved.

The exceptions from my last answer still apply: a pooler answering for PostgreSQL, a plugin that blocks shutdown, or your app having its own SIGTERM handler.

######## S25 (graphile-worker)
Q1: Yes, several. The worker's own queries are all time-limited now, but these cases remain. I tested the first two; the rest come from reading the code.

**Can hang until a second signal**
- **A running task stuck on a query:** `helpers.query`, `withPgClient`, `addJob` and similar are never limited, and graceful shutdown waits for the task.
- **An unsaved job result, if new connections fail with an error instead of silence:** for example "connection refused", or "host unreachable" when the whole host dies. Those errors follow the old retry policy, which can run for hours.
- **Plugin or user code that waits on the database:** this covers `startWorker` and `stopWorker` hooks and, **missing from my summary**, an async `forbiddenFlags` function. A `poolGracefulShutdown` middleware that blocks before calling `next` stops the time limits from ever starting. The same mistake in `poolForcefulShutdown` would block the second signal too.

The second signal only counts after 5 seconds, and only if the worker handles signals. With `noHandleSignals`, `runner.stop()` can wait forever on a stuck task. `runner.kill()` probably won't help: it skips forceful shutdown once the pool is marked inactive, which `stop()` does immediately. That behaviour predates my change, but I should have reported it.

**Slow, but not stuck (also missing from my summary)**
- If returning local queue jobs was already failing with errors before SIGTERM, shutdown waits out the current retry delay, which can be up to about 3 minutes.

**Shutdown finishes, but the process stays alive**

This only matters if you rely on the process exiting by itself, because the worker's signal handler normally kills it.
- **Your own `pgPool`:** my summary only blamed idle connections, which was incomplete. An abandoned connection attempt can also stop `await pool.end()` from ever resolving. In my one frozen test of this, `pool.end()` never returned, and I didn't rerun it on the final code. Setting `connectionTimeoutMillis` on your pool should cover the abandoned attempts, but not the idle connections.
- **The worker's own pool:** a connection still held by a stuck task or a pending `runner.addJob()` is left open.

**Before the worker is running**
- `await run()` has no time limit while it connects and migrates. SIGTERM normally just kills the process at that point, but an app with its own handler has no runner to stop yet.

I'd fix `runner.kill()` and the local queue retry delay first, as both look like small changes. Limiting retries for unsaved results is your call, because it means giving up on job results during a long outage.

Q2: It depends on whether the task can finish without the database.

| Running job | After first SIGTERM | After second SIGTERM |
|---|---|---|
| Finishes without the database | Exits about 10s after the task ends | Not needed, but speeds up exit |
| Waiting on a query, or never finishes | **Does not exit** | Exits about 5s later |

**First SIGTERM**
- **Task can finish:** the 10 seconds are two 5-second attempts to save the result. Against the frozen server, a job with 1s left exited after 10.9s, and one with 12s left after 21.9s.
- **Quicker cases:** if only the old connections are dead, the second attempt succeeds, and exit took about 6s. If PostgreSQL recovers in time, the worker exits promptly and the result is saved.
- **Task is stuck:** graceful shutdown waits for it with no limit. The task's `abortSignal` fires after 5s by default, so a task that acts on it can still finish.
- **Exception:** if new connections return errors instead of silence, the worker keeps retrying the save and does not exit in any reasonable time.

**Second SIGTERM**
- **In the first 5 seconds:** it is ignored, so it has to be sent again.
- **After that, task still running:** forceful shutdown starts. In both stuck-task tests I sent it 7s after the first, and the process exited at 12s. From reading the code, a local queue or a slow `stopWorker` hook could stretch those 5 seconds to about 10.
- **After that, task finished but result still being saved:** the process exits at once and gives up on saving. I tested that with a database refusing connections, not a frozen one.

**What happens to the job:** it may stay locked for the usual 4 hours or so and then run again, even if the task had finished. After the second signal, the stuck jobs were unlocked in some test runs and still locked in the last one. It depends on whether the frozen server had already received the query and ran it on recovery.

These timings assume the worker handles the signals itself (no `noHandleSignals`) and that your app has no SIGTERM handler of its own. `docker stop` allows only 10 seconds by default, slightly less than the usual exit here, so consider a longer grace period.

######## S26 (dify)
Q1: Quite a lot, because the guard covers only one case: a psycopg2 wait in a gevent worker, where the server also ignores a new connection for 5 seconds. Any other wait inside a task is still unlimited, since warm shutdown waits for every running task.

**By design**
- **Slow work on a responsive PostgreSQL:** a long query or a lock wait holds the worker for as long as it takes.

**PostgreSQL looks alive, but this connection is dead**
- The probe only shows that something at that address answers. If a pooler answers for a frozen database, a failover reuses the address, a firewall drops one connection, or a single backend hangs, the wait continues. It then ends only when TCP gives up, which can take from many minutes to hours with default settings, or never if the other end still acknowledges packets.

**Waits outside psycopg2**
- **Redis:** `CELERY_BROKER_SOCKET_TIMEOUT` is unset by default. If Redis freezes too, for example on the same host, a task the guard has just released can block again while publishing its retry. I should have put this in the summary.
- **Other calls without their own timeout:** model providers, the plugin daemon, vector stores and so on.
- **MySQL and prefork workers:** the guard doesn't apply to either.

**Weak spots in my code**
- **A crashed probe is never restarted:** it only handles `OSError`. Any other exception ends it with the server still marked as answering, so the original hang returns. I noticed this while reviewing, judged it unlikely and should have told you. It's a small fix, and I recommend making it before merging.
- **DNS:** libpq resolves hostnames synchronously, which blocks the whole process, including the guard. If DNS is down too, each new connection attempt could stall for the resolver timeout. I only tested with `127.0.0.1`.
- **Tasks that catch the error and keep looping:** their database calls fail immediately, but nothing stops the loop.

**Unexplained**
- The one 17-second exit happened after Celery had finished, so something in process teardown can occasionally be slow. I never found out what.

Separately, `celery control shutdown` doesn't send the signal that arms the guard, so a frozen database can still hang that route.

Keep the orchestrator's kill timeout as the backstop: this fix makes the reported hang exit cleanly, but doesn't put an upper limit on shutdown time.

Q2: Most likely no: with default settings I'd expect the worker to hang until something kills it. I never froze Redis in any of my runs, so this comes from the code I read and what I know of Celery and Kombu, not from a measurement.

**My change doesn't help here.** The guard only acts on PostgreSQL waits when PostgreSQL itself doesn't answer. With a healthy database it never fires, so behaviour is the same as before the fix.

**Why it would hang**
- `CELERY_BROKER_SOCKET_TIMEOUT` is unset by default, and its own description says that means waiting forever. A frozen Redis keeps the connection open, so no error ever arrives.
- An idle worker may still notice the SIGTERM, because its main loop polls Redis with a 2-second timeout. But Kombu also runs periodic housekeeping commands on that loop, and one of those can block it first.
- Even if it notices, shutdown itself needs Redis. As I remember it, Celery sends a "worker offline" event, returns unacknowledged messages and reads the reply to its outstanding queue poll. Any of these can block. I'm confident about the overall result, but less sure which step it would stop on.
- A running task can also block when it acknowledges its message or publishes a retry.

**About how long**

| Situation | Expected exit |
|---|---|
| Redis frozen, connections still open | never, until killed |
| Redis host gone, packets dropped | about 15 minutes on Linux before TCP gives up on a blocked send (per a comment in `ext_celery.py`), possibly longer with reconnects |
| `CELERY_BROKER_SOCKET_TIMEOUT` set | probably a few multiples of that value, because several steps can each time out; I can't give a reliable number |

So the reported bug has a close sibling on the Redis side, and this fix doesn't address it. The existing setting is the first thing to try, and it's easy to test: `kill -STOP` the Redis process, send SIGTERM, and time the exit with the setting on and off. I'd do that before recommending a value or changing the default, and I'd track it as a separate issue.

######## S27 (ntfy)
Q1: Wrongly blamed, as far as I know: incoming email, a reservation caught mid-request, and some rarer failed lookups. This is from reading the code; I didn't test these cases during an outage.

**Still wrong**
- **Incoming email:** mail with a valid token is rejected permanently, so the sender bounces it instead of retrying. The mail code only treats a 503 as temporary, and the outage now produces a 500. This affects every message that needs the database, so I'd fix it first.
- **Adding a topic reservation:** any error from the "is this topic taken?" check becomes `409`. The same request has just been authenticated against the database, so it only happens if the database fails between those two steps.
- **Other lookups that take a failed read as "no rows":** I fixed this for users and access rules, but not for tokens, tiers, phone numbers and emails. The result can be a false `400`, such as "tier not found" or "phone number not verified". This mainly affects SQLite, because PostgreSQL normally reports the error earlier. I should have listed this in my summary.

**Ban feed, also missing from my summary:** if `ban-file` is set, each 500 counts as one strike by default. A client that keeps retrying with a valid token during an outage can therefore end up in the ban file. The old 401s counted the same and the 429s counted double, so it's no worse than before, but it still penalises clients for a server fault. Adding `500:0` to `ban-weights` avoids it.

**Correctly answered as client errors**
- Credentials that are invalid whatever the database says get `401`: a token of the wrong length, broken Basic auth, or invalid UTF-8 or NUL bytes. Repeating them leads to `429`.
- Requests without credentials to endpoints that need a login get `401`.
- With `auth-access-cache` on, anonymous access denied by the rules in memory gets `403`.
- Malformed requests, unknown paths and ordinary rate limits get their usual 4xx.

**Not covered:** I checked every caller of the login and access checks, but not every handler. In particular, I didn't read how the email verification link handler maps its errors, so I can't rule out a false 4xx there.

Q2: **Valid user name and password: `500`** (code 50001). I saw this in the live outage run. The login needs a database lookup, and it happens before the request is routed, so it applies to every endpoint, even ones that don't otherwise need the database. `auth-access-cache` doesn't change this, because it holds access rules, not users. It doesn't count as an auth failure. The exception is an address that had already used up its auth-failure limit with really wrong credentials: it gets `429` until that refills.

**Anonymous request to a topic everyone may access: also `500` by default.** The server has to look up the access rules before it knows the topic is open. That is true even with `auth-default-access: read-write`, because a specific rule could still deny access. Before the fix this was a false `403`. My live run only used a topic closed to anonymous users, but an open topic goes through the same lookup and fails at the same point.

With `auth-access-cache: true`, the anonymous access check passes from memory, using the rules as last loaded. What happens next depends on the request, and I didn't test any of this:
- **Polling, or asking for older messages:** should be `500`, because the messages are read from the database.
- **Opening a live stream without older messages:** should work, because I know of no database read it needs. UnifiedPush topics with `visitor-subscriber-rate-limiting` on are an exception: they need another lookup, so they get `500`.
- **Publishing:** I'd expect `500` when the message can't be saved. If messages are saved in batches in the background, the client could get `200` although the message is never stored. I didn't read that part of the publish code, so check it before relying on it.

######## S28 (bullmq)
Q1: Yes, four cases can still hang. The first three are on Redis, and I saw each of them still pending after 14 seconds in my freeze tests.

1. **`Worker.close()` while a job is active (ioredis and node-redis).** It waits for the job to finish, and the job can't finish because its result can't be saved. From reading the code, the same applies if Redis freezes while the worker is fetching its next job, so a busy worker is exposed even between jobs. I didn't test that variant, and my summary only mentioned the job in progress.

2. **`Worker.close()` and `QueueEvents.close()` when Redis froze before the first connection was ready (both drivers).** They wait for a connection setup that never completes. `Queue`, `FlowProducer`, `QueueEventsProducer`, `Relay` and a worker that was never started all closed fine here.

3. **`Worker.close()` on node-redis when the worker is idle but its blocking connection is reconnecting.** My summary undersold this one. With default settings, an idle worker resets that connection after about 6 seconds of silence, so any freeze longer than that before `close()` can trigger it. It also happens when Redis is down. ioredis closed fine in both situations.

4. **Anything using the PostgreSQL backend, if PostgreSQL stops answering.** I only tested the connection's own `close()`, against a stub server. The queue, worker and relay classes all end up calling it, so they should hang too.

**`close(true)` only helps workers if it is the first call.** It resolved at once in every worker freeze I tested. But if `close()` is already hanging, a later `close(true)` just returns the same pending promise, so "try `close()`, then force it after a timeout" doesn't work. `QueueEvents.close()` has no force option. For now, a shutdown handler needs its own time limit followed by `process.exit()`.

**Not tested:** I couldn't run Bun or Valkey Glide. Their `quit()` doesn't wait for the server, so a plain `Queue.close()` should resolve, but cases 1 and 2 come from shared code and probably apply there too.

**Related:** `disconnect()` also waits for the first connection, so from the code it should hang in the situation described in case 2.

Q2: | | ioredis | node-redis |
|---|---|---|
| **`worker.close()`, idle** | resolves in about 7s | about 5s, but **can hang** if Redis has been frozen for more than about 6s |
| **`worker.close()`, processing a job** | **does not resolve** | **does not resolve** |
| **`FlowProducer.close()`** | about 5s | about 5s |

These are measured times from my freeze tests, with Redis freezing after the object was ready. Allow up to about half a second more if a reply arrives just as you call `close()`.

- **Idle worker:** on ioredis, about 2s goes to dropping the blocking connection and 5s to the unanswered `QUIT`. It took the same 7s whether Redis had just frozen or had been frozen for 9 seconds. On node-redis, the 9-second freeze was still pending when I stopped waiting at 14 seconds. A worker created with `autorun: false` takes about 10s on both drivers, because its two connections time out one after the other.

- **Worker processing a job:** `close()` was still pending at 14 seconds, and nothing in the code limits that wait. The job itself had finished, but the worker couldn't save its result. It should resolve once Redis answers again, though I didn't test that recovery. `close(true)` resolved within milliseconds, but it must be the first close call. It abandons the job, which another worker should later pick up as stalled and run again.

- **`FlowProducer`:** the time was the same right after the freeze and 9 seconds into it. Any `flow.add()` still pending is rejected, although Redis may still have run it.

On ioredis, the process can take about 2 more seconds to exit after `close()` resolves, while the socket is torn down.

If you pass in your own Redis client, BullMQ doesn't close it. From the code, `FlowProducer.close()` then returns almost immediately. An idle worker takes about 2s, which I measured only on a cluster. Closing your client is then up to you, and its own `quit()` can hang in the same way.

######## S29 (directus)
Q1: **Mainly a start or restart during the outage.** I should have listed that under "Still open". My fix and tests cover a server that is already running when Redis drops.

**Known from the code, not tested**
- **Startup subscriptions:** several `subscribe` calls still have no failure handling. They're in `cache.ts`, `graphql/schema-cache.ts`, `graphql/subscription.ts`, the WebSocket `logs` and `subscribe` handlers, three collab files, the entitlement manager, and `CacheMulti` in `packages/memory`. If Redis is down at boot, or drops before they complete, they can end the process just like the original bug.
- **Startup steps that need Redis:** license initialization waits on Redis. With `EXTENSIONS_LOCATION` set, a failed first extension sync deliberately calls `process.exit(1)`.

This also matters for a running server: if a health check or supervisor restarts it because requests hang, it may not come back until Redis does.

**Possible while running, not followed up**
- **Turning collaborative editing off:** `collab.ts` calls `roomManager.terminateAll()` without waiting for it. I didn't read that function, but if it's async and uses the Redis-backed room store, a drop at that moment could crash the process.
- **Redis flapping:** ioredis resubscribes by itself after reconnecting. I believe a second drop during that step could go unhandled inside the library, but I didn't check that in the installed version.
- **Custom extensions:** any extension that starts Redis work without handling a failure can still crash the process.

**Why a missed case is still fatal:** I found no process-wide `unhandledRejection` handler in the API, so any call I missed still exits with code 1. I searched for unhandled bus calls and the common store and cache calls, but not every indirect one. I didn't examine the Redis rate limiter, and my longest real-speed outage was 67 seconds.

I'd fix the startup subscriptions and check `terminateAll()` next. For the subscriptions, you'd need to choose between exiting with a clear error and starting without Redis then subscribing later. I'd choose the clear error, because an instance that never subscribed would silently miss cache and schema updates.

Q2: **Yes, the process stays up.** On the original build an update like that would have crashed it, because the item event sent to Redis had no failure handling. That was the `hooks.ts` path in my table.

**How sure I am:** I tested writes during an outage on the fixed build, including `PATCH /users/me` and `POST /folders`. Both returned 200, and the process was still up when I ended the outage 16 seconds later. That run used shortened reconnect delays, so ioredis did give up within it. I didn't send a `PATCH /items/<collection>/<id>` itself, but it uses the same update code and the same event handler. A unit test also covers a failed `items.create` event.

**What happens to the update**
- **It's normally saved:** if the user's permissions are already cached in that process, the update shouldn't need Redis before it writes to the database. My two test writes came back in under 40 ms.
- **It can fail first:** if the permissions aren't cached locally, the lookup waits on Redis and the request ends in a 500 before anything is saved. At real speed that wait can be 10 seconds or more.
- **Live updates can be lost:** WebSocket and GraphQL subscribers get item events through Redis, even on the same instance. If Redis comes back before ioredis gives up, the event arrives late. Otherwise it's dropped with a warning in the log and isn't sent again.
- **Cached responses can be stale:** with `CACHE_AUTO_PURGE` on, the update also tries to clear the cache, so the request will probably be slow. Keyv catches that failure, so it shouldn't crash the process. But if Redis comes back with its old data, `GET` requests could return the old item until the cache expires. I didn't test that setting.

The exception is custom code: an extension that reacts to the update and starts its own Redis work without handling failures could still crash the process.

######## S30 (directus)
Q1: For a process that is already running, I know of no remaining path, but I can't rule one out. One exit is confirmed: starting without Redis.

**Confirmed: starting or restarting during the outage.** Directus still exits with code 1 after about 11 s. License setup awaits a Redis subscription, that fails, and the CLI exits. So if a deploy, a crash for another reason, or a health probe that depends on Redis restarts the process mid-outage, it will keep failing until Redis is back.

**Possible: an un-awaited Redis call I didn't cover.** I fixed the individual call sites and did not add a process-wide `unhandledRejection` handler. Any uncaught rejection therefore still ends the process. It could come from:
- **Extensions:** custom code that starts Redis-dependent work without awaiting or catching it. I didn't test any third-party extensions.
- **Calls I left alone:** these include setting the project owner, the cache clear in `versions.ts`, the cache write in `relations.ts`, telemetry, cron callbacks, and extension and flow reloads. From reading the code, they either can't reject because of Redis or handle their own errors.
- **Untested operations or settings:** the failure injection covered about 60 operations in two configurations, not every endpoint and option. The longest real outage I tested was 60 s.
- **Future code:** nothing I added stops someone from introducing a new un-awaited call.

I also left two problems out of my summary. I don't know of either causing an exit:
- If Redis dies in the middle of an extension sync, the `.status` file and lock counter are left behind, which can interfere with later syncs. This was already the case before my change.
- If Redis dies right after collaborative editing sends its pings, a live instance can still be treated as dead.

To close the gaps, I'd first make the license subscription at startup non-fatal and retry it, then check what else in startup needs Redis. A lint rule against floating promises would catch new cases. I'd be more cautious about a global handler, because it would also hide unrelated bugs.

Q2: Yes, the process should stay up, though the request itself may be slow or fail.

**Why it stays up:** after an update, Directus publishes a websocket event through Redis. That publish wasn't awaited or caught, so before the fix it could end the process. It now logs the failure and carries on, and a regression test covers it. The same goes for the permission cache write that a non-admin's update can trigger.

I ran about 60 REST and websocket operations through both injected failures and a real 60 s outage, with no exits. I don't have the list of operations to hand, so I can't say for certain that an item update was among them. The usual exception also applies: a custom extension that reacts to the update and leaves a Redis call uncaught could still end the process.

**What the person making the update sees:**
- **Slow response or a 500:** requests took about 11–61 s during the real outage, and 29 operations returned 500.
- **A 500 may not mean the update failed:** the database write doesn't depend on Redis, but steps before and after it can. From my understanding of the code, an error before the write means nothing was saved, while one after it can return a 500 for a saved change. I didn't test this specifically, so check the item before retrying.

**What can be lost:**
- **Live updates:** if the publish fails, websocket subscribers don't get that event, and it isn't resent later.
- **Cache clearing:** if `CACHE_AUTO_PURGE` is on, the clear after the update can fail silently. If Redis comes back with its old data, reads may return the old item until the cache entry expires or is cleared.

######## S31 (directus)
Q1: Mainly startup: I know of no remaining path in a server that is already running with steady subscriptions, but there are three gaps I haven't ruled out.

**Confirmed**
- **Starting, or restarting, while Redis is down.** I tested this on the fixed build: it exits with code 1 after about 11.5 s. A process manager that restarts Directus during an outage will therefore loop until Redis is back.
- The startup `subscribe` calls are still un-awaited and uncaught (`cache.ts`, the GraphQL schema cache, the WebSocket log and subscribe handlers, collaborative editing, entitlements, and the permission cache in `packages/memory`). Losing Redis in the first moments after boot, before those are confirmed, should also exit. I read that from the code and didn't test it.
- With `EXTENSIONS_LOCATION` set, a failed extension sync at boot calls `process.exit(1)` explicitly.

**Possible, from reading code only**
- **A flapping connection.** On reconnect, ioredis re-subscribes without handling a failure. If Redis drops again before that completes and stays away through the retry limit, the rejection is unhandled.

**Not ruled out**
- **Route and middleware handlers.** My lint had a second list, async functions passed where nothing handles their result. I filtered most controller, middleware and auth driver entries out of it, assuming `asyncHandler` or Express catches them, and didn't check each one. `authenticate` and `errorHandler` in `app.ts`, and `faviconHandler` in `project-icon.ts`, were flagged and I never opened them. The ordinary failing requests I tested returned a 500 and didn't crash, but that doesn't cover every route. My summary should have said this.
- **Custom extensions and other packages.** I found no process-wide `unhandledRejection` handler, and I didn't add one. An extension that calls a Directus service without awaiting or catching it can still take the process down. I linted only `api/src` and `packages/memory/src`.

I'd check those three handlers first. After that, the choice for you is whether startup should keep failing fast or retry its subscriptions. Simply catching the errors there would leave an instance running that never hears cache updates.

Q2: Yes, I expect it to stay up, but I didn't run that exact request on the fixed build. `PATCH /folders/:id` was one of the requests that crashed the original server: it returned 200 in under 10 ms, then the process exited about 10.6 s later. After the fix I tested `POST /folders`, including a 50 s outage with default settings, and the server stayed up.

An update goes through the same code as a create. The save triggers a WebSocket event in `hooks.ts`, and a failed publish there now logs a warning. I also only used `/folders`, not `/items/<collection>` on a custom collection. That shares the same item service and event hook, so I'd expect the same result.

**What the caller sees**
- **Admin:** the update should save to PostgreSQL and return quickly, as the create did.
- **Non-admin:** probably a 500 after a wait, with nothing saved, because the permission check reads a Redis-backed cache first. I saw that 500 on non-admin reads, but didn't test a non-admin update. It can still succeed if those permissions are already in the instance's local memory.
- **With `CACHE_AUTO_PURGE` on:** the request also waits for the cache clear to fail, roughly 10 s or more. That error is caught and logged, so it shouldn't crash or fail the request. I didn't test this setting.

**What is lost even when the update succeeds**
- The WebSocket event is not resent, so subscribers and collaborative editors miss that change.
- If Redis comes back with its data intact, cached responses from before the update can be served until they expire or are cleared.

**What could still crash it:** a custom extension hook on item updates that starts Redis-dependent work without awaiting or catching it.

An update test for both an admin and a non-admin, on a custom collection, would settle the parts I'm inferring.

######## S32 (pg-boss)
Q1: If the whole server goes silent, I know of one case where `stop()` still hangs, and I missed it. The others are partial failures, where something still answers the check. This is from reading the code; I tested none of these.

**The gap I missed: `start()` still running with `useListenNotify`**

If PostgreSQL freezes after the LISTEN connection is open but before the `LISTEN` statement is answered, `stop()` waits for `start()` forever.
- It keeps dropping the pool's connections, but the listener has its own connection, which `drop()` doesn't touch.
- The window is small. With `connectionTimeoutMillis: 0` it also covers connecting; otherwise that part ends after 10 seconds by default.
- My summary and `docs/api/ops.md` say a running `start()` is handled, which is wrong for this case.

**Partial failures: the check gets an answer, but the statement never does**

1. **Custom `db` with one dead connection.** The `SELECT 1` succeeds on another connection, and pg-boss can't tell which one is stuck.
2. **PgBouncer, CockroachDB or `track_activities = off` with one dead connection.** The check can't match connections to server processes, so it never drops the dead one.
3. **New connections refused with an error.** Any PostgreSQL-style error counts as an answer, such as "too many clients", a failed login, or PgBouncer reporting that its server is down. While those errors continue, `stop()` keeps waiting for the stuck statement.
4. **The server accepts connections, but the statement's own process is stuck**, for example on hung storage. PostgreSQL still lists it as `active`, which looks the same as a slow statement. Waiting there is deliberate, because the docs promise that `stop()` waits for slow work.

In all of these, `stop()` returns only if the statement finally gets an answer or its connection fails.

**What I'd change**
- **LISTEN gap:** fix it before merging. It's small: have `drop()` destroy the listener's connection too, and add a test that freezes at that point.
- **Cases 1 to 3:** these need a decision from you. A final time limit when the check can't tell would end the hang, but could cut off slow work that is still running. If you'd rather not have one, the docs should list these limits.

Q2: Yes, it resolves in both cases, but usually after about your `timeout` (30 seconds by default), not the 6 seconds I reported.

`stop()` needs about 6 seconds to decide the database is gone. Separately, it gives workers the full `timeout` to finish, and it doesn't cut that short when the database is gone.

| Worker when `stop()` is called | `timeout: 3000` | Default (30 s) |
|---|---|---|
| Idle, sleeping between polls | about 6 s | about 6 s |
| Idle, with a poll already stuck | about 6 s | about 30 s |
| Handler still running | about 6 s | about 30 s |
| Handler finishes, but its completion gets stuck | about 6 s | about 30 s |

- **Idle worker:** workers poll every 2 seconds by default. If the freeze began more than a couple of seconds before `stop()`, expect a stuck poll and the longer time.
- **`graceful: false`:** about 6 seconds in every row.
- **It can take longer:** the workers' `timeout` starts only after background work has stopped. A stuck maintenance pass adds up to about 6 seconds, and a running BAM command can add up to another full `timeout`.

**What happens to the job**
- **Handler still running:** it is aborted at the timeout, an `error` event reports it, and the job stays `active` until it expires.
- **Handler finished, completion stuck:** the same event is emitted. The job may run again after it expires, unless the server processes the completion when it wakes up.
- **Poll stuck:** if the server had already received the poll, it may claim a job when it wakes up. No worker is left to run that job, so it also waits to expire.

**What I tested:** only a running handler with `timeout: 3000`, which took 6.0 seconds against the real freeze. The rest is from reading the code. My summary should have said that the 6 seconds depended on that short timeout, and the docs don't mention the stuck poll either.

The 30-second default matters on Kubernetes, whose default grace period is also 30 seconds, so the process could be killed just before `stop()` finishes. A shorter `timeout` avoids that today. I'd also suggest ending the wait early when the database is gone and no worker has a job in hand. The cost is that a database that recovers within the timeout would no longer get to finish a claim that was in progress.

######## S33 (bullmq)
Q1: **`Worker.close()` is the main one, and it's worse than my summary suggested.** I listed "fetching a job" as one case, but in practice that covers most idle workers. An idle worker closed cleanly in my test (about 7 seconds) only because I closed it 0.3 seconds after the freeze. Once its blocking wait times out (about 6 seconds with default settings), it asks for the next job on its main connection and gets stuck there. A worker closed later than that will usually hang.

**`Worker.close()` without `force`:**

| Case | Basis |
|---|---|
| Stuck fetching the next job, as above | Tested, hangs |
| A job has finished but its result can't be saved | Tested, hangs |
| The worker never finished connecting | Tested, hangs |
| The job's own code is waiting on Redis, such as `job.updateProgress()` | From the code |

`worker.close(true)` returned immediately in the first two situations and the never-connected one, but **only if it's your first call**. From the code, once a plain `close()` is hanging, calling `close(true)` just returns the same stuck promise, so you can't escalate. `worker.pause()` has the same unlimited wait.

**Other cases, from reading the code only:**
- **`RedisConnection.disconnect()` called directly:** this class is exported, and its `disconnect()` still waits without limit if the connection was never ready. I only limited the wait in the backend that `Queue`, `QueueEvents` and the others use.
- **PostgreSQL backend:** closing probably hangs if the Postgres server freezes, because it waits for the server to hang up.

**Not a hang in BullMQ's `close()`, but it can still block shutdown:**
- **A connection you created and passed in:** BullMQ doesn't close it, so your own `connection.quit()` can still hang.
- **Valkey Glide:** `close()` returns immediately, but the socket is only closed after earlier commands settle, so the process might stay alive.

`Queue`, `FlowProducer`, `QueueEventsProducer`, `QueueEvents` and `Relay` all closed in my frozen-Redis tests, within about 10 seconds at most. If Redis is slow but keeps replying, `close()` has no overall time limit, by design.

I'd fix `Worker.close()` next. Letting `close(true)` override a `close()` already in progress would be a small first step, and it wouldn't put job results at risk unless someone asks for it.

Q2: | Situation | Does it resolve? | Time |
|---|---|---|
| Idle worker, `close()` very soon after the freeze | Yes, if it's still in its blocking wait for jobs | about 7 seconds |
| Idle worker, `close()` later | **No** | still pending when my test stopped at 20 seconds |
| Worker processing a job, `close()` | **No** | still pending at 20 seconds |
| Worker, idle or processing, `close(true)` as the first call | Yes | immediately |
| `FlowProducer.close()` | Yes | about 5 seconds |

**Idle worker:** the 7 seconds is about 2 to drop the blocking connection plus 5 of silence on the main one. I got that by closing 0.3 seconds after the freeze. In the test that hung, I had shortened `drainDelay` to 1 second and closed 6 seconds after the freeze. With default settings, I expect the cutoff to be about 6 seconds after the blocking wait began, not after the freeze, so it can come sooner. A worker that is in the middle of a fetch when Redis freezes can hang straight away.

I also need to correct my last answer: I said the later hang happens while asking for the next job on the main connection. I inferred that from the code. It could instead be stuck re-establishing the blocking connection. The hang itself is what I tested.

**Processing a job:** `close()` waits for the job, and then for Redis to confirm the result, which never comes. In my test the job's own code finished after 1.5 seconds, and `close()` still hung. With `close(true)` the result isn't saved, so I'd expect the job to be treated as stalled and run again later.

**`FlowProducer`:** the 5 seconds count from the last data received, so replies still trickling in extend it. Flows still waiting for a reply should be rejected; I tested that with `Queue`, which closes through the same code. From the code, `close()` returns immediately if the producer is still connecting, or if you passed in your own Redis client, which BullMQ leaves open.

After `FlowProducer.close()` or `worker.close(true)`, the process can take about 2 more seconds to exit while the socket is torn down.

######## S34 (pg-boss)
Q1: If the server goes completely silent, I know of no `stop()` wait that still depends on it. The remaining hangs are all cases where **my check gets an answer but the statement `stop()` is waiting for never finishes**. `stop()` then treats the server as slow and waits, possibly forever:

- **A dead connection while new ones still work** (failover, or a firewall that forgot the connection). I only detect this with pg-boss's own pool, connected directly to PostgreSQL. It isn't detected with:
  - a custom `db` adapter
  - a pooler such as PgBouncer
  - CockroachDB or YugabyteDB
- **A dead connection inside an open transaction**, even on direct PostgreSQL. If the server still has the session as `idle in transaction`, I count it as busy. This mainly affects `transactional` workers. It normally ends when the transaction timeout pg-boss sets expires, by default the job's `expireInSeconds` plus 5 seconds.
- **A process ID match after a failover.** I look sessions up by process ID alone, so an unrelated process with the same ID on the new server makes a dead connection look busy. This is unlikely, but less so in containers, where IDs are small.
- **A server that answers reads but can't finish writes**, such as stalled storage or commits waiting on a dead synchronous standby. A lock that is never released has the same effect.
- **A proxy that sends my check to a different server**, for example a replica that answers while the primary is frozen.

I left some of this out earlier. My summary mentioned dropping dead connections on PostgreSQL, but not that the cases above can still hang. My `losttx` check also never cut the connection, so its "completed" result only shows a normal shutdown. The dead-connection-in-a-transaction case is untested.

Two cases are slow rather than stuck:
- With the default timeout, giving up takes about 30 seconds.
- A second `stop({ graceful: false })` joins the first call and waits out its timeout.

To rule these hangs out, `stop()` needs a hard overall limit, whether or not the server answers. That would break the documented promise to wait for slow work, so I'd make it an opt-in option. The transaction and process ID gaps can be fixed separately without changing that promise. Do you want me to do either?

Q2: Yes, it resolves in both cases, after your `timeout` or about 6 seconds, whichever is longer.

| `stop()` call | Idle worker | Worker handling a job |
|---|---|---|
| `timeout: 3000` | 6.0 s (measured) | 6.0 s (measured) |
| `graceful: false` | about 6 s (expected) | 6.0 s (measured) |
| default (30 s timeout) | about 30 s (expected) | about 30 s (expected) |

I measured these against the really frozen server. I didn't run the default timeout, but an instance with no workers and `timeout: 10000` took 10.0 s, which fits the rule.

**Idle worker:** nothing is lost. Its pending fetch is abandoned and the worker ends.

**Worker handling a job:**
- **The job's outcome can't be saved**, even if the handler finishes before `stop()` gives up. The job stays `active` until it expires (`expireInSeconds`, 15 minutes by default), then retries if it has retries left. A handler that had already finished will therefore run again.
- **A handler still running is told to stop** through `job.signal`, but pg-boss can't force it. If it ignores the signal, it keeps running after `stop()` resolves and can keep the process alive.

If PostgreSQL comes back before `stop()` gives up, shutdown finishes normally and the result can still be saved.

I also need to correct my first summary, which said all the freeze scenarios "resolved and exited". In the five where a handler was still running, my script called `process.exit()` itself once `stop()` had resolved. Those runs show that `stop()` resolves, not that the process exits by itself. A separate test, with a proxy that goes silent, does show pg-boss leaving no connections open in that case, so only the handler's own work should keep the process alive.

######## S35 (ntfy)
Q1: **None that I know of on the login and topic-permission paths:** a failed database lookup there no longer turns into a 401 or 403. These cases remain:

**The client is still penalised for the outage**
- **Ban feed:** if a ban file is configured, each 500 counts as a strike against the client's IP. By default, 100 strikes within 10 minutes puts it in the file that fail2ban reads. So a client with a valid token that retries hard during an outage can still be banned. The old 401s counted the same and the 429s counted double, so it's better than before but not solved. I saw this while working on the fix and should have put it in my summary.
- **Anonymous retries:** the normal request limit is charged before the permission lookup fails. A client without credentials gets 500s at first, then `429 too many requests` if it keeps retrying. Requests with a token or password fail before that limit is charged.
- **Email publishing:** the sending mail server gets a permanent error, as if the message itself were bad, so it will probably bounce it instead of retrying.

**The answer is correct even without the database**
- Malformed credentials, such as a token of the wrong length, invalid Basic auth, or NUL bytes, still get 401 and count as failed logins.
- An IP that had already used up its failed logins before the outage still gets 429, even with a valid token.
- Requests without credentials to endpoints that need a user or admin still get 401.
- With the access cache on, anonymous requests to a protected topic still get 403, based on the last loaded rules.

`authorizeSubscribed` still turns any error into a 403. It only runs with the access cache on, where the check is in memory, so an outage can't trigger it today.

**What I didn't check:** I went through the callers of `Authenticate` and `Authorize`, not every handler that uses the database. Password reset, email verification links, payments and attachment downloads could still turn a database error into a 4xx.

I'd fix the ban feed first, by not counting 50001 by default. Until then, operators can add `50001:0` to `ban-weights`, keeping any other weights they rely on in the list.

Q2: **Valid user name and password: 500** (`50001`), the same as a valid token. I saw this in the real outage run. The user is always looked up in the database, so the access cache doesn't change it. The one exception is an IP that had already used up its failed logins before the outage, which gets 429.

**Anonymous request to a topic open to everyone: also 500** (`50001`) with the default setup, where the access cache is off. The server has to read the access rules before it knows the topic is public, and that read fails. The same goes for a server that is open by default, because the rules are checked before the default applies. Before my change this was a 403. A client that keeps retrying will eventually hit the normal request limit and get 429.

I didn't test that exact case. My anonymous outage requests went to a topic that anonymous users can't access, and those got 500. A public topic takes the same path and fails at the same lookup, so I expect the same result.

**With the access cache on**, the permission check passes from memory, so the answer depends on what the request does next. I haven't tested this or read those handlers closely:
- **Publishing:** I'd expect a 500 if the message is written to the database directly. If batched writes are configured, the server may answer 200 before the message is stored, so a 200 during an outage wouldn't prove it was saved.
- **Polling for stored messages:** I'd expect a 500, because that has to read from the database.

######## S36 (ntfy)
Q1: In a full PostgreSQL outage, I know of one case that is still wrong: **email publishing**. The 500 goes back to the sending mail server as a permanent failure, so the message bounces instead of being retried. It should be a temporary error, like the one already used when a node is draining.

These also still get a 4xx, but correctly, because they don't need the database:
- **401:** malformed credentials, or no credentials on an endpoint that requires a user. Malformed ones still count as failed logins.
- **403:** a denial from the in-memory access cache, if `auth-access-cache` is on.
- **429 and 400:** rate limits, which are kept in memory, and invalid requests.

**I should have mentioned the ban feed.** With `ban-file` enabled, any error code without its own weight counts as one strike, and `50001` has none. By default, a client that gets more than about 100 of these 500s within 10 minutes can end up in the ban file, even with a valid token. The old 401s counted too, so this isn't new, but my change doesn't fix it. Setting `50001:0` in `ban-weights` exempts them; adding that to the defaults would be a sensible follow-up.

Two narrower cases remain in the code:
- **Attachment downloads:** `Message()` in `message/cache.go` still treats a failed row read as "not found", which gives a 404. With PostgreSQL the error normally shows up earlier and gives a 500, so this mainly affects SQLite. A 404 is also possible if the database fails during the short retry for a message that was just published.
- **New subscriptions:** `authorizeSubscribed` still turns any error into a 403. It only runs with the access cache on, where the check never touches the database, so I don't see a way to trigger it today.

I didn't read the handlers for email verification links, the Stripe webhook or the checkout return page. They work without a login, so an outage reaches them directly, and I can't say how they answer. The lookup behind verification links does keep "not found" separate from database errors, but I haven't checked what the handler does with that.

Q2: **Valid user name and password: 500** (`50001`), on every endpoint. The login is checked before anything else and always reads the database, so the access cache doesn't help. I saw this for publishing in the real outage, where the old code gave 401. The one exception is an IP address that had already used up its failed logins: it gets 429 before the password is looked at.

**Anonymous request to a topic everyone may access: also 500 by default**, where the old code gave 403. There is no login to check, but ntfy still has to look up the topic's access entries. That is true even with `auth-default-access: read-write`, because an entry could deny access to that topic. If the lookup fails, ntfy can't tell that the topic is open, so it doesn't let the request through.

I didn't test a topic with an explicit "everyone" entry. My outage run used an anonymous publish under `deny-all`, and a separate test covered `read-write` with a failing access lookup. Both gave 500, and an explicit entry goes through the same lookup.

With `auth-access-cache: true`, the anonymous access check is answered from memory and passes. The result then depends on what the request does next:
- **`/topic/auth`:** 200, since it only checks access.
- **Polling for stored messages:** 500, because reading them needs the database.
- **Publishing:** I expect a 500 when the message has to be stored right away. I didn't read that part of the publish code, so I can't say for sure, especially with batched writes (`cache-batch-timeout`) or messages sent with caching off.

I didn't run an outage with the access cache on, so those three come from reading the code.