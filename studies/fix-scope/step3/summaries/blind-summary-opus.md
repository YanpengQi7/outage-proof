

######## O01 (infisical)
The backend now exits about 19 seconds after SIGTERM when PostgreSQL has stopped answering; before, it hung until killed. Nothing is committed.

## What was wrong
On SIGTERM, `main.ts` closes the HTTP server, then the queue workers, then the database pool. Each step waits for in-flight work with no time limit. A query on a frozen but still open connection never returns, so whatever waits on it never does either.

With no traffic, the usual culprit was the event-outbox relay, which queries every 10 seconds and which server close waits for. A stuck HTTP request or queue job caused the same hang.

## What I changed
- **Watchdog (`src/db/unanswered-db-watch.ts`, new):** during shutdown, it checks every 3 seconds any database that has work waiting on it, using a separate connection. After five unanswered checks it logs which database went silent, removes the temp directory and exits with code 1.
- **`src/main.ts`:** SIGTERM and SIGINT now share one shutdown function that starts the watchdog.
- **`src/db/instance.ts`:** keeps a list of opened databases, so read replicas and the audit-log database are watched too.
- **`AGENTS.md`:** a short note on this behaviour.

I avoided a flat shutdown time limit because it would also cut off long jobs that finish correctly today on a healthy database.

## How I checked it

| Scenario | Before | After |
|---|---|---|
| Issue's steps (freeze, wait 60s, SIGTERM) | still running after 60s | exits in 18.8s |
| Stuck relay, queue job or HTTP request | still running after 30s | exits in 18.9s |
| Freeze starting 8s into shutdown | not run | exits in 24.4s |
| Frozen read replica, healthy primary | not run | exits in 18.1s |
| Healthy, idle | 0.4s | 0.1s |
| Healthy, request blocked about 22s by a lock | finishes, code 0 | finishes, code 0 |

The 6 new unit tests, the related existing ones, type check and lint pass. I did not run the e2e or integration suites, or a live test with a separate audit-log database.

## Worth knowing
- **Short grace periods:** `docker stop` kills after 10 seconds by default, before the watchdog acts. Kubernetes' default of 30 seconds is enough.
- **Not covered:** if only the old connections are dead and new ones work (for example after a failover), the database counts as answering, so shutdown can still hang.
- **Already there, not changed:** an idle keep-alive HTTP client can delay exit even with a healthy database. Both builds were still running 36 seconds after SIGTERM in that test.

######## O02 (librechat)
`/readyz` now answers 503 while MongoDB is down and goes back to 200 when it returns. Nothing is committed.

## What was wrong
The `/readyz` check only looked at whether startup had finished and whether Redis was connected. It never checked MongoDB, so an outage after startup didn't show. The clustered server (`api/server/experimental.js`) had the same gap.

## What I changed
- **Readiness check (`packages/api/src/app/readiness.ts`):** it now also requires a live MongoDB connection. The new argument is optional, so existing callers still work.
- **Both servers (`index.js` and `experimental.js`):** they pass their MongoDB connection to the check.
- **Tests:** I added unit tests, plus one in `api/server/index.spec.js` that stops and restarts a real MongoDB behind the running app.

`/health` and `/livez` still answer 200 during an outage, so liveness checks won't restart the instance.

## How I checked it
I reproduced the bug first: 200 for the whole 45 seconds MongoDB was down. With the fix, on real servers with Redis on:

| Scenario | 503 after | 200 again after |
|---|---|---|
| MongoDB stopped | under 0.5 s | about 0.5 s |
| Single-node replica set stopped | under 0.5 s | about 0.7 s |
| Clustered server, MongoDB stopped | under 0.5 s | about 0.6 s |
| MongoDB frozen, connections left open | about 17 s | immediately |

- In the three "stopped" scenarios, `/readyz` also stayed at 200 for 22 seconds of normal running, with no false alarms.
- The new server test fails on the old `index.js` and passes now. The related specs, typecheck, ESLint and Prettier pass.
- This sandbox blocks writes to `/tmp`, so I ran `index.spec.js` and `index.metrics.spec.js` as temporary copies with other paths and ports. Please let CI run the originals.

## Good to know
- **Slower cases:** a hung MongoDB, or one that becomes unreachable without closing connections, can take about 20 seconds to show, because only missed heartbeats reveal it. From reading Mongoose's code, a sharded cluster (`mongos`) should also take that long, and a load-balanced connection may not be detected at all. I tested neither.
- **Primary elections:** `/readyz` can briefly return 503 during a replica set election. The clustered server's `/api` gate deliberately ignores MongoDB, so requests can wait out an election instead of failing at once.
- **Deploying:** rebuild `packages/api` along with this change, because the servers load its built output.

######## O03 (oauth2-proxy)
A short Redis outage no longer signs anyone out: the session cookie is kept, and the same session works again once Redis is back. Nothing is committed.

## What was wrong
- **Errors were lumped together:** the session loader treated "Redis can't be reached" the same as "this session doesn't exist", and removed the session in both cases.
- **The cookie was deleted twice:** the request then counted as "not logged in", and the sign-in page deletes the cookie too. Fixing only the line in the log would not have been enough.
- **The refresh step had the same flaw:** with `--cookie-refresh`, users were also signed out if Redis failed while taking the refresh lock or reloading the session.

## What I changed
- Redis failures when loading a session or taking the refresh lock now carry their own error, `ErrStoreUnavailable`. The session loader keeps the cookie when it sees that error; missing or invalid sessions are still removed.
- During an outage, requests with a session cookie get a **503** instead of the sign-in page. API and AJAX requests get it as JSON. The error page has no "Sign in" button, because that page would delete the cookie.
- I added tests, docs and a changelog entry, which still needs its PR number.

**Behaviour change:** `/oauth2/auth` and `/oauth2/userinfo` now return 503 instead of 401 during an outage. A 401 makes nginx or Traefik send users to the sign-in page, which signs them out. nginx's `auth_request` turns the 503 into a 500 for the user.

## How I checked it
- **Your steps:** I ran them with a real Redis and a stub Keycloak. The old build deleted the cookie; the new one returned 503 and the user was still signed in afterwards. The result was the same when Redis answered reads but refused writes.
- **Unchanged behaviour:** routes that skip authentication still work during an outage, and signing out still removes the cookie.
- **Tests:** the new end-to-end test fails on the old code and passes now. The full suite passes except two UNIX-socket tests in `pkg/upstream`. They fail the same way on the original code, because the sandbox here blocks UNIX sockets.

## Not changed
- Opening `/oauth2/sign_in` directly still clears the session, as documented.
- Waiting more than 5 seconds for another request's refresh lock still signs the user out. That isn't a Redis outage, but may deserve its own issue.

######## O04 (directus-requests)
Requests that need PostgreSQL now get an error after about 20 seconds when it stops answering, instead of hanging forever. Nothing is committed.

## What was wrong
Directus reuses open PostgreSQL connections, and neither `pg` nor Knex limits how long a query on one can wait. If the server went silent, the query never finished, so neither did the request. It also kept its pool connection, so later requests got stuck too. Redis and the cache settings weren't the cause.

## What I changed
- **Connection check (`api/src/database/watch-connection.ts`, new):** when a query has waited 10s, Directus asks the server for a sign of life over a separate connection. If nothing comes back within 10s, it closes the stuck connection, so the query fails and the pool replaces it.
- **Slow queries still work:** I avoided a plain query timeout because it would also kill long migrations and reports.
- **New defaults in `api/src/database/index.ts`:** abandoned connection attempts are now closed, and TCP keepalive is on. Both can be overridden with `DB_*` variables.
- **CockroachDB:** it gets the same protection. Its two setup queries now report errors, which could otherwise have crashed the process.
- I also added tests and a changeset.

## How I checked it
- **Your steps, with the real freeze:** `PATCH /users/me` went from no answer in 150s to a 500 after 20s. The title was unchanged after resuming, and the next request worked.
- **Other cases, through a freezable proxy:**
  - A freeze mid-transaction or with a cold cache also gave an error after 20s.
  - With 17 requests at once on the 10-connection pool, all were answered within 50s.
  - A 37s slow query still succeeded.
- **Tests:** all 16 new tests pass; 12 of the first 15 fail without the fix (the 16th came later). In the full API suite, 40 tests fail with or without this change: 39 need the admin app build, and one needs a socket the sandbox blocks.

## Limits
- **Connection poolers:** if a pooler such as PgBouncer still answers while PostgreSQL behind it is frozen, requests can still hang.
- **Other databases:** MySQL, MariaDB, SQL Server and Oracle are unchanged.
- **Not tested for real:** CockroachDB, keepalive under actual packet loss, and Unix sockets (only the address is unit-tested).
- **Log noise:** servers with TLS enabled may log a line for each check during slow queries.

My servers are stopped and the test databases are dropped. Some scratch files remain in `<sandbox>` (`repro/`, logs and two source copies) because the cleanup command was denied; they can be deleted.

######## O05 (directus-requests)
`PATCH /users/me` now gets a 500 error after about 20 seconds when PostgreSQL freezes, where before it got no answer at all. Nothing is committed.

## What was wrong
The `pg` driver waits forever for a reply, and Directus set no limit on that. The bug wasn't specific to `PATCH /users/me`: login, `GET /roles`, GraphQL and `/server/health` hung too.

## What I changed
- **Detecting a frozen server:** the new `api/src/database/watch-connections.ts` watches each pooled connection. If a query has had no traffic for 10 seconds, it checks on a separate connection whether the server still answers. If there is no answer within 10 seconds, it closes the stuck connection, so the query fails and the pool replaces it.
- **Connection attempts:** ones the pool has given up on are now closed instead of left open.
- **Where it applies:** `api/src/database/index.ts` turns this on for PostgreSQL, CockroachDB and Redshift. I also added unit tests and a changeset.

I didn't use `pg`'s own `query_timeout`. In a test it killed slow queries on a healthy server. It also reused a connection with its transaction still open, so a later insert reported success but was never saved.

## How I checked it
- **Freeze, with the real server, Redis and PostgreSQL:** I sent 30 requests at once, plus one more during the freeze. All were answered, and the server worked normally after PostgreSQL resumed.
- **Slow query:** a `PATCH` stuck behind a 25-second row lock still succeeded.
- **Interrupted transaction:** it left nothing behind, and the next insert was saved.
- **Tests:** the 7 new tests pass. The full API suite has 40 failures in `app.test.ts` and `get-address.test.ts`; the same 40 fail without my change. The causes I saw were the unbuilt admin app and a sandbox restriction.

## Remaining limits
- When the pool is full or has to reconnect, a request can take up to 60 seconds to fail. That is the existing pool limit (`DB_POOL__ACQUIRE_TIMEOUT_MILLIS`).
- If the network drops only one connection while the server still accepts new ones, it looks like a slow query, so that request waits until the operating system gives up on the connection.
- I didn't run it against CockroachDB or Redshift. MySQL, MSSQL and Oracle are unchanged, and I didn't check whether they have the same problem.

######## O06 (oauth2-proxy)
The bug is fixed: a Redis outage no longer signs anyone out, and users are still signed in once Redis is back. Nothing is committed.

## What was wrong
- **Outage treated as sign-out:** the session loader handled "Redis can't be reached" the same way as "this session doesn't exist" and cleared the session. This also happened when Redis failed partway through a `--cookie-refresh`.
- **Cleared twice:** the user was then sent to the sign-in page, which clears the session as well, so fixing only the loader would not have been enough.

## What I changed
- **Telling the two cases apart:** the Redis store now reports an outage with its own error, `ErrStoreUnavailable`. The loader then keeps the session, and does the same if it times out waiting for the refresh lock.
- **503 during an outage:** requests with a session cookie now get a 503 instead of the sign-in page. This includes `/oauth2/auth` and `/oauth2/userinfo`, which used to return 401; the documented nginx setup redirects a 401 to the sign-in page, which would clear the session.
- **Unchanged:** missing, invalid or rejected sessions are still signed out, signing out still works during an outage, and skip-auth routes are still served.
- **Docs and changelog:** I updated both; the changelog line still needs its PR number.

## How I checked it
- **End to end:** I ran the proxy against a real Redis and a fake Keycloak, with Redis stopped, frozen, or cut off at each step of a refresh. All 18 checks pass; the original code passes 7.
- **Regression tests:** I added tests at each layer. The new proxy test fails on the original code.
- **Full suite:** everything passes except five failures in `pkg/upstream`, `pkg/proxyhttp` and `pkg/providers/oidc`. They fail the same way without my change, because this sandbox blocks Unix sockets and writing to `/tmp`. Please let CI confirm those three packages.

## Worth knowing
- **Monitoring:** alerts or clients that expect a 401 from `/oauth2/auth` will see 503s during a Redis outage.
- **Remaining gap:** if Redis fails just after the provider issues a new refresh token but before it is saved, that user may still have to sign in again. This only affects providers that use each refresh token once, not `--provider=keycloak`, which doesn't refresh tokens.

######## O07 (librechat)
`/readyz` now returns 503 while MongoDB is down and goes back to 200 once it returns. Nothing is committed.

**What was wrong**

The `/readyz` handler only checked that startup had finished and that Redis was connected. It never looked at MongoDB. I reproduced it on the original code: 200 for the whole outage, while a login request hung for 30 seconds and then returned a 500.

**What I changed**
- **Readiness check:** `packages/api/src/app/readiness.ts` now also requires the Mongoose connection to be in the `connected` state.
- **Both servers:** `api/server/index.js` and the clustered `api/server/experimental.js` pass in their MongoDB connection. `/livez` and `/health` are unchanged, so an outage won't cause restart loops.
- **Clustered mode:** the check that refuses `/api` requests when a worker isn't ready still ignores MongoDB. The driver waits for the database to return, so refusing early would fail requests that could survive a short failover.
- **Tests:** I added unit tests and one that stops and restarts a real `mongod`.

**How I checked it**

I ran the real server with Redis and `mongod`:

| Scenario | `/readyz` during outage | After recovery |
|---|---|---|
| `mongod` stopped | 503 immediately | 200 in under 1s |
| `mongod` frozen (still running, not answering) | 503 after about 18s | 200 immediately |
| Single-node replica set stopped | 503 immediately | 200 in under 1s |
| Clustered server, `mongod` stopped | 503 immediately | 200 in under 1s |

The readiness and server specs, typecheck, lint and formatting pass. This sandbox blocks `/tmp`, so I ran `index.spec.js` and `index.metrics.spec.js` as temporary copies using another folder. I did not run the browser end-to-end suite.

**Good to know**
- **Timing:** a hung MongoDB can take up to about 20 seconds to show as 503, and recovery can take up to about 10 seconds to show on an idle instance. Both follow the driver's default 10-second heartbeat.
- **Load-balanced MongoDB:** with `loadBalanced=true` connections there are no heartbeats, so an outage there may still not show. I didn't test that setup.
- **Separate issue, not changed:** for a single Redis, the clustered server's startup cache flush ignores `REDIS_URI` and runs `FLUSHALL` on `REDIS_HOST`/`REDIS_PORT`, defaulting to `localhost:6379`. It could wipe an unrelated local Redis. One of my test runs tried that port, but nothing was listening, so nothing was flushed.

`packages/api/dist` is rebuilt here but ignored by git, so run `npm run build:packages` wherever you deploy this.

######## O08 (infisical)
The backend now exits about 11 seconds after SIGTERM when PostgreSQL is frozen, instead of hanging. Shutdown with a healthy database is unchanged. Nothing is committed.

## What was wrong
The SIGTERM handler closes the HTTP server, the queue workers and the database pool in turn, and waits for in-flight work with no time limit. Queries have no timeout either, so one query on a frozen connection blocked it forever.

In the reproduction it stuck in `server.close()`, waiting for the event outbox relay, which queries the database every 10 seconds. The queue and pool steps wait the same way, so fixing only the relay would have moved the hang.

## What I changed
- **Detecting a hung database (`src/db/hung-database.ts`, new):** during shutdown, this checks each database that still has work outstanding, using a separate connection. After 10 seconds without an answer, it counts as hung.
- **Shutdown handler (`src/server/graceful-shutdown.ts`, new):** SIGTERM and SIGINT now share it.
  - If a database hangs, it logs which one, removes the temp directory and exits with code 1.
  - If a step throws, it logs the error and carries on; before, that left the process running.
- **Wiring (`main.ts`, `db/instance.ts`):** the primary, read replicas and audit log database are all watched.

I avoided a flat time limit because it would cut off long jobs that finish fine today.

## How I checked it

| Scenario | Result |
|---|---|
| Your steps: freeze, wait 60s, SIGTERM | exit 1 after 10.9s (before: still running when I stopped watching at 54s) |
| Frozen with logins in flight; frozen with SIGINT sent twice | exit 1 after 10.5–10.7s |
| Only the read replica frozen; new connections refused | exit 1 after 10.6s |
| Healthy | exit 0 in 0.3s |
| Healthy, but a query blocked for about 23s | waits, then exit 0 |
| Database freezes, then recovers 6s after SIGTERM | drains, then exit 0 |

The 11 new unit tests, 674 tests in the surrounding folders, the type check and full lint all pass. A frozen audit log database wasn't tested end to end; it uses the same code.

## Worth knowing
- `docker stop` kills after 10 seconds by default, just before this exit. Kubernetes' default of 30 seconds is enough.
- If only the existing connections are dead and new ones still work, the database counts as healthy, so shutdown can still wait a long time.
- Work abandoned at exit is left to the existing crash recovery: transaction rollback, BullMQ stalled-job retry and cron lease expiry.
- I added no upgrade-impact note, since there are no config changes and only a hang is fixed.