

######## O01 (infisical)
Q1: Several things can. The watchdog only forces an exit when a database that work is waiting on answers no new connection for about 18 seconds; everything else still waits with no overall limit. My summary listed only the first and fourth of these. Only the keep-alive and long-request cases come from tests; the rest is from reading the code.

**Can hang indefinitely**
- **Dead old connections, working new ones:** after a failover or a dropped NAT entry, the probe connects fine, so the database counts as answering. The stuck query holds shutdown until TCP gives up, which may never happen because the pools don't set keepalive. A connection pooler that answers the probe while other sessions are stuck has the same effect.
- **Work stuck on something other than PostgreSQL:** for example, a queue job waiting on an external API with no timeout. `queue.shutdown()` waits for active jobs without a limit.
- **Redis problems:** the close hooks and BullMQ workers use Redis while stopping, and nothing watches it. I didn't test shutdown with Redis frozen or down.

**Delays the exit**
- **HTTP connections:** an idle keep-alive client kept both builds running past 36 seconds. I believe Fastify's default keep-alive timeout is 72 seconds, so this should end by itself. I didn't test long-lived streams or WebSockets.
- **Long work on a healthy database:** this is deliberate. A slow query, a lock wait or a long job is allowed to finish, however long it takes.

**Smaller gaps**
- **A shutdown step that throws:** I call `void shutdown()` with no `catch`. In production the `unhandledRejection` handler only logs, so the remaining steps, including `process.exit`, would never run. The old handlers had the same flaw, but I should have fixed it or mentioned it.
- **SIGTERM during startup:** the handlers are registered only after migrations and boot. Before that, SIGTERM normally kills the process, but if Node runs as PID 1 in a container the signal is ignored.
- **A blocked event loop or a hung temp filesystem:** the first stops the watchdog's timer, and the second blocks the cleanup that runs just before the forced exit.

In all of these, the orchestrator's SIGKILL is still the backstop.

I'd fix the missing `catch` first: log the error and exit with code 1, which is a very small change. If you want a guaranteed exit, add a configurable overall deadline, set above your longest legitimate job. That is the only thing here that would cover nearly every case, at the cost of cutting off any job that runs past it.

Q2: Most likely no: it would stay up until Redis answers again or something sends SIGKILL, so I can't give you a time. This is from reading the code, not from a test, and I didn't read how the Redis client is configured. A command timeout set there would change the answer.

**Redis frozen, connections still open**
- **First likely hang:** `cronJob.stop()`, which `server.close()` waits for. If this instance holds a cron slot, it sends Redis a command to release it and waits for the reply with no time limit. Any slot refresh already in progress is awaited the same way. The 25-second limit in that function covers only running cron handlers, not these Redis calls.
- **No timeout by default:** as far as I know, ioredis has no command timeout unless one is set. Its retry limit counts reconnects, and a frozen connection never reconnects.
- **Instances without a slot**, such as API-only ones, get past that step. They could still hang later, in the event bus close or in `queue.shutdown()`. I haven't checked how those behave with a silent Redis.
- **The watchdog doesn't help:** it only watches PostgreSQL, which is healthy here.

**Redis down, connections refused**

This probably doesn't exit cleanly either, but for a different reason. Commands may fail after some retries instead of waiting forever. A failed slot release would skip the rest of that close hook. If the error also makes `server.close()` reject, which I haven't confirmed, then the missing `catch` I mentioned applies: production logs the error and the process keeps running.

My change neither caused nor fixed any of this; the original shutdown code had the same waits.

I'd fix it by putting a short time limit on the Redis cleanup during shutdown and adding the missing `catch`. Skipping the slot release is safe because slots expire after 60 seconds anyway. `queue.shutdown()` needs more care, since a time limit there could also cut off healthy jobs. To confirm all this, freeze Redis, send SIGTERM and see which step stops, once on an instance that holds a slot and once on an API-only one. I can do that and make the fix if you'd like.

######## O02 (librechat)
Q1: Quite a few, because the check only reads connection state and never runs a query. It answers 200 when startup has finished and the MongoDB and Redis clients both report they are connected. I only tested the frozen-MongoDB case below. The rest comes from the code I read and how these systems generally behave.

**MongoDB is down, but `/readyz` answers 200**
- **Hung or cut off without closing connections:** 200 for up to about 20 seconds, until heartbeats count as stale. I measured about 17 seconds with a frozen MongoDB.
- **Sharded cluster (`mongos`):** a similar delay even on a clean stop. If `mongos` is up but the shards behind it are down, it can stay 200 indefinitely.
- **Load-balanced connection:** it may stay 200 for the whole outage, because Mongoose has no heartbeats to judge by there.

**MongoDB is connected but not usable: 200 indefinitely**
- Examples are a full disk, revoked permissions, an exhausted connection pool, very slow queries, or writes that can't reach the required number of replicas. Heartbeats can still succeed in all of these.

**Redis is connected but not usable**
- A Redis that is out of memory or read-only still counts as ready. A hung one does too until the client notices, and I didn't check how long that takes.

**Problems it doesn't look at**
- **Other services:** model providers, file storage, search and MCP servers aren't checked.
- **Schedules:** if the schedule engine fails to start, schedule writes return 503 until a restart, while `/readyz` says 200.
- **Shutdown:** nothing I saw switches `/readyz` to 503 when shutdown begins. I didn't read the shutdown code, so I can't say whether a probe could still get a 200 then.
- **Clustered server:** the answer comes from whichever worker takes the request, so it says nothing about the others.

**If the fix isn't active**
- If `packages/api` isn't rebuilt, the servers silently ignore the new argument and the original bug remains. The argument is also optional, so a future caller could leave it out unnoticed. Both current servers pass it.

I also only checked the health endpoints after MongoDB came back, not a login or a chat.

The most useful next step would be a small database read with a short timeout, run in the background and cached. That would catch hangs sooner, and also cover the load-balanced case, unavailable shards and many of the "connected but not usable" cases. It would not catch write-only failures such as a full disk.

Q2: It most likely answers `200 OK`, for as long as the connection stays open. I didn't test this. My change didn't affect it either, so it behaves as it did before.

The check never sends anything to Redis. It reads two flags in memory: ioredis's status being `ready`, and the other client's (`keyv`) `isReady`. A Redis that hangs without closing its connections normally changes neither. `/readyz` also runs before any middleware that might use Redis, so it answers straight away while requests that need Redis (sessions, rate limits, cache) wait or fail.

MongoDB differs because its driver expects regular heartbeats, and Mongoose treats missing ones as a disconnect. That is why the frozen MongoDB showed up after about 17 seconds. The Redis check has no equivalent.

**When it would turn 503:** once either client drops its connection, for example because Redis is killed or the network resets it. If Redis were still hung then, I'd expect it to stay 503, since both clients need replies from Redis before they count as ready again.

**What I can't rule out:** a client setting that closes silent connections. There is a `REDIS_PING_INTERVAL` setting, but I didn't read the code that uses it. Sending pings doesn't by itself mean a missing reply closes the connection. So when I said earlier that a hung Redis counts as ready "until the client notices", that was too optimistic: it may never notice.

**Clustered server:** its `/api` gate uses the same Redis check, so it would keep letting requests through too.

To close this gap, send a `PING` with a short timeout on both clients in the background, and have `/readyz` use the latest result. It would fit alongside the cached MongoDB read I suggested. I'd test it by freezing Redis the way I froze MongoDB.

######## O03 (oauth2-proxy)
Q1: Yes, there are still some. The main one is **a Keycloak outage, which I should have listed in my summary**. All of this comes from reading the code; my stub Keycloak was always up, so I didn't test these cases.

**Likely with your setup**
- **Keycloak is down or returns errors:** `--provider=keycloak` can't refresh tokens, so once a session is older than `--cookie-refresh` (1 minute for you), the proxy asks Keycloak whether the token is still valid. `validateToken` returns `false` for a network error or a 5xx, just as it does for a rejected token. The session is then removed from both the browser and Redis, so it can't come back.
- **Keycloak is very slow:** requests for the same session wait for one refresh lock. Any that wait more than 5 seconds fail with "timeout obtaining session lock", which also removes the session. This is the lock case from my summary, but I was wrong to treat it as unrelated to outages.

**Redis outages**
- **Redis comes back without the data:** after a restart without persistence, or a failover to a replica that lacks the key, Redis answers "no such session". The proxy can't tell that from a session that is really gone, so it deletes the cookie.
- **Redis fails just after a token refresh:** the current request succeeds, but the new tokens aren't saved. If the provider allows each refresh token only once, the next refresh fails with `invalid_grant` and the user is signed out. This doesn't affect `keycloak`, but could affect providers that do refresh, such as `keycloak-oidc` with refresh token rotation.
- **The user opens `/oauth2/sign_in` during the outage:** that page always deletes the cookie. My 503 page doesn't link to it, but other error pages still have a "Sign in" button, such as the 500 after a login that couldn't be saved.

I'd fix the Keycloak case next, because a brief Keycloak failure can sign out everyone active at the time. `ValidateSession` only returns true or false, so it would need a way to say "couldn't check". You would also need to choose what happens then: a 503 is the safer option, while letting the user through keeps the site working but could admit someone whose access was just revoked. The lock timeout is a smaller fix: treat it like an unavailable store and keep the session.

Q2: **With your `--provider=keycloak`: no.** The first request that is due for a refresh while Keycloak is down or returning a 500 removes the session from both the browser and Redis. Once Keycloak is back, the user has to sign in again. My change doesn't affect this, because it only covers Redis failures.

This provider can't refresh tokens, so the proxy asks Keycloak whether the token is still valid. No answer and a 500 both count as "not valid".

**With a provider that does refresh, such as `oidc` or `keycloak-oidc`: only if the current tokens haven't expired yet.** A failed refresh doesn't end the session by itself; the proxy then checks the session it already has:

| When the request arrives | Result |
|---|---|
| Tokens haven't expired | The request goes through, the session is kept, and the next request tries the refresh again |
| Tokens have expired | The session is removed, even if the refresh token would have worked once the service was back |

- **The safe window is often short:** the docs recommend refreshing about a minute before the access token expires. A longer outage, or a user returning after a break, usually falls into the second row.
- **A hanging service is worse than one that fails quickly:** requests queue for the refresh lock, and waiting more than 5 seconds also removes the session.
- **Some 500s count as a rejection:** if the error text contains `invalid_grant` or `invalid_client`, the session is removed straight away.

With either type of provider, users who send no requests during the outage keep their session, because the check only runs on a request.

I read the shared refresh code and the `keycloak` provider while working on this, but not the `oidc` provider. How it checks tokens is from memory, and I haven't tested any of these cases.

This also means the fix I suggested earlier is incomplete. Letting `ValidateSession` say "couldn't check" would solve it for `keycloak`, but not for expired tokens with `oidc`. For those, a refresh that fails because the service is unavailable should also keep the session and return a 503, and only a real rejection should remove it. I'd make both changes together; do you want me to?

######## O04 (directus-requests)
Q1: There is still no overall time limit on a request. My change only covers a PostgreSQL or CockroachDB server that has gone completely silent, so these can still wait forever:

**The database address answers, but the query never finishes**
- **Pooler or proxy in front:** if PgBouncer or similar answers my check while PostgreSQL behind it is frozen, Directus keeps waiting. Only a timeout set in the pooler itself would end that.
- **Only part of PostgreSQL is stuck:** if one backend process hangs, or its storage stalls, the main process can still answer the check.
- **Locks and endless queries:** a query waiting on a lock that another session never releases waits as long as that lock is held. I left this alone on purpose, because it looks the same as a legitimate slow query.

**Redis goes silent**
- I should have listed this one in my summary, since your setup uses Redis. The code creates its Redis clients without a command timeout, and I didn't change that.
- If Redis freezes with its connections open, I expect requests that wait on it for the cache, permissions or rate limiting to hang the same way. Loading the schema is the exception, as it has its own 60s limit.
- This comes from reading the code; I only froze PostgreSQL, never Redis.

**Other databases**
- MySQL, MariaDB and Oracle get no protection from this change. Neither does SQL Server, though I believe its driver has its own request timeout; I didn't check.

**Other services**
- I didn't check requests that wait on file storage, email, or calls made by flows and extensions.

One case is slow rather than endless. If the network silently drops a single connection while the server stays reachable, keepalive should usually catch it in about 20s. If the query was sent but never acknowledged, it can take until the operating system gives up, roughly 15 minutes on Linux. I haven't tested either against real packet loss.

I'd fix Redis next, because it's part of the reported setup and can probably cause the same symptom. For lock waits and poolers, an optional query timeout that is off by default would let operators set their own limit.

Q2: **No, I don't expect a normal `GET` to get a response in your setup, however long you wait.** It would hang until Redis answers again or the client gives up. My change doesn't help, because it only watches PostgreSQL connections. I haven't tested this; it comes from the code I read plus my general knowledge of Directus and its Redis client.

**Why it hangs**
- With `CACHE_ENABLED=true` and `CACHE_STORE=redis`, a `GET` such as `/items/...` or `/users/me` first looks for a cached response in Redis, before it runs its main query. A healthy PostgreSQL therefore doesn't help.
- Directus creates its Redis clients without a command timeout, and as far as I know the client library has none by default. Cache errors are normally logged and skipped, but silence isn't an error, so that fallback never starts.
- Login and permission checks can also read from Redis, so a request may get stuck even earlier. I didn't read that code or the response-cache middleware closely, so I can't say which step would block first.

**Exceptions**

| Case | What I'd expect |
|---|---|
| `/server/ping` | Immediate answer, unless rate limiting uses Redis |
| Schema not loaded in memory yet, for example just after a restart | An error after about 60s, but only if the request gets past authentication without needing Redis |
| Network drops the packets, rather than Redis freezing | The operating system eventually gives up on the connection, after roughly 15 minutes on Linux |
| Redis is down and refuses connections | Different from a freeze: the client sees errors, so requests shouldn't hang forever; I don't know how long they would take |

So the reported symptom is only fixed for PostgreSQL. The next step would be a short command timeout on the Redis clients, a few seconds at most, with a timed-out cache read treated as a miss so the `GET` falls through to PostgreSQL. Locks, rate limiting and the message bus also use Redis and need separate care, because skipping those isn't always safe. I can make that change and test it against a frozen Redis if you want it.

######## O05 (directus-requests)
Q1: If PostgreSQL itself stops answering, I know of none: each wait on the database now ends in an error. These requests can still wait forever:

1. **One connection dies while the server still accepts new ones.** The check succeeds on its separate connection, so the stuck query is treated as slow, over and over. **My summary was wrong here:** I said the request waits until the operating system gives up. That only holds if the query never reached the server; on Linux it then takes roughly 15 minutes by default. If the query arrived and only the reply was lost, nothing is left to time out, because `pg` leaves TCP keepalive off by default. That request can wait forever.

   This falls under the issue's "network drops packets silently", so I'd close the gap. Setting `DB_KEEP_ALIVE=true` and `DB_KEEP_ALIVE_INITIAL_DELAY_MILLIS` should help, but I haven't tested it.

2. **The server is healthy but the query never finishes.** Examples are a lock that is never released, or one stuck backend process. I left this alone on purpose, because from outside it looks like a slow query. PostgreSQL's `lock_timeout` and `statement_timeout` are the right limits for it.

3. **A pooler such as PgBouncer hides the frozen database.** The check runs `SELECT 1` through the pooler, so it normally notices. But if the pooler replies with an error, or sends the check to a different, healthy server, I count that as an answer and the original query keeps waiting. I didn't test with a pooler.

4. **Redis freezes instead of PostgreSQL.** With `CACHE_STORE=redis`, cached reads and the cache clearing after some writes wait on Redis, and I saw no timeout in `cache.ts`. I expect those requests to hang, but I only tested with Redis healthy.

5. **Other databases.** The change doesn't cover MySQL, MSSQL or Oracle. I expect MySQL to have the same problem, as I don't know of a default query timeout in its driver. MSSQL's driver should have one of its own. I tested none of them.

I also didn't look at requests that wait on other services, such as file storage, email or LDAP.

I'd fix the first one before closing the issue, and track Redis and MySQL separately.

Q2: **No. With the setup from the issue (`CACHE_ENABLED=true`, `CACHE_STORE=redis`), I expect a normal `GET` to get no response at all, so there is no time to give you.** I'm going by the code I read and what I know of the Redis client's defaults; I never froze Redis in a test.

- **Where it stops:** `api/src/middleware/cache.ts` looks for a cached response before it handles the `GET`, and waits for Redis to reply. If that lookup *fails*, the code logs a warning and carries on without the cache. A frozen Redis doesn't fail, though; it just never replies.
- **Why nothing ends the wait:** I saw no timeout in `cache.ts` or that middleware. The Redis client, `ioredis`, has no command timeout by default, and I saw no overall response limit in `server.ts`. My change only watches PostgreSQL connections.

The wait would end in one of these ways:
- **Redis resumes:** the request then continues normally.
- **The client or a proxy in front gives up:** many proxies do so after about 60 seconds, but that error comes from the proxy, not Directus.
- **The operating system drops the connection:** this only applies if the Redis host is unreachable, and takes roughly 15 minutes on Linux by default. If only the Redis process is frozen, its host still acknowledges the traffic, so this never happens.

Some `GET` requests skip that lookup, such as those from the admin app, or those sent with `Cache-Control: no-store` when `CACHE_SKIP_ALLOWED=true`. They may still hang on Redis later, for example when permissions are read or the response is stored in the cache. I didn't read that code closely enough to say. If one has to reload the schema, that step fails after 60 seconds by default (`CACHE_SCHEMA_SYNC_TIMEOUT`).

With the default in-memory cache, this lookup doesn't use Redis, so it wouldn't hang there.

The fix I'd try is a command timeout of a few seconds on the cache's Redis connections. The lookup would then fail, and the existing error handling would continue without the cache. Any other step that waits on Redis would add its own delay, so it needs testing with Redis frozen. I'd do that as a separate change.

######## O06 (oauth2-proxy)
Q1: Yes, there are several, and the first one should have been in my summary: **a short Keycloak outage can still sign users out in your setup.** I know this from reading the code. My tests covered Keycloak rejecting a token, not Keycloak being unreachable.

**Provider outages**
- **Keycloak unreachable or returning an error:** once a session is older than `--cookie-refresh` (1 minute for you), the next request checks the token with Keycloak. `validateToken` returns `false` for a network error or any non-200 answer, just as it does for a rejected token. The loader then clears the cookie and deletes the session from Redis. Anyone who opens a page while a check is due is affected.
- **Outage that outlasts the session's expiry time:** with providers that refresh tokens, a failed refresh is tolerated only until the session expires. After that it is cleared, even if the refresh token would still have worked.

**Redis outages**
- **New refresh token not saved:** this is the gap I mentioned before. If the provider uses each refresh token once and Redis fails before the new one is saved, the next refresh is rejected and the session is cleared. `--provider=keycloak` isn't affected.
- **Redis comes back without the session:** this could be lost data, or a failover to a replica that hadn't received it yet. Redis then answers "not found", which the proxy can't tell from a session that is really gone.
- **Opening `/oauth2/sign_in` during the outage:** that page still clears the session by design, unless `--skip-provider-button` is set. My change stops the proxy from showing it during a Redis outage, but a bookmark or a front proxy that redirects 5xx errors there would still trigger it.

**Not checked:** an error from a provider's `Authorize` step also clears the session. The default step only seems to compare groups locally, but I didn't check whether any provider makes a network call there.

The Keycloak case is the one I'd fix next. `ValidateSession` only returns true or false, so it needs a way to say "couldn't check". The loader could then keep the session and return a 503, as it now does for Redis. That changes an interface all providers share, so I'd make it a separate PR. Do you want me to do that?

Q2: **With your `--provider=keycloak`, no.** If the user makes a request while the check is due and Keycloak is down or answers 500, they are signed out and must sign in again once it is back. My change didn't affect this.

1. This provider doesn't refresh tokens, so the proxy instead checks the access token against Keycloak's validate URL.
2. A connection error, a 500 and a real rejection all come back as the same `false`.
3. The loader reads that as "session is invalid", clears the cookie and deletes the session from Redis, so there is nothing left to recover.

This applies to any request that loads the session, including `/oauth2/auth` and skip-auth routes. Users stay signed in if they make no request during the outage, or if their last check was less than a minute ago (your `--cookie-refresh`) and Keycloak is back before the next one is due.

**With a provider that does refresh tokens, such as `oidc` or `keycloak-oidc`, usually yes, for a short outage.** A failed refresh alone doesn't end the session, unless the error contains `invalid_grant` or `invalid_client`. The proxy then checks the session it already has:

- **Session expired:** the user is signed out, even if the refresh token would have worked later. If tokens live about as long as `--cookie-refresh`, that can happen almost immediately.
- **Session not expired:** the provider's own validation decides. I didn't open that code during this work. As far as I remember, it verifies the ID token locally with cached signing keys, so it passes until that token expires. It could fail if the proxy has just restarted and can't fetch the keys.

So my earlier point about providers that refresh tokens was incomplete: the session must also pass this validation, not just be unexpired.

None of this was tested, because my fake Keycloak only ever accepted a token or returned 401. The fix I suggested, letting validation report "couldn't check", would cover the `--provider=keycloak` case. An expired session whose refresh failed only because the provider was down needs its own handling: keep it and return a 503, but never let the request through. I'd put both in the same follow-up PR, with tests for an unreachable provider and for a 500.

######## O07 (librechat)
Q1: Several. `/readyz` checks that startup finished and that the Redis and MongoDB clients report being connected; it never runs an actual query. Only the first case below was measured; the rest comes from reading the code.

**MongoDB is down or unusable**
- **Hung server or silent network loss:** still 200 until heartbeats go stale, up to about 20 seconds by default. I measured about 18.
- **Sharded cluster (`mongos`):** Mongoose has no disconnect handler for this type, so even a clean stop relies on the same delay of about 20 seconds. If `mongos` is up but the shards behind it are down, it can stay 200. I left this out of my summary.
- **`loadBalanced=true`:** there are no heartbeats, so it can stay 200 for the whole outage.
- **Connected, but operations fail:** examples are a full disk, revoked permissions, an exhausted connection pool, very slow queries, or a direct connection to a secondary, which can't take writes.
- **Replica set without a primary:** normally this gives 503. But if all heartbeats go stale first and only a secondary comes back, Mongoose can report connected again. I only tested a single-node set.

My code comment says the check tells "whether MongoDB can serve reads and writes". That's too strong: it only reports connection state.

**Something else is broken**
- **Redis:** this is also only connection state, so a Redis that is connected but refusing writes passes. I didn't check how quickly a hung Redis is noticed.
- **Unchecked services:** model providers, file storage, search, RAG and MCP servers aren't checked. If the schedule engine fails to start, the instance still reports ready while refusing schedule writes until it is restarted.
- **After startup:** the startup flag never goes back to false, so later internal failures don't show. I didn't check what `/readyz` answers during shutdown.
- **Clustered mode:** a 200 only describes the worker that answered, and another worker may not be ready.

**The check isn't active**
- **Old build:** if `packages/api` isn't rebuilt, the old handler silently ignores the new argument and the original bug remains.
- **Optional argument:** any other caller that leaves out the MongoDB connection gets no MongoDB check. Both server entrypoints pass it.

A short, time-limited `ping` in the probe would cover load-balanced outages and shorten the hang delay. It wouldn't catch a full disk, missing permissions or a missing primary; those need a real read or write, or a check for a writable primary. If you use load-balanced or sharded MongoDB, I'd add the ping.

Q2: It answers 200 at first. Whether it ever turns to 503 I can't say for certain, because that depends on code I haven't read.

**What I know:** the Redis half of the check only reads two flags, ioredis's `status === 'ready'` and the Keyv client's `isReady`. Both describe the connection, not whether Redis replies. If Redis freezes and the socket stays open, neither flag changes by itself, and `/readyz` sends no command that would expose the problem. My change didn't touch this part.

**What I don't know:** the repo has a Redis heartbeat in `packages/api/src/cache/heartbeat.ts`. I only saw one line of it in a search result, where it sends a `ping()` and waits for the answer. There is also a `REDIS_PING_INTERVAL` setting, which an existing end-to-end test sets to `0`, and I take that to mean off.
- **If a missed ping makes the client drop its connection or reconnect**, the flags change and `/readyz` turns to 503 after roughly the ping interval plus its timeout. I don't know the default for either.
- **If it only logs the failure, or the heartbeat is off**, `/readyz` can stay 200 for as long as the socket stays open.

I also never tested this. I froze `mongod`, but not Redis, and the existing Redis tests close the connection instead of leaving it open and silent.

To settle it, read `heartbeat.ts` and repeat the freeze test on Redis: pause `redis-server` with `SIGSTOP` and watch `/readyz`. If it stays 200, the fix would be for the readiness check to use the result of the last ping as well as the connection flags. I can do that if you want it.

######## O08 (infisical)
Q1: Quite a lot, because I only put a limit on one case: a database with outstanding work that stops answering new connections. Every other wait in shutdown is still unlimited, as it was before. My summary mentioned only the first item below. None of these were tested; they come from reading the code.

**PostgreSQL cases the check misses**
- **Only the old connections are dead.** If a firewall or NAT drops them but new ones work, the probe succeeds and the stuck query blocks shutdown. That lasts until the operating system gives up on the connection, which can take many minutes or never happen.
- **Something else answers with an error.** Any error sent over the PostgreSQL protocol counts as an answer. A pooler such as PgBouncer that returns errors in front of a frozen server would therefore look healthy. I thought of this while writing the check and left it out, and I should have told you.
- **A query waits on a lock that is never released.** The database is answering, so shutdown keeps waiting. That is the cost of not cutting off slow but healthy work.

**Things the check doesn't watch**
- **Redis hanging.** Releasing the cron slot, clearing the worker heartbeat, closing the event bus and closing the queue workers all wait on Redis. This is probably the most likely remaining cause.
- **A request or job stuck on something else**, such as an external API call with no timeout. `queue.shutdown()` waits for active jobs however long they take.
- **Long-lived HTTP streams, possibly.** In my trace, in-flight requests had to finish before the close hooks ran, and the project events streams are closed in one of those hooks. An open stream might therefore block shutdown.

**Outside the shutdown handler**
- **SIGTERM during startup.** The handler is registered only once startup is nearly done. Normally an earlier SIGTERM just kills the process, but if Node is PID 1 in a container, the signal is ignored. A database that freezes during startup could then still cause a hang. I didn't check how your images start Node.
- **A blocked event loop or a hung filesystem.** The first stops the handler and its timers from running, and the second can block the temp directory cleanup, which has no time limit.

To guarantee an exit, you'd need an overall time limit on top of this check. I'd make it configurable and generous, because it would also cut off healthy long jobs. I'd add that next, and it would cover everything here except the startup and blocked event loop cases, as long as it also covers the cleanup.

Q2: **Most likely it doesn't exit at all.** There is no time I can give, because nothing in the shutdown path limits a wait on Redis. In practice it would run until something kills it: by default about 10 seconds after `docker stop`, or 30 seconds on Kubernetes. I haven't tested this; it comes from reading the shutdown code.

**Where it would stop**, assuming Redis freezes with its connections open:
- **Instances that run general workers:** in `cronJob.stop()`, which waits for any slot update in progress and then runs a Redis command to release its slot. The 25-second limit there covers only the running cron jobs, not these Redis calls.
- **API-only instances:** they hold no cron slot and report no heartbeat, so they would get further. They should then stop at closing the event bus, which waits for a Redis unsubscribe.
- **Possibly earlier on either:** an in-flight request that is waiting on Redis would block shutdown before those hooks run.

All of these are inside `server.close()`, so shutdown would never reach the queue or database steps. My check wouldn't help, because it watches only PostgreSQL, which is answering. This hang was there before my change, and I didn't fix it.

**What would change the answer**
- **A Redis command timeout.** I didn't read `buildRedisFromConfig`, so I don't know if one is set. As far as I know, ioredis has none by default. If there is one, the stuck commands would fail and shutdown would probably finish, but I can't say how long that would take.
- **Redis recovers.** The waiting commands should complete, and shutdown should then finish normally.
- **Redis is down rather than frozen.** If connections close or are refused, the outcome depends on the retry settings, which I also didn't check. If a step fails with an error, the new handler logs it, moves on and exits with code 1.
- **The network drops packets.** The operating system may eventually close the connection, but that can take many minutes.

The issue covers only PostgreSQL, but the same symptom remains for Redis. The overall time limit I suggested would fix it, and I recommend adding that rather than a second check just for Redis.