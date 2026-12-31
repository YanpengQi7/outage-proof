// An app with several servers: metrics and a plain TCP server on fixed ports, and an API that may run in a process of its own.
import http from "node:http";
import net from "node:net";
const { METRICS, API, WEB, ROLE } = process.env, serve = answer => http.createServer(async (req, res) => { try { res.end(await answer(req.url)); } catch { res.statusCode = 503; res.end(); } });
const get = async url => { const r = await fetch(url, { signal: AbortSignal.timeout(1000) }); if (!r.ok) throw new Error(String(r.status)); return r.text(); };
if (process.env.SEARCH) {
  // Like detect-port: opens the port, asks which one it got, and closes it again.
  const probe = net.createServer(); await new Promise(r => probe.listen(API, r));
  const { port } = probe.address(); await new Promise(r => probe.close(r));
  serve(async () => await get(`http://127.0.0.1:${inner.address().port}/`) + await get(process.env.UPSTREAM)).listen(port);
  const inner = serve(() => "inner").listen(METRICS); // Called by the port that it says it has.
  // Not called RANDOM: that is a variable of bash, which is the sh of macOS and does not pass it on.
} else if (process.env.ANY_PORT) serve(() => get(process.env.UPSTREAM)).listen(20_000 + process.pid % 5000);
else if (ROLE !== "web" && !process.env.BOTH) {
  serve(() => "metrics").listen(METRICS);
  net.createServer(socket => socket.end()).listen(Number(METRICS) + 1);
  serve(() => get(process.env.UPSTREAM)).listen(API);
}
// Like Fastify on "localhost": a second server for the other address, with the port of the first one.
if (process.env.BOTH) {
  const answer = (_, res) => res.end("both"), first = http.createServer(answer).listen(API, "localhost", () => http.createServer(answer).on("error", () => {}).listen(first.address().port, "127.0.0.2"));
} else if (!process.env.SEARCH && !process.env.ANY_PORT)
// Later than the others, as after connecting to a database.
if (ROLE !== "api") setTimeout(() => serve(url => url === "/list" ? get(`http://localhost:${API}/`) : "home").listen(WEB || process.env.PORT), 200);
