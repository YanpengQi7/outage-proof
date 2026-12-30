// An ordinary Fastify app with Postgres and Redis, both with their default settings.
import Fastify from "fastify";
import { Redis } from "ioredis";
import pg from "pg";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const cache = new Redis(process.env.REDIS_URL);

const app = Fastify();
app.get("/health", async () => ({ ok: true }));
app.get("/orders", async () => (await db.query("SELECT 1 AS id")).rows);
app.get("/visits", async () => ({ visits: await cache.incr("visits") }));

process.on("SIGTERM", async () => {
  await app.close();
  await cache.quit();
  await db.end();
});
await app.listen({ port: Number(process.env.PORT ?? 3000) });
