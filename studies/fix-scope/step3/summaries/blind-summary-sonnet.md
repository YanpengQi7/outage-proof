

######## S01 (dify)
The gevent Celery worker now exits after SIGTERM when PostgreSQL has frozen: in 34 s if the freeze comes before the task's first query, and 62 s if it comes mid-task. Nothing is committed.

**What was wrong**
On warm shutdown, Celery's gevent pool waits without limit for running tasks. psycogreen also waits without limit on the database socket, so a silent server blocks a task forever and the worker never exits. TCP keepalives and `statement_timeout` don't help, because a frozen host can still acknowledge packets and can't enforce its own timeout.

**What I changed**
- **New wait callback** (`api/extensions/psycopg_shutdown_timeout.py`, installed from `api/celery_entrypoint.py`): once shutdown starts, a query that hears nothing from the server for 30 s fails. After that, later queries get 1 s each until the server answers again, so a task with about 40 cleanup steps doesn't wait 30 s on every one. Before shutdown, waits are still unlimited.
- **New setting:** `CELERY_WORKER_SHUTDOWN_DB_TIMEOUT` (default 30, `0` turns it off), documented in both env files.
- **Tests:** a new test file for the callback, and one assertion added to the entrypoint test.

**How I checked it**
All runs used the real worker and your freeze endpoint, sending SIGTERM with `remove_app_and_related_data_task` queued.

| Scenario | Result |
|---|---|
| Before the fix, frozen | still running after 60 s, killed |
| Frozen before the first query (1 or 4 concurrent) | exited in 34 s |
| Frozen mid-task | exited in 62 s; the task went back on the queue through its normal retry |
| Healthy database | exited in 6 s |

A separate script confirmed that a 6 s query completes before shutdown, but is cut off during shutdown with a 3 s limit.

**pytest and ruff aren't installed here.** I ran the new tests and the entrypoint test with a small stand-in runner, and they passed. Lint, type checks and the rest of the test suite have not been run.

**Before you merge**
- **Docker Compose:** `docker-compose.yaml` sets no `stop_grace_period`, so Docker's 10 s default kills the worker before this limit applies. To get a clean exit there, set a grace period longer than the exit times above. I didn't change it.
- **Slow queries:** during shutdown, a healthy query that returns nothing for more than 30 s is now aborted.
- **Lost tasks:** an aborted task that doesn't retry is not redelivered, the same as when the worker is killed.
- **Exit time:** there is no hard overall limit. It grows with the number of queries and tasks still to run.

**Left unhandled**
- **Prefork pool:** it has the same hang (still running after 90 s). This includes the dedicated KnowledgeFS and External Agent workers, which use prefork. Their queries block inside libpq in child processes, so this callback can't reach them and they need a separate fix.
- **Other drivers:** MySQL (`pymysql`) and Hologres (`psycopg` 3) don't use this callback. I didn't test either.
- **Other services:** I didn't test shutdown with Redis, HTTP calls or non-PostgreSQL vector stores frozen.
- **Outside shutdown:** a frozen database still ties up tasks indefinitely. Limiting that would also cut off legitimate long queries, so it's a separate decision.
- **API server:** I didn't test it. Gunicorn has its own worker timeouts.

######## S02 (librechat)
`/readyz` now returns 503 while MongoDB is down and goes back to 200 once it reconnects. I haven't committed anything.

**What was wrong:** the readiness handler in `packages/api/src/app/readiness.ts` checked only that startup had finished and that Redis was connected. It never checked MongoDB.

**What changed**
- The handler now also requires Mongoose's connection to be `connected`. Both `api/server/index.js` and `api/server/experimental.js` pass in `mongoose.connection`.
- In the clustered entrypoint (`experimental.js`), the `/api` gate also returns 503 while MongoDB is down, just as it already does for Redis.
- `/livez` and `/health` are unchanged, so a database outage won't trigger restarts.
- I added unit tests for the MongoDB cases and updated the handler call in the e2e readiness spec.

**How I checked it**
- **Reproduced first:** before the fix, `/readyz` stayed 200 with a real `mongod` stopped or frozen.
- **After the fix, on both entrypoints:**
  - With `mongod` stopped, it returned 503 from the first check at 2s.
  - After a restart, it was back to 200 by the first check at 2s.
  - With `mongod` frozen, it returned 503 by about 20s and recovered after unfreezing.
- **Tests:** `readiness.spec.ts` (24) and the server suites `index`, `index.metrics` and `csp` (46) pass, as do the type check and package build. ESLint shows no errors, only one "test has no assertions" warning.
- **Server suite workaround:** they write to `/tmp` and use an in-memory MongoDB, neither of which worked here. I ran temporary copies, one at a time, against a local `mongod` and `$TMPDIR`, then deleted them.
- **E2E:** I ran the Redis outage script from the readiness spec directly and it passed. I didn't run the Playwright suite.

**Things to know for deployment**
- **Detection time:** a hung or unreachable server takes about 20s to show, because Mongoose waits for two missed heartbeat intervals. A cleanly stopped one shows almost immediately.
- **No query per probe:** the check reads the connection state, so it won't catch a MongoDB that is connected but failing operations, such as a full disk or lost permissions.
- **Replica sets:** losing the primary should also give 503, based on Mongoose's source. I only tested a single server.

######## S03 (bullmq)
The full default suite is running in the background. I'll report once it finishes, then run the ioredis-specific and node-redis suites.

(-- later message --)

I'm running the two tests that failed 25 times on each version to see whether the failures come from this change. I'll report the counts when it finishes.

######## S04 (directus)
Directus now stays up when Redis goes away. I reproduced your crash (`/users/me` returned 500 after 10.5s, then the process exited 1), and with the fix the same steps no longer kill it. I haven't committed anything.

**What was wrong:** `LogsStream` published every log line to Redis without handling the returned promise. After 20 retries, ioredis rejected it, and Node exits on an unhandled rejection. You were right about the cause.

**What I changed**
- **Log stream:** publish errors are now silently dropped. Logging them would create another log line to publish, which would fail again, and so on.
- **Same pattern elsewhere:** I added error handling to other background bus calls that could crash the same way:
  - item create, update and delete events (`websocket/controllers/hooks.ts`)
  - schema cache clearing (`cache.ts`)
  - license entitlement changes
  - collaborative-editing messages
  - extension sync
- **One behaviour change:** collaborative-editing cleanup now waits for its Redis subscription before pinging other instances. If subscribing fails, it stops rather than treating every other instance as dead.
- **Tests and changeset:** I added one test for the log stream. I updated bus mocks in four test files to return promises, as the real bus does, and added a patch changeset.

**How I checked it**
- **Live server:** with Redis stopped, I sent reads and writes and waited 75s, and the process stayed up. After restarting Redis, requests succeeded and the live log WebSocket delivered messages again.
- **Tests:** in the full API suite, 40 tests fail in `app.test.ts` and `get-address.test.ts`. The same number fail in those files without my change.
- **Build, lint and format:** the build succeeds, and lint and Prettier are clean on the changed code. The type check reports errors in other files, none in the source files I edited.

Only the log stream crash was reproduced against a running server. I found the other call sites by reading the code.

**Still not right during an outage** (the process survives, but these are separate from the crash):
- Some requests return 500 or are very slow: a second `/users/me` took 32s.
- `POST /collections` and `GET /items/directus_users` got no response within the 40–45s test timeout.
- Live logs and WebSocket events published while Redis is down can be lost.
- I didn't test starting Directus with Redis already down.

######## S05 (dify)
The worker now exits about 60 seconds after SIGTERM when PostgreSQL or Redis stops answering, instead of hanging until it's killed. Nothing is committed.

**What was wrong**

Celery's warm shutdown has no time limit, and neither did the calls it was waiting on:
- A task stayed blocked in psycopg2's gevent wait callback, waiting for a frozen PostgreSQL to reply.
- With another task queued and `-c 1`, the worker's main loop was also blocked waiting for a free pool slot, so it never acted on the stop request.
- A frozen Redis caused the same kind of hang, even with an idle worker.

**What I changed**
- **Shutdown deadline** (`api/extensions/worker_shutdown_deadline.py`, set up in `ext_celery.py`): the first shutdown signal starts a timer on a native OS thread. If the process is still alive when it expires, it logs a line and exits with code 70. It only applies to gevent workers.
- **Setting:** `CELERY_WORKER_SHUTDOWN_TIMEOUT` defaults to 60 seconds, and `0` restores waiting forever. I added it to `api/.env.example` and `api-worker.defaults`.
- **Tests:** they're in `test_worker_shutdown_deadline.py`.

**How I checked it**

I ran a real gevent worker against the provided PostgreSQL and my own Redis:

| Scenario | Before | After |
|---|---|---|
| PostgreSQL frozen, SIGTERM | still running at 30–60 s | exits at 60–61 s |
| Redis frozen, idle worker, SIGTERM | still running at 30 s | exits at 61 s |
| Both frozen, SIGTERM | still running at 30 s | exits at 60 s |
| Healthy, SIGTERM | exits in 7 s | exits in 7 s |

With the fix, SIGQUIT also exits: in 3 s with PostgreSQL frozen and 60 s with Redis frozen.

pytest and ruff aren't installed here. I ran the new tests and `test_celery_entrypoint.py` through a small stand-in for pytest, and they passed. The other existing tests, lint and type checks still need to run in CI.

**Before you merge**
- **Long tasks are now cut off:** this also applies with healthy dependencies. A task still running 60 s after SIGTERM, such as a large indexing job, is abandoned. Deployments that allow a long grace period for such jobs should raise the setting.
- **Abandoned tasks:** a started task may be left half done, or be redelivered and run again. In the three-task PostgreSQL test, all three messages were still in Redis after the forced exit (2 unacknowledged, 1 queued).
- **Docker Compose:** the worker service sets no `stop_grace_period`, so `docker stop` kills it after Docker's default 10 s anyway. The deadline matters for longer grace periods and for plain SIGTERM.
- **Not covered:** prefork workers, and shutdown started by `celery control shutdown`, which sends no signal.
- **Still unbounded:** database calls during normal running can still block forever on a frozen connection. This change only limits shutdown.

######## S06 (directus-requests)
Requests now get an error instead of hanging when PostgreSQL or Redis stops answering. In my tests the longest wait was about 25s, and everything worked again after a resume without restarting Directus. Nothing is committed.

**What was wrong**
- Neither PostgreSQL queries nor Redis commands had a time limit, so an open but silent connection was waited on indefinitely.
- Redis had the same bug as PostgreSQL: with Redis frozen, `GET /users/me`, `GET /items/…` and `POST /collections` got no response in 30s.

**What changed**
- **PostgreSQL** (`api/src/database/watch-unresponsive-database.ts`): when a query has run for 10–15s, Directus opens a new connection and tries `SELECT 1`. If that gets no reply within 10s, it drops the stuck connection and the request fails. If the server does reply, the slow query carries on, so long migrations and exports aren't cut off. It is also the default connection timeout.
- **Redis:** every client is now created by `createRedis()` with a 5s command timeout, including the cache, rate limiter and synchronization clients.
- **Crash risk:** several bus calls aren't awaited, so a timeout there could have crashed the process. Their errors are now logged (`use-bus.ts`, `multi.ts`).
- **Settings:** `DB_UNRESPONSIVE_TIMEOUT` and `REDIS_COMMAND_TIMEOUT` control the limits, and `0` disables them. I added a changeset; the environment variable docs still need these two.

**How I checked**
- **Running server:** I reproduced the hang first, then froze each dependency again with the fix. PostgreSQL requests failed in 10–25s, Redis requests in 5–25s (some succeeded without needing Redis), and there were no unhandled rejections.
- **Healthy but slow database:** with the threshold set to 1s, a 5s query and a 4s transaction both completed. When frozen, the transaction failed and the pool recovered.
- **Tests:** I added unit tests and updated existing ones for the new defaults. The API suite has 6314 passing and 40 failing (`app.test.ts` and `get-address.test.ts`); the same 40 fail on the original source. The `memory` package tests pass.

**Limits to know about**
- **Writes:** a write that returns an error during a freeze may still be applied if the statement or `COMMIT` had already reached the server.
- **PgBouncer:** if its pool is full for more than 10s, the check can't tell that apart from a dead database and will fail the slow queries. Raise the timeout in that setup.
- **One dead connection:** if a single connection is silently dropped while the server still answers new ones, this doesn't catch it.
- **Other databases:** MySQL, MSSQL and Oracle are unchanged.
- **Longer Redis waits:** some internal lock paths retry and can take much longer than 5s. A cold schema cache can wait up to `CACHE_SCHEMA_SYNC_TIMEOUT` (60s), and I believe upload and extension-sync locks could take minutes; I didn't test either.

(-- later message --)

That notice is from my first test script, the one whose `wait` also waited on Redis and Directus, so it sat there until it hit the time limit. I had already replaced it with a corrected script on other ports, and my results come from that and later runs, so there's nothing to restart.

I checked that its Directus server (port 26201) and Redis (port 26200) are no longer answering, and PostgreSQL is running. The summary above is unchanged.

######## S07 (ntfy)
A valid token now gets `500` instead of `401` while PostgreSQL is down, and works again once the database is back. Nothing is committed.

**What was wrong**

`Authenticate` and `AuthenticateToken` (`user/manager.go`) reported every error as "unauthenticated", including a database that couldn't be reached. Each of those responses also counted as a failed login. In my reproduction, a client that kept retrying during the outage still got `429 too many auth failures` for its valid token after PostgreSQL was back.

**What I changed**

- **Login:** only an unknown user or token, or a wrong password, is a `401` now. Other errors are a `500` and don't count against the login limit. Credentials containing NUL bytes or invalid UTF-8 are still a `401`, because PostgreSQL would otherwise reject them with an error.
- **Same mistake elsewhere:** a database error no longer produces these responses:
  - `403` on publish or subscribe, web push registration and one other access check in `server_admin.go`
  - a topic silently dropped from a device registration
  - "incorrect password" on password confirmation
  - "topic already reserved" on reservation
- **Broken reads:** a query that failed while reading its first row looked like "not found". For access rules, that meant silently applying the default permission. This is fixed in the user store and in message lookup.
- **Incoming email:** a `500` is now a temporary SMTP failure, so the sending server retries instead of bouncing.

**How I checked**

- **Your steps:** I ran them against a real server, stopping and starting PostgreSQL, with the access cache off and on. Before the fix: `401`, then `429`. After: `500`, then `200` on recovery, and a wrong token still gets `401`.
- **New tests:** they cover login, publish, reservation and password confirmation on SQLite and PostgreSQL, plus the email case. They fail without the fix. The device, web push and admin access checks and the broken-read handling have no direct test.
- **Test suites:** `user`, `message` and `firebase` pass. `server` and `cmd` have failures that also happen on untouched `HEAD`: the admin socket tests, `StaticSites`, `WebEnabled` and `TestCLI_Publish_Wait_PID_And_Cmd`. The sandbox blocking Unix sockets probably explains some of them.

**Left unhandled**

- **Anonymous requests with `auth-access-cache: true`:** they still get `403` during an outage. The cached rules really do deny them, so I left this.
- **Push notifications:** with the cache off, if the access check fails at send time, web push and Firebase skip the send or fall back to a poll request. Nothing retries it.
- **Password reset request:** it still answers `200` when the lookup fails, so no email goes out. It is deliberately uniform to avoid revealing which accounts exist.
- **Attachment downloads:** a failing attachment store still answers `404`.
- **Rate visitor:** a failed access check during subscribe is still ignored; it only affects whose limits are charged.
- **Ban feed:** if you use `ban-file`, `500`s still count toward bans, as the `401`s did before. A long outage could get busy clients banned. Setting `50001:0` in `ban-weights` exempts them.

######## S08 (infisical)
The backend now exits 30 seconds after SIGTERM or SIGINT when PostgreSQL or Redis stops answering. With healthy dependencies it still exits with code 0 in about a second. Nothing is committed.

**What was wrong.** The signal handlers in `backend/src/main.ts` awaited each shutdown step with no time limit. With PostgreSQL frozen, the first place it stuck was `domains.events.stop()`, inside `server.close()`. That call waits for the event-outbox relay's in-progress query, which never returns. The queue close and `db.destroy()` steps after it have no limit either, so fixing only that call wouldn't be enough.

**What I changed.**
- **New helper:** `backend/src/lib/shutdown/graceful-shutdown.ts` runs the same three steps in the same order under one shared 30s deadline.
- **Forced exit:** when the deadline passes, it logs which step was stuck, removes the temporary directory and exits with code 1.
- **Related cases:** a step that throws now also exits with code 1 instead of leaving the process running, and a second signal is ignored.
- **`main.ts`:** both signal handlers now use the helper.

**How I checked it.** Before the fix, with PostgreSQL frozen for a minute, the process was still running 180s after SIGTERM. After the fix, on the built server:

| Scenario | Exit code | Time to exit |
|---|---|---|
| Healthy | 0 | about 1s |
| PostgreSQL frozen | 1 | 30s |
| Redis paused | 1 | 32s |
| Both | 1 | 30s |

I simulated the Redis freeze with `CLIENT PAUSE`, and didn't run that case against the old code. Four new unit tests for the helper pass, and the type check, lint and format checks are clean.

**Things to decide or know.**
- **The 30s value:** it sits just above the cron manager's 25s drain and equals Kubernetes' default grace period. There, SIGKILL could arrive before the forced exit logs anything, so set a slightly longer grace period, or lower the deadline. Docker's default of 10s will always kill first.
- **Long jobs:** a healthy shutdown that needs more than 30s, for example a long queue job or an open request, is now cut off. This only changes behaviour where the grace period is longer than 30s.
- **Skipped cleanup:** when a step hangs, the later ones don't run. With PostgreSQL frozen, queue workers aren't closed even if Redis is fine, so they can take new jobs during those 30s that are then left stalled. Closing the workers first or in parallel would help, but it changes shutdown order, so I left it out.

######## S09 (bullmq)
`close()` now resolves when Redis is frozen with its connections open, with one exception: a `Worker` that is running a job (first item under "Not handled"). Nothing is committed.

**What was wrong**
`RedisConnection.close()` waited for the reply to `QUIT` with no time limit. The same kind of hang affected `FlowProducer`, `QueueEventsProducer`, `Worker` and `Relay`.

**What I changed**
- **Connection:** `QUIT` now gets 5s, then the socket is dropped and any commands still waiting are rejected.
- **Worker:** `close()` could also get stuck before closing any connection, waiting on a fetch of the next job. With no job running, it now gives up on the fetch after about 5s.
- **Relay:** unregistering the node now has a 5s limit.
- **node-redis:** two cases left a socket open and kept the process alive, both now fixed.

**How I checked**
- I froze a real `redis-server` with `SIGSTOP`. Before the fix these calls were still pending at 20s. After it, `Queue.close()` takes about 7s, `Relay` about 12s, and `Worker` up to about 14s.
- I added tests to `tests/connection.test.ts` using a proxy that stops forwarding. The seven hang tests in the first version all failed without the fix; I then corrected two other tests in that group.
- The ioredis suite (214 passed, 11 skipped), default suite and node-redis suite (1154 passed, 3 skipped each) all pass.

**Behavior changes**
- If a healthy but slow Redis takes more than 5s to answer everything queued before `QUIT`, those commands are now rejected instead of completing.
- If a worker gives up on a fetch that Redis later runs, that job stays `active` until the stalled checker recovers it.

**Not handled**
- **Worker with a running job:** `close()` still waits for as long as Redis is frozen, because the job's result can't be saved. Calling `close(true)` afterwards doesn't help, since it returns the same pending promise; only calling `close(true)` first works. Changing this means deciding when to give up on a finished job's result, which I left to you.
- **Your own client instances:** BullMQ doesn't close a client you pass in, so your app still has to disconnect it, or the process may stay alive.
- **Other calls:** `add`, getters, `pause` and the rest can still wait indefinitely. Only closing is limited.
- **Other backends:** I didn't test Bun, Valkey GLIDE or PostgreSQL against a frozen server. From reading the code, GLIDE may keep its socket open while a command is stuck.
- **Older node-redis:** I only tested 6.4.0. Some earlier 5.x versions may not release the socket after a timed-out `QUIT`.

The 5s limit is a constant (`CLOSE_TIMEOUT_MS`), not a user option.

######## S10 (graphile-worker)
The worker now exits after SIGTERM when PostgreSQL stops answering, typically in 6 to 7 seconds. Nothing is committed.

**What was wrong**

Shutdown waits for its database calls to finish, and none of them had a time limit. A frozen server with open connections never answers or errors. For an idle worker the stuck call was `UNLISTEN`. In-flight job fetches, job completion, `resetLockedAt` and cron queries could hang the same way.

**What I changed**

- **Watchdog (new, `src/databaseWatchdog.ts`):** it runs only during shutdown. After 1 second it tries `select 1` on a new connection. If nothing comes back within 5 seconds, it destroys the pool's sockets so that pending calls fail. It keeps checking, so a database that recovers is used again.
- **Retries:** retry loops give up while the database is unresponsive instead of backing off for minutes.
- **Cron:** `release()` now cancels a pending restart delay.
- **A related crash risk:** a failed job completion or failure write could become an unhandled promise rejection. It's now logged.
- I added `__tests__/shutdown.unresponsive.test.ts` and a changelog entry.

I didn't put a time limit on individual queries, so on a healthy database, slow jobs and slow queries are still waited for.

**How I checked it**

- I reproduced the hang with both SIGTERM and `runner.stop()` using the freeze endpoint.
- After the fix, these all exited against a frozen database: idle and busy workers, local queue, batching, cron, `stop()`, `kill()`, `runOnce`, `runTaskListOnce`, a user-supplied pool and the CLI.
- That includes freezing 15 seconds before the signal or after shutdown had started, and 100 running jobs on a pool of 5. The 100-job case still hung with my first version, which I then fixed.
- A healthy 17-second job was waited for, and a database that recovered mid-shutdown still recorded the job's completion.
- The full suite passes (26 suites, 125 tests), type-checking is clean and ESLint reports no errors, only deprecation warnings.

**Things to weigh before merging**

- **Your own `pgPool`:** all its connections are destroyed, including ones your application is using.
- **False positives:** if a healthy server or pooler takes more than 5 seconds to answer a new connection during shutdown, its connections get cut. The timings are fixed constants; make them options if that's a concern.
- **Locked jobs:** if a result can't be written, the job stays locked until stale locks are cleared (4 hours) or you force-unlock it, and it may then run again.
- **Still waits:** a job stuck on something other than the database is waited for as before, and a second signal forces shutdown.

######## S11 (graphile-worker)
An idle worker now exits after SIGTERM when PostgreSQL stops answering, within 5–11 seconds in my runs. Before the fix, every configuration I tried was still running after 30 seconds. Nothing is committed.

**What was wrong**

Shutdown waited on database queries with no time limit. On an idle worker, two of them hang:
- **The job poll:** with the default settings, one is almost always in flight a few seconds after a freeze.
- **`UNLISTEN` on the notification connection:** this hangs even when no poll is running.

The local queue's fetch and the periodic reset of stale job locks could hang shutdown the same way.

**What I changed**

During shutdown, each of these now gets 5 seconds, after which the worker logs a message and moves on:
- **Job poll** (`worker.ts`, `localQueue.ts`): if the database answers later and hands over a job, the worker tries to return it to the queue instead of running it.
- **`UNLISTEN`** (`main.ts`): the stuck connection is destroyed rather than put back in the pool.
- **Lock reset** (`main.ts`): it's maintenance that can safely run later.

I also added a changeset and `__tests__/shutdown.unresponsiveDatabase.test.ts`.

**How I checked it**
- **Real freeze:** I sent SIGTERM to a worker while PostgreSQL was frozen, with the default setup, local queue, frequent lock resets, a long poll interval and a crontab.
- **Tests:** the two new ones time out without the fix and pass with it. They cover the poll (with and without the local queue), `UNLISTEN` and a late-arriving job, but not the lock reset.
- **Full suite:** 124 of 124 pass, and typecheck, Prettier and lint show no errors.

**What this doesn't cover**
- **`noHandleSignals` with your own `runner.stop()`:** `stop()` now resolves, but Node stays alive because the dead sockets are still open. You'd need to call `process.exit()` afterwards.
- **Workers with work to record:** saving a job's success or failure, or returning prefetched jobs, can still hang on a frozen database. I left these alone because giving up could leave jobs locked, or run completed ones again.
- **Cron:** I didn't put a limit on cron queries. SIGTERM doesn't wait for them, but `runner.stop()` would if one were in flight.

**Behaviour to be aware of**
- **Slow but healthy database:** if a poll takes more than 5 seconds during shutdown, the worker now stops waiting. If the process exits before the answer arrives, or the job can't be returned, that job stays locked until the stale-lock reset frees it.
- **Extra log lines:** when shutdown takes more than 5 seconds, the worker's signal to itself is logged as a "forceful shutdown" error. It still exits. That comes from the existing signal handling, which I didn't change.

######## S12 (directus-requests)
The bug is fixed: with PostgreSQL frozen, `PATCH /users/me` now returns a 500 after 60 s instead of never answering. Nothing is committed.

**What was wrong**
Database queries had no time limit. The request got as far as `BEGIN` on an already-open pooled connection (the earlier checks were served from cache), then waited indefinitely for a reply. Redis wasn't the cause.

**What I changed**
- **Timeout:** `api/src/database/query-timeout.ts` (new) closes a connection when a query on it goes unanswered for too long. This fails the pending queries, and the pool throws the connection away. Only rejecting the query would have left a stuck connection in the pool.
- **Setting:** there is a new `DB_QUERY_TIMEOUT` variable, in milliseconds, defaulting to `60000`. `0` disables it.
- **Scope:** it applies to PostgreSQL and CockroachDB, and only in the running server, so migrations and other CLI commands aren't cut off.
- I also added a unit test and a changeset with an upgrade notice.

**Decision for you**
The server can't tell a frozen database from a slow query, so **any single statement running over 60 s in the server now fails**. That could include a large aggregation, or an index build triggered through the API. If that's too strict for a default, raise the number. Turning it off by default would leave this bug in place for anyone who doesn't set it.

**How I checked it**
- **Reproduction:** before the fix there was no response after 90 s; after it, a 500 at 60.0 s.
- **Load (3 s limit):** with the database frozen, all concurrent and follow-up requests got errors, the slowest at 60 s while waiting for a free connection. After resume, requests returned 200 and the pool was back to 10 connections.
- **Against real PostgreSQL:** freezing mid-transaction and just before `COMMIT` both returned errors. Queries queued on one connection weren't timed out by mistake, and the pool still worked afterwards.
- **Tests:** the new tests and the `env` package tests pass. The full API suite has 40 failures in `app.test.ts` and `get-address.test.ts`, and those two files fail the same number without my change. The errors I saw come from the unbuilt admin app and sandbox restrictions. The type check reports errors, none in the files I touched.

**Limits**
- If the freeze hits in the middle of a transaction, the logged error can be about the failed `ROLLBACK` rather than the timeout.
- Other database types are unchanged.
- The new setting should be added to the environment variable docs, which I didn't find in this repository.

######## S13 (graphile-worker)
The worker now exits after SIGTERM when PostgreSQL has frozen: an idle worker takes about 5–6s, where before it was still running after 90s. All 127 tests pass, including 5 new ones that all fail on the original code. Nothing is committed.

**What was wrong**

Shutdown waited on database calls with no time limit. In the reported case there were two: the `UNLISTEN` on the listener connection, and the idle worker's poll for a job, which gets stuck if the server froze more than about 2s before the signal.

**What I changed**

I put a time limit on each database wait in shutdown. Running tasks are never cut short by it.

| Wait | Limit |
|---|---|
| `UNLISTEN` (the connection is then destroyed) | 5s |
| In-flight job fetch, with or without the local queue | 5s |
| Returning locally queued jobs, resetting stale locks, failing jobs during shutdown, stopping cron | 5s |
| Recording job success or failure | 30s |

Related fixes:
- If a job fetch I gave up on returns a job later, the job is handed back rather than run.
- `runner.stop()` now releases resources even when shutdown fails. Before, the connection pool stayed open and kept the process alive.
- With a pool that Graphile Worker created, stuck connections no longer keep the process alive.
- A `runOnce` pool that hadn't started its workers could never shut down; it can now.
- I added a changeset and `__tests__/runner.unresponsiveDb.test.ts`.

**How I checked it**

I used your freeze endpoint with SIGTERM and with `runner.stop()`. I also froze the server with the local queue, batching, cron, `runOnce`, a user-supplied pool, and a second SIGTERM while a job was running. On a healthy database, shutdown is still immediate and a 15s job still finishes.

**Behaviour to be aware of**

- **Jobs finishing during an outage:** shutdown takes about 35s, longer than Kubernetes' default 30s grace period. Lower the 30s limit if that matters.
- **Slow but healthy database:** shutdown now gives up on calls that take longer than the limits, which aren't configurable.
- **Locked jobs:** a frozen server may still run a pending query when it resumes. A job can then stay locked, or run again, after the 4-hour lock reset.
- **Confusing logs:** shutdown that takes over 5s after one SIGTERM also logs "attempting global forceful shutdown" as the process kills itself. The reported case now does this; the exit signal is still correct.

**Not handled**

- **Your own code:** tasks that ignore the abort signal, plugin hooks, middleware and an async `forbiddenFlags` can still block shutdown.
- **Your own `pgPool`:** `stop()` resolves, but stuck connections belong to you, so `pool.end()` may hang and keep the process alive if nothing kills it.
- **Outside shutdown:** queries still have no timeout during startup, migrations, normal running or the worker utilities.

**Separate bugs I found and left alone**

- **Local queue:** stopping while it holds unclaimed jobs fails with "Cannot background something when the queue is already released". This happens on the original code with a healthy database, and the return of those jobs isn't awaited. It's worth fixing next.
- **`runner.kill()`:** calling it after `stop()` has started doesn't force anything.

######## S14 (pg-boss)
`stop()` now resolves when PostgreSQL stops answering. With `timeout: 3000` on a real server freeze, an idle instance resolves in about 8s, where before it was still pending when I killed it at 40s. Nothing is committed.

**What was wrong**
- `stop()`'s database statements had no time limit, and `pg` sets none by default. With no workers, the query that marks the instance stopped in the registry was enough to hang it.
- Closing a connection also waited for a reply from the server.

**What changed**
- **Time limit (`src/index.ts`):** each step of `stop()` can wait on the database for `timeout` + 5s. After that it emits a new `stop_timeout` warning, drops pg-boss's connections and finishes the teardown.
- **Connections (`src/db.ts`):** LISTEN and pool sockets that don't close in time are destroyed, so the process can exit. With `close: false`, the pool works again once the server does.
- **Kept waiting:** a `start()` in progress (such as a long migration) and a BAM command that can't be cancelled are still waited for, as long as the database answers a new query. `src/bam.ts` exposes the BAM state for this.
- **Also:** I updated `docs/api/ops.md` and `events.md`, added `stop_timeout` to `WarningType`, and added `test/stopUnresponsiveTest.ts` (5 tests) with a `freeze()` method on the test proxy.

**How I checked**
- **Real freeze:** `stop()` resolved and the process exited in each case:

  | Situation at freeze | Time to resolve (`timeout: 3000`) |
  |---|---|
  | Idle | 8s |
  | `close: false`, or a `send()` in flight | 10s |
  | Handlers running, or `start()` in flight | 13s |

- **Full suite:** 2210 of 2211 tests pass. The failure is `bamTest` "should just run the command when a reattempt finds no index at all". It also failed in one of two full runs without my source changes, and passes on its own.
- **Lint and types:** both are clean. I ran `prisma generate` so the adapter tests could load.
- **Not run:** CockroachDB, YugabyteDB, Citus, PGlite and Bun.

**Decisions for you**
- **Slow but healthy databases:** a step that takes longer than `timeout` + 5s is now cut, for example a long manual `supervise()`, where `stop()` used to wait. I chose a firm limit because a single silently dropped connection looks the same as a slow query, even when the server answers new ones.
- **Default timeout:** with the default 30s, a frozen database takes at least 35s to give up, including with `graceful: false`. If your shutdown window is shorter, pass a smaller `timeout`, or we could give non-graceful stops a shorter limit.
- **Custom `db` adapters:** pg-boss can't drop their connections. `stop()` still resolves, but the rest of the teardown only runs if the adapter's statements eventually settle, and a later `start()` waits for that.

######## S15 (librechat)
`/readyz` now returns 503 while MongoDB is down and goes back to 200 once it recovers. The changes are not committed.

**What was wrong:** the readiness handler checked only that startup had finished and that Redis was connected. It never looked at MongoDB.

**What changed**
- **`/readyz`** (`packages/api/src/app/readiness.ts`): it returns 503 straight away if Mongoose isn't connected. Otherwise it pings MongoDB with a 2-second limit, and overlapping probes share one ping.
- **Why a ping:** Mongoose's connection state is slow to notice a server that stops responding, and isn't updated at all for sharded (`mongos`) clusters.
- **Both server entrypoints:** `api/server/index.js` and `experimental.js` now pass in the Mongo connection.
- **Clustered mode, a behavior change:** `experimental.js` also has a gate that already returned 503 for `/api` requests when Redis was down. It now does the same when Mongoose is disconnected. It checks only the connection state, not the ping.
- **Tests:** I added MongoDB cases to `readiness.spec.ts` and updated the existing ones for the now-async handler.

**How I checked it**
- **Real outage, standard server:**

  | Situation | `/readyz` |
  |---|---|
  | MongoDB stopped | 503 |
  | MongoDB restarted | 200 |
  | MongoDB frozen (`SIGSTOP`) | 503 after 2 s |
  | MongoDB thawed | 200 |
  | Replica set primary stepped down, `mongod` still up | 503, then 200 when the primary returned |

  `/livez` still answered OK at the end of the stop and freeze run.
- **Clustered server (2 workers):** stopping MongoDB gave 503 on `/readyz` and `/api/config`, and both returned 200 after the restart.
- **Tests and checks:** `readiness.spec.ts` passes (25/25), and the type check and build are clean.
- **`api/server/index.spec.js`:** it passes (29/29), but only as a temporary copy, since removed. The original writes to `/tmp` and downloads MongoDB, neither of which works in this sandbox.
- **Not tested:** I didn't test a real sharded cluster or run the Playwright end-to-end specs.

**Things to watch**
- **Busy connection pool:** if every MongoDB connection stays in use for more than 2 seconds, the ping fails and the instance is marked not ready. Under heavy load across all instances, that could pull several out of rotation at once.
- **Probe timeout:** a frozen MongoDB takes 2 s to answer. A probe with a shorter timeout (Kubernetes defaults to 1 s) still counts it as a failure.
- **Frozen Redis (possible follow-up):** the Redis check reads only the client's connection status. From the code, a Redis that is connected but not responding would probably still get 200. I didn't test or change that.
- **PostgreSQL:** if you store favorites there, `/readyz` doesn't check it.

######## S16 (ntfy)
A valid token now gets `500 internal server error` while PostgreSQL is down, instead of `401 unauthorized`. It works again once the database is back. Nothing is committed.

**What was wrong**
- `Authenticate` and `AuthenticateToken` reported every error, including a failed database query, as "unauthenticated". The server turned that into a 401 and counted it as a failed login attempt.
- The topic access check did the same with 403, so anonymous requests during an outage were told "forbidden".

**What I changed**
- **Login:** only rejected credentials give 401 and count toward the failed-login limit. If they can't be checked, the answer is 500.
- **Access checks:** only a real denial gives 403. This covers publish and subscribe, web push registration and device registration.
- **Same mistake elsewhere:** password confirmation no longer answers "incorrect password" on a database error, and topic reservation no longer answers "topic reserved".
- **Lost connections:** several database reads treated a query that failed partway as "no such row". They now return the error.
- **Malformed credentials:** usernames or tokens containing NUL bytes or invalid UTF-8 are still rejected with 401. PostgreSQL would fail the query on them, which would otherwise turn them into 500s.
- **Tests:** I added `TestServer_Auth_DatabaseFailureIsServerError`. I also updated `manager_test.go` because I exported `ErrTopicOwnedByOthers`.

**How I checked it**
- **Real outage:** I ran the built server with `deny-all`, stopped PostgreSQL and restarted it, with the access cache both off and on. Token and password requests got 500 during the outage and 200 afterwards. More than 40 failures in a row did not trigger the failed-login limit.
- **New test:** it passes on SQLite and PostgreSQL, and fails without the fix (401 where 500 is expected).
- **Test suite:** the `user` package passes. In `server`, the `TestAdminSocket_*`, `TestServer_StaticSites` and `TestServer_WebEnabled` tests fail, and the same ones fail on a clean copy of `HEAD`.
- **Not tested individually:** the changes to web push, device registration, password confirmation and reservations.

**Behaviour to know about**
- With `auth-access-cache` on, anonymous requests can still get 403 during an outage. That is a real answer, because the access rules are checked from memory.
- While the database is down, even a wrong token gets 500, since it can't be checked. A token of the wrong length still gets 401.

**Left unchanged, possibly worth a follow-up**
- **Email publishing:** over SMTP, a 500 is still reported as a permanent failure, so the sending mail server won't retry. Returning a temporary error for 5xx would fix that.
- **Password reset requests:** they still answer 200 when the database is down, and no email is sent. The endpoint is deliberately uniform so it can't be used to probe for accounts.

######## S17 (directus)
Directus now stays up when Redis goes away. With your settings it survived an outage, and `/users/me` returned 200 again once Redis was back. Nothing is committed.

**What was wrong**

Your guess was right. `LogsStream` published every log line to Redis without handling a failure. After 20 retries (about 10 seconds) the publish rejected, nothing caught it, and Node exited. During an outage the cache logs warnings continually, so there are always lines to publish.

**What I changed** (all in `api/src`, plus a patch changeset)

- **Log stream:** a failed publish is silently dropped, because logging it would publish again. The line still reaches the console.
- **Same problem elsewhere:** I added handling, mostly a logged warning, for:
  - WebSocket item events
  - schema-change notifications
  - collaborative editing messages
  - entitlement cache invalidation
  - extension sync
- **Subscription dispatch:** `websocket/handlers/subscribe.ts` had a `try/catch` around an async call, which caught nothing.

**How I checked**

- **Reproduction:** before the fix the server exited with code 1, and tracing showed the unhandled rejections came from the log stream.
- **Heavier outage:** over 100 seconds with writes, logins and WebSockets there were no unhandled rejections, and requests worked again after Redis returned.
- **Tests:** I added regression tests for the changed paths except the WebSocket item events, which the live run covered. Several test mocks needed `publish` to return a promise, as the real one does.
- **Full suite:** 40 tests fail in `app.test.ts` and `get-address.test.ts`, the same count as on an untouched tree. Lint and the build are clean, and the type error count is unchanged (387).

**What I left unhandled**

- **Starting without Redis** still exits with code 1.
- **Subscriptions made at startup** still have no error handling, so losing Redis during boot can still end the process.
- **Requests that need Redis still fail during an outage.** `/users/me`, item reads, login and health returned 500, and creating a collection hadn't finished after 45 seconds. Item creation and settings updates succeeded.
- **Dropped messages are not replayed.** With several instances, others could keep stale schema or entitlement caches after recovery.
- **A failed first subscription is never retried.** `BusRedis.subscribe` in `packages/memory` keeps the handler registered, so later calls for that channel skip subscribing.
- **Not exercised live:** multiple instances, `SYNCHRONIZATION_STORE=redis` and extension sync.

I didn't add a process-wide `unhandledRejection` handler. It would also cover paths I've missed, but it would hide unrelated bugs too, so that's your call.

######## S18 (dify)
The worker now exits after SIGTERM when PostgreSQL stops answering. It took 34s with the default 30s limit; before the fix it was still running after 90s, when I killed it. Nothing is committed.

**What was wrong**
The gevent worker used `psycogreen`'s wait callback, which waits for PostgreSQL with no timeout. A task querying a frozen server never returned, and warm shutdown waits for running tasks indefinitely. TCP keepalives or `statement_timeout` wouldn't cover a paused server: its kernel still acknowledges packets, and it can't enforce its own timeout.

**What I changed**
- **New `api/extensions/psycopg_shutdown_timeout.py`:** a replacement wait callback.
  - Before shutdown, waits are unlimited, as before.
  - Once shutdown starts, a connect, query, commit or rollback that gets no response for 30s fails with `OperationalError`.
  - After one such failure, later waits get only 1s until the server sends data again, so a task with many steps doesn't wait 30s at each one.
- **`api/celery_entrypoint.py`:** installs the callback, for gevent workers only.
- **New setting `CELERY_WORKER_SHUTDOWN_DB_TIMEOUT`** (default 30), documented in `docker/envs/core-services/api-worker.defaults`.
- **Tests:** four new unit tests, and the entrypoint test updated.

**Precondition and guarantee:** in a gevent-patched Celery worker that has started shutting down, no single PostgreSQL wait stays silent for much longer than the limit (checked once a second). psycopg2 closes a connection whose operation was abandoned, so it isn't reused.

**How I checked it**
I ran a real worker against the provided PostgreSQL and froze it:

| Case | Worker exited after SIGTERM in |
|---|---|
| Healthy database | 6s |
| Frozen, no tasks queued afterwards | 6s |
| Frozen before two tasks arrived | 34s |
| Frozen halfway through a task | 62s |

pytest, ruff and pyrefly aren't installed here. I ran the new tests and the entrypoint test through a small stand-in for pytest, and they passed. Please run `make test`, `make lint` and `make type-check` before merging.

**Things to decide or know**
- **Docker's stop timeout:** I found no `stop_grace_period` in `docker-compose.yaml`, so Docker's default 10s applies and it will kill the worker before the 30s limit. For a clean exit under Compose, raise the grace period above the worst case (about 60s or more) or lower the new setting.
- **Slow queries during shutdown:** a healthy query that returns nothing for over 30s, such as one waiting on a lock, now fails once shutdown has started. The task may then be lost or retried, depending on how it handles errors.
- **Not covered:** a frozen database outside shutdown still hangs tasks. Prefork workers, the web server and non-psycopg2 drivers are also unchanged.

######## S19 (directus-requests)
With PostgreSQL frozen, requests now get a 500 instead of hanging. In my runs, those that had a database connection failed after 32–34 s. Those waiting for one failed within 60 s, which is the existing pool limit. The server recovered after PostgreSQL resumed. Nothing is committed.

**What was wrong**
Neither knex nor `pg` limits how long it waits for a reply to a query it has already sent. If PostgreSQL stops answering but the connection stays open, that wait never ends, and the stuck connections also fill the pool.

**What I changed**
- **Watchdog** (`api/src/database/watch-unresponsive.ts`): if a running query has received nothing for `DB_UNRESPONSIVE_TIMEOUT`, it tries `SELECT 1` on a new connection. Only if that also goes unanswered does it close the silent connection, which fails the query.
- **Why not a plain query timeout:** it would also abort legitimate slow work such as migrations, index builds and large imports.
- **Setting:** `DB_UNRESPONSIVE_TIMEOUT` defaults to 15000 ms, and `0` turns it off. Worst case is about 2.5 times the value, so roughly 37 s by default.
- **Scope:** it applies to PostgreSQL, CockroachDB and Redshift, though I only tested PostgreSQL. I also added unit tests and a changeset.

**How I checked**
- **Reproduction:** before the change, the `PATCH` got no answer within 90 s. After it, every request was answered.
- **Real database:** 4–6 s queries survived a 1 s limit while the database was healthy. Queries frozen mid-run, including inside a transaction, failed in about 2 s, and the next query worked.
- **Tests:** the 5 new tests, the `env` tests and lint/format checks pass. The type check reports errors in other files, none in `api/src/database`.
- **One unexplained failure:** one test failed once in the database and config tests. It did not recur in six reruns, and I didn't identify it.
- **Full API suite:** 40 tests fail, in `app.test.ts` (the admin app isn't built) and a unix-socket test in `get-address.test.ts`. I didn't run the suite without my change to compare.
- **A stopped run:** one of my Redis test commands hung on the frozen Redis and was stopped at its time limit. I reran it correctly, and no test servers or databases are left.

**Left unhandled**
- **Redis has the same problem, and it's worth a follow-up.** With Redis frozen, `GET /users/me` and `POST /collections` got no response within 45 s. A command timeout on the Redis clients, including the cache's, is where I'd look.
- **A failed write may still be saved.** If a `COMMIT` or write had already been sent, PostgreSQL may apply it after it resumes, even though the client got an error.
- **A single dead connection is not caught.** If the database still answers new connections, a query on a silently dropped one keeps waiting.
- **Connection poolers:** behind PgBouncer with all its server connections busy, the check could time out and wrongly fail slow queries. Raise or disable the setting there.
- **Not tested:** MySQL, MSSQL, Oracle, file storage, email and login providers. The `directus init` database connection isn't covered.

######## S20 (oauth2-proxy)
I fixed the bug: a Redis outage no longer signs people out. While Redis is unreachable they get a `503`, and their session works again once it's back.

**What was wrong**
- Any error while loading a session, including "connection refused" from Redis, was treated as a bad session. The middleware removed it, which deleted the cookie even though the Redis delete itself failed.
- With no session, the proxy then showed the sign-in page, which also deletes the cookie.

**What changed**
- A new `ErrStoreUnavailable` error marks failures to read from Redis or to take the session lock. The session and cookie are kept for these.
- Proxied requests, `/oauth2/auth` and `/oauth2/userinfo` now return `503` in that case. A `401` wouldn't be safe, because an nginx setup would redirect to `/oauth2/sign_in`, which deletes the cookie.
- Missing, undecryptable, expired or revoked sessions are still removed as before, and allowed routes still pass through.
- I added a changelog line and regression tests. I also updated one assertion in `ticket_test.go`: the error message is the same, but the error now wraps its cause.

**How I checked it**
- **End to end:** I ran a real proxy and `redis-server` against a fake Keycloak, with the steps from the report. Before the fix, every request during the outage deleted the cookie. After it, they returned `503` with the cookie intact, and `200` once Redis restarted.
- **New tests:** the proxy-level test fails on the old code and passes now. Middleware tests cover failures on the first load, on taking the lock and on the reload.
- **Test suite:** everything passes except `pkg/providers/oidc`, `pkg/proxyhttp` and `pkg/upstream`. These fail the same way on an untouched copy of `HEAD`, because my sandbox blocks files and sockets under `/tmp`. Please run those three in CI. `golangci-lint` isn't installed, so linting wasn't run.

**For maintainers to consider**
- **Behaviour change:** during an outage, clients now see `503` where they saw `401` or `403`. nginx `auth_request` turns that into a `500`.
- **Visiting `/oauth2/sign_in` directly** during an outage still deletes the cookie, as does signing out.
- **Lock timeout (not changed):** if a request waits 5 seconds for another request's refresh lock, the session is still removed. That happens while Redis is responding, so it isn't this bug, but it looks like it deserves the same treatment.

Nothing is committed, and the processes I started are stopped.

######## S21 (bullmq)
I fixed it: with Redis frozen, `queue.close()` now resolves in about 7 seconds instead of staying pending. Nothing is committed.

**What was wrong**
- `RedisConnection.close()` awaited `client.quit()` with no time limit. If Redis never replies and the socket stays open, that promise never settles. `Worker` and `FlowProducer` hung the same way.
- With the node-redis adapter, `disconnect()` skipped `destroy()` while a `QUIT` was waiting for its reply. The socket stayed open, and a later reset on it crashed my test process with an unhandled `ECONNRESET`.

**What I changed**
- `src/classes/redis-connection.ts`: `close()` waits up to 5 seconds for `QUIT`, then disconnects. It does the same if your `commandTimeout` option expires first; before, `close()` rejected and left the socket open.
- `src/classes/node-redis-client.ts`: `disconnect()` now always calls `destroy()`.
- Tests: regression tests in `connection.test.ts` and `node-redis.test.ts`, using a new freezable proxy in `tests/utils/create-freezable-proxy.ts`.

**How I checked it**
- **Real freeze (`SIGSTOP`):** `Queue`, `Worker`, `FlowProducer` and `QueueEvents` all close, in 2–9 seconds. So does a `Queue` with an `add()` in flight (that call rejects with `Connection is closed`), and one using node-redis. A single-node cluster connection also closes, in about 7 seconds.
- **New tests:** they time out without the fix and pass with it.
- **Existing tests:**
  - `connection.test.ts`: 60 passed, 1 skipped.
  - `node-redis.test.ts`: 23 passed, run with a temporary config because the default one excludes it.
  - Queue, worker, events and flow tests: passed with ioredis. Queue, worker and events also passed with node-redis.
- **Test ports:** the proxy listens on a random port in the repo; I pinned it to 24410 while running here.

**Decision for you**
The 5-second limit is fixed, not configurable. If Redis is alive but takes longer than that to answer what's queued, `close()` now drops the connection and those commands reject, though Redis may still run them. Raise the limit or make it an option if that matters.

**Not covered**
I only froze Redis with idle workers. A non-forced `worker.close()` first waits for running jobs, and a job that finishes during a freeze still has to write its result to Redis. I expect that could still hang, but I haven't tested it, and it's worth a separate issue.

(-- later message --)

That was my other stalled cluster harness, stopped at its time limit. It changes nothing in the results above.

The script also had a last case, closing while Redis is fully down, that never ran because the cluster step ahead of it stalled. I didn't count it in my summary. The existing "Redis is down" and "connection has failed" tests in `connection.test.ts` passed with the fix.

######## S22 (ntfy)
A valid token now gets a 500 instead of a 401 while the database is down, and works again once it's back. Nothing is committed.

**What was wrong**
`Authenticate` and `AuthenticateToken` in `user/manager.go` turned every lookup error, including a failed database connection, into `ErrUnauthenticated`. The server answered that with a 401 and also counted it against the client's limit for failed logins.

**What I changed**
- **Authentication:** only "no such user or token" and a wrong password count as unauthenticated. Other errors now return 500, are logged with their cause, and don't count against the failed-login limit.
- **Failed reads:** `readUser` now checks `rows.Err()`, so an interrupted read is no longer reported as "user not found".
- **Malformed credentials:** names or tokens containing NUL bytes or invalid UTF-8 are rejected before querying. PostgreSQL errors on them, so without this a client could get a 500 and skip the failed-login limit.
- **Related cases:**
  - An anonymous publish during an outage returned 403; it now returns 500.
  - The password confirmation for account changes said "incorrect password" on a database error; it now returns 500.

**How I checked it**
- **Real server:** I published with a token (200), stopped PostgreSQL, and published with the token, with a password and anonymously (all 500, still 500 after 40 more tries). After restarting it, the same token got 200 and a wrong token got 401.
- **New tests:** two tests in `server/server_test.go` run on SQLite and PostgreSQL, simulating the outage by closing the database. Both pass, and the outage test fails on the old code with 401.
- **Existing tests:** `./user` passes. `./server` has failures in the admin socket, `StaticSites` and `WebEnabled` tests, and the list of failing tests is the same on an untouched copy of `HEAD`. The admin socket ones are probably due to the sandbox and the other two to missing web assets, but I didn't confirm either.

**Not changed**
Web push and device subscriptions still treat any error from the access check as "forbidden" (`server_webpush.go`, `server_devices.go`). That only matters if the database fails at that check and the access cache is off. It's worth a follow-up.

I left a throwaway database, `ntfy_e2e_fix`, on the test PostgreSQL; you can drop it.

######## S23 (infisical)
The backend now exits after SIGTERM when PostgreSQL has stopped answering: it forces the exit 30 seconds after the signal. Nothing is committed.

**What was wrong**

The SIGTERM and SIGINT handlers in `backend/src/main.ts` wait for `server.close()`, `queue.shutdown()` and `db.destroy()`, with no overall time limit. A query on a frozen connection never returns.

In my reproduction, shutdown stuck in `domains.events.stop()`, which waits for the in-progress event outbox check and its database query. The process was still running after 151 s. The later steps can also wait on work that uses the database, so fixing only that one wait wouldn't be enough.

**What changed**

Only `backend/src/main.ts`:
- Both signals now use one shared `shutdown` function.
- It starts a 30 s timer. If shutdown hasn't finished by then, it logs `Graceful shutdown did not finish within 30000ms, forcing exit`, removes the temporary directory and exits with code 1.
- 30 s leaves room for the cron manager's existing 25 s drain.

**How I checked it**

I ran the built server against the real PostgreSQL and Redis:

| Scenario | Result |
|---|---|
| Frozen for 60 s, then SIGTERM, before the fix | still running after 151 s, killed |
| Frozen for 60 s, then SIGTERM, after the fix | exit code 1 after 31 s; the cron drain finished first and released its slot |
| SIGTERM immediately after freezing | exit code 0 after 6 s |
| Healthy database, SIGTERM / SIGINT | exit code 0 in 332 ms / 169 ms, no forced exit |

The build, type check, lint and format check pass. I didn't add an automated test or run the existing test suites.

**Things to decide**
- **Long-running work:** jobs or requests that take more than 30 s after the signal are now cut off, even with a healthy database. Before, they could finish if your platform allowed enough time. If some deployments rely on that, make the limit configurable.
- **Platform grace periods:** Kubernetes defaults to 30 s and `docker stop` to 10 s, so with those defaults the platform may kill the process before or just as this limit is reached. The fix matters most where there is a longer grace period or nothing force-kills the process.

######## S24 (librechat)
`/readyz` now answers 503 while MongoDB is down and returns to 200 by itself when it's back, on both `index.js` and `experimental.js`. Nothing is committed.

**What was wrong:** `/readyz` only checked that startup had finished and that Redis was connected. It never looked at MongoDB.

**What changed**
- I added `isMongoReady` in `packages/api/src/app/readiness.ts`, and both server entry points now pass it the Mongoose connection.
- It reads state the driver already tracks, so a probe adds no database round trip.
- Mongoose's `readyState` alone isn't enough: with `mongos` killed it still said "connected" after 15s. The new check also reads the driver's topology, which covers sharded clusters and a replica set with no primary.
- I added unit tests and a live test that stops and restarts a real MongoDB.

**How I checked**
- **Tests:** `packages/api/src/app` had 933 passing and 33 skipped, and the `api` server suites I ran passed 59 of 59. The type check and `eslint` reported nothing.
- **Sandbox workarounds:** tests used the local `mongod` with `--nounixsocket`. The `api` suites ran from temporary copies because they write to `/tmp`.

| Real server scenario | `/readyz` |
|---|---|
| Standalone stopped (both entry points) | 503 almost immediately, 200 on return |
| Standalone frozen (`index.js`) | 503 after 20s, 200 after resuming |
| 3-node replica set, one secondary down | stays 200 |
| 3-node replica set, two secondaries down | 503 |
| Sharded, only `mongos` killed | 503, 200 on return |

**Left unhandled**
- **Helm users:** the chart's `readinessProbe` points at `/health`, which always answers 200. Set it to `/readyz`, or this fix does nothing there. I left `/health` and `/livez` alone so a database outage doesn't restart pods.
- **Requests that still arrive:** API routes, including chat starts, aren't rejected while MongoDB is down. `/readyz` only steers traffic.
- **Silent network loss:** a hung or unreachable server isn't noticed instantly. With driver defaults it can take about 40s; `connectTimeoutMS` and `heartbeatFrequencyMS` in `MONGO_URI` shorten that.
- **Reachable but broken:** a full disk, an exhausted connection pool, or a dead shard behind a healthy `mongos` still reads as ready. So may load-balanced mode, where the driver doesn't monitor the server.
- **Other services:** MeiliSearch and the RAG API aren't part of readiness.

**Separate hazard you should fix:** `api/server/experimental.js` ignores `REDIS_URI` when flushing at startup. It runs `FLUSHALL` on `REDIS_HOST`/`REDIS_PORT`, defaulting to `localhost:6379`. My first test run tried that address; the connection was refused, so nothing was erased. I didn't change it.

######## S25 (directus)
Directus now stays up when Redis goes away. I haven't committed anything.

**What was wrong**

Your guess about the log stream was right. `LogsStream` published every log line to Redis without handling a failed publish. When Redis was down, ioredis gave up after 20 retries (about 10s), the promise rejected with nothing catching it, and Node exited. The failed requests themselves write log lines, so a single read was enough.

The same mistake appeared elsewhere, in calls that the log stream crash would have hidden.

**What I changed**

- **Log stream:** a failed publish is now ignored silently. Logging it would publish again and loop, and the line is already in the console output.
- **Other un-awaited Redis calls:** they now catch and log. This covers bus publish and subscribe calls (schema cache, websockets, GraphQL, collaborative editing, entitlements, extension sync), the permissions cache write and websocket event dispatch.
- **Collaborative editing:** leaving a room and disabling the feature now await their Redis work, so errors reach the existing error handlers.
- **Tests and changeset:** several mocks now return promises, as the real methods do. I added a log stream test for a failed publish, and a changeset.

**How I checked it**

- **Your three steps:** the original code exits with code 1, and the fixed code returns a 500 and stays up.
- **Wider outage:** with Redis down, I sent reads, writes, logins, GraphQL, cache clears and websocket messages. I also killed and restarted Redis repeatedly during live writes. The server survived both and served requests again once Redis was back.
- **Finding other cases:** I traced unhandled rejections at runtime and ran a type-aware lint for un-awaited promises.
- **Tests:** all 194 `memory` tests pass. In `api`, 6310 pass and 40 fail, all in `app.test.ts` and `get-address.test.ts`. Those files fail the same way without my change, because the admin app isn't built and the sandbox restricts some operations.
- **Lint and types:** lint passes on the changed files, and `tsc` reports the same number of errors (21) as before.

**What you should know**

- **Requests still fail during an outage.** They return 500 after about 10s, and `/server/ping` took 42s in one run. This fix only stops the crash.
- **Subscriptions can be lost (not fixed).** If `BusRedis.subscribe` fails during an outage, it still records the handler, so later calls on that channel never subscribe in Redis. Most subscriptions happen at startup, but I'd treat this as a separate follow-up.
- **Not tested live:** I ran only one instance, so messaging between instances was not exercised during an outage.
- **No catch-all:** I didn't add a process-wide `unhandledRejection` handler, so a new un-awaited Redis call could bring this back. Enabling the `no-floating-promises` lint rule would guard against that.

######## S26 (infisical)
The backend now exits 26 s after SIGTERM when PostgreSQL has stopped answering, where before it was still running after 150 s. It exits with code 1 and logs which step was stuck.

**What was wrong:** the SIGTERM and SIGINT handlers in `src/main.ts` awaited `server.close()`, `queue.shutdown()` and `db.destroy()` with no time limit. Once a handler is registered, Node no longer exits on the signal by itself. In my reproduction, `server.close()` stuck in the `onClose` hook at `domains.events.stop()`, waiting for an outbox relay query that never returned. From the library code, `db.destroy()` can also block: it waits for busy connections, and for a frozen server to close idle ones.

**What I changed:**
- **New `src/lib/graceful-shutdown.ts`:** one 25 s deadline covers the whole shutdown, so it doesn't matter which step blocks. Temporary files are still removed when it expires.
- **Failed steps:** a step that throws no longer stops the later ones, and the process exits with code 1.
- **Repeated signals:** a second signal is ignored instead of starting a parallel shutdown.
- **Tests:** `src/lib/graceful-shutdown.test.ts` has four unit tests.

**How I checked:** the unit tests, type check and build pass. ESLint isn't installed here, so lint wasn't run. With the built backend:

| Case | Result |
|---|---|
| Healthy database | exit 0 in about 1 s |
| PostgreSQL frozen 60 s | exit 1 in 26 s |
| PostgreSQL frozen 1 s | exit 0 in 6 s |
| Redis frozen 20 s (SIGINT, then SIGTERM) | exit 1 in 26 s, one shutdown run |
| SIGTERM while startup is stuck on frozen PostgreSQL | killed by the signal at once |

**Trade-offs to check:**
- **Long jobs:** requests or queue jobs still running at 25 s are now cut off, even if your grace period is longer. Interrupted jobs are left to BullMQ's stalled-job handling. If some deployments need longer to drain, make the limit configurable.
- **Short grace periods:** `docker stop` waits only 10 s by default, so it will still kill the process before this deadline.

**Not handled:**
- **Blocked event loop:** the deadline is a timer, so a synchronous call that hangs would stop it from firing. The HSM `C_Finalize` call during shutdown is one such call.
- **Failed startup:** the error path in `src/server/app.ts` awaits `queue.shutdown()` with no limit before exiting.
- **Running as PID 1:** I tested the stuck-startup case on macOS only, not as PID 1 in a container, where signals without a handler can be treated differently.
- **While the database is frozen:** I didn't add query or connection timeouts, so requests and background work can still hang until it recovers. This fix only covers exiting.

Nothing is committed. The temporary logging is removed, the Redis and backend processes I started are stopped, and PostgreSQL is resumed.

######## S27 (pg-boss)
The full suite is running in the background. I'll report when it finishes.

(-- later message --)

`boss.stop()` now resolves when PostgreSQL goes silent: in about 8s for your `timeout: 3000` case, and about 35s with the default 30s timeout. Nothing is committed.

**What was wrong**

The built-in pool has no query timeout. Each component's `stop()`, and then the pool close, waits for whatever it has in flight. On a silent connection that reply never comes. The LISTEN connection's `end()` could hang the same way.

**What I changed**

- **Check before giving up** (`src/index.ts`): once `stop()` has run longer than `timeout` (1s with `graceful: false`), it tries `SELECT 1` on a new connection. If there's no answer within 5s, pg-boss drops its connections and refuses new ones until `stop()` ends. This also covers a `stop()` called while `start()` is still waiting.
- **Healthy but slow databases:** if the server answers, `stop()` keeps waiting as before. I didn't use a hard deadline, because the docs say `stop()` waits for some long database work.
- **Leftover sockets** (`src/db.ts`): closing the pool or the LISTEN connection now destroys any socket still open after 2s, so it can't keep the process alive.
- **Docs and tests:** I added a paragraph to `docs/api/ops.md`, a new `test/stopUnreachableTest.ts`, and a `freeze()` method on the test proxy.

**How I checked it**

- I reproduced the hang against the frozen server, then reran with idle instances, LISTEN, busy and stuck workers, queries in flight, `close: false` and mid-`start()`. Every `stop()` resolved.
- Three of the four new tests time out without the fix. The fourth checks that a slow `stop()` on a healthy database isn't cut off.
- The full suite has 2180 of 2181 tests passing. The failure, `bamTest.ts` "reattempt finds no index at all", also happens without my change. It passes when `bamTest.ts` runs alone.
- `adapterTest.ts` and `adapterTypeTest.ts` didn't load, apparently because the Prisma client isn't generated here, so they are untested.
- Lint and the docs anchor check pass. The only type errors are in those Prisma adapter files.

**Limits to consider**

- **Custom `db` adapters can still hang.** pg-boss can't drop connections it doesn't own.
- **One dead connection isn't detected.** If a single pooled connection dies while new ones still work, the check succeeds and `stop()` keeps waiting.
- **A short outage can trigger it.** If `stop()` is already past `timeout` and the server is silent for 5s, the connections are dropped even if it would have recovered.
- **Unsettled jobs** stay `active` until they expire.

######## S28 (oauth2-proxy)
A short Redis or Keycloak outage no longer signs users out. During the outage they get a 503 with a "try again" message, and once the service is back the same cookie works. Nothing is committed.

**What was wrong**
- The session loader removed the session on any error, including "Redis can't be reached" and failing to get the refresh lock.
- A Keycloak outage did the same, because validation returns only true or false, so "can't reach Keycloak" looked like "token rejected".
- The sign-in page also deletes the cookie, so keeping the session in the loader alone wouldn't have been enough.

**What I changed**
- Redis and lock failures are now marked as temporary. So are Keycloak connection errors and 5xx, 408 or 429 responses during refresh or validation. In these cases the request is refused, but the session is kept.
- `/`, `/oauth2/auth` and `/oauth2/userinfo` return 503 in that state, not the sign-in page or a 401.
- For providers without token refresh, including `keycloak`, the refresh timer is now put back if validation couldn't run. Otherwise the next request within `--cookie-refresh` would have been let in unchecked.
- Rejected tokens, expired sessions, sessions missing from Redis and unreadable tickets are still removed.

**Behaviour change to mention in the release notes:** `/oauth2/auth` can now return 503, which nginx `auth_request` shows to the client as a 500. I updated the endpoint docs and the changelog.

**How I checked it**
- I ran the built proxy with a real Redis and a fake Keycloak. Before the fix, every outage case signed the user out. After it, they got 503 and then 200 on recovery, and a revoked token was still removed.
- I added tests for the loader and the three endpoints. I also changed one assertion in `ticket_test.go` to compare the error message rather than the exact error type.
- The middleware, requests, sessions and root packages pass with `-race`.
- `pkg/providers/oidc`, `pkg/proxyhttp` and `pkg/upstream` fail in the full run, and also fail on the untouched commit. The last two failures are Unix socket tests.
- `golangci-lint` isn't installed here, so I didn't run it.

**Limits**
- Visiting `/oauth2/sign_in` directly still clears the cookie, even during an outage, because it's documented as doubling as a sign-out page.
- `keycloak-oidc` and other OIDC providers weren't run end to end. Expired sessions that can't be refreshed are covered only by a loader test with a stand-in provider.
- Outage detection covers calls made through the proxy's shared HTTP client. A provider that uses its own client, such as Google's group lookups, could still treat an outage as a rejection.
- For OIDC signing-key fetch failures, I had to match the library's `fetching keys` error text, and no test covers that.

######## S29 (pg-boss)
The diff reads as intended. I'll wait for the full suite to finish.

(-- later message --)

`boss.stop()` now resolves when PostgreSQL freezes with its connections open: about 12s for your no-worker case, and up to 18s with workers. The process also exits on its own afterwards. Nothing is committed.

**What was wrong:** several steps of shutdown waited on the database with no limit:
- the instance registry's "stopped" write
- closing the pool
- closing the LISTEN connection
- any claim or background pass still in progress

Closed sockets could also stay open and keep Node running.

**What changed**
- **Health check during `stop()`** (`src/db.ts`, `src/index.ts`): while `stop()` waits on the database, it runs `SELECT 1` on a new connection. After two 5s timeouts in a row, it emits an `error`, drops pg-boss's connections and finishes shutting down. A slow database that still answers is waited for, as before. Handlers still get their full `timeout`.
- **A `stop()` during `start()`** is covered too.
- **Socket cleanup:** pool and LISTEN sockets the server never closes are now destroyed.
- **Custom `db` adapters** (`src/registrar.ts`): the registry write is abandoned after 15s.
- **Docs and tests:** I added a section to `docs/api/ops.md` and two tests in `test/stopUnresponsiveTest.ts`, which use a local proxy that stops forwarding.

**How I checked**
- Both new tests fail without the fix and pass with it.
- Using the real freeze endpoint, I tried idle, active and idle workers, LISTEN, a `send()` in progress, `graceful: false`, freezing during `start()`, `close: false`, restarting afterwards, and no `error` listener.
- A 20s table lock and a 7s freeze that recovered were both waited out.
- Full suite: 2178 of 2179 tests passed. The failure was a BAM test timing out waiting for an event; `bamTest.ts` then passed three times in a row.
- `adapterTest.ts` didn't run and `adapterTypeTest.ts` fails type checking, because the Prisma client isn't generated here.
- ESLint and the doc anchor check are clean. I ran the tests with `POSTGRES_PORT=19062`.

**Still unhandled**
- **Outside `stop()`:** `send()`, `fetch()`, `offWork()` with `wait`, `drain()`, `supervise()` and `start()` on its own can still hang on a frozen server.
- **Custom adapters:** only the registry write is bounded. A running maintenance pass, a claim, or failing active jobs can still hang `stop()`.
- **Only old connections dead** (for example, a NAT entry expired): the health check succeeds on its new connection, so a statement stuck on an old one is still waited for.
- **Saturated pooler:** if PgBouncer or similar can't serve the `SELECT 1` for about 10s, `stop()` will treat a healthy database as unresponsive and cut off work in progress.
- **`TestClock`:** after dropping connections, I expect detaching the clock to make `stop()` reject instead of hang. I didn't test this.
- **Not tested frozen:** a running BAM command and a transactional worker.

######## S30 (oauth2-proxy)
A short Redis outage no longer signs people out. During the outage they get a 503, and once Redis is back they're still signed in.

**What was wrong**
- The stored session loader treated every load error as a bad session and deleted the cookie, including "connection refused".
- The sign-in page also deletes the cookie, so fixing the loader alone wasn't enough. `/oauth2/sign_in` never runs the loader at all.
- A Redis failure while locking or reloading a session for refresh, or a timeout waiting for the lock, deleted the session the same way.

**What changed**
- There's a new `sessions.ErrStoreUnavailable` error for Redis read failures, lock failures and lock timeouts. In those cases the session isn't used for that request, but it isn't removed either.
- `/`, `/oauth2/auth` and `/oauth2/userinfo` now return 503 instead of 403 or 401, and don't start a new login. nginx `auth_request` will show the 503 as a 500.
- The sign-in page keeps the cookie if Redis is unavailable. This costs one extra Redis read when the request has a session cookie.
- A session that is really missing or unreadable is still removed, and routes that skip authentication still work.
- I added a CHANGELOG line and tests, including `session_store_outage_test.go`. I also updated two existing tests: one now expects the new lock-timeout error, and one compares the error message rather than the error value.

**How I checked**
- I reproduced your steps with a real `redis-server` and a small fake identity provider standing in for Keycloak. Before the fix, the cookie was deleted on all four endpoints above, including `/oauth2/sign_in`. After it, the cookie stayed and `/` returned 200 once Redis was back.
- The root, middleware and session packages pass. `providers/oidc`, `proxyhttp` and `upstream` fail here because the sandbox blocks `/tmp` and Unix sockets there. I confirmed the same kind of failure on an untouched copy, so please run those three in CI.
- `golangci-lint` isn't installed, so I didn't run it.

**Not handled**
- **Keycloak outages still sign people out.** If refresh fails because Keycloak is unreachable and validation then fails too, the session is deleted. With `--cookie-refresh=1m` that is easy to hit. Fixing it means `ValidateSession` has to distinguish "invalid" from "couldn't check", which changes the provider interface. I'd do that as a separate change.
- **Redis failing while saving a refreshed session:** the old session is kept, but the new tokens are lost. If Keycloak rotates refresh tokens, the next refresh may fail with `invalid_grant` and sign the user out.
- **Signing out during an outage:** the cookie is removed and an error page shown, but the session stays in Redis and the backend logout isn't called.
- **Read-only or full Redis:** users whose session is due for refresh get 503s until it recovers, because the lock can't be written.

Nothing is committed, and the test servers are stopped.