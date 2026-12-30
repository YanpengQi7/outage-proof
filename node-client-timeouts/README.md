<!-- Written by page.mjs from results.json. Do not edit it by hand. -->
# Node.js database client timeouts: what happens when the server hangs

Your query never returns, or your app does not shut down. Then the database may not be down but silent: the connection is open, and no answer comes. This page shows what `pg`, `postgres`, `mysql2`, `ioredis`, `redis` and `mongodb` do then with their default settings, and which setting changes it.

Everything here was measured against real servers on 2026-12-30, with Node.js 24.24.0. Each case ran 3 times, and waited up to 120 s.

|  | `pg` 8.23.1 | `postgres` 4.4.0 | `mysql2` 3.27.0 | `ioredis` 6.2.0 | `redis` 6.4.0 | `mongodb` 8.0.0 |
| --- | --- | --- | --- | --- | --- | --- |
| Nothing listens on the port | error at once | error at once | error at once | error after 72 s | **still waiting after 120 s** | error after 30 s |
| The server accepts the connection and says nothing | **still waiting after 120 s** | error after 30 s | error after 10 s | **still waiting after 120 s** | **still waiting after 120 s** | error after 30 s |
| The server goes silent, then a query | **still waiting after 120 s** | **still waiting after 120 s** | **still waiting after 120 s** | **still waiting after 120 s** | **still waiting after 120 s** | error after 70 s |
| Closing an idle client, server silent | closes at once, but **the process is still running 10 s later** | **still waiting after 120 s** | closes at once, but **the process is still running 10 s later** | **still waiting after 120 s** | closes at once | closes at once |
| Closing while a query waits, server silent | **still waiting after 120 s** | **still waiting after 120 s** | **still waiting after 120 s** | **still waiting after 120 s** | **still waiting after 120 s** | closes after 90 s, but **the process is still running 10 s later** |
| The server restarts while the client is idle, and nobody listens for `error` | the process crashes: `   ssl: false,
    sslNegotiation: 'postgres',
    _connectionTimeoutMillis: 0,
    _connectionCallback: null,
    release: [Function (anonymous)],
    readyForQuery: true,
    hasExecuted: true,
    _poolUseCount: 1,
    Symbol(shapeMode): false,
    Symbol(kCapture): false
  }
}

Node.js v24.24.0
`, or the process crashes: `Error: Connection terminated unexpectedly` | works again | works again | works again | the process crashes: `SocketClosedUnexpectedlyError: Socket closed unexpectedly` | works again |

"Still waiting after 120 s" is what was measured. It does not say that the client waits forever.

The changes below use 2 seconds, to keep the test short. Choose a limit that is longer than your slowest normal query. A client that gives up does not stop the server: a write may still have happened.

## pg (node-postgres): query hangs, pool.connect() waits, "Connection terminated unexpectedly"

Version 8.23.1, with postgres 18.7.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| The server accepts the connection and says nothing | **still waiting after 120 s** | `new Pool({ connectionTimeoutMillis: 2000 })` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 120 s** | `new Pool({ query_timeout: 2000 })` | error after 2.0 s |
| Closing an idle client, server silent | closes at once, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes at once |
| Closing while a query waits, server silent | **still waiting after 120 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| The server restarts while the client is idle | the process crashes: `   ssl: false,
    sslNegotiation: 'postgres',
    _connectionTimeoutMillis: 0,
    _connectionCallback: null,
    release: [Function (anonymous)],
    readyForQuery: true,
    hasExecuted: true,
    _poolUseCount: 1,
    Symbol(shapeMode): false,
    Symbol(kCapture): false
  }
}

Node.js v24.24.0
`, or the process crashes: `Error: Connection terminated unexpectedly` | [a listener for `error`](#listen-for-errors) | works again |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent, then a query | `new Pool({ statement_timeout: 2000 })` | **still waiting after 120 s** |
| The server goes silent, then a query | `new Pool({ connectionTimeoutMillis: 2000 })` | **still waiting after 120 s** |
| Closing an idle client, server silent | `new Pool({ allowExitOnIdle: true })` | closes at once |

## postgres (Postgres.js): query hangs, sql.end() never returns

Version 4.4.0, with postgres 18.7.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| The server accepts the connection and says nothing | error after 30 s | `postgres({ connect_timeout: 2 })` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 120 s** | `postgres({ query_timeout: 2 })` | error after 7.0 s |
| Closing an idle client, server silent | **still waiting after 120 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| Closing while a query waits, server silent | **still waiting after 120 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

The error comes later than `query_timeout`, because the client first asks the server to cancel the query and waits `cancel_timeout` for that, 5 seconds by default.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent, then a query | `postgres({ connection: { statement_timeout: 2000 } })` | **still waiting after 120 s** |

## mysql2: query hangs, pool.end() waits

Version 3.27.0, with mysql 9.7.4.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| The server accepts the connection and says nothing | error after 10 s | `mysql.createPool({ connectTimeout: 2000 })` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 120 s** | `{ timeout: 2000 }` as a query option | error after 2.0 s |
| Closing an idle client, server silent | closes at once, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes at once |
| Closing while a query waits, server silent | **still waiting after 120 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent, then a query | `mysql.createPool({ connectTimeout: 2000 })` | **still waiting after 120 s** |

## ioredis: command hangs, quit() waits, "max retries per request"

Version 6.2.0, with redis 8.12.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | error after 72 s | `new Redis({ maxRetriesPerRequest: 1 })` | error after 0.2 to 5.2 s |
| The server accepts the connection and says nothing | **still waiting after 120 s** | `new Redis({ commandTimeout: 2000 })` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 120 s** | `new Redis({ commandTimeout: 2000 })` | error after 2.0 s |
| Closing an idle client, server silent | **still waiting after 120 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| Closing while a query waits, server silent | **still waiting after 120 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `new Redis({ connectTimeout: 2000 })` | **still waiting after 120 s** |
| The server goes silent, then a query | `new Redis({ connectTimeout: 2000 })` | **still waiting after 120 s** |
| The server goes silent, then a query | `new Redis({ maxRetriesPerRequest: 1 })` | **still waiting after 120 s** |
| Closing an idle client, server silent | `new Redis({ commandTimeout: 2000 })` | gives up after 2.0 s, but **the process is still running 10 s later** |

## redis (node-redis): connect() hangs, command never returns, "Socket closed unexpectedly"

Version 6.4.0, with redis 8.12.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | **still waiting after 120 s** | `connect()` without `await`, with a `catch` | error after 5.0 s |
| The server accepts the connection and says nothing | **still waiting after 120 s** | `createClient({ commandOptions: { timeout: 2000, rejectInFlight: true } })` and `connect()` without `await`, with a `catch` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 120 s** | `createClient({ commandOptions: { timeout: 2000, rejectInFlight: true } })` | error after 2.0 s |
| Closing while a query waits, server silent | **still waiting after 120 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| The server restarts while the client is idle | the process crashes: `SocketClosedUnexpectedlyError: Socket closed unexpectedly` | [a listener for `error`](#listen-for-errors) | works again |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `createClient({ socket: { connectTimeout: 2000 } })` | **still waiting after 120 s** |
| The server goes silent, then a query | `createClient({ commandOptions: { timeout: 2000 } })` | **still waiting after 120 s** |

## mongodb: slow to fail, "Topology is closed"

Version 8.0.0, with mongo 8.3.18.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | error after 30 s | `new MongoClient({ serverSelectionTimeoutMS: 2000 })` | error after 2.0 s |
| The server accepts the connection and says nothing | error after 30 s | `new MongoClient({ serverSelectionTimeoutMS: 2000 })` and `await client.connect()` before each query | error after 2.0 s |
| The server goes silent, then a query | error after 70 s | `{ signal: AbortSignal.timeout(2000) }` as a query option | error after 2.0 s |
| Closing while a query waits, server silent | closes after 90 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

After the first query failed, the server answered again, but the next query on the same client failed at once with `Topology is closed`. An explicit `connect()` made the client work again.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `new MongoClient({ serverSelectionTimeoutMS: 2000 })` | error after 2.0 s |
| The server goes silent, then a query | `new MongoClient({ socketTimeoutMS: 2000 })` | error after 62 s |
| The server goes silent, then a query | `new MongoClient({ socketTimeoutMS: 2000, connectTimeoutMS: 2000 })` | error after 6.1 to 6.2 s |
| The server goes silent, then a query | `new MongoClient({ timeoutMS: 2000 })` | error after 70 s |
| The server goes silent, then a query | `{ maxTimeMS: 2000 }` as a query option | error after 70 s |

## Close with a time limit

The same few lines work for every client here:

```js
process.on("SIGTERM", async () => {
  const limit = new Promise(resolve => setTimeout(resolve, 2000));
  await Promise.race([pool.end(), limit]); // or quit(), close(), sql.end()
  process.exit(0);
});
```

`process.exit` matters too. A client can report that it is closed while its connection still keeps the process alive. With more than one thing to close, [bowout](https://github.com/YanpengQi7/bowout) shares one time limit between them.

## Listen for errors

`pg` and `redis` report a lost idle connection as an `error` event. In Node.js, an `error` event that nobody listens for ends the process.

```js
pool.on("error", error => console.error("postgres:", error.message));
```

## How it was measured

- The servers run in Docker: postgres 18.7, mysql 9.7.4, redis 8.12.2, mongo 8.3.18. `docker pause` freezes them. The system still accepts connections and data for a frozen server, but nothing answers.
- Each case runs in its own process with the client's default settings, plus an `error` listener where the client has one. The query is as small as possible, such as `SELECT 1`. The client answers one query before the server is frozen, except in the first two rows.
- As a control, each client is also closed while the server answers. Then the process ends by itself.
- After the freeze, each client gets another query, to see if it works again.
- Not measured: TLS, clusters, and networks that lose packets. When packets are lost, the operating system can end the connection after a while, which it does not do for a frozen server.

The numbers are in [results.json](results.json), and the code is in [measure.mjs](measure.mjs) and [clients.mjs](clients.mjs). To run it again on Linux with Docker:

```sh
npm install && npm run measure && npm run page
```

A [weekly job](../.github/workflows/node-client-timeouts.yml) does this with the newest versions of the clients.

## Related

- [outage-proof](../README.md) does the same to your own app: it freezes each service the app uses and shows what else stops working.
- [node-timeouts](https://github.com/ankane/node-timeouts) lists the timeout settings of more Node.js packages.
