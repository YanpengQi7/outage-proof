// The clients, used as their README shows, and the smallest change that ends each wait.
// `open` gets extra client options, and `query` gets extra options for one query.
const quiet = () => {};

export const SERVERS = {
  postgres: { image: "postgres:18", port: 5432, env: ["POSTGRES_PASSWORD=test"], version: ["postgres", "--version"] },
  mysql: { image: "mysql:9", port: 3306, env: ["MYSQL_ROOT_PASSWORD=test"], version: ["mysqld", "--version"] },
  redis: { image: "redis:8", port: 6379, env: [], version: ["redis-server", "--version"] },
  mongo: { image: "mongo:8", port: 27017, env: [], version: ["mongod", "--version"] },
};

export const CLIENTS = {
  pg: {
    server: "postgres", title: "pg (node-postgres)",
    open: async (port, options) => new (await import("pg")).default.Pool({ host: "127.0.0.1", port, user: "postgres", password: "test", ...options }),
    listen: pool => pool.on("error", quiet),
    query: (pool, options) => pool.query({ text: "SELECT 1", ...options }),
    close: pool => pool.end(),
    fix: { connect: { options: { connectionTimeoutMillis: 2000 } }, query: { options: { query_timeout: 2000 } }, closeBusy: { options: { query_timeout: 2000 } } },
  },
  postgres: {
    server: "postgres", title: "postgres (Postgres.js)",
    open: async (port, options) => (await import("postgres")).default({ host: "127.0.0.1", port, user: "postgres", password: "test", ...options }),
    query: sql => sql`SELECT 1`,
    close: (sql, options) => sql.end(options),
    fix: { connect: { options: { connect_timeout: 2 } }, query: { options: { query_timeout: 2 } }, closeIdle: { close: { timeout: 2 } }, closeBusy: { close: { timeout: 2 } } },
  },
  mysql2: {
    server: "mysql", title: "mysql2",
    // The server's key is accepted without TLS only because this is a test on one machine.
    open: async (port, options) => (await import("mysql2/promise")).default.createPool({ host: "127.0.0.1", port, user: "root", password: "test", allowPublicKeyRetrieval: true, ...options }),
    query: (pool, options) => pool.query({ sql: "SELECT 1", ...options }),
    close: pool => pool.end(),
    fix: { connect: { options: { connectTimeout: 2000 } }, query: { query: { timeout: 2000 } }, closeBusy: { query: { timeout: 2000 } } },
  },
  ioredis: {
    server: "redis", title: "ioredis",
    open: async (port, options) => new (await import("ioredis")).Redis({ host: "127.0.0.1", port, ...options }),
    listen: client => client.on("error", quiet),
    query: client => client.get("key"),
    close: client => client.quit(),
    fix: { refused: { options: { maxRetriesPerRequest: 1 } }, connect: { options: { commandTimeout: 2000 } }, query: { options: { commandTimeout: 2000 } }, closeIdle: { options: { commandTimeout: 2000 } }, closeBusy: { options: { commandTimeout: 2000 } } },
  },
  redis: {
    server: "redis", title: "redis (node-redis)",
    open: async (port, options) => (await import("redis")).createClient({ url: `redis://127.0.0.1:${port}`, ...options }),
    listen: client => client.on("error", quiet),
    // The README connects first, and commands wait for that.
    query: async client => { if (!client.isOpen) await client.connect(); return client.get("key"); },
    close: client => client.close(),
    fix: { refused: { options: { socket: { reconnectStrategy: false } } }, connect: { options: { socket: { connectTimeout: 2000, reconnectStrategy: false } } }, query: { options: { commandOptions: { timeout: 2000 } } }, closeBusy: { options: { commandOptions: { timeout: 2000 } } } },
  },
  mongodb: {
    server: "mongo", title: "mongodb",
    open: async (port, options) => new (await import("mongodb")).MongoClient(`mongodb://127.0.0.1:${port}`, options),
    query: client => client.db("test").collection("things").findOne({}),
    close: client => client.close(),
    fix: { refused: { options: { serverSelectionTimeoutMS: 2000 } }, connect: { options: { serverSelectionTimeoutMS: 2000 } }, query: { options: { socketTimeoutMS: 2000 } }, closeIdle: { options: { socketTimeoutMS: 2000 } }, closeBusy: { options: { socketTimeoutMS: 2000 } } },
  },
};

/** What is done while the server is away. All but the first two start with a query that works. */
export const CASES = {
  refused: "the first query, when nothing listens on the port",
  connect: "the first query, when the server accepts the connection and then says nothing",
  query: "a query on an open connection, when the server says nothing",
  closeIdle: "closing the client while the server says nothing",
  closeBusy: "closing the client while a query waits for a silent server",
  restart: "the server is killed and started again while the client is idle",
};
