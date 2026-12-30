// server.mjs after the problems that outage-proof found in it were fixed.
import Fastify from "fastify";
import { Redis } from "ioredis";
import pg from "pg";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2000, query_timeout: 2000 });
// Without this, losing an idle connection ends the process.
db.on("error", error => console.error("postgres:", error.message));
const cache = new Redis(process.env.REDIS_URL, { commandTimeout: 2000, maxRetriesPerRequest: 1 });
cache.on("error", error => console.error("redis:", error.message));

const app = Fastify();
app.get("/health", async () => ({ ok: true }));
app.get("/orders", async () => (await db.query("SELECT 1 AS id")).rows);
app.get("/visits", async () => ({ visits: await cache.incr("visits") }));

const atMost = (ms, work) => Promise.race([work, new Promise(r => setTimeout(r, ms))]).catch(error => console.error("shutdown:", error.message));
process.on("SIGTERM", async () => {
  await atMost(5000, app.close());
  await Promise.all([atMost(2000, cache.quit()), atMost(2000, db.end())]);
  process.exit(0);
});
await app.listen({ port: Number(process.env.PORT ?? 3000) });
