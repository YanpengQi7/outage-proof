import http from "node:http";
const library = { exports: {} };
process.dlopen(library, "/app/libquery_engine-test.so.node");
const engine = new library.exports.QueryEngine({ datamodel: 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}', env: process.env });
http.createServer(async (req, res) => {
  if (req.url !== "/users") return res.end("ok");
  try { res.end(await engine.query()); } catch { res.statusCode = 503; res.end(); }
}).listen(process.env.PORT);
