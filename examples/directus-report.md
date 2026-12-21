# crash: 127.0.0.1:56379 is down

When `127.0.0.1:56379` refuses connections and drops existing ones, this happens: The process exited (code 1, signal null).

Requests sent during the outage:
- `/server/ping`
- `/server/info`
- `/users/me`
- `/collections`

## What ended the process
A promise was rejected and nothing handled it.
Error: `Reached the max retries per request limit (which is 20). Refer to "maxRetriesPerRequest" option for details.`

The unhandled promise was created here (innermost call first):
- `BusRedis.publish (node_modules/@directus/memory/dist/index.js:152:15)`
- `LogsStream._write (node_modules/@directus/api/dist/logger/logs-stream.js:33:18)`
- `Object.write (node_modules/pino/lib/multistream.js:73:16)`
- `Pino.write (node_modules/pino/lib/proto.js:219:10)`
- `Pino.LOG [as warn] (node_modules/pino/lib/tools.js:62:21)`
- `node_modules/@directus/api/dist/cache.js:46:37`
- `Keyv.emit (node_modules/keyv/dist/index.js:61:9)`
- `Keyv.emit (node_modules/keyv/dist/index.js:908:11)`
- `KeyvRedis.<anonymous> (node_modules/keyv/dist/index.js:276:49)`
- `EventEmitter.<anonymous> (node_modules/@keyv/redis/dist/index.cjs:57:44)`
- `EventEmitter.silentEmit (node_modules/ioredis/built/Redis.js:484:30)`
- `Socket.<anonymous> (node_modules/ioredis/built/redis/event_handler.js:221:14)`

Stack of the error itself:
- `Socket.<anonymous> (node_modules/ioredis/built/redis/event_handler.js:207:37)`

## Goal
The process must survive this outage and work normally once the dependency is back. Requests that need the dependency may fail with an error while it is away. Make the smallest change that fixes the cause, check for the same mistake nearby, and do not hide unrelated errors with a process-wide handler.
