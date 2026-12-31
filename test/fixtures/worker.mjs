// Once it is used, asks the upstream for work now and then, whatever its endpoints do.
import http from "node:http";
const ask = () => fetch(process.env.UPSTREAM, { signal: AbortSignal.timeout(1000) }).then(r => r.text()).catch(() => {});
let first, asked = 0;
http.createServer(async (req, res) => {
  // Connects once and keeps the result, like a client that connects at the first request.
  if (req.url === "/") {
    if (!first) setInterval(ask, 1500);
    await (first ??= fetch(process.env.UPSTREAM).then(r => r.text()).catch(() => {}));
    return res.end('<a href="/slow">Slow</a>');
  }
  // Long enough to be under way when the worker asks.
  if (req.url === "/slow") return void setTimeout(() => res.end("ok"), asked++ ? 20 : 2000);
  res.statusCode = 404; res.end();
}).listen(process.env.PORT);
