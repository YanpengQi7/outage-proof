# outage-proof

**Your database restarts for three seconds. Does your app come back?**

`outage-proof` starts a copy of your Node.js app, breaks each service it connects to, and shows what goes down with it. It has found real crashes in NodeBB and Directus. After you or your coding agent fix the problem, it repeats the same outage to prove the fix.

No code changes, no config, no dependencies.

![Terminal recording: outage-proof finds that a shop crashes when its warehouse service goes down, the shop is repaired, and a second run confirms the fix](docs/demo.svg)

<sub>A real run of <code>npx outage-proof --demo</code>, with long waits shortened. The full run takes about a minute.</sub>

## An ordinary app, six outages, six problems

[This small Fastify app](examples/postgres-redis/server.mjs) uses `pg` and `ioredis` with their default settings. `outage-proof` broke Postgres and Redis in three ways each, and the app failed every time:

```
BROKEN When 127.0.0.1:5432 goes down, the whole app crashes
       read ECONNRESET
       at server.mjs:6:12
slow   When 127.0.0.1:5432 stops answering, requests wait over 15s
       /orders, connects at server.mjs:11:42
slow   When 127.0.0.1:6379 goes down, requests wait over 15s
       /visits
stuck  When 127.0.0.1:5432 stops answering during shutdown, the app doesn't stop
       /orders, connects at server.mjs:11:42
slow   When 127.0.0.1:6379 stops answering, requests wait over 15s
       /visits
stuck  When 127.0.0.1:6379 stops answering during shutdown, the app doesn't stop
       /visits
```

[The fixed app](examples/postgres-redis/fixed.mjs) adds two error listeners and a few time limits, and passes all six. This is output from the [CI job](.github/workflows/ci.yml) that tests both versions against a real Postgres and Redis on every push. The first run took two minutes.

## What it found in real projects

| Project | Outage | Result | Report |
| --- | --- | --- | --- |
| NodeBB 4.17.1 | PostgreSQL goes away | The process exits. Checking why it stayed down led to a second bug: the loader no longer restarts it. | [NodeBB#15277](https://github.com/NodeBB/NodeBB/issues/15277), fixed in [#15278](https://github.com/NodeBB/NodeBB/pull/15278) (released in 4.17.2) |
| Directus 12.7.0 | Redis goes away | The process exits about 11 seconds later | [directus#28634](https://github.com/directus/directus/issues/28634) |

Both crashes were reproduced without this tool before being reported. They came from testing five database-backed apps ([how it went](https://dev.to/yanpengqi7/i-took-the-database-away-from-five-open-source-apps-5143)). Version 0.2.2 was run on all five again and finds the same two crashes. The other three, Kutt 3.2.7, Unleash 8.4.0 and PostGraphile 5.3.0, kept running, but left requests waiting for more than 15 seconds when a service stopped answering.

## What the clients do by default

A silent database is worse than a dead one. [This page](node-client-timeouts/README.md) shows what `pg`, `postgres`, `mysql2`, `ioredis`, `redis` and `mongodb` do when their server hangs, measured against real servers: with default settings, a query on five of the six was still waiting after four minutes. It does the same for the message queue clients `amqplib`, `amqp-connection-manager`, `kafkajs` and `@confluentinc/kafka-javascript`, where a message took from about 14 seconds to more than four minutes to fail. A consumer that lost its server can look like one with an empty queue, and the page shows which clients say so, and which ones receive messages again. It also shows the setting that ends each wait, and settings that sound right but do not.

## Try it

> [!WARNING]
> **Never run this against production.** The copies use the real services in your app's settings. They run your normal startup code and scheduled jobs, so they can migrate the database or send mail, and they receive up to 30 requests at once per endpoint. Up to four copies run at the same time. They also share the app's folder, so a database in a file, such as SQLite, is used by all of them. Use a test database.

Start the services that your app uses, such as a local Postgres. Then run it in your app's folder:

```sh
npx outage-proof
```

If your app needs a specific start command or a login:

```sh
npx outage-proof --header "authorization: Bearer $TOKEN" --path /api/orders -- node server.js
```

A path can also hold a method and a JSON body. Such a request is sent many times and really changes data:

```sh
npx outage-proof --path 'POST /api/orders {"item":1}'
```

If your app opens several web servers, such as one for metrics, the one that listens on `$PORT` is tested, or else the first one. Use `--port 3000` to choose another.

You need Node.js 22 or newer on macOS or Linux.

To see it work first, run the built-in demo. It breaks and repairs a copy of a small shop, and stays on your machine:

```sh
npx outage-proof --demo
```

## Let your coding agent fix it

Each run writes `.outage-proof/fix.md`. It names the outage, the endpoints, and for a crash usually the line that caused it:

```
An `error` event was emitted on an object with no `error` listener.
Error: `read ECONNRESET`
Object type: `BoundPool`

That object was created here (innermost call first):
- `new Pool (node_modules/pg-pool/index.js:68:5)`
- `new BoundPool (node_modules/pg/lib/index.js:16:7)`
- `postgresModule.init (src/database/postgres.js:52:15)`
```

Tell your agent to fix the problems in that file, then run `outage-proof` again. It tests the same endpoints, looks for new ones, and marks each problem as fixed, still broken or not tested. An endpoint that stopped working is reported too, so breaking it does not count as a fix.

## In GitHub Actions

The action in this repository runs `outage-proof` on every pull request. It shows each problem next to the code, puts `fix.md` in the job summary, and keeps one comment with the result:

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write # for the comment
jobs:
  outage-proof:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:18
        env: { POSTGRES_PASSWORD: test }
        ports: ["5432:5432"]
        options: --health-cmd pg_isready --health-interval 5s --health-retries 10
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24 }
      - run: npm ci
      # Also create your tables here.
      - uses: YanpengQi7/outage-proof@v0.5.0
        with:
          start: node server.js
        env:
          DATABASE_URL: postgres://postgres:test@127.0.0.1:5432/postgres
```

Use only test services and test passwords here, since the app runs the code of the pull request. All inputs are in [action.yml](action.yml). With `fail: false`, problems are shown but do not fail the job. Pull requests from forks get no comment, because GitHub gives them no permission to write.

## What it checks

It breaks one service at a time, in three ways:

- **down**: connections are refused and open ones dropped.
- **hang**: connections open, but nothing answers. At the end, the open ones are dropped.
- **stop**: the service goes silent, then the app is told to shut down with `SIGTERM`.

Each outage except `stop` runs in two fresh copies of the app. In the first, the app has just used the service and holds open connections to it. In the second, no request has used it yet. If the first copy crashes, the second waits for your next run.

A service that no endpoint uses, such as a queue the app listens to, is tested too if the app connects to it when it starts.

Add `--faults down,hang,stop,slow` to also test slow answers.

Add `--outage 30` for outages of 30 seconds. Some clients stop trying to connect after a while, and then the app stays broken. An outage of three seconds does not show that.

| Finding | Meaning |
| --- | --- |
| Crash | A server process exits, even if something starts a new one |
| Collateral damage | Endpoints that don't use the service fail or slow down too |
| No recovery | 30 seconds after the service is back, an endpoint still fails, or answers with an error or a redirect it did not give before |
| Long wait | Requests are still waiting after 15 seconds |
| Stuck shutdown | The app is still running 30 seconds after `SIGTERM`. Kubernetes kills it at that point by default |

Everything except a long wait must happen again in a second fresh copy before it is reported.

Every run also writes `.outage-proof/report.json` with all requests, times and findings, for your own scripts. Exit code `1` means a serious problem or a lost endpoint, `0` means none, and `2` means nothing could be tested, for example because no endpoint answered, or that the run stopped early. After an early stop, `fix.md` has what was found until then. If that is nothing, it stays as it was, like `report.json` always does. Long waits and stuck shutdowns alone do not fail the run.

The shutdown check comes from a bug I first found by hand in n8n ([n8n#48549](https://github.com/n8n-io/n8n/issues/48549)): when PostgreSQL goes silent, n8n doesn't stop in time. The check reports n8n 2.50.18, and passes a build with [my proposed fix](https://github.com/n8n-io/n8n/pull/48550), which stops in about 15 seconds.

One way to fix a stuck shutdown is [bowout](https://github.com/YanpengQi7/bowout), a small package I made for it. It gives every shutdown step a share of a total time limit and says which step got stuck. A test service that this check reported came back as fixed once it used bowout.

## How it works

A script preloaded with `NODE_OPTIONS` sends the app's outgoing TCP connections through a small proxy inside the same process. That shows which endpoint uses which service, and lets each one be broken on its own. TLS keeps working because the traffic is never decrypted. Your services are not touched: only this copy's connections to them are.

Prisma up to version 6 connects from a native library instead. It is given the address of that proxy when it starts. This is done for PostgreSQL and MySQL on this machine or network, but not for a hosted database or an address with TLS settings, because those can depend on the server's name. Newer versions connect through a normal client.

## When to use something else

`outage-proof` tests a whole app that you already have. It finds the connections itself and has a fixed set of outages and checks, so there are no tests to write. Other tools fit other questions:

| You want to | Use |
| --- | --- |
| See what else fails when a service goes away or goes silent | `outage-proof` |
| Test how one function handles an HTTP error or a slow answer | [nock](https://github.com/nock/nock). It answers HTTP requests inside your test, so no service is needed. It does not cover Postgres or Redis |
| Start a real Postgres or Redis for your tests | [Testcontainers](https://github.com/testcontainers/testcontainers-node). You can point `outage-proof` at such a container too |
| Control the network yourself: limited bandwidth, jitter, a connection that closes after a number of bytes | [Toxiproxy](https://github.com/Shopify/toxiproxy). You send the app's connections through it and write a test for each failure |
| Test an app that is not Node.js, or does not serve HTTP | Toxiproxy |

## Limits

- Node.js apps that serve HTTP only. The start command must stay in the foreground.
- Endpoints are found from routes, links and source code. A path that is put together from variables is found only in Express, NestJS, Fastify and Koa apps. Without a route, a path is found if the code compares it with the one of the request: as text, a regular expression, a list or a constant from the same file. One that looks like an action, such as `/orders/1/cancel`, is then left out, unless a server without routes compares it as text or the code asks for `GET`. At most eight endpoints are chosen, so check the list it prints. Unless you use `--path`, it sends only `GET` requests, even to an app that accepts nothing but `POST`, and skips paths that look destructive, such as `/logout`. A `GET` that changes data under an ordinary name will still be called. Use `--path` to choose exactly what is tested.
- An app that ignores `SIGTERM` even when all is well is not tested for a stuck shutdown.
- Services reached through a Unix socket are not seen. Neither are those that a native library connects to, except for Prisma (see [How it works](#how-it-works)).
- An outage lasts three seconds, or longer while requests are waiting. A client that gives up only after a longer outage is not caught without `--outage`.
- `down` drops connections that are idle. Connections in the middle of a query are dropped at the end of `hang`.
- An answer that says "all fine" with wrong or missing data is not noticed: only the status code is compared.
- It breaks connections, not data: wrong answers and error responses from a service are not simulated.

## Related

All of these are about one problem: a dependency that hangs without disconnecting.

- [inference-outage-lab](https://github.com/YanpengQi7/inference-outage-lab) measures what users see when an LLM server hangs.
- [bowout](https://github.com/YanpengQi7/bowout) lets a Node.js service shut down on time when a dependency is stuck.
- [flake8-tmo](https://github.com/YanpengQi7/flake8-tmo) finds Python clients that would wait forever.

## Development

```sh
npm test         # no install needed
npm run record   # re-record the demo above
```

[MIT](LICENSE)
