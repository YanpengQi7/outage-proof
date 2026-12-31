<!-- Written by page.mjs from results.json. Do not edit it by hand. -->
# Node.js database and message queue client timeouts: what happens when the server hangs

Your query never returns, your message is never confirmed, your consumer gets no more messages, or your app does not shut down. Then the server may not be down but silent: the connection is open, and no answer comes. This page shows what the database clients `pg`, `postgres`, `mysql2`, `ioredis`, `redis` and `mongodb` and the queue clients `amqplib`, `amqp-connection-manager`, `kafkajs` and `@confluentinc/kafka-javascript` do then with their default settings, and which setting changes it.

Everything here was measured against real servers on 2026-12-31, with Node.js 24.24.0. Each case ran 3 times, and waited up to 240 s.

## Databases

|  | `pg` 8.23.1 | `postgres` 4.4.0 | `mysql2` 3.27.0 | `ioredis` 6.2.0 | `redis` 6.4.0 | `mongodb` 8.0.0 |
| --- | --- | --- | --- | --- | --- | --- |
| Nothing listens on the port | error at once | error at once | error at once | error after 73 to 74 s | **still waiting after 240 s** | error after 30 s |
| The server accepts the connection and says nothing | **still waiting after 240 s** | error after 30 s | error after 10 s | **still waiting after 240 s** | **still waiting after 240 s** | error after 30 s |
| The server goes silent, then a query | **still waiting after 240 s** | **still waiting after 240 s** | **still waiting after 240 s** | **still waiting after 240 s** | **still waiting after 240 s** | error after 69 to 70 s |
| Closing an idle client, server silent | closes at once, but **the process is still running 10 s later** | **still waiting after 240 s** | closes at once, but **the process is still running 10 s later** | **still waiting after 240 s** | closes at once | closes at once |
| Closing while a query waits, server silent | **still waiting after 240 s** | **still waiting after 240 s** | **still waiting after 240 s** | **still waiting after 240 s** | **still waiting after 240 s** | closes after 90 to 91 s, but **the process is still running 10 s later** |
| The server restarts while the client is idle, and nobody listens for `error` | the process crashes: `error: terminating connection due to unexpected postmaster exit` | works again | works again | works again | the process crashes: `SocketClosedUnexpectedlyError: Socket closed unexpectedly` | works again |

## Message queues

Here the query is one message, and it ends when the server confirms that it has the message.

|  | `amqplib` 2.4.5 | `amqp-connection-manager` 5.0.1 | `kafkajs` 2.2.4 | `@confluentinc/kafka-javascript` 1.11.1 |
| --- | --- | --- | --- | --- |
| Nothing listens on the port | error at once | **still waiting after 240 s** | error after 9.7 to 11 s | error after 80 to 82 s |
| The server accepts the connection and says nothing | **still waiting after 240 s** | **still waiting after 240 s** | error after 39 to 43 s | error after 81 to 82 s |
| The server goes silent, then a message | error after 178 to 179 s | error after 14 s | error after 187 s | **still waiting after 240 s** |
| Closing an idle client, server silent | closes after 178 to 179 s, but **the process is still running 10 s later** | closes after 14 s, but **the process is still running 10 s later** | closes at once | closes at once |
| Closing while a message waits, server silent | closes after 177 to 178 s, but **the process is still running 10 s later** | closes after 13 s, but **the process is still running 10 s later** | closes after 30 s, but **the process is still running 10 s later** | closes after 5.0 s |
| The server restarts while the client is idle, and nobody listens for `error` | the process crashes: `Error: read ECONNRESET` | works again | works again | works again |

## Message consumers

A consumer only waits for messages, so to it a silent server looks like an empty queue. The question is when the client tells the app that something is wrong, and whether messages arrive again when the server is back.

|  | `amqplib` 2.4.5 | `amqp-connection-manager` 5.0.1 | `kafkajs` 2.2.4 | `@confluentinc/kafka-javascript` 1.11.1 |
| --- | --- | --- | --- | --- |
| Starting, nothing listens on the port | error at once | **still waiting after 240 s** | error after 11 to 17 s | error after 81 to 82 s |
| Starting, the server accepts the connection and says nothing | **still waiting after 240 s** | **still waiting after 240 s** | error after 30 s | error after 81 to 82 s |
| The server goes silent while the consumer waits for messages | reports it after 167 to 168 s | reports it after 7.7 to 12 s | reports it after 215 to 216 s | **reports nothing within 240 s** |
| Then the server answers again | **receives nothing within 90 s** | receives messages again | receives messages again, after up to 25 s | receives messages again, after up to 25 s |
| Closing the consumer, server silent | closes after 167 to 168 s, but **the process is still running 10 s later** | closes after 7.8 to 12 s, but **the process is still running 10 s later** | closes after 56 to 57 s | **still waiting after 240 s** |
| The server restarts while the client is idle, and nobody listens for `error` | the process crashes: `Error: read ECONNRESET` | receives messages again | receives messages again, after up to 21 s | receives messages again |

"Still waiting after 240 s" is what was measured. It does not say that the client waits forever.

The changes below use 2 seconds, to keep the test short. Choose a limit that is longer than your slowest normal query. A client that gives up does not stop the server: a write may still have happened, and a message may still arrive. Sending it again can then deliver it twice.

## pg (node-postgres): query hangs, pool.connect() waits, "Connection terminated unexpectedly"

Version 8.23.1, with postgres 18.7.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| The server accepts the connection and says nothing | **still waiting after 240 s** | `new Pool({ connectionTimeoutMillis: 2000 })` | error after 2.1 s |
| The server goes silent, then a query | **still waiting after 240 s** | `new Pool({ query_timeout: 2000 })` | error after 2.0 s |
| Closing an idle client, server silent | closes at once, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes at once |
| Closing while a query waits, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| The server restarts while the client is idle | the process crashes: `error: terminating connection due to unexpected postmaster exit` | [a listener for `error`](#listen-for-errors) | works again |

Set both timeouts. The pool closes a connection that was idle for 10 seconds (`idleTimeoutMillis`), and the next query then waits for a new one, which `query_timeout` does not cover.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent, then a query | `new Pool({ statement_timeout: 2000 })` | **still waiting after 240 s** |
| The server goes silent, then a query | `new Pool({ connectionTimeoutMillis: 2000 })` | **still waiting after 240 s** |
| Closing an idle client, server silent | `new Pool({ allowExitOnIdle: true })` | closes at once |

## postgres (Postgres.js): query hangs, sql.end() never returns

Version 4.4.0, with postgres 18.7.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| The server accepts the connection and says nothing | error after 30 s | `postgres({ connect_timeout: 2 })` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 240 s** | `postgres({ query_timeout: 2 })` | error after 7.0 s |
| Closing an idle client, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| Closing while a query waits, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

The error comes later than `query_timeout`, because the client first asks the server to cancel the query and waits `cancel_timeout` for that, 5 seconds by default.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent, then a query | `postgres({ connection: { statement_timeout: 2000 } })` | **still waiting after 240 s** |

## mysql2: query hangs, pool.end() waits

Version 3.27.0, with mysql 9.7.4.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| The server accepts the connection and says nothing | error after 10 s | `mysql.createPool({ connectTimeout: 2000 })` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 240 s** | `{ timeout: 2000 }` as a query option | error after 2.0 s |
| Closing an idle client, server silent | closes at once, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes at once |
| Closing while a query waits, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent, then a query | `mysql.createPool({ connectTimeout: 2000 })` | **still waiting after 240 s** |

## ioredis: command hangs, quit() waits, "max retries per request"

Version 6.2.0, with redis 8.12.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | error after 73 to 74 s | `new Redis({ maxRetriesPerRequest: 1 })` | error at once |
| The server accepts the connection and says nothing | **still waiting after 240 s** | `new Redis({ commandTimeout: 2000 })` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 240 s** | `new Redis({ commandTimeout: 2000 })` | error after 2.0 s |
| Closing an idle client, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| Closing while a query waits, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `new Redis({ connectTimeout: 2000 })` | **still waiting after 240 s** |
| The server goes silent, then a query | `new Redis({ connectTimeout: 2000 })` | **still waiting after 240 s** |
| The server goes silent, then a query | `new Redis({ maxRetriesPerRequest: 1 })` | **still waiting after 240 s** |
| The server goes silent, then a query | `new Redis({ socketTimeout: 2000 })` | **still waiting after 240 s** |
| Closing an idle client, server silent | `new Redis({ commandTimeout: 2000 })` | gives up after 2.0 s, but **the process is still running 10 s later** |
| Closing an idle client, server silent | `new Redis({ socketTimeout: 2000 })` | gives up after 2.0 s |
| Closing while a query waits, server silent | `new Redis({ socketTimeout: 2000 })` | gives up after 1.5 s |

## redis (node-redis): connect() hangs, command never returns, "Socket closed unexpectedly"

Version 6.4.0, with redis 8.12.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | **still waiting after 240 s** | `connect()` without `await`, with a `catch` | error after 5.0 s |
| The server accepts the connection and says nothing | **still waiting after 240 s** | `createClient({ commandOptions: { timeout: 2000, rejectInFlight: true } })` and `connect()` without `await`, with a `catch` | error after 2.0 s |
| The server goes silent, then a query | **still waiting after 240 s** | `createClient({ commandOptions: { timeout: 2000, rejectInFlight: true } })` | error after 2.0 s |
| Closing while a query waits, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| The server restarts while the client is idle | the process crashes: `SocketClosedUnexpectedlyError: Socket closed unexpectedly` | [a listener for `error`](#listen-for-errors) | works again |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `createClient({ socket: { connectTimeout: 2000 } })` | **still waiting after 240 s** |
| The server goes silent, then a query | `createClient({ commandOptions: { timeout: 2000 } })` | **still waiting after 240 s** |

## mongodb: slow to fail, "Topology is closed"

Version 8.0.0, with mongo 8.3.18.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | error after 30 s | `new MongoClient({ serverSelectionTimeoutMS: 2000 })` | error after 2.0 s |
| The server accepts the connection and says nothing | error after 30 s | `new MongoClient({ serverSelectionTimeoutMS: 2000 })` and `await client.connect()` before each query | error after 2.0 s |
| The server goes silent, then a query | error after 69 to 70 s | `{ signal: AbortSignal.timeout(2000) }` as a query option | error after 2.0 s |
| Closing while a query waits, server silent | closes after 90 to 91 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

After the first query failed, the server answered again, but the next query on the same client failed at once with `Topology is closed`. An explicit `connect()` made the client work again.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `new MongoClient({ serverSelectionTimeoutMS: 2000 })` | error after 2.0 s |
| The server goes silent, then a query | `new MongoClient({ socketTimeoutMS: 2000 })` | error after 62 s |
| The server goes silent, then a query | `new MongoClient({ socketTimeoutMS: 2000, connectTimeoutMS: 2000 })` | error after 6.1 to 6.3 s |
| The server goes silent, then a query | `new MongoClient({ timeoutMS: 2000 })` | error after 69 to 70 s |
| The server goes silent, then a query | `{ maxTimeMS: 2000 }` as a query option | error after 70 s |

## amqplib: connect() hangs, waitForConfirms() waits, "Channel closed"

Version 2.4.5, with rabbitmq 4.4.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| The server accepts the connection and says nothing | **still waiting after 240 s** | `amqplib.connect(url, { timeout: 2000 })` | error after 2.5 s |
| The server goes silent, then a message | error after 178 to 179 s | `?heartbeat=1` in the URL | error after 1.6 to 2.3 s |
| Closing an idle client, server silent | closes after 178 to 179 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| Closing while a message waits, server silent | closes after 177 to 178 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| The server restarts while the client is idle | the process crashes: `Error: read ECONNRESET` | [a listener for `error`](#listen-for-errors) | fails: `Channel closed` |

After a lost connection or a restart, the server answered again, but the next message on the same client failed with `Channel closed`. A new client worked. So your app has to make a new one itself.

With `heartbeat`, the client drops a connection on which it hears nothing for about two intervals. The time runs from when it connected, so the error can come a little earlier or later. 1 second is only for this test: [RabbitMQ](https://www.rabbitmq.com/docs/heartbeats) says that less than 5 seconds is likely to drop healthy connections, and suggests 5 to 20. Without a change, the server suggests 60. To limit the wait for one message, put your own time limit around `waitForConfirms()`.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `?heartbeat=1` in the URL | **still waiting after 240 s** |
| The server goes silent, then a message | `amqplib.connect(url, { timeout: 2000 })` | error after 178 to 179 s |
| The server goes silent, then a message | `amqplib.connect(url, { keepAlive: true, keepAliveDelay: 1000 })` | error after 178 to 179 s |
| The server goes silent, then a message | `createChannel()` instead of `createConfirmChannel()` | **reports success at once**, though the server has not answered |
| Closing an idle client, server silent | `?heartbeat=1` in the URL | closes after 1.6 to 2.2 s, but **the process is still running 10 s later** |

## amqp-connection-manager: sendToQueue() never settles, "channel closed"

Version 5.0.1, with rabbitmq 4.4.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | **still waiting after 240 s** | `{ timeout: 2000 }` as an option of `sendToQueue()` | error after 2.0 s |
| The server accepts the connection and says nothing | **still waiting after 240 s** | `{ timeout: 2000 }` as an option of `sendToQueue()` | error after 2.0 s |
| The server goes silent, then a message | error after 14 s | `{ timeout: 2000 }` as an option of `sendToQueue()` | error after 2.0 s |
| Closing an idle client, server silent | closes after 14 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| Closing while a message waits, server silent | closes after 13 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `amqp.connect(urls, { connectionOptions: { timeout: 2000 } })` | **still waiting after 240 s** |
| The server goes silent, then a message | `amqp.connect(urls, { heartbeatIntervalInSeconds: 1 })` | error after 1.5 to 2.0 s |
| The server goes silent, then a message | `amqp.connect(urls, { connectionOptions: { timeout: 2000 } })` | error after 13 to 14 s |
| Closing an idle client, server silent | `amqp.connect(urls, { heartbeatIntervalInSeconds: 1 })` | closes after 1.8 to 2.2 s, but **the process is still running 10 s later** |

## kafkajs: producer.send() hangs, "Broker not connected", "Request Produce timed out"

Version 2.2.4, with apache/kafka 4.4.0.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | error after 9.7 to 11 s | `new Kafka({ retry: { retries: 0 } })` | error at once |
| The server accepts the connection and says nothing | error after 39 to 43 s | `new Kafka({ requestTimeout: 2000, retry: { retries: 0 } })` | error after 2.1 s |
| The server goes silent, then a message | error after 187 s | `new Kafka({ requestTimeout: 2000, retry: { retries: 0 } })` | error after 2.0 to 2.1 s |
| Closing while a message waits, server silent | closes after 30 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

After a failed first connection, the server answered again, but the next message on the same client failed with `Broker not connected`. A new client worked. So your app has to make a new one itself.

With `retries: 0`, a short problem that the client would have got over by itself becomes an error too. With `requestTimeout` alone, each of up to six attempts gets that time.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server accepts the connection and says nothing | `new Kafka({ connectionTimeout: 2000 })` | error after 37 to 40 s |
| The server accepts the connection and says nothing | `new Kafka({ requestTimeout: 2000 })` | error after 10 to 13 s |
| The server accepts the connection and says nothing | `new Kafka({ retry: { retries: 0 } })` | error after 30 s |
| The server goes silent, then a message | `new Kafka({ connectionTimeout: 2000 })` | error after 188 to 190 s |
| The server goes silent, then a message | `new Kafka({ requestTimeout: 2000 })` | error after 20 to 22 s |
| The server goes silent, then a message | `new Kafka({ retry: { retries: 0 } })` | error after 30 s |
| The server goes silent, then a message | `{ timeout: 2000 }` as an option of `send()` | error after 188 to 195 s |
| The server goes silent, then a message | `{ acks: 0 }` as an option of `send()` | **reports success at once**, though the server has not answered |

## @confluentinc/kafka-javascript: send() hangs, "Local: Message timed out", "broker transport failure"

Version 1.11.1, with apache/kafka 4.4.0.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Nothing listens on the port | error after 80 to 82 s | `new Kafka({ kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } })` | error after 3.1 s |
| The server accepts the connection and says nothing | error after 81 to 82 s | `new Kafka({ kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } })` | error after 3.1 s |
| The server goes silent, then a message | **still waiting after 240 s** | `new Kafka({ 'delivery.timeout.ms': 2000 })` | error after 2.3 to 2.5 s |

After a failed first connection, the server answered again, but the next message on the same client failed with `-172: Connect has already been called elsewhere.`. A new client worked. So your app has to make a new one itself.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| Nothing listens on the port | `new Kafka({ kafkaJS: { retry: { retries: 0 } } })` | error after 12 s |
| The server accepts the connection and says nothing | `new Kafka({ kafkaJS: { requestTimeout: 2000 } })` | error after 81 to 82 s |
| The server accepts the connection and says nothing | `new Kafka({ kafkaJS: { authenticationTimeout: 1000 } })` | error after 27 s |
| The server accepts the connection and says nothing | `new Kafka({ kafkaJS: { retry: { retries: 0 } } })` | error after 12 s |
| The server goes silent, then a message | `new Kafka({ kafkaJS: { requestTimeout: 2000 } })` | **still waiting after 240 s** |
| The server goes silent, then a message | `new Kafka({ kafkaJS: { timeout: 2000 } })` | **still waiting after 240 s** |
| The server goes silent, then a message | `new Kafka({ kafkaJS: { retry: { retries: 0 } } })` | error after 30 to 31 s |
| Closing while a message waits, server silent | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s, and the process ends 3.0 s later |

## amqplib consumer: stops receiving messages, "Heartbeat timeout"

Version 2.4.5, with rabbitmq 4.4.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Starting, the server accepts the connection and says nothing | **still waiting after 240 s** | `amqplib.connect(url, { timeout: 2000 })` | error after 2.0 s |
| The server goes silent while the consumer waits for messages | reports it after 167 to 168 s | `?heartbeat=1` in the URL | reports it after 2.1 to 2.4 s |
| Closing the consumer, server silent | closes after 167 to 168 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |
| The server restarts while the client is idle | the process crashes: `Error: read ECONNRESET` | [a listener for `error`](#listen-for-errors) | **receives nothing within 90 s** |

The client reports a lost server as an `error` event on the connection. What the [section on the producer](#amqplib-connect-hangs-waitforconfirms-waits-channel-closed) says about `heartbeat` holds here too: use 5 to 20 seconds.

After a lost connection or a restart, the server answered again, but the same consumer got no message within 90 s, and nothing failed. A new consumer got messages at once. So your app has to start a new one itself.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent while the consumer waits for messages | `amqplib.connect(url, { timeout: 2000 })` | reports it after 167 s |
| The server goes silent while the consumer waits for messages | `amqplib.connect(url, { keepAlive: true, keepAliveDelay: 1000 })` | reports it after 167 s |

## amqp-connection-manager consumer: waitForConnect() never settles

Version 5.0.1, with rabbitmq 4.4.2.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Starting, nothing listens on the port | **still waiting after 240 s** | `connection.on("connectFailed", …)` | error at once |
| Starting, the server accepts the connection and says nothing | **still waiting after 240 s** | `amqp.connect(urls, { connectionOptions: { timeout: 2000 } })` and `connection.on("connectFailed", …)` | error after 2.0 to 2.1 s |
| The server goes silent while the consumer waits for messages | reports it after 7.7 to 12 s | `amqp.connect(urls, { heartbeatIntervalInSeconds: 1 })` | reports it after 1.7 to 2.5 s |
| Closing the consumer, server silent | closes after 7.8 to 12 s, but **the process is still running 10 s later** | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

The client reports a lost server as a `disconnect` event, and connects again by itself. That also holds after `connectFailed`: the client keeps trying, so do not start a second one.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| Starting, the server accepts the connection and says nothing | `connection.on("connectFailed", …)` | **still waiting after 240 s** |

## kafkajs consumer: stops receiving messages, "Request Fetch timed out"

Version 2.2.4, with apache/kafka 4.4.0.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Starting, nothing listens on the port | error after 11 to 17 s | `new Kafka({ retry: { retries: 0 } })` | error at once |
| Starting, the server accepts the connection and says nothing | error after 30 s | `new Kafka({ requestTimeout: 2000, retry: { retries: 0 } })` | error after 2.0 to 2.1 s |
| The server goes silent while the consumer waits for messages | reports it after 215 to 216 s | `new Kafka({ requestTimeout: 2000 })` and `kafka.consumer({ groupId, maxWaitTimeInMs: 500 })` and `consumer.on(consumer.events.REQUEST_TIMEOUT, …)` | reports it after 1.6 to 2.0 s |
| Closing the consumer, server silent | closes after 56 to 57 s | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s |

The client reports a lost server as a `CRASH` event, and then starts the consumer again by itself. `REQUEST_TIMEOUT` comes earlier, with the first request that got no answer. A consumer asks for messages with a request that the server may hold for `maxWaitTimeInMs`, 5 seconds by default. The client gives that request `requestTimeout`, or 0.1 seconds more than `maxWaitTimeInMs` if that is longer. So lower both, and keep them well apart. How soon a report comes also depends on when the last request was sent.

After a failed first connection, the server answered again, but starting the same consumer again failed with `Broker not connected`. A new consumer worked. So your app has to make a new one itself.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent while the consumer waits for messages | `consumer.on(consumer.events.REQUEST_TIMEOUT, …)` | reports it after 26 s |
| The server goes silent while the consumer waits for messages | `new Kafka({ requestTimeout: 2000 })` and `consumer.on(consumer.events.REQUEST_TIMEOUT, …)` | reports it after 1.0 to 1.5 s |
| The server goes silent while the consumer waits for messages | `new Kafka({ requestTimeout: 2000 })` | reports it after 38 to 44 s |
| The server goes silent while the consumer waits for messages | `new Kafka({ retry: { retries: 0 } })` | reports it after 215 to 216 s |

## @confluentinc/kafka-javascript consumer: disconnect() hangs, "all broker connections are down"

Version 1.11.1, with apache/kafka 4.4.0.

| What happens | By default | Change | Then |
| --- | --- | --- | --- |
| Starting, nothing listens on the port | error after 81 to 82 s | `new Kafka({ kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } })` | error after 3.1 s |
| Starting, the server accepts the connection and says nothing | error after 81 to 82 s | `new Kafka({ kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } })` | error after 3.1 s |
| The server goes silent while the consumer waits for messages | **reports nothing within 240 s** | `new Kafka({ kafkaJS: { requestTimeout: 2000 } })` and a `logger` of your own | reports it after 5.0 to 5.7 s |
| Closing the consumer, server silent | **still waiting after 240 s** | [a time limit around the close](#close-with-a-time-limit), and then `process.kill(process.pid, "SIGKILL")` instead of `process.exit(0)` | closes after 2.0 s |

The client has no events for this. The only sign of a lost server is an error in its log, and an app sees that only through a `logger` of its own.

After a failed first connection, the server answered again, but starting the same consumer again failed with `-172: Connect has already been called elsewhere.`. A new consumer worked. So your app has to make a new one itself.

Other settings that sound right, measured the same way:

| What happens | Setting | Result |
| --- | --- | --- |
| The server goes silent while the consumer waits for messages | `new Kafka({ kafkaJS: { requestTimeout: 2000 } })` | **reports nothing within 240 s** |
| The server goes silent while the consumer waits for messages | a `logger` of your own | reports it after 41 s |
| Closing the consumer, server silent | [a time limit around the close](#close-with-a-time-limit) | closes after 2.0 s, but **the process is still running 10 s later** |

## Close with a time limit

The same few lines work for every client here that needs them:

```js
process.on("SIGTERM", async () => {
  const limit = new Promise(resolve => setTimeout(resolve, 2000));
  await Promise.race([pool.end(), limit]); // or quit(), close(), disconnect(), sql.end()
  process.exit(0);
});
```

`process.exit` matters too. A client can report that it is closed while its connection still keeps the process alive. For `@confluentinc/kafka-javascript` consumers even `process.exit` hangs while the server is silent, and only `process.kill(process.pid, "SIGKILL")` ended the process. With more than one thing to close, [bowout](https://github.com/YanpengQi7/bowout) shares one time limit between them.

## Listen for errors

`pg`, `redis` and `amqplib` report a lost idle connection as an `error` event. In Node.js, an `error` event that nobody listens for ends the process.

```js
pool.on("error", error => console.error("postgres:", error.message));
```

## How it was measured

- The servers run in Docker: postgres 18.7, mysql 9.7.4, redis 8.12.2, mongo 8.3.18, rabbitmq 4.4.2, apache/kafka 4.4.0. `docker pause` freezes them. The system still accepts connections and data for a frozen server, but nothing answers.
- Each case runs in its own process with the client's default settings, plus an `error` listener where the client has one. The query is as small as possible, such as `SELECT 1`, or one message of one byte. RabbitMQ messages go through a confirm channel, and Kafka messages use the default `acks`. The client answers one query before the server is frozen, except in the first two rows.
- As a control, each client is also closed while the server answers. Then the process ends by itself.
- After the freeze, each client gets another query, to see if it works again. If it does not, a new client tries too.
- Each setting for a consumer also ran for 45 seconds with a server that answers and no messages, to see if it reports a lost server when there is none.
- Each consumer has a queue or topic of its own, and gets one message before the server is frozen. When the server is back, another client sends one more, and the consumer has 90 seconds to receive it. "Closing while a query waits" does not apply to a consumer.
- Not measured: messages that were being processed when the server went silent, TLS, clusters, and networks that lose packets. When packets are lost, the operating system can end the connection after a while, which it does not do for a frozen server.

The numbers are in [results.json](results.json), and the code is in [measure.mjs](measure.mjs) and [clients.mjs](clients.mjs). To run it again on Linux with Docker:

```sh
npm install && npm run measure && npm run page
```

A [weekly job](../.github/workflows/node-client-timeouts.yml) does this with the newest versions of the clients.

## Related

- [outage-proof](../README.md) does the same to your own app: it freezes each service the app uses and shows what else stops working.
- [node-timeouts](https://github.com/ankane/node-timeouts) lists the timeout settings of more Node.js packages.
