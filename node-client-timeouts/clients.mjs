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
};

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
};
