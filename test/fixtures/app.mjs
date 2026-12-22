// FIXED=1 is the repaired version of the same app.
import http from "node:http";
import net from "node:net";
const upstream = process.env.UPSTREAM, fixed = process.env.FIXED === "1";
async function forgotten() { await fetch(upstream); }
let held;
const readyAt = Date.now() + Number(process.env.READY_MS ?? 0);
let active = 0; const waiting = [];
const pool = async fn => { if (active >= 10) await new Promise(r => waiting.push(r)); active++; try { return await fn(); } finally { active--; waiting.shift()?.(); } };
const server = http.createServer(async (req, res) => {
  const send = (status, body) => { res.statusCode = status; res.end(body); };
  if (Date.now() < readyAt) return send(503, "starting");
  if (req.url === "/price") {
    const load = () => fetch(upstream, fixed ? { signal: AbortSignal.timeout(1000) } : {}).then(r => r.text());
    // Broken version shares one pool with every other endpoint and has no timeout.
    try { return send(200, await (fixed ? load() : pool(load))); } catch { return send(503, "unavailable"); }
  }
  if (req.url === "/boom") {
    // An error event without a handler ends the process.
    const r = http.get(upstream, up => { up.resume(); up.on("end", () => send(200, "ok")); });
    if (fixed) { r.setTimeout(1000, () => r.destroy(new Error("timeout"))); r.on("error", () => send(503, "unavailable")); }
    return;
  }
  if (req.url === "/held") {
    // Keeps one connection open, like a database pool.
    held ??= net.connect(new URL(upstream).port, "127.0.0.1").on("error", () => {});
    held.once("data", () => send(200, "ok"));
    return held.write("GET / HTTP/1.1\r\nHost: upstream\r\n\r\n");
  }
  if (req.url === "/forgotten") { const p = forgotten(); if (fixed) p.catch(() => {}); return send(200, "ok"); }
  if (req.url === "/late") {
    // Answers at once; the background failure ends the process a little later.
    fetch(upstream).catch(error => { if (!fixed) setTimeout(() => { throw error; }, 2000); });
    return send(200, "ok");
  }
  return fixed ? send(200, "static") : pool(async () => send(200, "static"));
}).listen(process.env.PORT);
// Saves its state before it stops. The broken version waits for the answer forever.
if (process.env.STOP) process.on("SIGTERM", async () => {
  if (process.env.STOP === "never") return;
  if (process.env.STOP === "close") return held.once("close", () => process.exit(0)).end();
  server.close();
  await fetch(upstream, fixed ? { signal: AbortSignal.timeout(1000) } : {}).catch(() => {});
  process.exit(0);
});
