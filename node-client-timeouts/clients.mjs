// The clients, used as their README shows.
// `fix` is the smallest change found that ends each wait, and `tried` holds settings that people suggest for it but that do not.
// Each has `options` for the client, `query` for one query, or `awaitConnect`. A client can always be closed with a time limit (`limit`).
const quiet = () => {};
const LIMIT_CLOSE = { limit: 2000 };

export const SERVERS = {
  postgres: { image: "postgres:18", port: 5432, env: ["POSTGRES_PASSWORD=test"], version: ["postgres", "--version"] },
  mysql: { image: "mysql:9", port: 3306, env: ["MYSQL_ROOT_PASSWORD=test"], version: ["mysqld", "--version"] },
  redis: { image: "redis:8", port: 6379, env: [], version: ["redis-server", "--version"] },
  mongo: { image: "mongo:8", port: 27017, env: [], version: ["mongod", "--version"] },
  rabbitmq: { image: "rabbitmq:4", port: 5672, env: [], version: ["rabbitmqctl", "version"] },
  // There is no tag for a major version. A longer backlog keeps the system accepting connections while many clients try again.
  kafka: {
    image: "apache/kafka:latest", port: 9092, version: ["/opt/kafka/bin/kafka-topics.sh", "--version"],
    env: ["KAFKA_NODE_ID=1", "KAFKA_PROCESS_ROLES=broker,controller", "KAFKA_CONTROLLER_QUORUM_VOTERS=1@127.0.0.1:9093", "KAFKA_LISTENERS=PLAINTEXT://127.0.0.1:9092,CONTROLLER://127.0.0.1:9093", "KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:9092", "KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER", "KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1", "KAFKA_SOCKET_LISTEN_BACKLOG_SIZE=1000"],
  },
};
const QUEUE = "node-client-timeouts", rabbitUrl = (port, heartbeat) => `amqp://127.0.0.1:${port}${heartbeat ? `?heartbeat=${heartbeat}` : ""}`;
async function sendToKafka(client, options) {
  if (!client.connected) { await client.producer.connect(); client.connected = true; }
  await client.producer.send({ topic: QUEUE, messages: [{ value: "x" }], ...options });
}

export const CLIENTS = {
  pg: {
    server: "postgres",
    open: async (port, options) => new (await import("pg")).default.Pool({ host: "127.0.0.1", port, user: "postgres", password: "test", ...options }),
    listen: pool => pool.on("error", quiet),
    query: (pool, options) => pool.query({ text: "SELECT 1", ...options }),
    close: pool => pool.end(),
    fix: { connect: { options: { connectionTimeoutMillis: 2000 } }, query: { options: { query_timeout: 2000 } }, closeIdle: LIMIT_CLOSE, closeBusy: LIMIT_CLOSE },
    tried: { query: [{ options: { statement_timeout: 2000 } }, { options: { connectionTimeoutMillis: 2000 } }], closeIdle: [{ options: { allowExitOnIdle: true } }] },
  },
  postgres: {
    server: "postgres",
    open: async (port, options) => (await import("postgres")).default({ host: "127.0.0.1", port, user: "postgres", password: "test", ...options }),
    query: sql => sql`SELECT 1`,
    close: sql => sql.end(),
    fix: { connect: { options: { connect_timeout: 2 } }, query: { options: { query_timeout: 2 } }, closeIdle: LIMIT_CLOSE, closeBusy: LIMIT_CLOSE },
    tried: { query: [{ options: { connection: { statement_timeout: 2000 } } }] },
  },
  mysql2: {
    server: "mysql",
    // The server's key is accepted without TLS only because this is a test on one machine.
    open: async (port, options) => (await import("mysql2/promise")).default.createPool({ host: "127.0.0.1", port, user: "root", password: "test", allowPublicKeyRetrieval: true, ...options }),
    query: (pool, options) => pool.query({ sql: "SELECT 1", ...options }),
    close: pool => pool.end(),
    fix: { connect: { options: { connectTimeout: 2000 } }, query: { query: { timeout: 2000 } }, closeIdle: LIMIT_CLOSE, closeBusy: LIMIT_CLOSE },
    tried: { query: [{ options: { connectTimeout: 2000 } }] },
  },
  ioredis: {
    server: "redis",
    open: async (port, options) => new (await import("ioredis")).Redis({ host: "127.0.0.1", port, ...options }),
    listen: client => client.on("error", quiet),
    query: client => client.get("key"),
    close: client => client.quit(),
    fix: { refused: { options: { maxRetriesPerRequest: 1 } }, connect: { options: { commandTimeout: 2000 } }, query: { options: { commandTimeout: 2000 } }, closeIdle: LIMIT_CLOSE, closeBusy: LIMIT_CLOSE },
    tried: { connect: [{ options: { connectTimeout: 2000 } }], query: [{ options: { connectTimeout: 2000 } }, { options: { maxRetriesPerRequest: 1 } }, { options: { socketTimeout: 2000 } }], closeIdle: [{ options: { commandTimeout: 2000 } }, { options: { socketTimeout: 2000 } }], closeBusy: [{ options: { socketTimeout: 2000 } }] },
  },
  redis: {
    server: "redis",
    open: async (port, options) => (await import("redis")).createClient({ url: `redis://127.0.0.1:${port}`, ...options }),
    listen: client => client.on("error", quiet),
    // The README waits for connect() before the first command.
    query: async (client, _, awaitConnect = true) => { if (!client.isOpen) { const connected = client.connect(); if (awaitConnect) await connected; else connected.catch(quiet); } return client.get("key"); },
    close: client => client.close(),
    fix: { refused: { awaitConnect: false }, connect: { awaitConnect: false, options: { commandOptions: { timeout: 2000, rejectInFlight: true } } }, query: { options: { commandOptions: { timeout: 2000, rejectInFlight: true } } }, closeBusy: LIMIT_CLOSE },
    tried: { connect: [{ options: { socket: { connectTimeout: 2000 } } }], query: [{ options: { commandOptions: { timeout: 2000 } } }] },
  },
  mongodb: {
    server: "mongo",
    open: async (port, options) => new (await import("mongodb")).MongoClient(`mongodb://127.0.0.1:${port}`, options),
    // connect() is optional. `signalMs` stands for an AbortSignal, which cannot be sent to the worker.
    query: async (client, { signalMs, ...options } = {}, awaitConnect = false) => { if (awaitConnect) await client.connect(); return client.db("test").collection("things").findOne({}, { ...options, ...(signalMs && { signal: AbortSignal.timeout(signalMs) }) }); },
    close: client => client.close(),
    fix: { refused: { options: { serverSelectionTimeoutMS: 2000 } }, connect: { options: { serverSelectionTimeoutMS: 2000 }, awaitConnect: true }, query: { query: { signalMs: 2000 } }, closeBusy: LIMIT_CLOSE },
    tried: { connect: [{ options: { serverSelectionTimeoutMS: 2000 } }], query: [{ options: { socketTimeoutMS: 2000 } }, { options: { socketTimeoutMS: 2000, connectTimeoutMS: 2000 } }, { options: { timeoutMS: 2000 } }, { query: { maxTimeMS: 2000 } }] },
  },
  // For the queues, a query is one message, and it ends when the server confirms that message.
  amqplib: {
    server: "rabbitmq", kind: "queue",
    open: async (port, options, { heartbeat, confirm = true } = {}) => ({ confirm, url: rabbitUrl(port, heartbeat), options }),
    listen: client => { client.listens = true; },
    query: async client => {
      const { confirm } = client;
      if (!client.channel) {
        client.connection = await (await import("amqplib")).default.connect(client.url, client.options);
        if (client.listens) client.connection.on("error", quiet);
        const channel = await (confirm ? client.connection.createConfirmChannel() : client.connection.createChannel());
        if (client.listens) channel.on("error", quiet);
        await channel.assertQueue(QUEUE);
        client.channel = channel;
      }
      client.channel.sendToQueue(QUEUE, Buffer.from("x"));
      if (confirm) await client.channel.waitForConfirms();
    },
    close: client => client.connection.close(),
    fix: { connect: { options: { timeout: 2000 } }, query: { heartbeat: 1 }, closeIdle: LIMIT_CLOSE, closeBusy: LIMIT_CLOSE },
    tried: { connect: [{ heartbeat: 1 }], query: [{ options: { timeout: 2000 } }, { options: { keepAlive: true, keepAliveDelay: 1000 } }, { confirm: false }], closeIdle: [{ heartbeat: 1 }] },
  },
  "amqp-connection-manager": {
    server: "rabbitmq", kind: "queue",
    open: async (port, options) => {
      const connection = (await import("amqp-connection-manager")).default.connect([rabbitUrl(port)], options);
      return { connection, channel: connection.createChannel({ setup: channel => channel.assertQueue(QUEUE) }) };
    },
    listen: ({ channel }) => channel.on("error", quiet),
    query: ({ channel }, options) => channel.sendToQueue(QUEUE, Buffer.from("x"), options),
    close: ({ connection }) => connection.close(),
    fix: { refused: { query: { timeout: 2000 } }, connect: { query: { timeout: 2000 } }, query: { query: { timeout: 2000 } }, closeIdle: LIMIT_CLOSE, closeBusy: LIMIT_CLOSE },
    tried: { connect: [{ options: { connectionOptions: { timeout: 2000 } } }], query: [{ options: { heartbeatIntervalInSeconds: 1 } }, { options: { connectionOptions: { timeout: 2000 } } }], closeIdle: [{ options: { heartbeatIntervalInSeconds: 1 } }] },
  },
  kafkajs: {
    server: "kafka", kind: "queue",
    open: async (port, options) => ({ producer: new (await import("kafkajs")).default.Kafka({ clientId: "test", brokers: [`127.0.0.1:${port}`], logLevel: 0, ...options }).producer() }),
    query: sendToKafka,
    close: ({ producer }) => producer.disconnect(),
    fix: { refused: { options: { retry: { retries: 0 } } }, connect: { options: { requestTimeout: 2000, retry: { retries: 0 } } }, query: { options: { requestTimeout: 2000, retry: { retries: 0 } } }, closeBusy: LIMIT_CLOSE },
    tried: { connect: [{ options: { connectionTimeout: 2000 } }, { options: { requestTimeout: 2000 } }, { options: { retry: { retries: 0 } } }], query: [{ options: { connectionTimeout: 2000 } }, { options: { requestTimeout: 2000 } }, { options: { retry: { retries: 0 } } }, { query: { timeout: 2000 } }, { query: { acks: 0 } }] },
  },
  "@confluentinc/kafka-javascript": {
    server: "kafka", kind: "queue",
    open: async (port, { kafkaJS, ...options }) => ({ producer: new (await import("@confluentinc/kafka-javascript")).default.KafkaJS.Kafka({ kafkaJS: { brokers: [`127.0.0.1:${port}`], logLevel: 0, ...kafkaJS }, ...options }).producer() }),
    query: sendToKafka,
    close: ({ producer }) => producer.disconnect(),
    fix: { refused: { options: { kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } } }, connect: { options: { kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } } }, query: { options: { "delivery.timeout.ms": 2000 } } },
    tried: { refused: [{ options: { kafkaJS: { retry: { retries: 0 } } } }], connect: [{ options: { kafkaJS: { requestTimeout: 2000 } } }, { options: { kafkaJS: { authenticationTimeout: 1000 } } }, { options: { kafkaJS: { retry: { retries: 0 } } } }], query: [{ options: { kafkaJS: { requestTimeout: 2000 } } }, { options: { kafkaJS: { timeout: 2000 } } }, { options: { kafkaJS: { retry: { retries: 0 } } } }], closeBusy: [LIMIT_CLOSE] },
  },
  // A consumer has `start` instead of a query. It calls `got` with each message, and `lost` when the client tells the app that something is wrong.
  "amqplib consumer": {
    server: "rabbitmq", kind: "consumer", package: "amqplib",
    open: async (port, options, { heartbeat } = {}, events) => ({ ...events, url: rabbitUrl(port, heartbeat), options }),
    listen: client => { client.listens = true; },
    start: async client => {
      client.connection = await (await import("amqplib")).default.connect(client.url, client.options);
      if (client.listens) client.connection.on("error", client.lost);
      client.connection.on("close", error => client.lost(error ?? new Error("the connection closed")));
      const channel = await client.connection.createChannel();
      if (client.listens) channel.on("error", client.lost);
      await channel.assertQueue(client.queue);
      await channel.consume(client.queue, message => { if (!message) return client.lost(new Error("the server cancelled the consumer")); client.got(String(message.content)); channel.ack(message); });
    },
    close: client => client.connection.close(),
    fix: { connect: { options: { timeout: 2000 } }, silent: { heartbeat: 1 }, closeIdle: LIMIT_CLOSE },
    tried: { silent: [{ options: { timeout: 2000 } }, { options: { keepAlive: true, keepAliveDelay: 1000 } }] },
  },
  "amqp-connection-manager consumer": {
    server: "rabbitmq", kind: "consumer", package: "amqp-connection-manager",
    open: async (port, options, { event } = {}, events) => {
      const connection = (await import("amqp-connection-manager")).default.connect([rabbitUrl(port)], options);
      connection.on("disconnect", ({ err }) => events.lost(err));
      return { ...events, connection, event };
    },
    start: async client => {
      const { connection, queue, got, event } = client;
      // The client keeps trying by itself, so after a failed start the same channel is still good.
      if (client.channel) return client.channel.waitForConnect();
      const channel = client.channel = connection.createChannel({ setup: async channel => { await channel.assertQueue(queue); await channel.consume(queue, message => { if (message) { got(String(message.content)); channel.ack(message); } }); } });
      await Promise.race([channel.waitForConnect(), ...(event ? [new Promise((_, reject) => connection.once(event, ({ err }) => reject(err)))] : [])]);
    },
    close: ({ connection }) => connection.close(),
    fix: { refused: { event: "connectFailed" }, connect: { event: "connectFailed", options: { connectionOptions: { timeout: 2000 } } }, silent: { options: { heartbeatIntervalInSeconds: 1 } }, closeIdle: LIMIT_CLOSE },
    tried: { connect: [{ event: "connectFailed" }] },
  },
  "kafkajs consumer": {
    server: "kafka", kind: "consumer", package: "kafkajs",
    open: async (port, options, { event = "CRASH", consumer: settings } = {}, events) => {
      const consumer = new (await import("kafkajs")).default.Kafka({ clientId: "test", brokers: [`127.0.0.1:${port}`], logLevel: 0, ...options }).consumer({ groupId: events.queue, ...settings });
      consumer.on(consumer.events[event], ({ payload }) => events.lost(payload.error ?? new Error(`${event}: ${payload.apiName}`)));
      return { ...events, consumer };
    },
    start: async ({ consumer, queue, got }) => {
      await consumer.connect();
      await consumer.subscribe({ topic: queue, fromBeginning: true });
      await consumer.run({ eachMessage: async ({ message }) => got(String(message.value)) });
    },
    close: ({ consumer }) => consumer.disconnect(),
    fix: { refused: { options: { retry: { retries: 0 } } }, connect: { options: { requestTimeout: 2000, retry: { retries: 0 } } }, silent: { event: "REQUEST_TIMEOUT", options: { requestTimeout: 2000 }, consumer: { maxWaitTimeInMs: 500 } }, closeIdle: LIMIT_CLOSE },
    tried: { silent: [{ event: "REQUEST_TIMEOUT" }, { event: "REQUEST_TIMEOUT", options: { requestTimeout: 2000 } }, { options: { requestTimeout: 2000 } }, { options: { retry: { retries: 0 } } }] },
  },
  "@confluentinc/kafka-javascript consumer": {
    server: "kafka", kind: "consumer", package: "@confluentinc/kafka-javascript",
    // This client has no events. The only sign of a lost server is an error in its log, which `logger` passes on.
    open: async (port, { kafkaJS, ...options }, { logger } = {}, events) => {
      const log = { debug: quiet, info: quiet, warn: quiet, error: message => events.lost(new Error(message)), setLogLevel: quiet, namespace: () => log };
      return { ...events, consumer: new (await import("@confluentinc/kafka-javascript")).default.KafkaJS.Kafka({ kafkaJS: { brokers: [`127.0.0.1:${port}`], ...(logger ? { logger: log } : { logLevel: 0 }), ...kafkaJS }, ...options }).consumer({ kafkaJS: { groupId: events.queue, fromBeginning: true } }) };
    },
    start: async ({ consumer, queue, got }) => {
      await consumer.connect();
      await consumer.subscribe({ topic: queue });
      await consumer.run({ eachMessage: async ({ message }) => got(String(message.value)) });
    },
    close: ({ consumer }) => consumer.disconnect(),
    fix: { refused: { options: { kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } } }, connect: { options: { kafkaJS: { authenticationTimeout: 1000, retry: { retries: 0 } } } }, silent: { logger: true, options: { kafkaJS: { requestTimeout: 2000 } } }, closeIdle: { ...LIMIT_CLOSE, kill: true } },
    tried: { silent: [{ options: { kafkaJS: { requestTimeout: 2000 } } }, { logger: true }], closeIdle: [LIMIT_CLOSE] },
  },
};

/** Sends one message with a client of its own, to see if a consumer receives it. */
export const SEND = {
  rabbitmq: async (port, queue, text) => {
    const connection = await (await import("amqplib")).default.connect(rabbitUrl(port)), channel = await connection.createConfirmChannel();
    await channel.assertQueue(queue);
    channel.sendToQueue(queue, Buffer.from(text));
    await channel.waitForConfirms();
    await connection.close();
  },
  kafka: async (port, topic, text) => {
    const producer = new (await import("kafkajs")).default.Kafka({ clientId: "sender", brokers: [`127.0.0.1:${port}`], logLevel: 0 }).producer();
    await producer.connect();
    await producer.send({ topic, messages: [{ value: text }] });
    await producer.disconnect();
  },
};
