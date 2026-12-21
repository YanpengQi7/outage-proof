# crash: 127.0.0.1:55432 is down

When `127.0.0.1:55432` refuses connections and drops existing ones, this happens: The process exited (code 1, signal null).

Requests sent during the outage:
- `/ping`
- `/api/config`
- `/api/categories`
- `/api/recent`

## What ended the process
An `error` event was emitted on an object with no `error` listener.
Error: `read ECONNRESET`
Object type: `BoundPool`

That object was created here (innermost call first):
- `new Pool (node_modules/pg-pool/index.js:68:5)`
- `new BoundPool (node_modules/pg/lib/index.js:16:7)`
- `postgresModule.init (src/database/postgres.js:52:15)`
- `Object.wrapperCallback [as init] (src/promisify.js:46:11)`
- `start.start (src/start.js:15:12)`
- `Object.<anonymous> (app.js:81:25)`

## Goal
The process must survive this outage and work normally once the dependency is back. Requests that need the dependency may fail with an error while it is away. Make the smallest change that fixes the cause, check for the same mistake nearby, and do not hide unrelated errors with a process-wide handler.
