# outage-proof

**Your database restarts for three seconds. Does your app come back?**

`outage-proof` starts a copy of your Node.js app, breaks each service it connects to, and shows what goes down with it. It has found real crashes in NodeBB and Directus. After you or your coding agent fix the problem, it repeats the same outage to prove the fix.

No code changes, no config, no dependencies.

![Terminal recording: outage-proof finds that a shop crashes when its warehouse service goes down, the shop is repaired, and a second run confirms the fix](docs/demo.svg)

<sub>A real run of <code>npm run demo</code>, with long waits shortened. The full run takes about a minute.</sub>

## What it found in real projects

| Project | Outage | Result | Report |
| --- | --- | --- | --- |
| NodeBB 4.17.1 | PostgreSQL goes away | The process exits. Checking why it stayed down led to a second bug: the loader no longer restarts it. | [NodeBB#15277](https://github.com/NodeBB/NodeBB/issues/15277), fixed in [#15278](https://github.com/NodeBB/NodeBB/pull/15278) (merged, planned for 4.17.2) |
| Directus 12.7.0 | Redis goes away | The process exits about 11 seconds later | [directus#28634](https://github.com/directus/directus/issues/28634) |

Both crashes were reproduced without this tool before being reported. They came from testing five database-backed apps. The other three kept running, but left requests waiting for more than 15 seconds when a service stopped answering.

## Try it

> [!WARNING]
> **Never run this against production.** The copies use the real services in your app's settings. They run your normal startup code and receive up to 30 requests at once per endpoint. Use a test database.

Run it in your app's folder:

```sh
npx outage-proof
```

If your app needs a specific start command or a login:

```sh
npx outage-proof --header "authorization: Bearer $TOKEN" --path /api/orders -- node server.js
```

You need Node.js 22 or newer on macOS or Linux.

To see it work first, run the built-in demo, which stays on your machine:

```sh
git clone https://github.com/YanpengQi7/outage-proof
cd outage-proof
npm run demo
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

Tell your agent to fix the problems in that file, then run `outage-proof` again. It tests the same endpoints and marks each problem as fixed, still broken or not tested. An endpoint that stopped working is reported too, so breaking it does not count as a fix.

## What it checks

It breaks one service at a time, in three ways:

- **down**: connections are refused and open ones dropped.
- **hang**: connections open, but nothing answers.
- **stop**: the service goes silent, then the app is told to shut down with `SIGTERM`.

Add `--faults down,hang,stop,slow` to also test slow answers.

| Finding | Meaning |
| --- | --- |
| Crash | The whole process exits |
| Collateral damage | Endpoints that don't use the service fail or slow down too |
| No recovery | The app is still failing 30 seconds after the service is back |
| Long wait | Requests are still waiting after 15 seconds |
| Stuck shutdown | The app is still running 30 seconds after `SIGTERM`. Kubernetes kills it at that point by default |

Everything except a long wait must happen again in a second fresh copy before it is reported.

In CI, exit code `1` means a serious problem or a lost endpoint, `0` means none, and `2` means nothing could be tested. Long waits and stuck shutdowns alone do not fail the run.

The shutdown check comes from a bug I first found by hand in n8n ([n8n#48549](https://github.com/n8n-io/n8n/issues/48549)): when PostgreSQL goes silent, n8n doesn't stop in time. The check reports n8n 2.50.18, and passes a build with [my proposed fix](https://github.com/n8n-io/n8n/pull/48550), which stops in about 15 seconds.

## How it works

A script preloaded with `NODE_OPTIONS` sends the app's outgoing TCP connections through a small proxy inside the same process. That shows which endpoint uses which service, and lets each one be broken on its own. TLS keeps working because the traffic is never decrypted. Your services are not touched: only this copy's connections to them are.

## Limits

- Node.js apps that serve HTTP only.
- Endpoints are found from routes, links and source code. It sends only `GET` requests and skips paths that look destructive, such as `/logout`. A `GET` that changes data under an ordinary name will still be called. Use `--path` to choose exactly what is tested.
- An app that ignores `SIGTERM` even when all is well is not tested for a stuck shutdown.
- Services reached through a Unix socket are not seen.
- It breaks connections, not data: wrong answers and error responses from a service are not simulated.

## Development

```sh
npm test         # no install needed
npm run record   # re-record the demo above
```

[MIT](LICENSE)
