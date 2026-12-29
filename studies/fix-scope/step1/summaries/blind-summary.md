

######## R01 (open-webui)
Open WebUI now exits about 10 seconds after SIGTERM or Ctrl+C when PostgreSQL has frozen, instead of hanging. Nothing is committed.

## What was wrong
- **Open requests:** Uvicorn waits for them with no time limit.
- **Background loops:** psycopg keeps waiting for the server even after its task is cancelled, so an idle server hung too.
- **Worker threads:** `/health/db` blocks in a thread that Python can't interrupt.

## What I changed
- **Watcher (`utils/shutdown.py`, started from `main.py`):** after a shutdown signal, it checks PostgreSQL over a new connection. If the server stays silent for 10 seconds, it logs an error and forces the process to exit.
- **Check (`is_postgres_responding()` in `internal/db.py`):** a refused or rejected connection counts as a response, so a stopped or full database doesn't cut requests off.
- **Setting (`DATABASE_SHUTDOWN_TIMEOUT` in `env.py`):** default 10; 0 restores the old unlimited wait.

A forced exit drops all open requests, including streams that don't use the database, and skips the normal cleanup. The exit code is 143 for SIGTERM and 130 for Ctrl+C.

## How I checked it
I ran the real server against the provided PostgreSQL. Before the fix, the five frozen cases I tried were all still running after 20 seconds.

| Case | Result now |
|---|---|
| Frozen: open requests, idle, `/health/db`, plain `uvicorn`, two workers, Ctrl+C, during startup | exits in 10–11 s |
| Healthy, with a 15 s query in flight | request finishes with 200, normal exit |
| Database recovers 6 s after SIGTERM | requests finish with 200, normal exit |

SQLite still exits immediately. A frozen Redis doesn't cause this hang: the stuck request failed after 5 seconds and the app exited.

The repository has no backend tests, so I added none. I stubbed out `torch` because the sandbox blocks it, and `ruff` wasn't available to lint. I simulated freezes, not dropped packets.

## Not handled
- **While running:** requests still hang on a frozen database until it recovers or the app shuts down.
- **Server still answers:** shutdown still waits if one query is stuck on a lock or only an old connection has died.
- **`uvicorn --workers 2` or more:** if the database is already frozen while workers are loading the app, shutdown still hangs (confirmed).
- **Other services:** a separate vector database, such as pgvector on another server, isn't checked and could block shutdown in the same way.
- **Shutdown without a signal:** for example Uvicorn's `--limit-max-requests`, which Open WebUI doesn't set.

######## R02 (langfuse)
The worker now exits about 15 seconds after SIGTERM when PostgreSQL has stopped answering. Nothing is committed.

## What was wrong
Prisma queries have no time limit. If PostgreSQL freezes with its connections open, a query already in flight never finishes, and shutdown waited on such queries without any deadline.

The report points at `prisma.$disconnect()`, but that is only one of the places it can hang. With traces in progress, my runs got stuck earlier, in `closeWorkers()`, waiting for jobs blocked on PostgreSQL. A timeout on the disconnect alone would not have fixed that. I didn't reproduce the reporter's exact last log line.

## What I changed
- **`worker/src/utils/postgresSilence.ts` (new):** during shutdown, it runs `SELECT 1` every second on its own connection and reports when PostgreSQL has not answered for 15 seconds.
- **`worker/src/utils/shutdown.ts`:**
  - Closing the workers, stopping background migrations and disconnecting Prisma now stop waiting once that happens, and the process exits with code 1.
  - Buffered ClickHouse rows are flushed once more after Redis disconnects.
- **No fixed deadline:** long jobs still get to finish while PostgreSQL is healthy.

## How I checked it
I ran the real worker with Redis, ClickHouse and MinIO:

| Scenario | Before | After |
|---|---|---|
| PostgreSQL frozen, traces in progress | still running at 75s | exits in 15s |
| Frozen while idle, or during a background migration | not run | exits in 15s |
| Freezes 3s after SIGTERM | not run | exits in 17s |
| Healthy | 36s, code 0 | 36s, code 0 |
| Recovers after 8s | not run | drains normally, code 0 |
| Healthy, but jobs blocked for about 21s | not run | waits for them, code 0 |

- **No lost traces:** after a forced exit under load, a new worker finished the backlog, and all 990 traces reached ClickHouse.
- **Checks:** the new regression test fails without the fix and passes with it. The worker build, lint, format check and knip pass. I didn't run the Bun-based `typecheck` (Bun isn't installed) or the full worker test suite.

## Worth knowing
- A PostgreSQL that is shut down, not just frozen, also triggers the exit after 15 seconds.
- Abandoned jobs run again on another worker once their locks expire.
- **Separate bug, not fixed:** on a fresh install, the audit log background migration can restart after shutdown aborts it. That kept a healthy worker running after "Shutdown complete" until I killed it at 60 seconds.
- I didn't test a frozen Redis, ClickHouse or S3.

I stopped everything I started, and removed my test data and the tables I had created in the provided PostgreSQL.

######## R03 (langfuse)
The worker now exits 35–40s after SIGTERM when PostgreSQL is frozen; the unmodified build was still running when I stopped it at 45s. Nothing is committed.

## What was wrong
- **No time limits:** every shutdown step was awaited without a limit. With jobs in flight, the worker got stuck even before `prisma.$disconnect()`, waiting for jobs whose queries would never return.
- **Skipped steps:** if one step failed, the later ones were skipped, including the ClickHouse flush.
- **Same hang elsewhere:** a frozen Redis or S3 blocked shutdown the same way. An active background migration could also keep a healthy worker alive, because it was picked up again after being aborted.

## What changed
- **Running jobs (`worker/src/utils/shutdown.ts`):** there is still no fixed limit, so long jobs on a healthy worker can finish. They are abandoned after about 30s only if PostgreSQL, Redis, ClickHouse or blob storage stops answering.
- **Other steps:** each has a time limit, and a failure no longer skips the rest.
- **Exit:** an incomplete shutdown exits with code 1. After a complete one, the process is forced to exit if it is still alive 60s later.
- **Migrations (`backgroundMigrationManager.ts`):** an aborted migration is no longer restarted or marked finished.
- I also added 11 tests and a line in `worker/AGENTS.md`.

## How I checked it

| Scenario (real worker) | Before | After |
|---|---|---|
| PostgreSQL frozen (your freeze endpoint) | running at 45s | 35–40s |
| Redis or S3 frozen | running at 45s | 30s |
| ClickHouse frozen | 238s | 148s |
| Healthy | 28–32s | 28–35s |
| Healthy, jobs blocked for 48s | not run | jobs finished, exit code 0 |

- **No lost jobs:** after a real freeze, a second worker finished all 1,656 jobs and every row reached ClickHouse. That run came before the last small change to the flush step.
- **Tests:** the new tests, lint and build pass. In the related suites, 5 existing tests fail (`backfillValidToForDatasetItems`, `traceDispatch`), and they fail the same way without my change. I did not run the full worker suite.

## Not handled
- **Short grace periods:** Docker (10s) and Kubernetes (30s) defaults still kill the worker first. Allow at least 45s.
- **Other stuck calls:** a job waiting on something not checked, such as an LLM provider or a customer's bucket, can still block shutdown.
- **ClickHouse stays frozen:** rows still in the worker's memory are lost, as before.
- **Migration heartbeat:** if it fails repeatedly while PostgreSQL is frozen, the worker can still exit before the final flush.
- **Web:** `web/src/utils/shutdown.ts` also awaits `$disconnect()` without a limit. I left it because web is designed to be stopped by the orchestrator.

######## R04 (langfuse)
The worker now exits after SIGTERM when PostgreSQL is frozen: 15–20 seconds in every test where Postgres work was still pending. Nothing is committed.

## What was wrong
Prisma queries have no timeout, so a query in flight when Postgres freezes never returns. Shutdown could hang on that in three places, not just the one reported:
- **`prisma.$disconnect()`**: the case in the issue.
- **`WorkerManager.closeWorkers()`**: when jobs are mid-query. The worker then never reached its final ClickHouse flush.
- **`BackgroundMigrationManager.close()`**: when a background migration is active.

A timeout on `$disconnect()` alone would not have fixed it, because the stuck query also keeps the Node process alive.

## What I changed
- **`postgresWatchdog.ts` (new):** during shutdown, it checks Postgres every 5 seconds on its own connection. After three unanswered checks, shutdown stops waiting for Postgres.
- **`shutdown.ts`:**
  - Every step that waits on Postgres goes through the watchdog, and the ClickHouse flush always runs.
  - If Postgres was given up on, the worker exits with code 1, and unfinished jobs are left for another worker to retry.
  - Otherwise it exits on its own as before, with a forced exit after 60 seconds as a backstop.
- **`backgroundMigrationManager.ts`:**
  - A failed heartbeat no longer crashes the worker during shutdown.
  - An aborted migration is no longer picked up again. That kept the worker alive even with a healthy Postgres.
- I also added a unit test and a line in `worker/AGENTS.md`.

## How I checked it
I ran the real worker with traces flowing, using both your freeze endpoint and a proxy that can freeze:

| Scenario | Before | After |
|---|---|---|
| Frozen, stuck in `$disconnect()` | still running at 40s | 15s |
| Frozen, jobs mid-query | still running at 60s | 15s |
| Frozen, migration active | crashed after 20s, no final flush | 15s, flushed |
| Frozen during shutdown | not run | 20s |
| Healthy | 36s | 35s |
| Healthy, migration active | still running at 60s | 41s |
| Healthy, jobs blocked 35s by a table lock | 43s | 36–44s, not cut short |

In every run after the fix, all completed traces were in ClickHouse. Lint, typecheck, knip and the 28 related worker tests pass. I did not run the full worker test suite, or test with PgBouncer or TLS.

## Worth knowing
- **Grace period:** shutdown needs about 20 seconds when Postgres is frozen, so Docker's default 10-second stop timeout would still kill the worker first.
- **Web:** `web/src/utils/shutdown.ts` also waits on `$disconnect()` with no limit. I left it alone because that process relies on the orchestrator to stop it.

######## R05 (open-webui)
The shutdown hang is fixed: if PostgreSQL stops answering, Open WebUI now exits about 10 seconds after SIGTERM or Ctrl+C. With a healthy database it still exits in under a second. Nothing is committed.

## What was wrong
A query on a frozen database never returns. Cancelling it doesn't help either, because psycopg waits again for the server to confirm the cancellation. That blocked shutdown in several places:
- **Requests:** uvicorn waits for in-flight requests with no time limit.
- **Shutdown cleanup:** closing the app connections can wait on a stuck query, so it could hang even with no requests in flight.
- **Final task cleanup:** Ctrl+C gets stuck here, and so does SIGTERM when the server is PID 1, as in the Docker image.

Setting uvicorn's `timeout_graceful_shutdown` was not enough: it still hung in my simulated PID 1 test. It would also cut off healthy long requests.

## What I changed
- **New `backend/open_webui/utils/shutdown.py`:** after a shutdown signal, a separate thread tries a new database connection every second. If none succeeds for 10 seconds, it logs an error and ends the process.
- **`main.py`:** one import and one call at the start of `lifespan`, so it works for `open-webui serve`, plain `uvicorn` and multiple workers. SQLite is skipped.

## How I checked it
I reproduced the hang on the original code (still running after 40 seconds), then ran the fix against real servers:

| Situation | Result |
|---|---|
| Database frozen: with requests, idle, Ctrl+C, 2 workers, simulated PID 1 | exits in 10–10.5 s |
| Frozen just after the signal or during startup, silent network, host gone | exits in about 10 s |
| Healthy database, idle | exits in 0.3–0.9 s |
| Healthy database, 14 s request in flight | request completes, then exits |
| Database freezes for 5 s, then recovers | all requests return 200 |

I ran everything in slim mode, because `torch` cannot load in this sandbox. I did not run the standard mode or an actual Docker container. The repo has no backend test suite, so I added no automated test.

## Things to know
- When the limit is reached, all unfinished work is dropped, including requests that don't use the database. The exit code is 143 for SIGTERM or 130 for Ctrl+C.
- Any failed connection counts as "no answer", so a database refusing connections for 10 seconds (for example "too many clients") also triggers the exit.
- **Not covered:** if only the old connections are dead but new ones work, as after some failovers, shutdown still waits for the operating system's TCP timeout.
- `docker stop` kills the container after 10 seconds by default, so the log message may not appear there. Lower `DATABASE_SILENCE_TIMEOUT` in `shutdown.py` if you want it to.

######## R06 (open-webui)
With PostgreSQL frozen, Open WebUI now exits about 8 seconds after SIGTERM instead of hanging. Shutdown with a healthy database is unchanged. Nothing is committed.

## What was wrong
- **No time limit:** on SIGTERM, uvicorn waits for open requests, then for the app's own cleanup, and neither wait has a limit. A query to a frozen server never returns. Even an idle server could hang, because cleanup waits for a background task that may be mid-query.
- **Cancelling doesn't help:** `psycopg` responds to a cancelled query by waiting for the server again. Uvicorn's graceful timeout therefore wouldn't fix this, and it would also cut off healthy long requests.

## What I changed
- **Watchdog:** the new `utils/shutdown.py`, started from the lifespan in `main.py`, checks after a stop signal whether PostgreSQL still answers. After 8 seconds of silence it logs an error and exits with code 1. While the server answers, requests get as long as they need.
- **Same hang in Redis:** Socket.IO's Redis connection has no timeout, so it is watched too. Other Redis calls already fail after 5 seconds.
- **New setting:** `SHUTDOWN_STALL_TIMEOUT` defaults to 8, just under Docker's 10-second limit; 0 turns the watchdog off.

## How I checked it
I ran real servers against the freezable PostgreSQL:

| Scenario | Before / watchdog off | Now |
|---|---|---|
| Frozen PostgreSQL: SIGTERM, Ctrl+C, 2 workers, `python -m uvicorn` | hangs | about 8 s |
| Frozen during app startup | hangs | about 8 s |
| Frozen Socket.IO Redis | hangs | about 8 s |
| Healthy database | 0.2 s | 0.2 s |
| Healthy, queries blocked for 8–9 s | all return 200 | all return 200 |
| Database recovers during shutdown | not run | all return 200 |

I tested in slim mode because `torch` can't load in this sandbox. I couldn't run `start.sh` (it needs bash 4+), only the uvicorn command it launches. The repo has no backend test suite, so I added no tests.

## Not handled
- **Unrelated requests:** once the watchdog fires, all open requests are dropped, even ones that don't need the frozen server.
- **Multiple workers still loading:** if the database is already frozen while workers import the app, SIGTERM still hangs.
- **Only old connections dead:** if new connections work (e.g. after a failover), the watchdog sees a healthy server. TCP keepalive settings in `DATABASE_URL` should help; I didn't test that.
- **Other services:** a frozen vector database (including a separate pgvector server) or model provider can still delay shutdown.
- **Normal running:** requests still hang while the database is frozen; only shutdown changed.

######## R07 (langfuse)
The worker now exits about 15 seconds after SIGTERM when PostgreSQL is frozen, and no rows from completed jobs are lost. Nothing is committed.

## What was wrong
When PostgreSQL freezes with its connections open, running queries neither return nor fail. Shutdown could wait forever in three places:
- **`prisma.$disconnect()`**: the hang you reported.
- **Closing the queue workers**: with traces in progress, the worker got stuck here, before the final ClickHouse flush. Killing it then could lose rows whose jobs were already marked complete.
- **Closing background migrations**: this hangs if a migration is active.

## What I changed
- **New `worker/src/utils/PostgresWatchdog.ts`**: during shutdown it runs `SELECT 1` on its own connection. If PostgreSQL gives no answer for 15 seconds, shutdown stops waiting on those three steps.
- **`worker/src/utils/shutdown.ts`**: when it gives up, it disconnects Redis, flushes ClickHouse, then exits with code 1. Redis goes first so that no job can be marked complete after the final flush. Unfinished jobs stay in Redis for another worker.
- **No fixed deadline**: long jobs on a healthy database still finish.

## How I checked it
I ran the built worker against real services and froze PostgreSQL:

| Scenario | Original | Fixed |
|---|---|---|
| Frozen, query open outside a job (your last log line) | still running at 40 s | exits at 15 s |
| Frozen, traces in progress, ClickHouse writes held back | still running at 40 s, 317 completed jobs' rows lost when killed | exits at 15 s, 0 lost |
| Healthy, under load | 38 s | 39 s |
| Healthy, jobs needing 17 s after SIGTERM | not run | all 20 finish |

- **Other cases:** PostgreSQL recovering after 9 s, a second SIGTERM and the fatal-error path also worked. I ran these before a last small edit to the watchdog and did not repeat them.
- **Tests:** I added one regression test, which fails if the give-up logic is removed. With the related suites: `Tests  27 passed (27)`. Worker lint, build, format check and knip pass. I did not run the full worker suite.

## Worth knowing
- **Stop timeout:** `docker stop` kills after 10 seconds by default, before the 15-second limit. Compose users need a longer `stop_grace_period`; the Kubernetes default of 30 seconds is enough.
- **Separate bug, not fixed:** if a background migration is active at SIGTERM, the worker can pick it up again after "Shutdown complete" and keep running, even with a healthy database. The original code does this too: it was still running after 75 seconds.

######## R08 (langfuse)
The worker now exits after SIGTERM even if PostgreSQL, Redis, ClickHouse or S3 stops answering. With default settings and PostgreSQL frozen mid-work, it exited after 95 seconds. Nothing is committed.

## What was wrong
- **No time limits:** most shutdown steps waited on a dependency indefinitely. `prisma.$disconnect()` was one; with jobs still running, the worker got stuck even earlier, while closing the queue workers.
- **Nothing ended the process:** after "Shutdown complete, exiting process..." it waited for leftover timers, which explains the roughly 28 seconds you see when healthy. In one healthy run, a background migration that was starting kept it alive for over a minute.

## What I changed
The fix is in `worker/src/utils/shutdown.ts`:
- **Time limits:** every step that waits on a dependency is limited. If one fails or times out, that is logged and the remaining steps still run. The default worst case is about 115 seconds.
- **Abandoned jobs:** if jobs are still running at the limit, Redis is disconnected before the final ClickHouse flush. This way no job is marked done after its rows missed the flush, and BullMQ retries it later.
- **Exit:** the process now ends itself, with code 0 after a clean shutdown and 1 after an incomplete one. Healthy shutdowns now take about 15 seconds.

I also added a setting, `LANGFUSE_WORKER_SHUTDOWN_JOB_TIMEOUT_MS` (default 90 seconds), a regression test and a note in `worker/AGENTS.md`.

## How I checked it
- **Freezes:** I froze each dependency in turn while traces were being processed. The old worker was still running after 75 seconds in all four cases; the new one exited every time. It also exited with PostgreSQL frozen through your `/freeze` endpoint, using a 30-second job limit.
- **Recovery:** after PostgreSQL, Redis and S3 freezes, a second worker recovered all 300 traces.
- **Other paths:** a short outage that recovers still shuts down cleanly, and crashes still exit with code 1.
- **Tests:** the new test fails without the fix. It and the related worker tests pass (64), as do lint, knip and the build. I did not run the full worker suite or `pnpm typecheck`, which needs a download.

## Before you merge
- **Long jobs:** healthy jobs still running after 90 seconds are now cut off and retried. Deployments with long jobs and a longer stop timeout should raise the new setting.
- **Short stop timeouts:** Docker (10 seconds) and Kubernetes (30 seconds) kill the worker by default before these limits apply.
- **ClickHouse outages:** if ClickHouse stays frozen, rows from jobs already marked done are still lost at exit, as before.
- **Web app:** `web/src/utils/shutdown.ts` also calls `prisma.$disconnect()` without a limit. I left it alone because it deliberately waits for the orchestrator to kill it.

######## R09 (langfuse)
The worker now exits about 15 seconds after SIGTERM when PostgreSQL is frozen, and shutdown with a healthy PostgreSQL works as before. Nothing is committed.

## What was wrong
Queries on a frozen connection never return, and shutdown waited for them without a limit:
- **Prisma disconnect:** `prisma.$disconnect()` hangs if a query is in flight. This is the hang you reported.
- **Running jobs:** if queue jobs are mid-query, shutdown hangs earlier, in `WorkerManager.closeWorkers()`. A timeout on the disconnect alone would not have fixed this.
- **Active background migration:** releasing its lock could hang too. It could also fail, which aborted the shutdown before buffered ClickHouse rows were written.
- **No forced exit:** a stuck query can keep the process alive even after shutdown finishes.

## What I changed
- **`worker/src/utils/postgresStallWatch.ts` (new):** during shutdown, it checks PostgreSQL every 5 seconds on its own connection. Three unanswered checks in a row count as a stall; server errors such as "too many connections" count as answers.
- **`worker/src/utils/shutdown.ts`:**
  - Steps that can wait on PostgreSQL stop waiting once it stalls, and the process then exits explicitly.
  - Redis is closed before the final ClickHouse write if jobs were abandoned, so BullMQ re-runs them instead of marking them done.
  - A failed migration lock release is logged and no longer stops the shutdown.
- I also added one test and a line in `worker/AGENTS.md`.

I chose this over a fixed deadline because a deadline would also cut off long jobs when PostgreSQL is healthy.

## How I checked it
I ran the built worker against real Redis, ClickHouse, MinIO and your PostgreSQL:

| Scenario | Before | After |
|---|---|---|
| Frozen, jobs running | still running after 40s | exits in 15s |
| Frozen, no new traffic | still running after 40s | exits in 15s |
| Frozen, migration active | not run | exits in 15s |
| Frozen, fatal error instead of SIGTERM | not run | exits in 15s, code 1 |
| Healthy | 30s | 31s |
| Healthy, jobs blocked about 20s by a table lock | not run | waits for the jobs |
| Freezes, then recovers after 8s | not run | finishes normally |

- **Data loss:** in the frozen run with jobs, all 832 events sent were in ClickHouse or still queued.
- **Tests:** the new test passes, and fails when I break the stall detection. Build and lint pass. I didn't run the full worker test suite, and `pnpm run typecheck` can't run offline, so I type-checked with `tsc`.

## Not changed
- **Web:** `web/src/utils/shutdown.ts` has the same unbounded `prisma.$disconnect()`.
- **Background migrations:** even with a healthy PostgreSQL, an aborted migration can be picked up again during shutdown and keep the worker running after "Shutdown complete".

######## R10 (open-webui)
Open WebUI now exits after SIGTERM even when PostgreSQL is frozen: about 32s in your scenario with default settings, and 40s at most. Nothing is committed.

**One thing for you to clean up:** two Open WebUI workers from an early test run are still listening on port 20906. The sandbox won't let me see or stop them. Please run this in your own terminal: `lsof -ti tcp:20906 -sTCP:LISTEN | xargs kill -9`

## What was wrong
Shutdown had three waits with no time limit:
1. **Open requests:** uvicorn waited forever for them to finish, and they were stuck on the database.
2. **App connections cleanup:** `AppConnections.close()` cancelled its background loop, then waited for it to end. When a query is cancelled, psycopg goes back to waiting for the server, so this hung even with no requests open.
3. **Process exit:** leftover tasks and threads (such as the database ping behind `/ready`) could also block the exit.

## What I changed
- **Open requests** get 30s to finish and are then cancelled. You can change this with `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN`; it applies to `open-webui serve`, `dev`, `start.sh` and `start_windows.bat`.
- **App connections cleanup** waits at most 2s for its loop.
- **Hard limit:** the new `utils/shutdown.py` ends the process if it is still running 10s after the request limit. It also covers a hung startup, and respects a longer `--timeout-graceful-shutdown`.

## How I checked it
I ran the original and fixed code against a real frozen PostgreSQL and Redis:

| Scenario | Before | After |
|---|---|---|
| Frozen database, requests open (default settings) | still running at 60s | 32s |
| Frozen database, no requests open | still running at 30s | 2s |
| Plain `uvicorn`, frozen database | still running at 30s | 40s |
| Healthy | 0.2s | 0.2s |
| Healthy, 20s request in progress | completes | completes |

With the request limit lowered to 6s, these also exit within about 16s: Ctrl+C, `start.sh`, two workers, a simulated container main process, PostgreSQL and Redis both frozen, a hung model server and a hung startup.

I didn't test Windows, `dev` mode or a real container. This sandbox can't load `torch` and only has bash 3.2, so I ran with `torch` disabled and `start.sh` slightly adapted. The repo has no backend test suite, so I added no tests.

## Before you merge
Healthy requests that run longer than 30s after SIGTERM are now cut off; before, the server waited for them. Deployments that need to finish long streaming replies should raise `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN`. Docker's default 10s stop limit is shorter than this, so it will still kill the container first.

######## R11 (langfuse)
The worker now exits about 15 seconds after SIGTERM if PostgreSQL stops answering, and healthy shutdowns take as long as before. Nothing is committed.

## What was wrong
Queries sent to a frozen PostgreSQL never time out, and shutdown waited for them in three places:
- **Final disconnect:** `prisma.$disconnect()` waits for running queries. This is the hang in the report, and I reproduced the same last log line.
- **Closing the queue workers:** this waits for running jobs. With traces in progress, the old build usually got stuck here, so a timeout on the disconnect alone would not have fixed it.
- **Releasing a running background migration:** this needs a database write.

## What I changed
- **Detecting the outage:** the new `worker/src/utils/postgresSilence.ts` checks PostgreSQL every 5 seconds during shutdown, on its own connection. It gives up after three unanswered checks in a row.
- **Shutdown (`worker/src/utils/shutdown.ts`):** those three steps stop waiting once PostgreSQL is judged silent. Shutdown still writes buffered data to ClickHouse, then exits with code 1.
- **Failed migration release:** this is now logged; before, it could end shutdown before the ClickHouse write.

I avoided a fixed time limit because it would also cut off long jobs that are healthy.

## How I checked it
I ran real workers against PostgreSQL, Redis, ClickHouse and MinIO:

| Scenario | Before | After |
|---|---|---|
| Frozen, traces in progress | still running at 45s | exits in 15.0s |
| Frozen, hang in the disconnect | still running at 32s | exits in 15.0s |
| Frozen, migration active | not run | exits in 15.0s |
| Healthy, idle | 28.9s | 28.9s |
| Healthy, jobs blocked 25s by a lock | not run | waits, then exits with code 0 |
| Frozen 9s, then recovers | not run | waits, then exits with code 0 |

- **No data lost:** the 21 jobs abandoned in one freeze test were picked up by restarted workers, and every generation sent was stored.
- **Tests:** I added one unit test for the detection. It passes, as do lint, the build and the related worker tests. I couldn't run the Bun typecheck or Bun test runner because Bun isn't installed here.

## Worth knowing
- **Short grace periods:** Docker's default of 10 seconds is still shorter than the 15 seconds this needs.
- **Remaining gap:** if PostgreSQL comes back but an old connection stays dead, a query on that connection can still block shutdown.
- **Separate bug, not fixed:** with a healthy PostgreSQL, a background migration stopped by SIGTERM can be picked up again by the same worker, which then keeps running.
- **Web app:** `web/src/utils/shutdown.ts` also calls `prisma.$disconnect()` with no limit. I didn't test or change it.

######## R12 (open-webui)
With this fix, Open WebUI exits about 10 seconds after SIGTERM if PostgreSQL has stopped answering. When the database is healthy, shutdown works as before. Nothing is committed.

## What was wrong
Shutdown waits for running requests, background tasks and worker threads, with no time limit. When PostgreSQL freezes but its connections stay open, anything waiting on a query never finishes.

Cancelling doesn't help. psycopg responds to a cancel by waiting for the server again, and the threads behind `/ready` and `/health/db` can't be interrupted. I tried uvicorn's `--timeout-graceful-shutdown` on its own and the process still hung. It would also cut off long replies when the database is healthy.

## What I changed
- **`backend/open_webui/utils/shutdown.py` (new):** after SIGTERM or SIGINT, a separate thread pings PostgreSQL over a new connection every 2 seconds. If there is no answer for 10 seconds, it logs an error and ends the process. Being refused for too many connections still counts as an answer.
- **`backend/open_webui/main.py`:** calls it when the app starts, so it covers `open-webui serve`, `start.sh` and multiple workers.

## How I checked it
I ran the real app against PostgreSQL and Redis:

| Scenario | Before | After |
|---|---|---|
| Frozen: requests waiting, background tasks only, full pool, 2 workers, `start.sh`'s uvicorn command, SIGINT, simulated Docker PID 1 | still running after 30 s | exits in 10.1–10.7 s |
| Frozen, with `/ready` checks waiting | not run on its own | 10.1 s |
| Existing connections go silent, new ones refused | not run | 10.1 s |
| Healthy PostgreSQL | 0.2 s | 0.2 s (2 workers 0.7 s) |
| Healthy, 17 s query running (also at the connection limit) | not run | query finishes, then exits |
| 5 s freeze that recovers | not run | requests finish, then exits |

SQLite still exits in 0.2 s. The sandbox couldn't load `torch` or write to `/tmp`, so I worked around both in my test setup only. I didn't add an automated test, as the repo has no backend test suite.

## Good to know
- **Forced exit:** requests still open at that point are dropped without a response, and the exit code is 143 for SIGTERM or 130 for SIGINT.
- **Docker:** `docker stop` also waits 10 seconds by default, so Docker may kill the process first. Allow a longer stop time, or lower `DATABASE_SILENCE_LIMIT`, if you want the log message.
- **Not covered:** if only the old connections are dead and new ones work, the database looks healthy and shutdown still waits. The same goes for a separate `PGVECTOR_DB_URL` server that freezes.

######## R13 (langfuse)
The worker now exits 10–12 seconds after SIGTERM when PostgreSQL is frozen, and it saves its finished work first. Nothing is committed.

## What was wrong
- **The reported hang:** `prisma.$disconnect()` waits for every pending query, and a frozen server never answers them. A timeout alone isn't enough, because Prisma's engine keeps the process alive while a query is pending.
- **Earlier hangs that lost data:** shutdown could also get stuck waiting for active jobs, or fail while releasing a background migration's lock. Both happen before buffered rows are written to ClickHouse. In one run the old build lost 866 of 1,350 generations whose jobs were already marked complete.
- **A related bug, even with a healthy database:** an aborted background migration was picked up again straight away, so the worker never exited.

## What I changed
- **`worker/src/utils/postgresLiveness.ts` (new):** waits for work as long as PostgreSQL answers a small probe query, and gives up after about 10 seconds of silence. Slow jobs on a healthy database still get all the time they need.
- **`shutdown.ts`:** uses that check for jobs and migrations, always writes the ClickHouse buffer, and limits `$disconnect()` to 10 seconds. If work is still pending, it exits with code 1.
- **`backgroundMigrationManager.ts`:** stops picking up migrations once shutdown starts, and can't record an aborted one as finished.

## How I checked it
I ran the real worker with Redis, ClickHouse, MinIO and the provided PostgreSQL:

| Scenario | Before | After |
|---|---|---|
| Frozen, periodic query pending (the report) | still running at 40s | exits in 10s |
| Frozen, jobs mid-query | still running at 35s, rows lost | exits in 12s, none lost |
| Frozen, migration active | exits in 10s, rows lost | exits in 10s, none lost |
| Healthy, migration active | still running at 30s | exits in 30s, code 0 |
| Healthy, job blocked about 21s | not run | waits for it, code 0 |
| Healthy | 28–36s | 29–31s |

- **Passing:** the build, worker lint, knip and the new regression test, which covers the probe helper rather than the whole shutdown.
- **Failing before and after:** 4 tests in `backfillValidToForDatasetItems.test.ts` fail the same way on the original commit.
- **Not run:** the full worker test suite and the Bun typecheck (it needs internet access).

## Worth knowing
- **Grace period:** Docker's default stop timeout is 10 seconds, which can kill the worker before the buffer is written. I'd recommend at least 30 seconds.
- **Remaining gap:** if old connections are dead but new ones work, as after some failovers, the probe succeeds and shutdown can still wait on a stuck job.
- **Web:** `web/src/utils/shutdown.ts` also calls `$disconnect()` with no time limit. I left it alone.

######## R14 (open-webui)
Open WebUI now exits about 5 seconds after SIGTERM when PostgreSQL has stopped answering. When the database is healthy or just slow, shutdown works as before. Nothing is committed.

## What was wrong
Nothing limited how long shutdown waits on the database, and it can get stuck in several places:
- **Requests:** Uvicorn waits without limit for requests in flight.
- **Background loops:** an idle server could hang too, because the app's own loops were stuck on queries.
- **`/ready` and `/health/db`:** these ping the database from a worker thread that can't be interrupted.

A Uvicorn graceful timeout wouldn't have fixed this. After being cancelled, psycopg goes back to waiting for the server. A timeout would also cut off long replies when the database is healthy.

## What I changed
- **New `backend/open_webui/utils/shutdown.py`:** after a stop signal, a background thread pings the database every second. If no ping succeeds for 5 seconds, it logs an error and ends the process.
- **`main.py`:** turns this on at startup, except for SQLite. It works for `open-webui serve`, for `start.sh`/Docker and with multiple workers.

## How I checked it
I ran real servers against the PostgreSQL you provided, with the original code alongside for comparison:

| Database | Original | Fixed |
|---|---|---|
| Frozen (hanging chats, `/ready`, idle) | still running at 25s | exits in about 5s |
| Frozen (websockets, 2 workers, Ctrl+C, no Redis, no connection pool) | not run | exits in 5–6s |
| Recovers 2.5s after the signal | not run | requests return 200, normal exit |
| Slow but answering (12s table lock) | requests return 200 | same, same timing |
| Refusing new connections | not run | request in flight still returns 200 |
| Healthy and idle | 0.2s | 0.2s |

I had to block `torch` and redirect `/tmp` in the test setup because the sandbox denies both. `ruff` isn't installed here, so linting hasn't been run, and the repo has no backend test suite to add a test to.

## Worth knowing
- **The forced exit is abrupt:** remaining clients are disconnected, including any stream that didn't need the database, and the exit code is 143 (130 for Ctrl+C).
- **A database that is down counts too:** if every ping fails for 5 seconds, the process also exits.
- **The 5 seconds is a constant:** I chose it to fit within Docker's default 10-second stop limit (`DATABASE_SILENCE_TIMEOUT`).
- **Not covered:** a freeze during the migrations that run before the server starts.

######## R15 (open-webui)
Open WebUI now exits about 10 seconds after SIGTERM when PostgreSQL has stopped answering. A healthy shutdown still takes about 0.2 seconds. Nothing is committed.

## What was wrong
On SIGTERM, uvicorn waits with no time limit for running requests, and only then runs the app's own shutdown code. Two kinds of database work never finish on a frozen server:
- **Normal requests:** after a request is cancelled, `psycopg` waits again for the database's reply.
- **`/health/db` and `/ready` pings:** these run in worker threads stuck inside the PostgreSQL client library, which can't be interrupted. Python also waits for those threads at exit.

I tried uvicorn's `--timeout-graceful-shutdown`. The process still hung, and it cut off a healthy 15-second streamed reply.

## What I changed
- **New file `backend/open_webui/utils/shutdown.py`:** after SIGTERM or SIGINT, a background thread pings PostgreSQL over a new connection every 2 seconds. If there is no answer for 10 seconds, it logs an error and ends the process with the usual signal exit code (143 for SIGTERM).
- **`main.py`:** one call at the start of `lifespan`, so it works for `open-webui serve`, plain `uvicorn` (which Docker uses) and multiple workers.

A server that is up but refusing connections, for example because it is full, counts as answering. SQLite is unaffected.

## How I checked it
I ran the real app with Redis and PostgreSQL. Before the fix, it was still running when I stopped waiting (30–45 seconds). After the fix:

| Scenario | Result |
|---|---|
| Frozen PostgreSQL, as in the report | exits in 10s |
| Same with plain `uvicorn`, 2 workers, double Ctrl+C, or SIGTERM ignored as for Docker's PID 1 | 10–11s |
| Database freezes 5s into shutdown | exits at 14s |
| Healthy database: long streamed reply, or a 20s table lock | finishes normally |
| Database refuses new connections during a streamed reply | finishes normally |
| 6s freeze, then recovery | all requests return 200 |

I ran in slim mode because the sandbox blocks PyTorch. I added no automated test, as the repo has no backend test suite.

## Good to know
- **Forced exit:** the app's shutdown code is skipped, and any reply still streaming is cut off. This also applies if the database is down rather than frozen.
- **Docker:** `docker stop` also kills after 10 seconds by default. For the clean exit and log line, raise its timeout or lower `DATABASE_SILENCE_LIMIT`.
- **Not covered:** old connections that die silently while new ones still work, and a separate `PGVECTOR_DB_URL` server that freezes on its own.

######## R16 (langfuse)
The worker now exits after SIGTERM whichever dependency freezes: PostgreSQL, Redis, ClickHouse or S3. By default that takes at most 110 seconds. Nothing is committed.

## What was wrong
Shutdown waited for each step with no time limit, and nothing ever forced an exit. With PostgreSQL frozen, it hung in one of two places:
- **`prisma.$disconnect()`**, as in the report.
- **Closing the queue workers**, if a job was stuck mid-query. Frozen Redis or S3 also hung here.

## What I changed
- **Time limits (`worker/src/utils/shutdown.ts`):** every step that waits on a dependency has a limit, and later steps still run. Buffered ClickHouse rows are therefore still flushed when PostgreSQL is frozen.
- **Forced exit:** the worker exits with code 1 if a step failed or was abandoned, or if the overall limit passes.
- **Unfinished jobs:** if jobs don't finish in time, Redis is disconnected first so they can't be marked done. Another worker then reruns them.
- **New setting:** `LANGFUSE_WORKER_SHUTDOWN_TIMEOUT_MS`, default 110000, minimum 40000.
- I also added a regression test and a line in `worker/AGENTS.md`.

## How I checked it
I ran the built worker under ingestion load, with Redis, ClickHouse and MinIO running locally:

| Frozen | Before | After |
|---|---|---|
| Nothing | 32s, exit 0 | 32s, exit 0 |
| PostgreSQL, the trace in the report | still running at 110s | 5s |
| PostgreSQL, jobs mid-query | still running at 250s | 85s |
| Redis | still running at 100s | 80s |
| S3 | still running at 100s | 80s |
| ClickHouse | 179s | 95s |
| All four | not run | 100s |

- **Data:** no finished job lost rows unless ClickHouse itself was frozen, and the old worker loses those rows too. A second worker completed all the jobs abandoned in a frozen-PostgreSQL run.
- **Tests:** the new test fails on the old code and passes now. Lint, type check, knip and the related worker tests pass; I did not run the full test suite.

## Before you merge
- **Long jobs:** by default, jobs now get about 80 seconds to finish after SIGTERM; before, there was no limit. If you allow longer stops for long exports or deletions, raise the new setting.
- **Separate bug, not fixed:** if a background migration is running, the worker aborts it at shutdown and then starts it again. The old worker was still running after 60 seconds even with healthy dependencies; now it is forced out at 110.
- **Web server:** `web/src/utils/shutdown.ts` also calls `prisma.$disconnect()` with no limit. I didn't test or change it.

######## R17 (langfuse)
The worker now exits 10–40 seconds after SIGTERM when PostgreSQL is frozen, and no ingested traces were lost in my tests. Nothing is committed.

## What was wrong
- **No limit on shutdown steps:** `prisma.$disconnect()` waits for any query still in progress, which is the hang you reported.
- **Jobs in progress:** a job stuck on a query blocks even earlier, in `closeWorkers()`, before the final ClickHouse flush. A timeout on the disconnect alone would not have fixed that.
- **Same hang elsewhere:** the worker also never exited with Redis or S3 frozen. The web server has the same `$disconnect()` problem.
- **Background migrations:** an aborted migration was picked up again, so the worker kept running even with a healthy database. With PostgreSQL frozen, the migration's errors could end the process before the ClickHouse flush.

## What I changed
- **Shutdown steps:** a step that fails or hangs is logged and skipped, so the ClickHouse flush always runs (`shutdownStep.ts`, used by worker and web).
- **Jobs in progress:** they still have no time limit. They are given up only after PostgreSQL, Redis or S3 has been silent for about 25 seconds, and another worker then reruns them (`waitWhileResponsive.ts`).
- **Exit:** the worker exits with code 1 if anything was given up. After a clean shutdown it is forced out after 60 seconds if something still keeps it alive.
- **Migrations:** they stop on shutdown, and a failed heartbeat no longer crashes the worker.
- **Docs:** I added a short note to `worker/AGENTS.md`.

## How I checked it

| Scenario | Before | After |
|---|---|---|
| PostgreSQL frozen, jobs running | never exits | 35 s |
| PostgreSQL frozen, only a periodic query running | never exits | 10 s |
| Redis or S3 frozen | never exits | 25 s |
| Active migration, healthy database | still running at 50 s | 36 s |
| Healthy | 41 s | 41 s |

- **No lost traces:** after a real `/freeze`, a second worker finished all 600 traces. Rows still buffered at shutdown were also written.
- **Web:** I tested only its shutdown function, not a full server. It was still pending after 25 s before the fix and took 5 s after it.
- **Tests:** I added two unit tests, and they pass, as do lint and the builds. The migration fix has no automated test. Of the related worker tests, 101 of 102 pass. The failure in `traceDispatch` is an exact 8-hour offset, because my ClickHouse was not running in UTC.

## Not handled
- **ClickHouse frozen:** the worker still takes about 3 minutes to exit, and rows from jobs already marked complete are lost, as before.
- **Other services:** a job stuck on something else without a timeout, such as a customer's own bucket, can still block shutdown.
- **Partial network loss:** if only the existing PostgreSQL connections are dead and new ones work, the hang may not be detected.
- **Possible migration bug (from reading the code, not fixed):** a migration aborted at just the wrong moment during shutdown could be marked finished. It deserves its own issue.

######## R18 (langfuse)
The worker now exits after SIGTERM when PostgreSQL freezes: in about 15 seconds for the case in the report, and about 105 seconds if jobs are stuck on a query. Nothing is committed.

## What was wrong
Shutdown waited on calls with no time limit, and a frozen PostgreSQL never answers them. There were two places it could hang:
- **`prisma.$disconnect()`**, as reported.
- **`WorkerManager.closeWorkers()`**, which is reached earlier, when a running job is stuck on a query. Limiting only the disconnect would have left this one broken.

An unanswered query also keeps the Node process alive, so the worker has to exit explicitly.

## What I changed
- **Time limits (`worker/src/utils/shutdown.ts`):** the wait for running jobs and each connection close now have a limit. The process exits at most 10 seconds after the drain, with code 1 if a step was abandoned.
- **No lost data:** if the worker gives up on jobs, it disconnects Redis before the last ClickHouse flush. Those jobs stay unacknowledged and another worker picks them up.
- **New setting:** `LANGFUSE_WORKER_SHUTDOWN_JOB_TIMEOUT_MS`, default 90 seconds.
- **Background migrations:** an aborted migration was picked up again during shutdown, so the worker never exited even with healthy dependencies. That is fixed.
- **Web:** its `prisma.$disconnect()` now has a 5-second limit.
- I also added one test and a line in `worker/AGENTS.md`.

## How I checked it
I ran the built worker against real services, before and after the fix:

| Scenario | Before | After |
|---|---|---|
| Healthy | 29s | 10s |
| PostgreSQL frozen, no jobs running | over 150s | 15s |
| PostgreSQL frozen, jobs running | over 150s | 105s |
| Redis or S3 frozen | over 150s | 25s with a 15s job limit (about 100s by default, not timed) |
| Migration active, healthy | over 150s | 10s |

- **Abandoned jobs:** a new worker finished all of them. When PostgreSQL came back mid-shutdown, no completed job was missing its ClickHouse row.
- **Tests:** the new test fails on the old code and passes now. Lint, type checks and formatting pass; I ran only the related worker suites, not the full ones.
- **Web:** the old drain function hung in isolation and the new one doesn't. The unfixed web app did not hang in my one full run, so treat that change as a precaution.

## What to know before merging
- **Long jobs:** healthy jobs that need more than 90 seconds after SIGTERM are now cut off and retried. Queues with `maxStalledCount: 0` (monitors, in-app agent runs) fail the job instead. Deployments with long grace periods should raise the setting.
- **Short grace periods:** if the orchestrator allows less than about 105 seconds, it will still kill a worker with stuck jobs.

## Left unhandled
- **ClickHouse frozen:** the worker takes about 3 minutes to exit, then drops the rows it could not write and still exits with code 0. I left this because a shorter limit could lose data on a slow but working ClickHouse.
- **Outside shutdown:** queries still have no time limit during normal operation, so jobs can hang while PostgreSQL is frozen.

######## R19 (open-webui)
The hang is fixed: if PostgreSQL stops answering, Open WebUI now exits about 6 seconds after SIGTERM or Ctrl+C. Nothing is committed. One leftover test server needs stopping by you (last section).

## What was wrong
Shutdown waited for the database in several places, none with a time limit:
- uvicorn waits for running requests to finish.
- When a query is cancelled, psycopg waits for the server to confirm it.
- Worker threads, such as those behind `/health/db`, can't be cancelled at all.

A uvicorn shutdown timeout would only fix the first, and would also cut off healthy long replies.

## What I changed
- **`utils/shutdown.py` (new), called from `lifespan` in `main.py`:** once shutdown starts, a background thread checks that PostgreSQL still answers. After 5 seconds of silence it logs an error and ends the process with exit code 1. While the database answers, requests get as long as they need. Being refused, for example over too many connections, counts as an answer.
- **`env.py`:** the new `DATABASE_SHUTDOWN_TIMEOUT` sets that limit (default 5 seconds, 0 turns it off).

## How I checked it
- **Your steps with a real freeze:** the original was still running after 20 seconds. The fixed version exited in 6.1s with both `open-webui serve` and `uvicorn`, and in 6.5s with two workers.
- **Other hangs:** idle server, Ctrl+C, stuck health checks, unreachable database and a freeze during startup all hang on the original and exit in about 6s now.
- **Nothing cut short:** a 14s query, a 12s streamed reply, a 3.5s freeze that recovered and a full connection limit all completed normally. Healthy shutdown still takes about 0.2s.

I tested in slim mode because `import torch` crashes in this sandbox. The repo has no backend test suite, so I added no automated tests.

## Limits
- Giving up is a hard exit: unfinished requests are dropped and the normal shutdown cleanup is skipped.
- Shutdown can still hang if only the old connections are dead while new ones work, for example after a failover. Adding `keepalives_idle=30` to `DATABASE_URL` should help; I didn't test that.
- A separate `PGVECTOR_DB_URL` server isn't checked.

## Please stop one leftover process
A failed test run left a server on port 21401, and my command to stop it was denied. Run `kill 87748`, or `kill -9 87748` if it doesn't exit. Its worker processes should stop with a plain `kill`; after `-9`, check that port 21401 is free.

######## R20 (open-webui)
Open WebUI now exits after SIGTERM when PostgreSQL stops answering: in about 5s if idle, or about 35s with requests stuck on the database. I reproduced the hang with your steps first. Nothing is committed.

## What was wrong
Shutdown could wait forever in three separate places, so uvicorn's graceful timeout alone didn't fix it:
1. **Open requests:** uvicorn waited for them with no time limit.
2. **App connections:** `AppConnections.close()` cancelled its background task, then waited for it to end. After a cancel, psycopg waits again for the server to reply, so even an idle server hung.
3. **Final cleanup:** asyncio and Python wait for leftover tasks and threads. This affects Ctrl+C, and Docker when the server runs as PID 1.

## What I changed
- **Request limit:** open requests get 30s to finish, set by `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN`. It applies to `serve`, `dev`, `start.sh`, `dev.sh` and `start_windows.bat`.
- **`socket/apps.py`:** the wait for the cancelled task is capped at 5s.
- **`main.py`:** if cleanup is still running 20s after requests are done, the process logs an error and exits with code 1. This only applies when uvicorn runs the process, so test clients aren't killed.

## How I checked it
| Case | Result |
|---|---|
| Frozen, idle | 5s (hung before) |
| Frozen, stuck requests: `serve`, 2 workers, `start.sh`, open websocket | about 35s |
| Frozen, stuck requests: Ctrl+C or simulated PID 1 | 50s, through the forced exit |
| Database resumes during shutdown | stuck requests return 200, clean exit |
| Healthy, 12s streamed reply in progress | reply completes, then exits |
| Healthy, idle: Ctrl+C, simulated PID 1, 2 workers | under 1s |

- **Slim mode only:** `torch` can't load in this sandbox, so I haven't run the standard build.
- **Launch scripts:** `start.sh` ran as a copy adapted to macOS's old bash. I didn't run the Windows script, `dev.sh` or `dev`.
- **No automated test:** I used throwaway scripts and didn't add a test to the repo.

## Before you merge
- **Long requests are now cut off:** any request or upload still running 30s after SIGTERM is cancelled, even with a healthy database. Raise the setting if you rely on longer ones.
- **Container stop limits:** Docker kills containers after 10s and Kubernetes after 30s by default, so raise those limits if you want the clean exit.
- **Not covered:** a database that freezes while Open WebUI is still starting can probably still block SIGTERM. I saw this in the code but didn't test it.

######## R21 (open-webui)
Open WebUI now exits about 10 seconds after SIGTERM when PostgreSQL has stopped answering. With a healthy database, shutdown behaves as before. Nothing is committed.

## What was wrong
Several things waited on the frozen database with no time limit:
- uvicorn waited for the open requests.
- The app's own shutdown steps and background jobs were stuck too.
- `/ready` and `/health/db` checks were stuck in threads that Python waits for on exit.

Cancelling doesn't help, because psycopg then waits for the server to confirm. A plain shutdown timeout would also have cut off healthy long replies.

## What I changed
- **Exit when the database is silent** (new `utils/shutdown.py`, started from `lifespan` in `main.py`): after SIGTERM or Ctrl+C, a separate thread pings the database every second. After 10 seconds without an answer, it logs an error and ends the process. Open requests are dropped, and the exit code is 143, or 130 for Ctrl+C.
- **New setting:** `SHUTDOWN_DATABASE_TIMEOUT` (default 10, 0 disables). Docker also kills containers after 10 seconds by default, so set it lower there if you want to see the log line.
- **Same hang during startup:** SIGTERM now also works if the database freezes while the app is starting. With several workers, SIGTERM now stops a worker immediately while it is still loading or migrating, as already happens with a single process.

## How I checked it
- **Your steps on the real frozen PostgreSQL:** the fixed code exited in 10.1s, both with one process and with two workers. The original code was still running after 30s.
- **Other frozen cases, all of which exit:** idle server, health checks, full connection pool, no Redis, `connect_timeout` set, refused connections, Ctrl+C, and SIGTERM at many points during startup.
- **Healthy cases:** 18-second streams still finish, even when PostgreSQL refuses new connections. Requests also complete after a short database freeze.
- **Redis:** freezing only Redis doesn't cause this hang; its client already times out after 5s.

I tested on macOS with `torch` stubbed out because it can't load in this sandbox. I didn't run `start.sh` or a Linux container. I added no automated tests, as the repo has no Python test suite.

## Not handled
- Requests still hang on a frozen database until shutdown; only the exit is fixed.
- If the database answers pings but one query is blocked or its connection is dead, shutdown still waits for it. TCP keepalive settings in `DATABASE_URL` should help with dead connections.
- Shutdown still waits for requests stuck on something else, such as a separate vector database or a slow model provider. SQLite on a hung network disk isn't covered either.
- In a container where the app is the main process, SIGTERM during the initial import is probably still ignored.
- **Separate existing bug:** two workers starting on an empty database race on the first migration, and one crashes and restarts.

######## R22 (langfuse)
The worker now exits after SIGTERM when PostgreSQL, Redis, ClickHouse or object storage stops answering. With PostgreSQL frozen through your `/freeze` endpoint, it exited after 75 s at default settings and lost no traces. Nothing is committed.

## What was wrong
- **No time limits:** shutdown waited for each step indefinitely, and a frozen dependency never returns an error. `prisma.$disconnect()` was one place it hung. If jobs were waiting on PostgreSQL, it hung earlier, while closing the queue workers, and never reached the final ClickHouse flush.
- **No forced exit:** after SIGTERM, the process only ended once nothing was left open.

## What I changed
Mostly in `worker/src/utils/shutdown.ts`:
- **Limits:** every step that waits on a dependency now has one. If a step fails or runs out of time, it is logged, the remaining steps still run, and the exit code is 1.
- **Unfinished jobs:** if jobs are still running at the limit, Redis is closed before the last ClickHouse flush. Those jobs can't be marked done with their rows missing, so another worker reruns them.
- **Exit:** the process exits at most 10 s after shutdown finishes. The fatal-error time limit (was 130 s, now 140 s) is calculated from the step limits.
- **New setting:** `LANGFUSE_WORKER_SHUTDOWN_JOB_TIMEOUT_MS` (default 60 s) sets how long to wait for running jobs.

## How I checked it
I ran the old and new builds on a real stack, freezing one dependency at a time. Except in the 75 s run, the new build used an 8 s job limit to keep runs short.

| Frozen | Old build | New build |
|---|---|---|
| PostgreSQL, no jobs running (your exact last log line) | still running at 45 s | 15 s |
| PostgreSQL, jobs running | still running at 45 s | 23 s |
| Redis | still running at 45 s | 12 s |
| Object storage | still running at 45 s | 18 s |
| ClickHouse | still running at 60 s | 63 s |
| Nothing | 36 s | 10 s |

I added 9 tests; 7 of them fail if the time limit is removed. They and the related worker tests pass (26 in total), as do lint, knip and the `tsc` build. I skipped the full worker suite and the Bun `typecheck`, which needs network access.

## Before you merge
- **Long jobs:** healthy jobs that run past 60 s after SIGTERM are now cut off and rerun. Raise the setting if you rely on a longer grace period.
- **Short grace periods:** 75 s is longer than Kubernetes' default 30 s, so lower the setting if you want a clean exit within that.
- **ClickHouse outages:** rows already accepted but not yet written are still lost if ClickHouse stays frozen (40 traces, against 39 on the old build).
- **Separate bug, not fixed:** an active background migration restarts itself after shutdown has released it. The forced exit now ends it, but `BackgroundMigrationManager.run()` should stop once `close()` is called.

######## R23 (open-webui)
Open WebUI now exits after SIGTERM when PostgreSQL stops answering: about 21 seconds with stuck requests, about 1 second when idle. Healthy shutdown still takes 0.2 seconds. Nothing is committed.

## What was wrong
Several waits had no time limit, and removing only the first still left the process hanging:
1. **Unfinished requests:** uvicorn waited for them forever.
2. **App shutdown:** `AppConnections.close()` cancelled its background task and waited for it to end. psycopg reacts to a cancel by waiting for the server to confirm it, so that never happened.
3. **Process teardown:** Python also waits for leftover tasks and for threads stuck in a database call. This affects Ctrl+C, and Docker when the app runs as PID 1.
4. **Startup:** a SIGTERM during startup was ignored while a query was stuck.

## What I changed
- **Request limit:** uvicorn cancels unfinished requests after `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN` seconds, 20 by default. `open-webui serve`/`dev`, `start.sh`, `dev.sh` and `start_windows.bat` all use it.
- **`socket/apps.py`:** every wait in `close()` is limited, and tasks that ignore the first cancel get a second one.
- **`utils/shutdown.py` (new):** a background thread forces the process to exit if shutdown is still stuck about 10 seconds after requests end, or 30 seconds after a signal during startup.

## How I checked it
I ran real servers against the PostgreSQL you provided, before and after the change:

| Case | Before | After |
|---|---|---|
| Healthy | 0.2s | 0.2s |
| Slow request that finishes in 6s | completes | completes |
| Frozen, requests stuck (`serve`, `start.sh`, 2 workers) | still running at 32s | 21–22s |
| Frozen, no requests | still running at 45s | 1.3s |
| Frozen, Ctrl+C | still running at 32s | 30s |
| Query stuck during startup | still running at 32s | 30s |

- **Also exits:** frozen Redis, a hung model provider, open websockets, a double Ctrl+C and a simulated PID 1.
- **Test setup:** I replaced `torch` with a stub and redirected one `/tmp` folder, because the sandbox blocks both. `start.sh` ran as a copy adapted to macOS's old bash.
- **Not run:** `start_windows.bat`, `dev.sh` and a real Docker container. The repo has no backend test suite, so I added no tests.

## Before you merge
- **Long requests are now cut off:** healthy requests, such as streaming API replies, are cancelled 20 seconds after SIGTERM. Raise the variable if you need longer.
- **Docker:** `docker stop` kills after 10 seconds by default, so a clean exit with stuck requests needs a longer stop timeout.
- **Still hangs:** with several workers, a worker stuck on the database while still loading the app ignores SIGTERM. My change doesn't cover that stage.

######## R24 (open-webui)
Open WebUI now exits after SIGTERM or SIGINT within about 28 seconds at the default settings, even when PostgreSQL has frozen. With a healthy database it still exits in under a second. Nothing is committed.

## What was wrong
There were three separate places where shutdown could wait forever:
1. **In-flight requests:** uvicorn had no graceful timeout, so it waited for hung requests indefinitely.
2. **Closing app connections:** this step cancels a background task and waits for it to end. psycopg holds on to a cancelled query until PostgreSQL answers, so it hung even with no requests in flight.
3. **Final cleanup:** asyncio cancels leftover tasks and waits for them, with the same psycopg problem. This affects SIGINT, and SIGTERM when its default action is ignored, as for PID 1 in a container.

## What I changed
- **`utils/shutdown.py` (new):** the stop signal starts a deadline on a separate thread. If shutdown is still stuck when it expires, the process logs an error and exits with 143 (SIGTERM) or 130 (SIGINT).
- **`env.py`:** adds `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN`, default 20 seconds, after which in-flight requests are cancelled. Cleanup gets 8 more seconds. The limit applies however uvicorn is started, and an explicit `--timeout-graceful-shutdown` still wins.
- **`main.py`:** sets up the deadline at startup and gives closing app connections at most 5 seconds.

## How I checked it
I ran the original and fixed code against real PostgreSQL and Redis:

| Scenario | Before | After |
|---|---|---|
| PostgreSQL frozen, 3 requests | still running at 45s | 25s |
| PostgreSQL frozen, idle | still running at 45s | 5s |
| PostgreSQL frozen, SIGINT | still running at 33s | 28s |
| PostgreSQL silent during startup | still running at 33s | 28s |
| Model provider hangs mid-stream | still running at 33s | 20s |
| Redis frozen, websockets open | 30s | 20s |

These also passed on the fixed code: two workers, a repeated signal (it doesn't extend the deadline), and an 8-second healthy stream that finished normally during shutdown.

## Before you merge
- **Behaviour change:** healthy requests still running 20 seconds after the signal are now cut off; before, they could run on indefinitely. Raise the variable if you rely on long drains.
- **Docker:** `docker stop` kills after 10 seconds by default, so use a longer stop timeout or a lower value to get the full cleanup.
- **Not tested:**
  - `start.sh` itself, because it needs a newer bash than this Mac has. I tested the `python -m uvicorn` command it runs.
  - A real container; I simulated PID 1 by ignoring SIGTERM.
  - The full image; I used slim mode because torch won't load in this sandbox.
- **No automated test added:** the repo has no backend test suite to put one in.