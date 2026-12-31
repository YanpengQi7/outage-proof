// An app with several servers: metrics and a plain TCP server on fixed ports, and an API that may run in a process of its own.
import http from "node:http";
import net from "node:net";
const { METRICS, API, WEB, ROLE } = process.env, serve = answer => http.createServer(async (req, res) => { try { res.end(await answer(req.url)); } catch { res.statusCode = 503; res.end(); } });
const get = async url => { const r = await fetch(url, { signal: AbortSignal.timeout(1000) }); if (!r.ok) throw new Error(String(r.status)); return r.text(); };
if (ROLE !== "web" && !process.env.BOTH) {
  serve(() => "metrics").listen(METRICS);
  net.createServer(socket => socket.end()).listen(Number(METRICS) + 1);
  serve(() => get(process.env.UPSTREAM)).listen(API);
}
// Like Fastify on "localhost": a second server for the other address, with the port of the first one.
if (process.env.BOTH) {
  const answer = (_, res) => res.end("both"), first = http.createServer(answer).listen(API, "localhost", () => http.createServer(answer).on("error", () => {}).listen(first.address().port, "127.0.0.2"));
} else
// Later than the others, as after connecting to a database.
if (ROLE !== "api") setTimeout(() => serve(url => url === "/list" ? get(`http://localhost:${API}/`) : "home").listen(WEB || process.env.PORT), 200);
