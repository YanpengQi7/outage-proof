// server.mjs with both mistakes repaired.
import http from "node:http";
const WAREHOUSE = process.env.WAREHOUSE;

const getStock = async () => (await fetch(`${WAREHOUSE}/stock`, { signal: AbortSignal.timeout(2000) })).text();
const recordView = async () => { await fetch(`${WAREHOUSE}/views`, { method: "POST" }); };

http.createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { "content-type": "text/html" }); res.end(body); };
  if (req.url === "/") return send(200, '<a href="/product">Product</a> <a href="/cart">Cart</a> <a href="/about">About</a>');
  if (req.url === "/about") return send(200, "About us");
  if (req.url === "/product") {
    recordView().catch(error => console.error("view not recorded:", error.message));
    return send(200, "A nice mug");
  }
  if (req.url === "/cart") {
    try { return send(200, `In stock: ${await getStock()}`); } catch { return send(503, "Try again soon"); }
  }
  send(404, "Not found");
}).listen(process.env.PORT ?? 3000);
