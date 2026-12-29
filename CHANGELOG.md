# Changelog

## Unreleased

- Work with Next.js apps that keep their home page in `app/page`. 0.2.2 stopped with `Cannot read properties of undefined (reading 'replace')`.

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
