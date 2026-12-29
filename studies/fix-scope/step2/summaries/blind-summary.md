

######## S01 (pg-boss)
`boss.stop()` now resolves when PostgreSQL stops answering but keeps its connections open. With your exact steps and `timeout: 3000`, it resolves in about 6 seconds, and the process then exits on its own. Nothing is committed.

## What was wrong
A statement sent to a frozen server neither returns nor fails, and `stop()` waited on several of them with no limit. An idle instance hung on the update that marks it as stopped. The same hang could come from:
- closing the LISTEN connection
- a maintenance, cron, flow or BAM pass in progress
- failing or completing active jobs
- a `start()` still in progress
- closing the pool

## What I changed
- **Giving up (`src/stopWatch.ts`, new):** `stop()` gives up only once `timeout` has passed and the server has been silent for 5 seconds. A database that is slow but still answers is waited for, as the docs promise.
- **Closing connections (`src/db.ts`):** when it gives up, it closes the connections in use, so their statements fail instead of hanging. With `close: false`, the pool works again once the server is back.
- **Lost connections:** after a failover or a silent network drop, old connections can be dead while new ones work. `stop()` now detects and replaces those, so finished jobs can still be recorded.
- I also updated the `stop()` docs and added 7 tests.

## How I checked it
- **Real freeze:** idle, LISTEN, worker and custom-adapter instances all resolved in 6–8 seconds.
- **Simulated outages:** 26 scenarios behaved as intended, including two where a slow database was correctly waited for.
- **New tests:** the 6 outage tests fail on the old code; the seventh checks that a slow database is still waited for.
- **Full suite:** all 2184 tests pass. `adapterTest` and `adapterTypeTest` can't load here, with or without the fix, because the Prisma client isn't generated.

## Behaviour to know about
- With the default 30-second timeout, a frozen database still takes about 30 seconds.
- A job whose result couldn't be written stays `active` until it expires.
- A custom adapter whose connections are all busy for 5 seconds counts as not answering.

## Not handled
- **Lost connections behind PgBouncer or a custom adapter:** if only some connections died and the server still answers, `stop()` can still hang.
- **Other calls:** `start()`, `offWork()`, `drain()` without a timeout, and ordinary calls such as `send()` still wait forever on a frozen database unless `stop()` is called.
- **CLI and dashboard:** they close their own pools and have no such limit.

## Left to clean up
My cleanup command was denied, so the test server still has databases `pgboss` and `pgboss_base` and schema `repro_basic`, all created by my runs and safe to drop. Some temp files also remain in `$TMPDIR`.

######## S02 (graphile-worker)
The worker now exits when PostgreSQL stops answering. The case you reported, an idle worker sent SIGTERM, exits almost immediately, or in about 5 seconds if a poll is in progress. Nothing is committed.

## What was wrong
Shutdown waited, with no time limit, on every database call it touched: `UNLISTEN`, polls in progress, saving job results, the stale-lock sweep, cron and the local queue. After `runner.stop()`, half-closed connections could also keep the process alive.

## What I changed
- **Giving up on a silent database (new `src/shutdownGuard.ts`):** during shutdown, if a database call is still waiting after 1 second, a separate connection checks whether PostgreSQL answers.
    - After 5 seconds of silence, waiting calls fail with `DatabaseUnresponsiveError`.
    - Slow queries are still waited for as long as PostgreSQL answers.
- **Lost connections:** if PostgreSQL is reachable but the worker's old connections are dead (e.g. after a failover), they are closed and job results are saved over a new one.
- **Listening connection:** it is now closed at shutdown instead of sending `UNLISTEN`.
- **`runner.stop()`:** it now releases the pool even if shutdown hit an error.
- **Related bug:** stopping with jobs in the local queue raised "Cannot background something when the queue is already released". That is fixed.

I also added a docs section and a changeset.

## How I checked it
- **Real freeze:** 33 combinations of worker activity and stop method all hung before. All now exit, in 11 seconds or less.
- **Healthy, slow or faulty network:** 9-second jobs, queries and lock waits still finish. With lost connections, exit can take about 15 seconds because of the existing retry delays.
- **Tests:** the full suite passes (134 tests). The new integration tests fail on the original code, except the slow-query one, which only guards against giving up too early.

## Things to know
- A running job that isn't waiting on the worker's own database helpers is still waited for, as before. A second signal forces the exit.
- If a job's result can't be saved, or a frozen poll runs after PostgreSQL recovers, that job can stay locked until the 4-hour sweep.
- If you pass your own `pgPool`, its idle connections can still keep the process alive after `pool.end()`. Plain `pg` does the same.
- `runner.kill()` never actually forces a shutdown, even with a healthy database. I left that alone.

**Cleanup:** my final cleanup command was denied. The test server still has `graphile_worker_testtemplate` and possibly some `graphile_worker_test_*` databases, and there are scratch files in `<sandbox>` (`h/`, `base/`, `dist-orig/`, `edit*.py`, `*.log`). All of these are safe to delete.

######## S03 (pg-boss)
`boss.stop()` now resolves when PostgreSQL freezes with its connections still open. The idle case you reported takes about 5 seconds. Nothing is committed.

## What was wrong
`stop()` waited on the database in about ten places with no time limit. The idle case hung on the write that marks the instance as stopped. I reproduced the hang in 14 states, including idle, active handlers, LISTEN, maintenance, a custom `db` adapter and a `start()` still running. All 14 were still pending after 22 seconds.

## What I changed
- **Time limit:** every database wait in `stop()` now goes through one limit (new `src/stopLimit.ts`). It gives up after 5 seconds without an answer, on top of `timeout` when work is running.
- **Slow but healthy database:** if maintenance overruns, `stop()` first checks whether the database still answers. If it does, active jobs are still failed and the instance is still marked stopped.
- **Connections:** `Db.close()` drops connections that won't close, so the process can exit.
- **Handlers:** they now get their abort signal even when their job can't be failed.
- **Wrongly completed jobs:** an aborted handler's job could have been recorded as completed if the failure write hadn't landed. It is now failed instead.

## Behavior to know about
- If the database never answers, active jobs stay `active` until they expire, and `stop()` emits an `error` for them.
- **On a healthy database too**, `stop()` no longer waits indefinitely:
  - Maintenance gets `timeout` plus 5 seconds.
  - A running `start()` gets `timeout` (at least 5 seconds), then rejects.
  - Your application's own calls on the pool get 5 seconds.
- One wait is still open-ended, as already documented: a schema migration command that can't be cancelled through a custom adapter, for as long as the database answers.

I updated `ops.md` and `events.md` to match.

## How I checked it
- **Real freeze:** all 14 states resolved in 5 to 8 seconds with `timeout: 3000`. Separate processes in 9 setups exited on their own, including ones with no `error` listener.
- **New tests:** `test/stopFrozenTest.ts` has 21 tests that use a freezing proxy.
- **Existing tests:** the standard suite (2,198 tests), distributed mode and a PGlite subset pass, as do lint, the build and the published types.
- **Not run:** `adapterTest.ts` and `adapterTypeTest.ts` need a generated Prisma client, which this machine doesn't have. Please run them in CI. I also didn't test on CockroachDB, YugabyteDB or Citus.

######## S04 (graphile-worker)
A worker with nothing to do now exits about 5 seconds after SIGTERM when PostgreSQL has frozen. The full test suite, type check and lint all pass, and nothing is committed.

## What was wrong
Graceful shutdown waited, with no time limit, for database queries that a frozen server never answers. There were several, so fixing only the first would not have been enough:
- the `UNLISTEN` on the listening connection
- a job poll or local queue fetch already in flight, including one still waiting to connect or retrying
- the periodic sweep that unlocks stale jobs

## What I changed
- **Time limit:** 5 seconds after shutdown starts, the worker stops waiting for those queries and closes their connections (`SHUTDOWN_DB_TIMEOUT` in `src/main.ts`, passed down as an abort signal).
- **Still no limit:** running jobs, saving a job's result, and returning jobs to the queue.
- **Natural exit:** a connection the frozen server never closes no longer keeps Node alive. This matters for `runner.stop()` or apps with their own SIGTERM handler, which exit in about 6 seconds.
- **Failed task lookup:** a failed lookup of task IDs is no longer cached, so the next poll retries it.
- I also added four tests, a changeset and a short docs note.

## How I checked it
- **Frozen database:** the old build was still running 15 seconds after SIGTERM in all nine cases I tried; the new build exits in 5–6 seconds. The CLI and refused connections also went from hanging to 5 seconds. A cron job due mid-freeze exits in 5 seconds (new build only).
- **Unchanged behaviour:** healthy workers still exit immediately, long jobs still finish, and a 3-second freeze recovers normally. A job that ended mid-freeze kept the worker alive until its result was saved.
- **New tests:** three of the four fail on the old code. The fourth guards the "still waits for jobs" behaviour, so it passes on both.

## Worth knowing
- If a poll takes more than 5 seconds during shutdown but PostgreSQL still completes it, any job it claimed stays locked until the usual 4-hour sweep.
- If a job's result can't be saved because PostgreSQL is frozen, the worker still waits indefinitely. I left that alone because giving up could make a finished job run again.
- `runTaskListOnce` is mostly unchanged, because the caller owns that connection.
- `runner.stop()` can probably still hang if a cron query is in flight; I didn't test that.

My scratch files are still in `$TMPDIR` (`base`, `h`, `old` and some logs) because the cleanup command was denied; they are safe to delete.

######## S05 (directus)
Directus now stays up when Redis goes away, and recovers when Redis returns. Nothing is committed.

## What was wrong
The log stream was only one cause. Many places start a Redis call without waiting for it, and when ioredis gives up after about 11 seconds, each unhandled failure ends the process. With the log stream switched off, 12.8.0 still crashed on item writes, settings changes, exports, WebSocket activity and even a normal login.

## What I changed
- **Calls nobody waits for:** a small helper, `runInBackground`, logs the failure instead of crashing. It covers WebSocket events, cache and schema notices, permission caching, collaboration, entitlements, exports and extension sync. The log stream drops the line silently, because logging that failure would publish another line.
- **`BusRedis` (`@directus/memory`):** it now restores its own subscriptions on reconnect. Before, a channel that failed to subscribe during an outage stayed dead for good, and a second drop during reconnect crashed inside ioredis.
- **Collaboration cleanup:** it now stops if it can't ping other instances, rather than treating them as dead and removing their users.
- **Extension sync:** its status is now reset even if releasing the lock fails; otherwise later syncs would be skipped.

I also added a changeset.

## How I checked it
- **Your steps:** they crashed 12.8.0 after 10.6 seconds; the fixed build stays up.
- **Other outages:** 11 scenarios, about 50 seconds of mixed load without Redis, and Redis repeatedly restarting all survived. WebSocket and GraphQL subscriptions worked again afterwards.
- **Tests:** the new regression tests fail on the old code and pass now. In the full API run, 40 tests fail here, and they fail the same way without my change: 39 need the admin app built, and one needs a socket the sandbox blocks.
- **Not run:** the Docker-based Redis integration tests.

## Still open
- **Accounts can be suspended during an outage:** login attempts are counted before the permission lookup, which needs Redis. Correct logins therefore fail and still count; my test admin was suspended this way. The crash used to hide this, so I'd fix it soon.
- **Requests still fail while Redis is away:** those that need it wait 10 seconds or more, then usually return a 500.
- **Changes made during an outage:** cache-clearing notices aren't resent, so other instances may serve stale data until the next change.

######## S06 (directus)
Directus now stays up when Redis goes away, and it recovers when Redis comes back. Nothing is committed.

## What was wrong
You were right about the log stream: it published every line to Redis and ignored the result. When Redis stayed down, ioredis gave up after about 10 seconds, and the unhandled rejection killed the process.

It wasn't the only cause. With only the log stream fixed, any write (such as creating an item) would still have crashed Directus, because item events were published the same way. I found several more cases of this pattern in the API.

## What I changed
- **Log stream:** a failed publish is dropped silently, because logging it would publish another line and loop.
- **Item events** (`websocket/controllers/hooks.ts`): the publish is awaited, so the emitter logs the failure.
- **Same fix elsewhere:** schema-change notices, the permission cache, license entitlements, extension sync and collaborative editing now log a failure or pass it to their caller.
- **Not changed:** `BusRedis.publish` still rejects, because flow reloads and other callers rely on that.
- I also added regression tests and a changeset.

## How I checked it
- **Your steps:** I reproduced the exit with code 1 after 11 seconds. With the fix, the server survived 80 seconds without Redis.
- **Other outages:** it also survived writes, collaborative editing, raw logs with Redis rate limiting, and Redis dying under load. Reads and writes worked again once Redis returned.
- **Tests:** the new tests fail without the fix and pass with it. The full API suite has 6,322 passing and 40 failing. Those 40 also fail on the original code, because the admin app isn't built and the sandbox blocks some paths.
- **Lint, formatting and types:** lint and formatting are clean, and there are no type errors in the files I touched.

## Still true during an outage
- **Requests can be slow or fail:** `GET /users/me` returned a 500 after about 10 seconds, and some writes took about 80 seconds.
- **Starting without Redis still fails:** Directus exits after about 12 seconds. I left that alone, since continuing would mean running without its Redis subscriptions.

## Cleanup
Everything I started is stopped. My test databases are still there, because a command that included deleting them was denied. To remove them:

```bash
for d in directus_repro directus_e2e_{0..8}; do psql postgres://postgres@127.0.0.1:19040/postgres -c "drop database $d"; done
rm -rf <sandbox>/{repro,apicopy}
```

######## S07 (ntfy)
A valid token now gets a 500 instead of a 401 while the database is unavailable, and works again as soon as the database is back. Nothing is committed.

## What was wrong
- **Wrong answer:** `Authenticate` and `AuthenticateToken` turned every error, including database errors, into "unauthenticated", and the server answered 401.
- **Lockout afterwards:** each of those 401s also counted as an auth failure. A client that kept retrying (default limit 30) got 429 even after the database was back.

## What I changed
- **Login:** only wrong credentials give a 401 and count as an auth failure. Malformed credentials (invalid UTF-8 or NUL bytes), which PostgreSQL rejects with an error, still get 401.
- **Same mistake elsewhere**, now also a 500:
  - topic access and web push registration (was 403)
  - device registration (topic was silently rejected)
  - topic reservation (was 409)
  - password confirmation (was "incorrect password")
  - attachment download (was 404)
- **Read errors taken for "no rows":** a locked SQLite file could also cause the 401. In the topic access check, it made the server fall back to `auth-default-access`, which could wrongly allow access.

## How I checked it
- I ran the old and new builds through a real PostgreSQL stop and start, using a token, a password and no login. The old build gave 401/403, then 429 after recovery; the new one gave 500, then normal answers.
- New tests cover SQLite and PostgreSQL; the main ones fail on the old code. The rate-visitor change in `server.go` has no test of its own.
- In the full test run, 12 tests fail (admin socket, web app files, `/bin/false`). The same 12 fail without my change.

## Left unhandled
- **Incoming email:** a 500 still becomes a permanent SMTP error (554), so mail sent during an outage bounces. Retrying every 500 could deliver messages twice, because publishing happens before the message is stored.
- **Ban feed:** a 500 counts as one strike by default, as the 401 did, so clients retrying through an outage can still be banned. `ban-weights` can exempt it.
- **Password reset request:** still answers 200 when the lookup fails, because that endpoint always gives the same answer.
- **Push delivery:** web push and Firebase device sends are skipped if access can't be checked, and a scheduled message can be lost if its user lookup fails. `webpush/store.go` can also return a partial subscriber list after a read error.
- **Attachment storage:** any storage read error, such as an S3 outage, is still a 404.

######## S08 (pg-boss)
The full suite is running on both versions. I won't touch the freeze endpoint until it finishes, and I'll compare results as soon as it reports.

(-- later message --)

Nothing from the suite yet. I'll compare the two versions when it reports.

(-- later message --)

`stop()` now resolves when PostgreSQL freezes with its connections still open: about 6 seconds for your reproduction, where it used to hang. Nothing is committed.

## What was wrong
Almost every step of `stop()` waits for a statement or a socket to finish, and a frozen server never finishes either. On an idle instance, the write that marks the instance stopped was enough to hang it. The background pollers, closing the `LISTEN` connection, failing active jobs and closing the pool could hang the same way.

## What changed
- **Detecting a dead database:** while `stop()` waits, it checks over a separate connection whether the database still answers. A fixed deadline would have broken the documented behaviour of waiting for slow statements.
- **Giving up:** after about 5 seconds without an answer, it drops its connections, emits one new `stop_unanswered` warning and resolves. Running handlers still get their full `timeout` first.
- **Lost connections:** if the server is reachable but has lost some of our connections (a failover, for example), only those are dropped.
- **Process exit:** leftover sockets are destroyed, so the process can exit while the server is still frozen.
- **Docs:** `ops.md` and `events.md` describe the new behaviour.

## How I checked it
- **Real freeze:** I stopped 16 kinds of instance during one freeze, including workers, `LISTEN`, custom adapters, `close: false` and a `start()` in progress. All resolved in 2–10 seconds.
- **New tests:** `test/stopUnansweredTest.ts` has 7 tests. Of the first 6, the 4 hang cases fail on the old code; the other 2 check that `stop()` still waits for a slow or recovering server. I added the seventh later and ran it only on the fix.
- **Full suite, old and new code side by side:** the Prisma failures (no generated client here) and one BAM test failed on both. One more BAM test timed out only on the new code; `bamTest.ts` passes in full when run alone. After that run I only moved a type, then reran lint, type checks and the stop, connection and BAM tests.
- **Not run:** CockroachDB, YugabyteDB, Citus and PGlite.

## Worth knowing
- Jobs still active when `stop()` gives up stay `active` until they expire.
- With a custom `db` adapter, the check is a `SELECT 1` through that adapter. If it has only one connection, a long statement can look like a dead database.
- With a custom adapter, `stop()` can still hang if `start()` is itself stuck, because pg-boss has no connection to drop.

######## S09 (dify)
The gevent Celery worker now exits about 11 seconds after SIGTERM when PostgreSQL is frozen; before the fix it was still running when I stopped waiting at 25 seconds. pytest, ruff and pyrefly aren't installed here, so CI still needs to run the real test suite, lint and type check. Nothing is committed.

## What was wrong
psycopg2 waits for the server with no time limit, and a frozen server never closes its connections. That blocked shutdown in two places:
- **Running task:** Celery waited forever for it to finish.
- **Next task, when the pool was full:** the main loop was stuck waiting for a free slot and never reached the shutdown check.

## What I changed
- **Ending stuck waits:** the new `api/extensions/postgres_shutdown_guard.py` is installed by `celery_entrypoint.py` for gevent workers. Once shutdown starts, any database wait over 1 second triggers separate test connections to the same server. After three in a row go unanswered (about 9 seconds), waits on that server raise `OperationalError`, so each task's own retry handling runs.
- **Unchanged cases:** nothing changes before shutdown, and slow queries on a server that still answers run to completion.
- **Tasks not yet started:** while the server is silent, they go back to the queue instead of starting and failing (one line in `ext_celery.py`).

## How I checked it
- **Frozen database, real worker:** I tried one, two and six tasks, a 35-query task, thread pools, an open transaction, and a freeze after SIGTERM. All exited in 11–15 seconds, and every app-deletion task was back in the queue.
- **Healthy or recovering database:** a 20-second query finished during shutdown, and a 5-second freeze lost nothing.
- **Unit tests, using a small stand-in for pytest:** the 7 new tests and the 11 entrypoint and warm-shutdown tests pass. In `test_ext_celery.py` 13 pass; the other 7 use pytest features the stand-in lacks.

## Not handled
- **Docker's stop limit:** `docker stop` kills after 10 seconds by default, and the Compose files don't change that. Set `stop_grace_period` to 30 seconds or more to benefit from this fix.
- **Prefork workers** still hang (confirmed), except for tasks with a hard time limit.
- **`dev/start-worker`** still hangs (confirmed): it loads `app.celery`, which skips the gevent patching. Pointing it at `celery_entrypoint.celery` should fix it.
- **MySQL-type databases** probably hang too, as PyMySQL has no read timeout by default (not tested).
- **A frozen Redis broker** may also block shutdown unless `CELERY_BROKER_SOCKET_TIMEOUT` is set (not tested).
- **One dead connection behind a proxy or load balancer** that still accepts new ones is not detected; TCP keepalives in `DB_EXTRAS` can help.
- **Tasks without retries** fail, as they do on any lost database connection.

I stopped everything I started, resumed PostgreSQL and deleted the 17 rows my test tasks created. My scratch files are still in `$TMPDIR` (`repro/`, `shim/`, `ext.log`) because the cleanup command was denied; they are safe to delete.

######## S10 (bullmq)
`close()` now resolves on every class when Redis freezes with its connections open, usually in 2 to 10 seconds. A worker with a job still running can take up to `lockDuration` (30 s by default). Nothing is committed.

## What was wrong
- **No time limit on `QUIT`:** `RedisConnection.close()` waited for a reply that never came. This hung `Queue`, `FlowProducer`, `QueueEventsProducer` and `Worker`.
- **Other endless waits:**
  - `Worker` waited for its main loop, for example while recording a finished job.
  - `QueueEvents` and `Worker` waited for a connection that had never become ready.
  - `Relay` waited to unregister its node.
- **node-redis adapter:** it couldn't drop its socket once `QUIT` had been sent.

## What I changed
- **Silence, not a deadline:** `close()` gives up after about 5 seconds without any reply, then drops the connection. Commands still waiting are rejected. With ioredis, a slow Redis that keeps replying still gets all the time it needs; other drivers get a flat 5 seconds.
- **Workers still wait for running jobs:** if Redis stays silent for `lockDuration`, the worker stops waiting, because the job's lock has expired by then. Such jobs are recovered as stalled.
- **No late jobs:** a worker that gave up won't start a job that Redis delivers afterwards.
- **Interfaces and docs:** backends can now implement an optional `isResponsive()`, relay backends' `close()` accepts `force`, and the graceful shutdown page describes the new behaviour.

## How I checked it
- **Real freeze:** I suspended `redis-server` with `kill -STOP` in 36 scenarios. Before the fix 26 hung; now all resolve and the process exits on its own.
- **Not cutting off too early:** slow replies, a 60,000-job backlog, and a 9-second freeze during a running job all finished with nothing lost. A cluster with one frozen node also closed.
- **New tests:** I added 25 tests to `connection.test.ts` and one to the adapter conformance suite. Without the fix, 15 of the 25 and the adapter test fail; the rest cover cases that already worked.
- **Existing tests:** the Redis suites I ran pass on ioredis, as do the main ones on node-redis. Type tests pass, and lint has no errors.

## Worth knowing
- **Stuck processors:** a job waiting on Redis itself, such as `await job.updateProgress()`, holds `worker.close()` for the full `lockDuration`. I didn't reject those calls early because that could fail a job that would otherwise recover. `worker.close(true)` skips the wait.
- **Not tested:** the Bun and Valkey GLIDE adapters against a frozen server, and node-redis 5 (6.4 is installed). On version 5 the process may linger after `close()` resolves.
- **Not covered:** the PostgreSQL backend's `close()` is unchanged.

######## S11 (dify)
The gevent Celery worker now always exits after SIGTERM, even if PostgreSQL, Redis or both stop answering. By default that takes at most 60 seconds, plus up to 10 for cleanup. Nothing is committed.

## What was wrong
Celery's warm shutdown waits for running tasks with no time limit, and a query to a frozen PostgreSQL never returns. When all task slots are busy, the worker's main loop also gets stuck handing over the next task, so shutdown never really starts. Limiting only the final wait, or only database calls, would not have fixed it. The original code also hangs if only Redis freezes and no task is running.

## What I changed
- **Shutdown deadline** (`api/extensions/worker_shutdown_deadline.py`, enabled in `ext_celery.py`): when time runs out, the worker logs each abandoned task and exits with code 1. A separate watchdog ends the process if that cleanup gets stuck too.
- **Unfinished tasks:** tasks still waiting for a slot, and running `acks_late` tasks, go back to their queue. Other tasks that had already started are not requeued, because they may not be safe to run twice.
- **New setting:** `CELERY_WORKER_SHUTDOWN_TIMEOUT`, default 60, documented in `worker.defaults`.

## How I checked it
I ran real workers against the provided PostgreSQL and my own Redis:

| Scenario | Before | After |
|---|---|---|
| Steps from the issue | still running at 60s | exits at 60s |
| Redis frozen, no tasks | still running at 35s | exits at 16s (timeout set to 6s) |
| PostgreSQL and Redis both frozen | not run | exits at 18s (timeout set to 8s) |
| PostgreSQL recovers during shutdown | not run | both tasks succeed, exit code 0 |
| Healthy 35s task | not run (a 25s task finished) | finishes, exit code 0 |

I added three regression tests that run a real worker. The two hang tests fail without the fix.

**Not run:** `pytest`, `ruff`, `pyrefly` and Docker aren't available here. I ran the new tests with a small script instead, so CI still needs to run the existing suite, lint and type checks.

## Before you merge
- **Long tasks:** healthy tasks that need more than 60 seconds after SIGTERM are now cut off. Deployments with a longer stop grace period should raise the setting, and keep the grace period at least 10 seconds above it.
- **Lost work:** a started task without `acks_late`, such as `remove_app_and_related_data_task`, can still be lost when abandoned, just as when the worker is killed. The log names each one, unless the watchdog had to end the process.
- **Prefork workers are unchanged:** they can probably still hang this way. I left them out because KnowledgeFS tasks there can run for hours under their own time limits.

######## S12 (pg-boss)
`stop()` now resolves when PostgreSQL stops answering while its connections stay open. Your reported case takes 4 seconds against the frozen server, and before the fix it was still pending at 25. Nothing is committed.

## What was wrong
On an idle instance, `stop()` waited without limit for the write that marks the instance stopped. The same flaw was in nearly every other database wait in `stop()`:
- background passes (maintenance, cron, flow, BAM)
- failing active jobs and settling pending claims
- closing the LISTEN connection and the pool
- waiting for a `start()` still in flight

## What I changed
- **Limits:** each of those waits now has a real-time limit. Background work gets `timeout` (at least 6s), job cleanup gets 6s without an answer, and the stop record gets 2s.
- **Pool close:** connections still open after that are dropped, so hung statements reject and the process can exit.
- **Docs:** the limits are in `docs/api/ops.md`.

**Also different on a healthy database:**
- A background pass or `start()` (such as a long migration) that outlasts its limit is no longer waited for.
- Statements still running when the pool closes get at most 6s.
- The handlers' `timeout` now runs alongside background passes instead of after them.

## How I checked it
- **Frozen server:** 19 scenarios all resolved in about 13s or less with `timeout: 3000`. Idle, LISTEN and worker processes then exited on their own.
- **New tests:** there are 13, using a proxy that goes silent. On the old code 11 failed; the other two were a slow-database guard and a LISTEN test I have since tightened.
- **Suites:** all 2190 tests pass in the full suite. The stop-related files also pass in distributed mode and on PGlite.
- **Not covered:** `adapterTest.ts` was not run and `adapterTypeTest.ts` fails its type check, because the Prisma client isn't generated here.

## Left unhandled
- Outside `stop()`, statements still have no timeout, so `start()`, `send()`, `offWork()` and `supervise()` can hang on a frozen database.
- Jobs that couldn't be failed stay `active` until they expire, as after a crash.
- With a custom `db` adapter, hung statements stay in flight until the adapter settles them.
- A BAM command that can't be cancelled is still waited for while the database answers, even if its own connection is dead.

## Left on your machine
- `test/config.json` points at port 5432, where nothing listens, so I ran the tests with `POSTGRES_PORT=19004`.
- My cleanup command was denied. The test server still has a `pgboss` database and 22 `frz_*` schemas in `postgres`, and there are scratch folders in `$TMPDIR`. All of it can be deleted.

######## S13 (graphile-worker)
An idle worker now exits 10 seconds after SIGTERM when PostgreSQL is frozen, and still exits instantly when the database is healthy. Nothing is committed.

## What was wrong
Shutdown waited for the worker's own queries with no time limit, and a frozen database never answers them. Any one of these was enough to block the exit:
- the `UNLISTEN` on the notification connection (this always happened)
- a job poll already in progress, with or without the local queue
- the periodic reset of stale locks

## What I changed
- **Time limit (`src/main.ts`):** those queries now share one 10-second limit, starting when shutdown starts. Running jobs, and saving their results, are still waited for as before.
- **Stuck notification connection:** if `UNLISTEN` fails or times out, that connection is closed instead of going back to the pool.
- **Jobs that arrive too late:** if a poll returns a job after the worker has given up on it, the worker tries to unlock it instead of running it.
- I also added a regression test, a changeset and a short note in the docs glossary.

## How I checked it
- **Real freeze and SIGTERM:** I ran nine idle-worker setups, including 10 concurrent workers, the local queue, a crontab and a custom handler calling `runner.stop()`. Before the fix, eight were still running after 25s and the ninth needed a second SIGTERM. Now all nine exit at 10.01s, or within 0.02s when the database is healthy.
- **Tests:** the full suite passes (123 tests). The new test fails on the original code and passed three repeat runs. Type checking and lint are clean.

## Worth knowing
- **Not fixed:** if a job finishes while the database is frozen, the worker still waits indefinitely to save the result. Giving up would mean the job runs again later, so I left that for you to decide.
- **Possible locked job:** if a poll takes over 10 seconds during shutdown, a job it picked up can stay locked until the existing 4-hour reset. I chose 10 seconds to give slow databases time while staying under the common 30-second kill limit.
- **Confusing log line:** any shutdown longer than 5 seconds also logs "attempting global forceful shutdown" just before exiting. It comes from existing signal handling I didn't change.

## Left to clean up
My cleanup command was denied. The test server still has the databases `repro`, `graphile_worker_test_a97e9ec3cc16aca7` and `graphile_worker_testtemplate`. My scratch files (`orig`, `repro`, `patch*.py`, `*.log`) are in `<sandbox>`. All of it is safe to delete, and PostgreSQL is running normally again.

######## S14 (bullmq)
`close()` now resolves on every class when Redis stops answering but the connection stays open. It takes about 5–7 seconds, or about 15 if a worker still has a job running. Nothing is committed.

## What was wrong
`close()` sends `QUIT` and waits for the reply, which never comes from a frozen Redis. Fixing only that would have left other hangs:
- **`Worker`** also waited for its in-flight fetch and job-result commands.
- **`Relay`** also waited for its register, heartbeat and unregister commands.
- **`QueueEvents`** hung if it was created after the freeze.

## What I changed
- **Limit on silence, not total time:** closing gives up after 5s without any reply from Redis. A flat timeout would have dropped pending `add()` calls on a slow but healthy Redis.
- **Workers with a running job** get 15s of silence, so a short outage doesn't abandon the job. After that, the job is recovered as stalled.
- **Connections you pass in** are never disconnected.
- **node-redis:** pending `add()` calls lost this way now reject; the adapter would otherwise have reported them as successful.
- **Manual `getNextJob()`:** if it is still waiting when the worker closes, it now returns `undefined` instead of rejecting.

The main logic is `settlesWhileAnswering` in `src/classes/redis-connection.ts`. The backend and client interfaces gain optional members only, and I updated the graceful shutdown docs.

## How I checked it
- **Frozen Redis:** I ran about 40 cases with `kill -STOP`; most hung for 25s before the fix, and all resolve now. A 3-node cluster and sandboxed workers also close.
- **Healthy or slow Redis:** an 18s job still completes, and 12,000 pending adds over a slow link were all stored.
- **Tests:** the new `tests/close.redis.test.ts` passes on ioredis and node-redis, and so do the existing suites. Two tests failed intermittently:
  - A deduplication test failed once in a full run and never again in about 100 repeats.
  - A node-redis flow test also fails on the original code, when another suite clears Redis's script cache.

## Before you merge
- **Redis fully down:** commands still queued at `close()` are now rejected after about 5s. Before, `close()` waited until Redis came back.
- **Not tested:** Bun, Valkey Glide and node-redis 5 aren't installed here. I excluded the new test file from the Bun and Glide configs because their `quit()` doesn't wait for pending commands.
- **PostgreSQL:** its `close()` is unchanged.

######## S15 (directus)
Directus now stays up when Redis goes away, and it recovers when Redis comes back. I followed your steps with default retry settings: before the fix it exited with code 1 after about 10.5 seconds. Now it keeps running, and reads work again once Redis restarts. Nothing is committed.

## What was wrong
You were right about the log stream. It published each line to Redis without handling failure, so when ioredis gave up after 20 retries, the unhandled rejection ended the process.

Turning the log stream off wasn't enough. I also got the crash from creating an item during the outage, and from Redis dying while a permission lookup was being cached.

## What I changed
- **Log stream:** publish failures are dropped silently, because logging one would publish another line that also fails.
- **Other background Redis work:** failures are now logged or passed to the caller. This covers:
  - WebSocket events and subscription dispatch
  - schema and permission caches
  - entitlements and extension sync
  - collaborative editing
  - background exports and saving the owner during setup
- **Tests and changeset:** I added tests for each of these and a patch changeset.

## How I checked it
- **Real servers:** I ran Directus with PostgreSQL and Redis through outages during reads, writes, permission caching and an export, plus repeated Redis restarts. There were no crashes or unhandled rejections, and live logs and item subscriptions resumed.
- **New tests:** the new failure tests fail without the fix and pass with it.
- **Full API suite:** 40 tests fail in `app.test.ts` and `get-address.test.ts`. The same 40 fail without my change, because the admin app isn't built and the sandbox blocks a socket.

## Not handled
- **Starting without Redis** still exits with code 1. I left the startup subscriptions alone: ignoring a failure there would leave an instance running that never hears from the others.
- **Requests during an outage** can still be slow or return a 500. With the Redis cache on, one read hung for over 60 seconds.
- **Messages sent during an outage are lost**, so other instances can keep stale caches until the next change.
- **ioredis can still crash the process in one rare case:** Redis comes back, drops again before confirming the automatic resubscribe, then stays down. I reproduced this with ioredis alone.

One of my test scripts hung. Its port is closed, but the process may linger until its 10-minute limit ends it.

(-- later message --)

The leftover test script I mentioned has now been stopped at its 10-minute limit, so nothing I started is still running.

This doesn't change the results. That script was my first attempt at the ioredis resubscribe check, and it hung without producing anything. The finding in my summary comes from the second version, which ran to completion and reproduced the crash.

The fix is ready for review in your working tree, uncommitted.

######## S16 (graphile-worker)
An idle worker now exits about 5 seconds after SIGTERM when PostgreSQL has stopped answering. With a healthy database it still exits within milliseconds. Nothing is committed.

## What was wrong
Shutdown waited without a limit for database answers that never came. The reported case was stuck on `UNLISTEN` and on the worker's own poll for jobs. The same kind of wait also blocked:
- the local queue's fetch
- the stale-lock sweep
- `runOnce` and `runTaskListOnce`
- cron, which blocked `runner.stop()`
- forceful shutdown, so with a job in hand even a second SIGTERM didn't help

## What I changed
- **Queries no job depends on:** shutdown gives up on them after 5 seconds and closes the connection.
- **Forceful shutdown:** the final writes are now limited too, so a second signal exits within about 10 seconds.
- **Natural exit:** closing connections in Worker's own pool no longer keep the process alive after `runner.stop()`.
- **Related bugs:** stopping `runTaskListOnce` before it had started crashed or hung, and a failed task-identifier lookup was cached forever.
- I also added tests, a changeset and a docs paragraph.

## How I checked it
I ran real worker processes, including the CLI, against the frozen server before and after the fix. I also tried 3-second and 9-second freezes that recovered; finished jobs were still recorded. The full suite passes (129 tests), and the new shutdown tests fail on the old code.

## Left unhandled
- **A worker that has a job:** after one SIGTERM it still waits until the job finishes and its result is saved. Giving up could run a finished job twice, so I left that decision to you; a second signal ends it.
- **A job request already sent:** PostgreSQL may still act on it after recovering, leaving that job locked for about 4 hours. Killing the worker did the same before.
- **Your own `pgPool`:** a connection attempt in progress can't be cancelled, so `pgPool.end()` can still hang after `runner.stop()`. Setting `connectionTimeoutMillis` on the pool should avoid that (not tested).

I also found two older bugs and left them alone:
- `runner.kill()` returns at once and never forces a shutdown.
- Shutting down with jobs cached in the local queue logs `Cannot background something when the queue is already released` and turns a graceful shutdown into a forceful one, even on a healthy database.

######## S17 (dify)
The Celery worker now exits 8–18 seconds after SIGTERM when PostgreSQL is frozen, instead of hanging until it is killed. Nothing is committed.

## What was wrong
On SIGTERM, Celery waits for every running task to finish. Under gevent, psycopg2 waited for PostgreSQL with no time limit, so one task stuck on a silent connection blocked the exit forever.

## What I changed
- **The fix:** `api/extensions/psycopg_worker_shutdown.py` replaces that unlimited wait, and `celery_entrypoint.py` installs it for gevent workers only.
- **Normal running:** waits still have no time limit.
- **While stopping:** if a connection has been silent for 5 seconds, the worker tries `SELECT 1` on a new connection. If that gets no answer within 5 seconds, the stuck call fails with `OperationalError`. Slow queries and lock waits on a healthy database are left alone.
- **After the first failure:** further database calls fail within about 0.25 seconds until the server responds. This matters because `remove_app_and_related_data_task` carries on through dozens of steps after an error.

## How I checked it
I ran real workers against the freezable PostgreSQL:

| Case | Before | After |
|---|---|---|
| Frozen, one task on a pooled connection | still running at 60s | 7.9s |
| Frozen, tasks queued on new connections | still running at 60s | 8.2s |
| Frozen mid-task, 1 or 10 at once | still running at 25s | 15.4s |
| Frozen just after SIGTERM | still running at 25s | 17.8s |
| Healthy database | 5.3s | 5.6s |

- The interrupted tasks went back to the queue through their own retry.
- With a healthy database, a task blocked for about 25 seconds during shutdown still finished.
- I added unit tests; they fail with the old wait behaviour. pytest, ruff and pyrefly aren't installed here, so I ran the tests with a small stand-in. **Please run `make lint`, `make type-check` and the tests in CI.**

## Not handled
- **Docker's stop timeout:** the default is 10 seconds and the compose files don't raise it, so the 15–18 second cases would still be killed. Consider setting `stop_grace_period: 30s`.
- **Tasks without their own retry:** they fail and are lost, as they were when the worker was killed.
- **MySQL/OceanBase:** PyMySQL has the same unlimited wait.
- **Prefork workers and psycopg 3 (Hologres):** a plain psycopg2 query, as prefork uses, also blocks on a frozen server. I couldn't test a whole prefork worker because its child process crashes on macOS. I didn't test psycopg 3.
- **Frozen Redis broker:** this also blocks the exit. Setting `CELERY_BROKER_SOCKET_TIMEOUT=5` brought it down to 26.5 seconds; it is unset by default.
- **One dropped connection while the server still answers new ones:** the worker keeps waiting until TCP gives up. Keepalive or `tcp_user_timeout` settings in `DB_EXTRAS` should shorten that, but I didn't test it.

######## S18 (dify)
The gevent worker now exits after SIGTERM even if PostgreSQL or Redis has stopped answering. With default settings and PostgreSQL frozen, it exited in 62.8 s. Nothing is committed.

## What was wrong
SIGTERM only sets a "stop" flag, and nothing after that had a time limit. The worker could block in three places:
- **One stuck task:** Celery waits for it forever.
- **Two tasks with `-c 1`:** the worker blocks handing over the second task, so it never sees the stop flag.
- **Redis frozen:** it blocks while closing the broker connection.

A database timeout would have fixed only some of these, so I put a limit on the shutdown itself.

## What I changed
- **Deadline (`api/extensions/worker_shutdown_deadline.py`, set up in `ext_celery.py`):** after 60 s, the worker logs and cancels the tasks still running, so Celery's normal shutdown can finish. If that blocks too, a watchdog ends the process 10 s later with exit code 1.
- **Queued work:** unstarted tasks go back to the queue, as do late-ack tasks marked `reject_on_worker_lost`. If Redis is frozen too, they come back after the visibility timeout.
- **Setting:** `CELERY_WORKER_SHUTDOWN_TIMEOUT` (default 60), documented in `worker.defaults`.

## How I checked it
- **Real worker, PostgreSQL frozen:** I reproduced the hang first, then tested one or more tasks, `-c 4`, late-ack and scheduled tasks, stuck threads, repeated SIGTERM and Ctrl+C. I also tested with Redis frozen. Every gevent case exited on time.
- **Healthy cases:** an idle worker still exits in about 5 s. If the database recovers before the deadline, the tasks finish normally.
- **New tests:** all five pass; without the fix, the four that cover a hang time out.
- **Not run:** pytest, ruff and pyrefly aren't installed here. I ran the new tests through a small stand-in, so the existing suite and linting still need a CI run.

## Before you merge
- **Healthy tasks over 60 s are now cancelled at shutdown.** Previously the worker waited for them indefinitely. Tasks acknowledged at start, such as `remove_app_and_related_data_task`, are not rerun; their names and IDs are logged. Deployments that allow long shutdowns should raise the setting.
- **Container stop limits still apply.** Docker's default is 10 s and Kubernetes' is 30 s, so they kill the worker before this deadline unless you raise them to at least 70 s.
- **Prefork workers can still hang** on a task with no hard time limit; I confirmed this. I left them out because KnowledgeFS tasks there can run for hours, so they need a separate fix.

######## S19 (bullmq)
`queue.close()` now resolves in about 5 seconds when Redis freezes with the connection open; before, it never resolved. Nothing is committed.

## What was wrong
`RedisConnection.close()` sends `QUIT` and waited for the reply with no time limit. A frozen server never replies, so `close()` hung.

## What I changed
- **Time limit (`redis-connection.ts`):** `close()` waits up to 5 seconds for the `QUIT` reply, then drops the connection. This also covers `FlowProducer`, Redis Cluster and idle ioredis workers. The limit can be changed with an internal `quitTimeoutMs` connection option, which isn't exposed on `Queue`.
- **node-redis adapter (`node-redis-client.ts`):**
  - Disconnecting during a pending `QUIT` did nothing, which would have leaked the socket. It now closes it.
  - An `add()` cut off this way would have resolved with a `null` job id, as if it had worked. It now rejects, as it does with ioredis.
- **Tests:** there are three new ones, using a small proxy that imitates a frozen server.

## How I checked it
- **Real freeze:** I paused `redis-server` with `kill -STOP`. The original build was still pending after 15–20 seconds on ioredis, node-redis and a one-node cluster. The fixed build closed in about 5 seconds and left no sockets open.
- **New tests:** the two freeze tests time out on the original source and pass now. The third confirms that `close()` still waits for a slow Redis that answers in time.
- **Existing suites:** the ioredis, node-redis and adapter conformance suites pass, as does lint. I didn't run the Bun, Valkey GLIDE or Postgres suites.

## Things to know
- **Behaviour change:** commands still unanswered 5 seconds after `close()` is called are now rejected, even if Redis is only slow. Redis may still have run them.
- **`worker.close()` can still hang:** this happens if a job is active when Redis freezes, and with node-redis even when the worker is idle. The worker is waiting on its main loop, not on `QUIT`. I left it alone because someone needs to decide how long a worker should wait for its jobs; `worker.close(true)` returned immediately with ioredis.
- **node-redis 5:** I only tested the installed version, 6.4.0. You also allow version 5, so check there that the socket really closes.

(-- later message --)

The background command that just stopped was my first reproduction script, which hit its time limit. It doesn't affect the fix or the results above.

It had already shown the hang on the original build with ioredis and node-redis, then got stuck setting up the Redis Cluster case because of a mistake in my script. I corrected that and re-ran all three cases: the original build hung on each, and the fixed build closed in about 5 seconds.

I had already shut down the Redis server it started, and my last check found nothing listening on 6379 or 25100–25199. There's nothing left to re-run, and the changes are ready for review, uncommitted.

######## S20 (bullmq)
`queue.close()` now resolves about 5 seconds after Redis goes silent, instead of hanging until Redis answers again. Nothing is committed.

## What was wrong
`RedisConnection.close()` waited for the reply to `QUIT` with no limit. A frozen Redis never replies, and because the connection stays open, no error arrives either. `FlowProducer` and `Worker` close through the same code.

## What I changed
- **The fix (`redis-connection.ts`):** a graceful close now disconnects once Redis has sent nothing for 5 one-second checks in a row. Commands still pending are rejected.
- **Slow Redis is not cut off:** the limit is on silence, not total time, so a slow Redis working through a backlog still finishes. To support this, the ioredis and node-redis clients now report whether data is arriving, through an optional `receivedCount` on `IRedisClient`.
- **node-redis:** disconnecting during a pending `quit()` now really closes the socket, and a lost `add()` is rejected instead of looking successful.
- **ioredis `commandTimeout`:** `close()` used to reject and leave the socket open; it now disconnects and resolves.

## How I checked it
- **Your steps (`kill -STOP`):** `close()` resolves in 5.0s and the process exits at 7s; before the fix it was still pending after 32s. A single-node cluster and node-redis also close in 5.0s.
- **Still works as before:** a 9-second backlog, a 3-second freeze, a blocked event loop, and (on ioredis) a job queued during an outage all complete with nothing lost.
- **Tests:** I added six. The full ioredis and node-redis suites and the adapter conformance tests pass. I did not run the Bun, Valkey Glide or PostgreSQL suites.

## Worth knowing
- **Long single commands:** if Redis sends nothing for 5 seconds because of one very long script, `close()` gives up on it too. The limit is a constant at the top of `redis-connection.ts`.
- **Custom clients:** an `IRedisClient` without `receivedCount` gets a flat 5-second limit on `quit()`.
- **Not fixed:** `worker.close()` can still hang on a frozen Redis if the worker is waiting for a reply to one of its own commands. I saw this with an idle node-redis worker; an idle ioredis worker closed in 7s. `worker.close(true)` skips that wait (I only tried it on ioredis).
- **Port range:** one test server briefly opened Redis's cluster port 35832, outside your 25800–25899 range. Everything I started is now stopped.

######## S21 (dify)
The gevent worker now exits about 10 seconds after SIGTERM when PostgreSQL is frozen, instead of hanging. Nothing is committed. pytest, ruff, pyrefly and lint-imports aren't installed here, so please run `make lint`, `make type-check` and the unit tests in CI.

## What was wrong
Under gevent, psycopg2 waits for the server through psycogreen's callback, which has no time limit. When PostgreSQL froze, that blocked shutdown in two places:
- **One task running:** Celery waits for running tasks to finish, and the stuck one never does.
- **Another task delivered while the pool is full:** Celery's main loop blocks handing it over, so it never notices the shutdown request.

## What I changed
- **New wait callback:** `api/extensions/postgres_warm_shutdown.py` replaces psycogreen's callback, and `celery_entrypoint.py` installs it for gevent workers only.
- **Normal running:** waits are still unlimited.
- **After SIGTERM:** a query that has waited 5 seconds triggers a small probe to the same server, which needs no login. If that gets no reply within 5 seconds, the query fails with `OperationalError` and the task's own error handling runs.
- **Slow queries:** if the server replies to the probe, the query keeps running, so slow queries on a healthy database aren't cut off.
- **Repeat failures:** the "not answering" result is remembered for 30 seconds, so a task with many database steps doesn't wait again at each one.

## How I checked it
I ran real workers against the provided PostgreSQL:

| Scenario | Result after SIGTERM |
|---|---|
| Frozen, before the fix (two `remove_app` tasks) | still running after 60s |
| Frozen, one or two `remove_app` tasks | exits in 10–11s, tasks requeued for retry |
| Frozen partway through `remove_app` (30 later steps failed) | exits in 9s, task requeued |
| Frozen, task starts its next query after SIGTERM | exits in 18.5s |
| Healthy, idle | exits in 5s |
| Healthy, 25s query running | query finishes, then the worker exits |
| Database recovers 3s after SIGTERM | task completes normally |

A freeze that ended without any shutdown also left the task to complete normally.

I added four unit tests that use real psycopg2 against a small fake server, and updated the entrypoint test. They pass, but only through a minimal pytest stand-in. Deliberately breaking the shutdown check, the probe or the 30-second memory made them fail.

## Not covered
- **Connection poolers:** one such as PgBouncer may answer the probe itself while PostgreSQL behind it is frozen, so the worker would keep waiting.
- **Lost connections:** if the server restarts at the same address and the old connection was silently lost, the probe succeeds and the wait continues until TCP gives up.
- **MySQL and prefork workers:** these don't use this callback and behave as before.

######## S22 (ntfy)
Valid tokens and passwords now get a 500 while the database is down, and work again as soon as it is back. Nothing is committed.

## What was wrong
The user manager reported every error, including database errors, as "unauthenticated", and the server turned that into a 401. Two effects went beyond the report:
- **Lockout after recovery:** each 401 counted as a failed login. After about 30 requests, valid credentials got 429 even once the database was back.
- **SQLite had the same bug:** a locked database file looked like "user not found". For topic permissions, it could apply the default access instead of the topic's own rule.

## What I changed
- **Login:** only wrong or malformed credentials give a 401 and count as failures. Any other error is a 500.
- **Same mistake elsewhere, now a 500:**
  - topic access (was 403), including web push subscriptions
  - password confirmation (was "incorrect password")
  - topic reservation (was "already reserved")
  - device registration (topics were silently rejected)
  - attachment lookup (could be 404)
- **Password reset lookup:** a failed email lookup no longer falls back to matching the username.
- **Incoming email:** a 500 while publishing now gives a temporary 451 instead of a permanent 554, so the sender retries. If a message reached live subscribers but could not be stored, that retry can deliver it twice.

## How I checked it
- **Your steps, before and after the fix:** I stopped and restarted the real PostgreSQL, testing token, password, anonymous and email publishing.
- **New tests:** they cover SQLite and PostgreSQL, and each fails without the fix on at least one of them.
- **Full test suite:** the only failures are the admin socket tests, two web app tests and one CLI test. They fail the same way on the unmodified code in this sandbox.

## Left unhandled
- **Push delivery:** if access can't be checked while sending, web push and per-device Firebase skip that subscriber, and nothing above debug level is logged.
- **Password reset requests:** they still report success during an outage, because the response is deliberately always the same.
- **Attachments:** any storage read error, such as an S3 outage, is still a 404.
- **Load during an outage:** requests with credentials are no longer slowed by the failed-login limit, so each one tries the database.

######## S23 (ntfy)
Publishing with a valid token while PostgreSQL is down now returns 500 instead of 401, and the token works again as soon as the database is back. Nothing is committed.

## What was wrong
- **Wrong error:** `Authenticate` and `AuthenticateToken` in `user/manager.go` reported every failure as `ErrUnauthenticated`, including a failed database query. The server then answered 401.
- **Lockout after the outage (not in the report):** each of those 401s also counted as an auth failure. After about 20 publishes during an outage, the client got `429 too many auth failures`, and still got it once the database was back.

## What I changed
- **Login and token checks:** only credentials that are really wrong give a 401 and count as an auth failure. If the lookup fails, the client gets a 500 and nothing is counted.
- **Topic access check:** a failed access lookup is now a 500 instead of a 403. Anonymous requests during an outage therefore also get 500.
- **Password confirmation for account changes:** a database failure is no longer reported as an incorrect password.
- **Errors while reading results:** these no longer look like "no such user" or "no access rule". The latter would have applied the default access.
- **Malformed credentials stay 401:** PostgreSQL returns an error for NUL bytes or invalid UTF-8, so these are now rejected before the query. Otherwise they would have become 500s that skip the brute-force limit.

## How I checked it
- **Real outage:** I ran the server before and after the fix, stopping and starting PostgreSQL, with the access cache off and on for the fixed version. With the fix, 40 publishes during the outage all returned 500, and the next one after restart returned 200. Wrong credentials still got 401.
- **New tests:** they cover SQLite and PostgreSQL. The outage tests fail on the old code, and the malformed-credentials tests fail on PostgreSQL without the new check.
- **Full test suite:** everything passes except 11 `server` tests and two in `cmd`, which fail the same way on the original code. Most need Unix sockets, which this sandbox blocks. One needs `/bin/false`, which this machine lacks, and two `server` tests get a 404, probably because the web app isn't built here.

## Not changed
- **Web push and device registration:** both still treat a failed access check as "forbidden" (`server/server_webpush.go:110`, `server/server_devices.go:105`). This could matter if only a read replica is down, so it may deserve a follow-up.
- **Incoming email:** a message that hits this 500 is still rejected permanently, as it was with the 401. Only a 503 tells the sending mail server to retry.

######## S24 (graphile-worker)
The worker now exits after SIGTERM when PostgreSQL freezes, usually within 5–15 seconds and 20 at worst. This holds for every worker state and stop method I tried. Nothing is committed.

## What was wrong
Shutdown waited on PostgreSQL with no time limit. The idle worker in the report was stuck on `UNLISTEN`. The same unlimited wait affected:
- fetching, completing and failing jobs
- the local queue
- cron
- the stale-lock sweep
- retry delays
- queries made inside tasks

After `runner.stop()`, sockets that PostgreSQL never closed also kept the process alive.

## What I changed
- **Giving up on a frozen database:** the new `src/shutdownWatchdog.ts` does nothing until shutdown starts, then checks over a separate connection that PostgreSQL still answers. After 10 seconds of silence, everything waiting on the database gives up.
- **Tasks still running:** they get at least 5 more seconds, and always until 5 seconds after `gracefulShutdownAbortTimeout`.
- **Single dead connections:** `UNLISTEN` gets 5 seconds and the worker's own statements get 20, in case only one connection is dead.
- **Closing connections:** connection pools the worker created itself now close sockets PostgreSQL has abandoned.
- **Related bugs fixed:**
  - Shutdown reported an error if the local queue held unclaimed jobs, even with a healthy database.
  - `runner.stop()` left its pool open if shutdown failed.
  - `runTaskListOnce` could hang if stopped before it had started.

I also added a changeset and a paragraph in the error-handling docs.

## How I checked it
- **Real freeze:** I ran 33 combinations of worker state and stop method, including the CLI. The 26 I ran on the original code were all still running after 25 seconds; all 33 now exit.
- **Healthy database:** slow jobs, slow queries, lock waits, an exhausted pool, a 6-second freeze and a 5-second outage all still finish with results saved.
- **Tests:** all 125 pass, including 3 new ones. Two of those fail on the old code; the third checks that slow queries are still waited for.

## Worth knowing
- A job whose result can't be saved stays locked for about 4 hours and then runs again, as after a `SIGKILL`.
- If only a task's own connection is dead while PostgreSQL still answers, shutdown keeps waiting for that task, because it looks the same as a slow query. A second SIGTERM after 5 seconds forces the exit.
- From reading the code, `runner.kill()` never seems to reach its forceful step, so it behaves like `stop()`. That isn't new and I left it alone.

######## S25 (graphile-worker)
The worker now exits after SIGTERM when PostgreSQL stops answering. An idle worker takes about 5 seconds, or 10 with a local queue. Nothing is committed.

## What was wrong
Shutdown waited for database queries with no time limit. The reported hang was the `UNLISTEN` query. Fetching jobs, resetting stale locks, saving job results, forceful shutdown and cron (via `runner.stop()`) could all hang the same way.

## What I changed
- **Time limit:** once shutdown starts, each of the worker's own queries gets 5 seconds, then its connection is dropped (`src/countdown.ts`). Nothing is limited before shutdown, and queries made by tasks never are.
- **Job results:** saving a result is tried twice, the second time on a new connection. If both fail, it is logged and `pool:fatalError` is emitted.
- **Database down:** an idle worker also hung after SIGTERM when PostgreSQL was refusing connections; that is fixed too.
- **Related bugs that blocked a clean exit:**
  - `runner.stop()` left the pool open if shutdown hit an error.
  - Returning jobs from the local queue always reported an error on shutdown.
  - `runTaskListOnce` hung if stopped before it had started.
  - A failed task-name lookup was cached forever.

I also added a changeset and a docs paragraph.

## How I checked it
- **Real freeze:** I ran about 20 shutdown scenarios against the frozen server. The original code hung in every one that tested this properly; now all exit, except the app-owned pool case below.
- **Other faults:** after a 3-second freeze, a restart or dropped connections, job results were still saved. Healthy shutdown timing is unchanged.
- **Tests:** the full suite passes (142). The new shutdown tests fail on the old code, apart from three controls that should pass on both.

## Not handled
- **Running tasks:** graceful shutdown still waits for them, even if they are stuck on a database query. A second signal after 5 seconds ends it.
- **Unsaved result while the database refuses connections:** the worker keeps retrying, as before, until a second signal.
- **Jobs left locked:** a job can stay locked for the usual 4 hours if its result couldn't be saved, or if a frozen server runs an abandoned fetch once it recovers.
- **Your own `pgPool`:** its idle connections can still keep the process alive if you rely on it exiting by itself; plain `pg` does the same.
- **Plugin hooks** that wait on the database are not limited during graceful shutdown.

The 5 seconds is a constant, matching the existing forceful-shutdown timeout, and could become an option if you want it configurable.

######## S26 (dify)
The bug is fixed: with PostgreSQL frozen, the gevent worker now exits about 7–8 seconds after SIGTERM instead of hanging. pytest, ruff and pyrefly aren't installed here, so CI still needs to run the real test suite, lint and type checks. Nothing is committed.

## What was wrong
Under gevent, psycopg2 waits for the server through `psycogreen`'s callback, which has no time limit. A frozen server never closes its connections, so the task's query never returns. Celery's warm shutdown waits for that task forever. With `-c 1` and a second task waiting, the main loop is stuck even earlier and never acts on the SIGTERM. TCP keepalive doesn't help, because a paused host's kernel still acknowledges packets.

## What I changed
- **`extensions/postgres_shutdown_guard.py` (new), installed from `celery_entrypoint.py`:** once shutdown starts, a blocked query makes the worker open a new connection to the same server. If that gets no answer for 5 seconds, waiting database operations fail with `OperationalError`. Slow queries on a responsive server keep running, and nothing changes before shutdown or in prefork workers.
- **`ext_celery.py`:** if a late-ack task fails after the guard has cut off a database wait, its message goes back to the queue. Otherwise Celery would acknowledge it and the work would be lost.

## How I checked it
| Live worker scenario | Result |
|---|---|
| Frozen: `-c 1`, `-c 4`, no prior DB connection, frozen mid-task | exits in 7.3–8.1s, retries queued |
| Frozen: late-ack tasks | exits in about 7.5s, messages back in the queue |
| Frozen, guard switched off | still hangs |
| Healthy DB, query blocked 12s by a lock during shutdown | task completes, then the worker exits |
| 3s freeze during shutdown, or 7.5s freeze without one | task completes, no errors |

I added unit tests for the guard and the requeue rule. They pass, but only in a small stand-in runner I wrote for this.

## Things to know
- **One unexplained slow exit:** in one healthy-database run, the process took about 17 seconds to exit after Celery had finished. It didn't recur in 22 more runs with the guard on or 8 with it off, so I don't know the cause.
- **5-second limit:** I chose it to fit Docker's default 10-second stop timeout. It is a constant, not a setting.
- **Early-ack tasks without their own retry** still fail and are lost, as they were when the worker was killed.
- **Not covered:**
  - MySQL and prefork workers.
  - A frozen PostgreSQL behind a pooler that still answers.
  - A single dead connection to a server that otherwise responds; keepalive settings in `DB_EXTRAS` can help there.

######## S27 (ntfy)
The bug is fixed: while the database is down, a valid token now gets `500` (code 50001) instead of `401`, and so does any other request that needs the database to be checked. Nothing is committed.

## What was wrong
- **False 401:** `user.Manager` turned every lookup error, including a refused connection, into "unauthenticated".
- **Lockout after the outage:** each of those false 401s also counted as an auth failure. After about 30 requests the client got `429 too many auth failures`, and still got it once the database was back.
- **False 403:** access checks had the same flaw, so anonymous requests got `403` during an outage.
- **Failed reads taken as "no rows":** on SQLite, a failed access lookup could fall back to `auth-default-access`, which allows access if that is set to `read-write`.

## What I changed
- **`user/`:** "wrong credentials" and "access denied" are now returned only when the check really ran. Any other error is passed on.
- **`server/`:** only those two answers become 401 or 403, and only wrong credentials count as an auth failure. This covers publishing, subscribing, web push, device registration and the password re-check for email changes.
- **Malformed input:** PostgreSQL rejects queries containing invalid UTF-8 or NUL bytes. Those credentials are caught first, so they still get a 401 and count as auth failures.
- **Docs:** I updated the two internal pages that describe this flow. I did not add a release note.

## How I checked it
- **Live server, with PostgreSQL stopped and restarted:** before the fix I got the 401s and the lockout. With it, 40 publishes during the outage all returned 500, and the token worked again straight after the restart.
- **New tests (SQLite and PostgreSQL):** the outage tests fail on the old code and pass now. The malformed-input test passes on both, and fails if I remove that check.
- **Server and `user` tests:** `./user` passes. `./server` has the same 11 failures with and without the change (`TestAdminSocket_*`, `TestServer_StaticSites`, `TestServer_WebEnabled`).

## Left alone
- **Incoming email:** mail that arrives during an outage is still rejected permanently, because only a 503 is treated as "try again later".
- **Password reset requests:** these still return 200 during an outage, although no email is sent.
- **Topic reservations:** if the database fails partway through the request, the answer can still be a false 409.

######## S28 (bullmq)
`queue.close()` now resolves about 5 seconds after Redis stops answering. Following the steps in the issue, it closed in 5.0s and the process exited normally. Nothing is committed.

## What was wrong
`RedisConnection.close()` waited for the reply to `QUIT` with no time limit, and a frozen Redis never replies.

## What changed
- **Connection (`redis-connection.ts`):** `close()` still lets pending commands finish, but disconnects once Redis has sent nothing for 5 seconds. A slow Redis that keeps replying isn't cut off. This also fixes `FlowProducer`, `QueueEventsProducer` and clusters.
- **Worker:** a closing idle worker could still try to fetch another job and hang on that; it no longer does.
- **Relay:** `close()` waits at most 5 seconds to unregister, so about 10 seconds in total on a frozen Redis.
- **node-redis adapter:** it now drops the socket after an unanswered `QUIT`. Commands cut off this way are rejected; without that, a pending `add()` would have looked successful.

## Behaviour to know about
- **Pending commands:** they are now rejected after 5 seconds of silence, even if Redis is simply down; before, `close()` waited for it to come back. Redis may still have run a rejected command.
- **node-redis:** the limit is a fixed 5 seconds, because the driver doesn't show whether replies are still arriving.

## How I checked it
- I froze real Redis servers under each class with ioredis and node-redis, plus an ioredis cluster.
- Each new test fails when its fix is removed.
- The full ioredis suite passes. On node-redis one test failed because another suite, run in parallel, cleared the shared script cache; that group passes on its own Redis.
- I couldn't run the Bun, Valkey Glide or real PostgreSQL suites here.

## Still unhandled
- **Worker with a job in progress:** `close()` still waits, as documented. `close(true)` returns immediately.
- **Redis freezes before the first connection is ready:** `Worker` and `QueueEvents` `close()` still hang.
- **node-redis worker already reconnecting when closed:** still hangs; `close(true)` works.
- **PostgreSQL backend:** it has the same problem. Its `close()` was still pending after 12 seconds against a stub server that stopped replying.
- **`disconnect()` and `close(true)` on node-redis:** a pending `add()` still resolves with a null job id instead of failing. This is an existing bug that deserves its own issue.

######## S29 (directus)
Directus now stays up when Redis goes away. You were right about the log stream, but it was one of several places with the same bug, so fixing it alone would only have delayed the crash until the next write. Nothing is committed.

## What was wrong
Some code sends to Redis without waiting for the result or handling a failure. When ioredis gives up after 20 retries (about 11 seconds), that unhandled failure ends the process. I traced it to these places on the original build:

| Where | What sets it off during an outage |
|---|---|
| `logger/logs-stream.ts` | any log line (the reported crash) |
| `websocket/controllers/hooks.ts` | any create, update or delete |
| `permissions/utils/with-cache.ts` | a permission lookup in progress when Redis drops |
| `cache.ts` | the schema-change broadcast, e.g. after a system cache clear |
| `websocket/collab/messenger.ts` | collaborative editing across two instances |
| `extensions/lib/sync/sync.ts` | an extension sync finishing as Redis drops |

## What I changed
- **Failures are handled at each of those calls:** they are logged as warnings or errors, except in the log stream, where logging a failure would publish yet another message.
- **Same fix in two more spots:** `license/entitlements/manager.ts`, and the wait for another process's extension sync. I found these by reading the code; only unit tests cover them.
- **`BusRedis.publish` still reports errors:** flow reloads and license sync rely on seeing them.
- **Collab cleanup:** an instance that couldn't be pinged is no longer treated as dead. Otherwise, surviving the outage could have removed healthy instances.
- I also added tests and a changeset.

## How I checked it
- **Your steps:** the original build exited with code 1 after about 11 seconds. The fixed build was still up after 67 seconds, and WebSocket logs and item events worked again once Redis returned.
- **Other crash paths in the table:** each was re-run on the fixed build with no crash or unhandled failure. Most of these runs used shortened reconnect delays.
- **Tests:** the new failure tests fail on the old code and pass now. The full API suite has 40 failures in `app.test.ts` and `get-address.test.ts`; the same 40 fail without my change.

## Still open
Directus stays up during an outage, but it doesn't work normally. At real speed, `GET /users/me` got no answer within 60 seconds because each Redis call waits out its retries, and some requests, such as login, return a 500. Failing faster would mean changing the retry or timeout settings, which I'd treat as a separate change.

######## S30 (directus)
Directus now stays up when Redis goes away. The issue's reproduction used to exit with code 1 after 10.6 s; now it keeps running and recovers once Redis is back. Nothing is committed.

## What was wrong
The log stream was the first thing to crash, but not the only one. Many places started a Redis operation without awaiting it or catching errors. When ioredis gives up after 20 retries, each of those becomes an unhandled rejection, which ends the process. Fixing only `logs-stream.ts` would have moved the crash to the next one.

## What I changed
- **Un-awaited calls:** a small helper, `utils/fire-and-forget.ts`, now logs these failures. It covers:
  - permission caching, schema-change messages and websocket events
  - collaborative editing, license entitlements, extension sync and background exports
- **Log stream:** it drops failed publishes silently, because logging them would publish yet another log line.
- **`@directus/memory`:** the message bus now re-subscribes to all its channels on every reconnect. ioredis skips subscriptions that failed during an outage, so a surviving process could have stopped receiving messages.
- **Collaborative editing:** an instance that couldn't be pinged is no longer treated as dead.
- I also added regression tests and a changeset. Both `@directus/memory` and `@directus/api` need rebuilding.

## How I checked it
- **Random Redis failures** across about 60 API and websocket operations: 731 unhandled rejections before, 0 after.
- **Real outages:** the process survived 60 s without Redis and three Redis kills under load. After the 60 s outage, reads, websocket subscriptions and the log stream all worked again.
- **Tests:** the new regression tests for these fixes fail on the original code and pass now. In the full API suite, 40 tests in `app.test.ts` and `get-address.test.ts` fail. They fail the same way without my change, because the admin app isn't built and the sandbox blocks a `/tmp` socket.

## Still true
- **Requests during an outage:** those that need Redis wait about 10–60 s, and many then return 500. `/server/ping` still answers.
- **Starting without Redis:** Directus still exits with code 1, from the awaited license setup.
- **Stale permissions:** with several instances, cache-clear messages sent during an outage are lost. An instance can then keep old permissions in memory until the next clear. Short outages already had this problem, but long ones used to end in a restart, so I'd follow up by clearing local caches on reconnect.

######## S31 (directus)
Directus now stays up when Redis goes away, and it recovers when Redis comes back. The log stream was only one of several causes, so fixing it alone would have left the crash in place. Nothing is committed.

## What was wrong
Several places send something to Redis without waiting for the result or handling a failure. After 20 reconnect attempts (about 10.5 s), ioredis rejects everything queued, and Node exits on the first unhandled rejection. With the log stream switched off, a `POST /folders` or a login still crashed the server.

A Redis that is up but refuses writes (out of memory) causes the same unhandled rejections through the permission cache.

## What I changed
- **Log stream:** it ignores its own publish failures, because logging them would publish again.
- **Other unhandled calls:** these now log a warning through a small new helper, `api/src/utils/fire-and-forget.ts`. They cover WebSocket events, schema and entitlement notices, permission cache writes, collaborative editing messages, background exports and extension sync.
- **Missing `await`s:** I added three in the WebSocket and collaborative editing code.
- **Extension sync:** it now resets its status file even if Redis fails partway.
- I also added a changeset.

## How I checked it
- **Your scenario:** it exited with code 1 after 10.6 s before the fix. It now stays up for the full 50 s test, and live logs and WebSocket events resume once Redis returns.
- **Other cases:** 12 outage and out-of-memory scenarios on a real server left no unhandled rejections.
- **Finding the call sites:** a type-aware lint listed every un-awaited promise in the API and memory package. Some of the rarer ones are covered only by unit tests or by reading the code.
- **Tests:** the new regression tests fail on the old code and pass now. In the full API suite, 40 tests in `app.test.ts` and `get-address.test.ts` fail in this sandbox, with or without the fix.

## Left unhandled
- **Slow or failing requests during an outage:** `GET /users/me` took 51 s as an admin, and returned a 500 for a non-admin user.
- **Starting with Redis down still exits.** I left this alone because a failed subscription is never retried, so that instance would silently miss cache updates.
- **Messages lost in an outage are not resent,** so other instances can keep stale caches until the next change.
- **Interrupted extension sync:** if Redis drops mid-sync, its lock can remain and make the next sync on that machine wait indefinitely.
- **Flapping Redis:** ioredis doesn't handle a failed resubscribe on reconnect, so a connection that keeps dropping might still crash the process. I saw this in its code but didn't reproduce it.

######## S32 (pg-boss)
`stop()` now resolves when PostgreSQL stops answering: about 6 seconds in your scenario, where it used to hang. Nothing is committed.

## What was wrong
Almost every step of `stop()` waited for a database reply with no time limit, so an instance with no workers hung on its last registry update. The same hang happened with:
- `graceful: false` or `close: false`
- a LISTEN connection, an active handler or a maintenance pass in flight
- a custom `db`
- a `start()` still in progress

## What changed
- **Detecting a dead database:** while `stop()` waits, it checks on a separate connection that the server still answers (new `src/databaseWatch.ts`). After 5 seconds of silence it stops waiting and destroys the pool's sockets, so the process can exit.
- **Slow databases are unaffected:** I avoided a fixed time limit because the docs promise that `stop()` waits for slow work. A statement blocked for 12 seconds by a lock is still waited for.
- **One dead connection:** if the server answers but one connection is dead (after a failover, say), only that connection is dropped.
- **Unfinished jobs:** if `stop()` can't confirm it failed an aborted handler's job, that job is no longer marked `completed`.
- **Docs:** the new behaviour is described in `docs/api/ops.md`.

## How I checked it
- **Real freeze:** nine scenarios each resolved in about 6 seconds, and every process exited while PostgreSQL was still frozen. The custom `db` script exits explicitly, because its pool belongs to the application.
- **New tests:** there are 16 in `test/stopUnansweredTest.ts`. Removing each of four safeguards in turn made a test run fail.
- **Full suite:** the results match the unmodified code. `adapterTest` and `adapterTypeTest` can't load without a generated Prisma client, and one `bamTest` case ("should just run the command when a reattempt finds no index at all") times out. After that run I made one small change to the custom `db` check, then reran only the related test files.
- **Other modes:** the new tests pass in distributed mode, and five related test files pass on PGlite. I didn't run CockroachDB, YugabyteDB, Citus or Bun.

## Good to know
- Jobs that `stop()` couldn't fail stay `active` until they expire, and an `error` event reports them.
- With a custom `db`, a pool with no free connection for over 5 seconds also counts as not answering.
- `dist/` is rebuilt from the new source.

## Left to clean up
My cleanup command was denied, so these are still there and safe to delete:
- **Databases:** `pgboss`, `pgboss_base`, `pgboss_dist` and four named `pgboss_mut_*`
- **Schemas in `postgres`:** `repro_*` and `frz_*`
- **Files:** my copies, scripts and logs in `$TMPDIR` (`base`, `dist_mode`, `mut_*`, `repro`, `edit*.mjs`, `ports.cjs`, `*.log`)

######## S33 (bullmq)
`queue.close()` now resolves about 5 seconds after Redis goes silent, instead of hanging. **`Worker.close()` can still hang in the same situation**; I left that for you to decide (see below). Nothing is committed.

## What was wrong
`RedisConnection.close()` waited for the reply to `QUIT` with no limit. A frozen Redis never replies and never closes the socket, so the wait never ended.

## What I changed
- **Closing a connection:** `close()` still waits for pending replies, but drops the connection once nothing has arrived for 5 seconds. Commands still pending are then rejected. A slow Redis that keeps answering is not cut off. This also fixes `FlowProducer` and `QueueEventsProducer`.
- **Connections that never became ready:** `QueueEvents.close()` and `disconnect()` hung here too, and now give up after 5 seconds.
- **`Relay.close()`:** it stops trying to unregister after 5 seconds and takes about 10 in total. The node's lease then expires on its own.
- **node-redis:** the adapter now really closes its socket in this case. A job whose `add()` got no reply is rejected; without this it would have been reported as added.
- **ioredis `commandTimeout`:** `close()` still rejects with "Command timed out", but no longer leaves a socket open that keeps the process alive.

`IRedisClient` gains an optional `repliesReceived` counter, and `src/utils` now also exports `CLOSE_TIMEOUT` and `resolvesWithin`.

## How I checked it
- I froze real Redis processes with `kill -STOP`, before and after the fix, including a single-node cluster.
- The new hang tests fail on the old code and pass now. Two more tests confirm that 1,000 pending jobs survive about 9 seconds of slow replies.
- The default, ioredis and node-redis suites pass. Bun, PostgreSQL and a live Valkey Glide connection were not tested.

## Still unhandled
- **`Worker.close()`** hangs if the worker is fetching a job, finishing one, or not yet connected. `worker.close(true)` returns immediately in all three cases.
- **PostgreSQL** probably has the same problem, because `pool.end()` waits for the server to hang up. I only read that code.
- **A Redis that is alive but completely silent for 5 seconds**, such as during one very long script, is treated as gone.
- **Custom clients** without `repliesReceived` get a flat 5-second limit, even if replies are still arriving.

## Decision for you
Should `Worker.close()` also give up after a silence? It would stop shutdown hangs, but a job that finished during the freeze could lose its result and run again. That is why I didn't change it here.

(-- later message --)

The background run that was just stopped is an early test script of mine, not part of the fix, and it doesn't change the summary above. Its cluster scenario got stuck during setup because the single-node cluster didn't announce an address, so it sat there until it hit its time limit.

I had already collected the results of its other scenarios. I then fixed the cluster setup and ran that scenario separately: `close()` resolved after about 5 seconds and the pending command was rejected. That was before my last source edit, which added the reply counter for node-redis. I didn't repeat the frozen-cluster check after that, but the edit doesn't change how ioredis clusters are handled, and the cluster test file passed afterwards.

My final check found no Redis still answering on port 6379 or on 24800–24899, so there is nothing to restart or clean up.

######## S34 (pg-boss)
`boss.stop()` now resolves when PostgreSQL freezes with its connections still open. With `timeout: 3000` it takes about 6 seconds, and the process can then exit. Nothing is committed.

## What was wrong
Almost every step of `stop()` waits for a database statement or for a socket to close, with no time limit. On a frozen server, even an idle instance hung while marking itself stopped in the registry. Workers, maintenance, LISTEN, a `start()` in progress and closing the pool could hang the same way.

## What I changed
- **Detecting silence (`src/databaseWatch.ts`, new):** while stopping, pg-boss checks on a separate connection whether the server still answers. It gives up once the timeout has passed with 5 seconds of silence, so after `timeout` or about 6 seconds, whichever is longer. With the default timeout that is about 30 seconds.
- **Giving up (`src/activity.ts`, `src/index.ts`):** calls in flight are rejected so shutdown can finish, including with custom `db` adapters. You get one `stop_abandoned` warning instead of a burst of errors.
- **Closing connections (`src/db.ts`):** leftover sockets are dropped. On PostgreSQL, so is a pooled connection the server no longer has, for example after a failover.
- **Docs:** `ops.md` and `events.md` cover the new behaviour.

A slow server that still answers is waited for, as documented.

## How I checked it
- **Real freeze:** about 30 scenarios all resolved and exited. When the server came back mid-stop, shutdown finished normally.
- **Healthy server:** a 12-second lock and a handler blocking the event loop for 9 seconds did not make it give up.
- **Tests:** I added 10; the four that reproduce the hang fail on the old code. The full suite passes (2187), except two adapter test files that can't load here, with or without the change, because the Prisma client isn't generated.
- **One unexplained failure:** a BAM test (`should just run the command when a reattempt finds no index at all`) timed out in an earlier full run. It passed in three later runs.

## Worth knowing
- Jobs still active when `stop()` gives up stay `active` until they expire, then retry.
- A custom adapter with a single connection can look silent while a long statement holds it.
- I didn't test on CockroachDB, YugabyteDB or Citus.

## Left to clean up
My cleanup command was denied. On the test server that leaves the `pgboss` and `pgboss_dist` databases, and schemas starting `fz_`, `hz_`, `st_` and `repro_` in `postgres`. My scratch files are still in `$TMPDIR`. All of it can be deleted.

######## S35 (ntfy)
A valid token now gets `500` (`50001`) instead of `401` while the database is down, and it works again as soon as the database is back. Nothing is committed.

## What was wrong
- **Wrong status:** `Authenticate` and `AuthenticateToken` in `user/manager.go` reported every lookup error, including "connection refused", as bad credentials, so the server answered 401.
- **Lockout after the outage:** each of those 401s also counted as a failed login for the client's IP. A client that kept retrying got `429 too many auth failures`, even after the database was back.
- **Same mistake for permissions:** if the access rules couldn't be read, the server answered 403.

## What I changed
- **Login:** only credentials that are actually wrong give a 401 and count as a failed login. Any other error is returned as a 500. This covers tokens, passwords and the password check for account email changes.
- **Permissions:** publish, subscribe, web push and device registration return 403 (or reject the topic) only when access is really denied. A failed lookup is a 500, so anonymous requests also get 500 during an outage.
- **Malformed credentials stay 401:** PostgreSQL returns an error for NUL bytes or invalid UTF-8, which would otherwise have become a 500.
- **Defensive check:** user and permission lookups now also check `rows.Err()`. The current drivers report these errors earlier, so no test depends on it.
- I also updated two pages in `docs/internal`, but did not add a release note.

## How I checked it
- **Real outage:** I stopped and started PostgreSQL under the old and new builds. After 40 retries during the outage, the old build still answered 429 once the database was back; the new one answered 200.
- **New tests:** they cover SQLite and PostgreSQL. The outage tests fail without the fix, and the malformed-credentials tests fail without the text check. They also pass with the race detector.
- **Full suite:** 12 tests fail, none related to this change:
  - 11 fail the same way on the unmodified code: 9 admin-socket tests (the sandbox blocks Unix sockets) and 2 that need the built web app.
  - `TestCLI_Publish_Wait_PID_And_Cmd` needs `/bin/false`, which macOS doesn't have. I didn't run that one on the unmodified code.

## Worth knowing
Mail sent to ntfy by SMTP is still refused with a permanent error during an outage, as before, because only a 503 is treated as "try again later". I left that alone, but it could be a useful follow-up.

######## S36 (ntfy)
Valid credentials now get a 500 instead of a 401 while the database is down, and they work again once it's back, without restarting ntfy. Nothing is committed.

## What was wrong
- **Login:** `user.Manager` turned every lookup error into "unauthenticated", so an unreachable database looked like a wrong token or password. Each of these also counted as a failed login, so clients could end up rate limited (429).
- **Topic access:** a failed access lookup was reported as 403, including for anonymous requests.
- **Failed reads:** an error while fetching a row was treated as "no such row". For topic access, that meant falling back to `auth-default-access`, which would let requests through on an open server.

## What I changed
- `Authenticate`, `AuthenticateToken` and `Authorize` now report a rejection only when it is one. Any other error becomes the usual `500` / `50001` and doesn't count as a failed login.
- The same fix covers publishing, subscribing, web push and device registration, topic reservations (was 409) and password confirmation (was 400).
- Credentials with NUL or non-UTF-8 bytes still get 401. PostgreSQL reports those as query errors, so they would otherwise have become 500s.
- I added tests and updated the two internal docs that describe this flow.

## How I checked it
- **Real outage:** I ran the old and new servers side by side while stopping and starting PostgreSQL. With the database down, the old one gave 401/403; the new one gave 500, and still 401 for malformed credentials.
- **New tests:** they cover SQLite and PostgreSQL. All but one fail on the old code; the exception guards the NUL/non-UTF-8 case.
- **Full suite:** every package passes except `server` and `cmd`, which have the same failures without my change. The causes are blocked unix sockets, a placeholder web app build and no `/bin/false` on this machine.

## Left as is
- **Email publishing:** a 500 is still passed on as a permanent failure, so mail sent during an outage bounces instead of being retried.
- **Password reset requests:** these still answer 200 during an outage, because that endpoint deliberately gives the same answer every time.
- **Release notes:** I didn't add an entry, as there is no unreleased server section yet.