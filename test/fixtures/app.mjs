// FIXED=1 is the repaired version of the same app.
import http from "node:http";
const upstream = process.env.UPSTREAM, fixed = process.env.FIXED === "1";
async function forgotten() { await fetch(upstream); }
let active = 0; const waiting = [];
const pool = async fn => { if (active >= 10) await new Promise(r => waiting.push(r)); active++; try { return await fn(); } finally { active--; waiting.shift()?.(); } };
http.createServer(async (req, res) => {
  const send = (status, body) => { res.statusCode = status; res.end(body); };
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
  if (req.url === "/forgotten") { const p = forgotten(); if (fixed) p.catch(() => {}); return send(200, "ok"); }
  if (req.url === "/late") {
    // Answers at once; the background failure ends the process a little later.
    fetch(upstream).catch(error => { if (!fixed) setTimeout(() => { throw error; }, 1200); });
    return send(200, "ok");
  }
  return fixed ? send(200, "static") : pool(async () => send(200, "static"));
}).listen(process.env.PORT);
