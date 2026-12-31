# Changelog

## 0.6.0 (2026-12-31)

Found by running it on Directus, Strapi, Ghost, Uptime Kuma, Wiki.js, Etherpad, NodeBB and Payload.

- Test an app whose start script sets `NODE_OPTIONS`, such as `cross-env NODE_OPTIONS=--no-deprecation next start`. That removed the option which `outage-proof` needs, and the run ended with "Nothing was tested". When the app still starts without it, the run says so.
- Find the endpoints of Koa apps that build their paths from variables, such as those of Strapi. A run tested only `/` and `/admin`, which do not use the database, and ended with "No problems found".
- Find endpoints that use a service which the app also uses on its own, for example for scheduled jobs. The first three endpoints were tested, even if none of them used it. An endpoint that keeps its first answer is now also linked to the service.
- Do not link an endpoint to a service because the app did a job at that moment that it does only once, such as a check for updates.
- Break a service before its first use also in an app that connects at its very first request, whichever it is. A request to another endpoint made that connection too early, and the app seemed to cope.
- When no problem was found, but no tested endpoint uses a service that the app connects to, say so.
- When the start command goes to the background, such as the one of NodeBB, say so, and end the app. It kept running, connected to the database. A start command that first waits for the app was reported as a crash.
- Do not stop with `Expected ',' or '}' after property value in JSON` when the app writes an event at the moment when it is read.

## 0.5.0 (2026-12-31)

- Find more paths that the app only compares with the one of the request: in regular expressions such as `/^\/users\/(\d+)$/`, in lists, `Set`s and `Map`s, in constants, and in a list of routes such as `{ method: "GET", path: "/orders" }`. The name must be defined in the same file.
- Look at compared paths also in an app that has routes, for example an endpoint that a middleware answers. There, only those that use a service are added.
- Leave out the paths found in these two ways if they look like an action, such as `/orders/1/cancel` or `/send-mails`, and the code does not ask for `GET`. Use `--path` to test them.
- When nothing could be tested and the app seems to accept only `POST`, `PUT` or `PATCH`, end with a command that has its real path. Such a request is still never sent without `--path`.
- Do not compare with a run that tested nothing. After the suggested `--path`, the endpoints of such a run were listed as "no longer works", with exit code 1.
- Test the database of apps that use Prisma 4, 5 or 6. These versions connect from a native library, which was not seen, so a run ended with "Nothing was tested", or tested everything but the database. A connection to a hosted database, or one with TLS settings in its address, still cannot be broken, and the run now says so.
- Do not link an endpoint to a service that the app itself uses at that moment, such as a BullMQ worker that asks for jobs or the heartbeat of the MongoDB client. The wrong endpoint was tested, and the run could end with "No problems found".
- Notice a service that only the very first request uses, such as a client that connects then. Its outage was not tested.
- Do not call a problem fixed when its endpoint now answers with 401 or another error, for example because `--header` was left out, or when `--path` chose other endpoints. In the second case the run also said that the old endpoints no longer work, and exited with 1.
- Find the endpoints of an Express app that is mounted in another one, such as Bull Board, routes that are given as a list, and the page that `/` redirects to. Leave out images and styles.
- Name the endpoints that need a login or that hit the app's rate limit. They were left out without a word.
- Give each copy of the app its own pm2. With `pm2 start` as the start script, a run ended with "The app did not serve HTTP within 60 seconds".
- Break a connection that the app opens at the moment when an outage begins, and those that were open then. If one opened within these 50 milliseconds, the others stayed intact, and the app seemed to cope.
- When there is no `start` script, name the `dev` script to use. When the app opens its port and then exits, show what it printed.
- In `fix.md`, link to the measured time limits of the usual database clients. Do not show a library's own source file as the app's.

## 0.4.2 (2026-12-31)

- Test an app that finds its port with `detect-port`, or takes a random one. Since 0.4.0 the run ended with "The app did not serve HTTP within 60 seconds".
- Find the endpoints of a server without a framework, which are only comparisons such as `req.url === "/orders"`. A first run on such an app ended with "0 endpoints". Paths that are compared together with another method than `GET` are left out, and nothing changes for apps whose routes were found before.
- When nothing could be tested, say "Nothing was tested" and why, and end with a command to paste. It said "there is nothing to break" about an app when the endpoints that it had found did not use a service. The exit code is still 2, and the action still fails.
- Do not list the app's own second server as a service when the app asks that server for its port.

## 0.4.1 (2026-12-31)

- Keep what was found when a run stops halfway, for example because the app no longer starts. The outages that were done stay in the terminal and in `fix.md`. Until now only the error was left, and `fix.md` was not written.

## 0.4.0 (2026-12-31)

- Work with apps that open more than one port, such as a second server for metrics or an API and a website in two processes. The copies took the ports from each other, so a run ended with `EADDRINUSE`, or reported problems that the app does not have.
- Test the server that listens on `$PORT`, even if the app opens another one first. Add `--port <n>` to choose one in an app that does not read `PORT`.
- Refuse a `--path` without a leading `/` and a `--header` without a name. `--path orders` got status 400 from Node.js, and the run then said that the app does not connect to any service.
- Say that a `prestart` script is not run. It is often the build, and then the app was not found or was an old one.
- In the root of a monorepo, say to run it in the folder of one app.
- Show in `--help` that `--path` accepts a method and a JSON body, such as `'POST /orders {"item":1}'`.

## 0.3.1 (2026-12-30)

- Test an app that listens only on IPv6, which is what `localhost` can mean on macOS. 0.3.0 waited a minute and then said that the app did not listen.
- Name a service that the app cannot reach before anything is broken, such as a database that was not started, and the endpoints that fail because of it. 0.3.0 blamed the choice of endpoints.
- In `fix.md`, ask for the fix that fits the problem. Long waits, damage to other endpoints and no recovery had the text for a crash.
- Show which endpoints a problem touches, and where the app connects to the service, in the terminal too.
- Show in a terminal how many outages are done. A run could be silent for a minute.
- Accept `--path=/orders` as well as `--path /orders`, and add `--version`.
- Say that Node.js is too old instead of failing halfway.
- Start the app with the Node.js that runs `outage-proof` when the shell finds no other `node`.

## 0.3.0 (2026-12-29)

- Work with Next.js apps that keep their home page in `app/page`. 0.2.2 stopped with `Cannot read properties of undefined (reading 'replace')`.
- Report a server process that crashes while the start command goes on, such as a worker that `cluster` replaces.
- Keep the connections of `cluster` workers apart. One worker could get another's, so requests timed out at random.
- Report requests that still wait after 15 seconds when a service refuses connections, not only when it is silent.
- Report an endpoint that turns into an error or a redirect, such as a page that asks for a login, and stays that way after the service is back. Until now any answer below 500 counted as working.
- When the app calls `process.exit` itself, name the line in `fix.md`.
- Add a GitHub Action that shows the result in the pull request.
- Add `--outage <seconds>`. Some clients give up after a while and never connect again, which an outage of three seconds does not show.
- Run more copies at once, so a run takes less time, and add `--parallel <n>` to change it. A computer with four cores now runs three instead of one.
- Stop the copies of the app on Ctrl+C. They used to keep running.
- Refuse an unknown name in `--faults`. It used to break nothing and report that the app copes.
- Find endpoints behind a prefix in Fastify, Koa and Hono apps. Until now, none or only a few of these were found.
- Look for new endpoints on every run. Until now, a second run tested only the endpoints of the first, unless you used `--fresh`.
- Skip guessed paths that get the same page as any unknown path.

## 0.2.2 (2026-12-24)

0.2.1 missed the problems below. If it found none in your app, run it again.

- Break connections that the app already holds. Until now, the service was broken before any request had used it, so a `pg.Pool` without an `error` listener passed. The old order is still tested too, in a second copy of the app.
- Test services that no endpoint uses, such as a subscriber opened at startup. Say which services were not tested.
- Wait until a copy of the app works before breaking a service to see which endpoints use it. If an app connected shortly after it began to listen, every endpoint was linked to every such service, and damage to other endpoints was not reported.
- Wait for the app to be ready when looking for endpoints. Say so when none answered, and do not reuse an empty list on the next run.
- Say when the app crashed only after its hung connections were dropped, instead of "stops answering".
- Every outage lasts at least three seconds.
- Add `--demo`.

## 0.2.1 (2026-12-22)

- Use ports that Linux does not give to outgoing connections. The app under test sometimes failed to start with `EADDRINUSE`.

## 0.2.0 (2026-12-22)

First version on npm.

- Check that the app can shut down while a service is silent.
- Wait for apps that listen before they are ready.
