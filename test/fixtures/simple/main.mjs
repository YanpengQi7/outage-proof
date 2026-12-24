import http from "node:http";
// The port is hard-coded on purpose.
http.createServer((req, res) => {
  if (process.env.NOT_READY) { res.statusCode = 503; return res.end(); }
  if (req.url === "/") { res.setHeader("content-type", "text/html"); return res.end('<a href="/orders">Orders</a> <a href="/about">About</a> <a href="/logout">Log out</a>'); }
  if (req.url === "/about") return res.end("about");
  if (req.url === "/logout") process.exit(3);
  if (req.url === "/orders") return void fetch(process.env.UPSTREAM).then(r => r.text()).then(t => res.end(t), error => {
    if (process.env.FIXED !== "1") throw error;
    res.statusCode = 503; res.end();
  });
  res.statusCode = 404; res.end();
}).listen(3000);
