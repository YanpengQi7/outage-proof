// FIXED=1 is the repaired version of the same app.
import { EventEmitter } from "node:events";
import cluster from "node:cluster";
import http from "node:http";
import net from "node:net";
const upstream = process.env.UPSTREAM, fixed = process.env.FIXED === "1";
async function forgotten() { await fetch(upstream); }
let held;
const readyAt = Date.now() + Number(process.env.READY_MS ?? 0);
// Opens a connection a while after listening and answers 503 until then.
let connected = !process.env.LATE_MS;
if (process.env.LATE_MS) setTimeout(() => {
  net.connect(new URL(upstream).port, "127.0.0.1").on("error", () => {}).once("data", () => { connected = true; }).write("GET / HTTP/1.1\r\nHost: upstream\r\n\r\n");
}, Number(process.env.LATE_MS));
// Like a Redis subscriber that no endpoint uses. Without an "error" listener, losing it ends the process.
if (process.env.SUBSCRIBE) {
  const subscriber = net.connect(new URL(upstream).port, "127.0.0.1");
  if (fixed) subscriber.on("error", () => {});
}
// Like a lazy pg.Pool: opened by the first request, and it reports the loss of an idle connection as an "error" event.
const pooled = new EventEmitter();
if (fixed) pooled.on("error", () => {});
let idle, first, loggedOut = false, claimed = 0, asked = 0;
let fails = 0, watching;
async function watch() { if (watching) return; watching = true; while (fixed || fails < 12) { await fetch(upstream, { signal: AbortSignal.timeout(500) }).then(r => { fails = 0; return r.text(); }, () => { fails++; }); await new Promise(r => setTimeout(r, 500)); } }
function giveUp() { process.exit(3); }
let active = 0; const waiting = [];
const pool = async fn => { if (active >= 10) await new Promise(r => waiting.push(r)); active++; try { return await fn(); } finally { active--; waiting.shift()?.(); } };
const server = http.createServer(async (req, res) => {
  const send = (status, body) => { res.statusCode = status; res.end(body); };
  if (Date.now() < readyAt || !connected) return send(503, "starting");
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
  if (req.url === "/pooled") {
    if (fixed) setTimeout(() => send(503, "unavailable"), 1000).unref();
    const socket = idle ?? net.connect(new URL(upstream).port, "127.0.0.1", () => { idle = socket; })
      .on("error", error => { if (idle === socket) pooled.emit("error", error); else send(503, "unavailable"); })
      .on("close", () => { if (idle === socket) idle = undefined; });
    socket.once("data", () => send(200, "ok"));
    return socket.write("GET / HTTP/1.1\r\nHost: upstream\r\n\r\n");
  }
  if (req.url === "/once") {
    // The broken version keeps the result of its first attempt, even if that was a failure.
    try { await (fixed ? fetch(upstream, { signal: AbortSignal.timeout(1000) }) : first ??= fetch(upstream)); return send(200, "ok"); } catch { return send(503, "unavailable"); }
  }
  // Checks the service in the background, like a client that connects again, and the broken version stops after 12 failures.
  if (req.url === "/reconnect") { watch(); return fails > 11 && !fixed ? send(503, "gave up") : send(200, "ok"); }
  if (req.url === "/giveup") {
    // Ends the process on purpose when the service is lost.
    try { await fetch(upstream, { signal: AbortSignal.timeout(1000) }); return send(200, "ok"); } catch { return fixed ? send(503, "unavailable") : giveUp(); }
  }
  if (req.url === "/retry") {
    // The broken version tries again for ever and tells nobody.
    for (;;) try { await fetch(upstream, { signal: AbortSignal.timeout(500) }); return send(200, "ok"); } catch { if (fixed) return send(503, "unavailable"); await new Promise(r => setTimeout(r, 200)); }
  }
  if (req.url === "/session") {
    // The broken version treats a failed lookup as "not logged in", and remembers it.
    if (loggedOut) return process.env.LOGIN === "redirect" ? res.writeHead(302, { location: "/login" }).end() : send(401, "log in");
    try { await fetch(upstream, { signal: AbortSignal.timeout(1000) }); return send(200, "ok"); } catch { loggedOut = !fixed; return send(503, "unavailable"); }
  }
  // Answers with another status the second time, whatever the service does.
  if (req.url === "/once-only") { await fetch(upstream, { signal: AbortSignal.timeout(1000) }).catch(() => {}); return send(claimed++ ? 410 : 200, "gift"); }
  if (req.url === "/limited") { await fetch(upstream, { signal: AbortSignal.timeout(1000) }).catch(() => {}); return send(++asked > 25 ? 429 : 200, "ok"); }
  if (req.url === "/impatient") { fetch(upstream, { signal: AbortSignal.timeout(500) }); return send(200, "ok"); }
  if (req.url === "/forgotten") { const p = forgotten(); if (fixed) p.catch(() => {}); return send(200, "ok"); }
  if (req.url === "/late") {
    // Answers at once; the background failure ends the process a little later.
    fetch(upstream).catch(error => { if (!fixed) setTimeout(() => { throw error; }, 2000); });
    return send(200, "ok");
  }
  return fixed ? send(200, "static") : pool(async () => send(200, "static"));
}).listen(process.env.PORT, process.env.HOST);
// Saves its state before it stops. The broken version waits for the answer forever.
if (process.env.STOP) process.on("SIGTERM", async () => {
  if (process.env.STOP === "never") return;
  if (process.env.STOP === "close") return held.once("close", () => process.exit(0)).end();
  server.close();
  await fetch(upstream, fixed ? { signal: AbortSignal.timeout(1000) } : {}).catch(() => {});
  process.exit(0);
});
