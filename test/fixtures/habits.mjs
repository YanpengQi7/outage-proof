// Ways in which large apps use a service, chosen with HABIT.
import { appendFileSync } from "node:fs";
import http from "node:http";
const habit = process.env.HABIT, ask = () => fetch(process.env.UPSTREAM).then(r => r.text());
// The app asks the service again and again, whatever the endpoints do.
if (habit === "poll") setInterval(() => ask().catch(() => {}), 900);
// A check for updates, once.
if (habit === "update") setTimeout(() => ask().catch(() => {}), 2500);
// A line that the tool sees only half of, because the system writes a large file in pieces.
if (habit === "write") setInterval(() => {
  const file = `${process.env.OUTAGE_PROOF_DIR}/events.jsonl`;
  appendFileSync(file, '{"t":1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150); appendFileSync(file, ',"type":"other"}\n');
}, 300);
// It listens at once, but answers only after it has started. It does not start again.
const started = habit === "boot" ? new Promise(r => setTimeout(r, 3000)).then(ask) : undefined;
started?.catch(() => {});
let connected, kept;
http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://app");
  try {
    await started;
    // The first request connects, whichever it is.
    if (habit === "connect") await (connected ??= ask().catch(error => { connected = undefined; throw error; }));
    if (pathname === "/" || pathname === "/a" || pathname === "/b" || pathname === "/c" || pathname === "/d") return res.end(pathname);
    if (pathname === "/stock") return res.end(await ask());
    if (pathname === "/kept") return res.end(kept ??= await ask());
    res.statusCode = 404; res.end();
  } catch { res.statusCode = 503; res.end(); }
}).listen(process.env.PORT);
