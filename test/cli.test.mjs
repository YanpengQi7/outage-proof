import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it as test } from "node:test";
import { fileURLToPath } from "node:url";
import { freePorts } from "../src/detect.mjs";

const here = p => fileURLToPath(new URL(p, import.meta.url));
/** Calls use(run, cwd) with a copy of the simple app and an upstream for it. */
async function withApp(use) {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-cli-"));
  cpSync(here("./fixtures/simple"), cwd, { recursive: true });
  const upstream = http.createServer((_, res) => res.end("42")).listen(0, "127.0.0.1");
  await new Promise(r => upstream.once("listening", r));
  const run = (args, env) => new Promise(r => execFile(process.execPath, [here("../src/cli.mjs"), ...args], { cwd, env: { ...process.env, NO_COLOR: "1", UPSTREAM: `http://127.0.0.1:${upstream.address().port}/`, ...env } }, (error, stdout, stderr) => r({ code: error?.code ?? 0, text: stdout + stderr })));
  try { await use(run, cwd); } finally { upstream.closeAllConnections(); upstream.close(); rmSync(cwd, { recursive: true, force: true }); }
}

describe("command line", { concurrency: 3 }, () => {
test("finds everything itself, then confirms the fix on the second run", () => withApp(async (run, cwd) => {
  const broken = await run(["--faults", "down"], { FIXED: "0" });
  assert.equal(broken.code, 1, broken.text);
  assert.match(broken.text, /goes down, the whole app crashes/);
  assert.doesNotMatch(broken.text, /logout/);
  assert.match(readFileSync(join(cwd, ".outage-proof/fix.md"), "utf8"), /main\.mjs/);
  const fixed = await run(["--faults", "down"], { FIXED: "1" });
  assert.equal(fixed.code, 0, fixed.text);
  assert.match(fixed.text, /fixed .*the whole app crashes/);
  assert.ok(existsSync(join(cwd, ".outage-proof/report.json")));
}));
test("says that no endpoint answered, and looks for endpoints again next time", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "options.json"), JSON.stringify({ readyMs: 1000 }));
  const args = ["--faults", "down", "--config", "options.json"];
  const none = await run(args, { NOT_READY: "1" });
  assert.equal(none.code, 2, none.text);
  assert.match(none.text, /Nothing was tested: no endpoint answered normally[^]*npx outage-proof --faults down --config options.json --path \/about\n/);
  // Version 0.2.1 saved such a run too.
  mkdirSync(join(cwd, ".outage-proof"), { recursive: true });
  writeFileSync(join(cwd, ".outage-proof/report.json"), JSON.stringify({ version: 1, map: { probes: [] }, scenarios: [], findings: [] }));
  const later = await run(args, { FIXED: "1" });
  assert.match(later.text, /found {2}3 endpoints/);
  assert.equal(later.code, 0, later.text);
}));
test("finds prefixed endpoints, skips a page that answers every path, and tests an endpoint added since the last run", () => withApp(async (run, cwd) => {
  const app = more => writeFileSync(join(cwd, "main.mjs"), `import http from "node:http";
const r = { prefix: "/api", routes: {}, get(path, f) { this.routes[this.prefix + path] = f; } };
r.get("/stock", async () => (await fetch(process.env.UPSTREAM, { signal: AbortSignal.timeout(1000) })).text());
r.get("/about", async () => "about us");
${more}
http.createServer(async (req, res) => { try { res.end(await (r.routes[req.url] ?? (() => "<html>any page</html>"))()); } catch { res.statusCode = 503; res.end(); } }).listen(process.env.PORT);
`);
  app("");
  const first = await run(["--faults", "down"]);
  assert.equal(first.code, 0, first.text);
  assert.match(first.text, /found {2}3 endpoints to test\n/);
  assert.match(first.text, /\/api\/stock 200 {2}uses 127/);
  app('r.get("/added", async () => { fetch(process.env.UPSTREAM); return "ok"; });');
  const second = await run(["--faults", "down"]);
  assert.match(second.text, /found {2}4 endpoints to test, 1 of them new/);
  assert.equal(second.code, 1, second.text);
  // Paths given by hand stay the only ones.
  await run(["--fresh", "--faults", "down", "--path", "/api/about"]);
  assert.match((await run(["--faults", "down"])).text, /found {2}1 endpoint to test\n/);
}));
test("tests a server without a framework, whose paths are only comparisons", () => withApp(async (run, cwd) => {
  const app = more => writeFileSync(join(cwd, "main.mjs"), `import http from "node:http";
${more}
http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://x");
  if (req.method !== "GET") process.exit(3);
  if (pathname === "/orders") { try { return res.end(await (await fetch(process.env.UPSTREAM)).text()); } catch { res.statusCode = 503; return res.end(); } }
  if (pathname === "/middleware") return res.end("only a comparison");
  res.statusCode = 404; res.end();
}).listen(process.env.PORT);`);
  app("");
  const { code, text } = await run(["--fresh", "--faults", "down"]);
  assert.match(text, /found {2}2 endpoints to test\n +\/orders 200 {2}uses 127[^]*\/middleware 200/);
  assert.equal(code, 0, text);
  // In an app with routes, only comparisons that use a service count.
  app('const router = { get() {} }; router.get("/orders", () => {});');
  assert.match((await run(["--fresh", "--faults", "down"])).text, /found {2}1 endpoint to test\n +\/orders 200/);
  app('const router = { get() {} }; router.get("/middleware", () => {});');
  assert.match((await run(["--fresh", "--faults", "down"])).text, /found {2}2 endpoints to test\n +\/middleware 200 [^]*\/orders 200 {2}uses 127/);
}));
test("suggests a POST request with its real path, but does not send it", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "main.mjs"), `import http from "node:http"; import { appendFileSync } from "node:fs";
http.createServer(async (req, res) => {
  appendFileSync("methods", req.method + " ");
  if (req.url === "/health") return res.end("ok");
  if (req.method === "POST" && req.url === "/orders") { await fetch(process.env.UPSTREAM).catch(() => {}); return res.end("ordered"); }
  res.statusCode = 404; res.end();
}).listen(process.env.PORT);`);
  const { code, text } = await run(["--faults", "down"]);
  assert.equal(code, 2, text);
  assert.ok(text.includes(`\n  npx outage-proof --faults down --path 'POST /orders {"item":1}'\n`), text);
  assert.match(readFileSync(join(cwd, "methods"), "utf8"), /^(GET )+$/);
  const pasted = await run(["--faults", "down", "--path", 'POST /orders {"item":1}']);
  assert.match(pasted.text, /POST \/orders \{"item":1\} 200 {2}uses 127/);
  assert.equal(pasted.code, 0, pasted.text);
}));
test("ends with a command to paste when it found nothing to test", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "main.mjs"), 'import http from "node:http"; http.createServer((_, res) => res.end("ok")).listen(process.env.PORT);');
  const { code, text } = await run(["--faults=down", "--header", "x-key: it's secret", "--", "KIND='a b' node main.mjs"]);
  assert.equal(code, 2, text);
  assert.match(text, /Nothing was tested: these endpoints did not make the app connect/);
  assert.ok(text.includes(`\n  npx outage-proof --faults down --header 'x-key: ...' --path /your-endpoint -- 'KIND='\\''a b'\\'' node main.mjs'\n`), text);
  assert.doesNotMatch(text, /secret|copes|No problems/);
}));
test("does not call a problem fixed when the endpoint now needs a login, or when another one is tested", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "main.mjs"), `import http from "node:http";
http.createServer(async (req, res) => {
  if (req.url === "/") { res.writeHead(307, { location: "/orders" }); return res.end(); }
  if (req.url === "/other") return res.end(await (await fetch(process.env.UPSTREAM, { signal: AbortSignal.timeout(1000) }).catch(() => new Response("away"))).text());
  if (req.url !== "/orders" || !req.headers.authorization) { res.statusCode = req.url === "/orders" ? 401 : 404; return res.end(); }
  fetch(process.env.UPSTREAM).then(() => res.end("ok"));
}).listen(process.env.PORT);`);
  const args = ["--faults", "down"];
  const first = await run([...args, "--header", "authorization: secret"]);
  assert.match(first.text, /\/ 307[^]*\/orders 200 {2}uses 127[^]*the whole app crashes/);
  const elsewhere = await run([...args, "--path", "/other"]);
  assert.match(elsewhere.text, /not tested +127[^]*No problems found/);
  assert.doesNotMatch(elsewhere.text, /no longer works|fixed/);
  assert.equal(elsewhere.code, 0, elsewhere.text);
  await run([...args, "--fresh", "--header", "authorization: secret"]);
  const forgotten = await run(args);
  assert.match(forgotten.text, /not tested +127[^]*no longer works \/orders \(401\)\. Add the login with --header/);
  assert.doesNotMatch(forgotten.text, /fixed|No problems/);
  assert.match(readFileSync(join(cwd, ".outage-proof/fix.md"), "utf8"), /the whole app crashes/);
  assert.notEqual(forgotten.code, 0);
  assert.match((await run([...args, "--fresh"])).text, /need a login: \/orders\. Add one with --header/);
}));
test("says which service was not running", () => withApp(async (run, cwd) => {
  const port = await freePorts(1), env = { UPSTREAM: `http://127.0.0.1:${port}/`, FIXED: "1" };
  writeFileSync(join(cwd, "main.mjs"), `import http from "node:http";
http.createServer(async (req, res) => { try { res.end(req.url === "/stock" ? await (await fetch(process.env.UPSTREAM)).text() : '<a href="/stock">Stock</a>'); } catch { res.statusCode = 503; res.end(); } }).listen(process.env.PORT);`);
  const partly = await run(["--faults=down"], env);
  assert.equal(partly.code, 2, partly.text);
  assert.match(partly.text, new RegExp(`could not reach 127\\.0\\.0\\.1:${port} \\(ECONNREFUSED\\)`));
  assert.match(partly.text, /fail without an outage: \/stock \(503\)/);
  assert.match(partly.text, /Nothing was tested/);
  writeFileSync(join(cwd, "main.mjs"), 'await fetch(process.env.UPSTREAM);');
  const ended = await run([], env);
  assert.equal(ended.code, 2, ended.text);
  assert.match(ended.text, new RegExp(`exited \\(code 1\\)[^]*could not reach 127\\.0\\.0\\.1:${port}[^]*fetch failed`));
}));
test("sends the method and the body of a path, and says that a prestart script was not run", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { prestart: "node build.mjs", start: "node main.mjs" } }));
  writeFileSync(join(cwd, "main.mjs"), `import http from "node:http";
http.createServer(async (req, res) => { let body = ""; for await (const c of req) body += c; try { if (req.method !== "POST" || JSON.parse(body).item !== 1) throw 0; await fetch(process.env.UPSTREAM); res.end(); } catch { res.statusCode = 503; res.end(); } }).listen(process.env.PORT);`);
  const { code, text } = await run(["--faults", "down", "--path", 'POST /orders {"item":1}']);
  assert.match(text, /prestart script, which is not run/);
  assert.match(text, /POST \/orders \{"item":1\} 200 {2}uses 127/);
  assert.equal(code, 0, text);
}));
test("keeps what it found when the app stops starting halfway, but not as a complete run", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "main.mjs"), `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync("starts", "x");
if (readFileSync("starts", "utf8").length > Number(process.env.MOST ?? 100)) process.exit(7);
${readFileSync(join(cwd, "main.mjs"), "utf8")}`);
  const args = faults => ["--fresh", "--parallel", "1", "--path", "/orders", "--faults", faults], count = () => readFileSync(join(cwd, "starts"), "utf8").length;
  assert.equal((await run(args("down"))).code, 1);
  const saved = readFileSync(join(cwd, ".outage-proof/report.json"), "utf8"), first = count();
  rmSync(join(cwd, ".outage-proof/fix.md"));
  // The outage from before works again, and the app then does not start for the next one.
  const { code, text } = await run(args("down,hang"), { MOST: String(first * 2) });
  assert.equal(code, 2, text);
  assert.match(text, /goes down, the whole app crashes[^]*The run stopped early\. The outage above still counts\./);
  assert.match(text, /The app exited \(code 7\)/);
  assert.match(readFileSync(join(cwd, ".outage-proof/fix.md"), "utf8"), /main\.mjs/);
  assert.equal(readFileSync(join(cwd, ".outage-proof/report.json"), "utf8"), saved);
}));
test("gives each copy its own pm2, and names the app's own file when a library's source map hides the library", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "main.mjs"), `import { mkdirSync } from "node:fs"; import http from "node:http"; import { runInThisContext } from "node:vm";
mkdirSync(process.env.PM2_HOME);
globalThis.request = http.request;
const query = runInThisContext("(url, done) => new (class Driver { constructor() { request(url, done).on('error', () => done()).end(); } })", { filename: process.cwd() + "/src/driver/Library.ts" });
http.createServer((_, res) => query(process.env.UPSTREAM, () => res.end("ok"))).listen(process.env.PORT);`);
  const { code, text } = await run(["--faults", "down", "--path", "/"], { PM2_HOME: join(cwd, "pm2") });
  assert.equal(code, 0, text);
  const { sites } = JSON.parse(readFileSync(join(cwd, ".outage-proof/report.json"), "utf8")).map;
  assert.match(Object.values(sites).join(), /^main\.mjs|\(main\.mjs/);
}));
test("leaves nothing of the app's own pm2 behind", () => withApp(async (run, cwd) => {
  mkdirSync(join(cwd, "tmp"));
  // Like pm2, it goes to the background, and writes the environment of the app to its folder when it is stopped.
  writeFileSync(join(cwd, "pm2.cjs"), `const fs = require("node:fs"), dir = process.env.PM2_HOME; fs.mkdirSync(dir, { recursive: true });
process.on("SIGTERM", () => setTimeout(() => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + "/dump.pm2", JSON.stringify(process.env)); fs.rmSync(dir + "/pm2.pid", { force: true }); process.exit(); }, 400));
setTimeout(() => process.exit(), 60_000); fs.writeFileSync(dir + "/pm2.pid", String(process.pid));`);
  writeFileSync(join(cwd, "main.mjs"), `import { spawn } from "node:child_process"; import { existsSync } from "node:fs"; import http from "node:http";
spawn(process.execPath, ["pm2.cjs"], { detached: true, stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" } }).unref();
while (!existsSync(process.env.PM2_HOME + "/pm2.pid")) await new Promise(r => setTimeout(r, 20));
http.createServer((_, res) => http.get(process.env.UPSTREAM, () => res.end("ok")).on("error", () => res.end("ok"))).listen(process.env.PORT);`);
  const { code, text } = await run(["--faults", "down", "--path", "/"], { TMPDIR: join(cwd, "tmp") });
  assert.equal(code, 0, text);
  await new Promise(r => setTimeout(r, 600));
  assert.deepEqual(readdirSync(join(cwd, "tmp")), []);
}));
test("says that the app went to the background, and ends it", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "start.mjs"), `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const app = spawn(process.execPath, ["main.mjs"], { detached: true, stdio: "ignore" }); writeFileSync("pid", String(app.pid)); app.unref();`);
  const { code, text } = await run(["--", "node start.mjs"]), pid = Number(readFileSync(join(cwd, "pid"), "utf8"));
  assert.equal(code, 2, text);
  assert.match(text, /the app went on in the background[^]*npx outage-proof -- node server\.js/);
  for (let i = 0; i < 60; i++) { try { process.kill(pid, 0); } catch { return; } await new Promise(r => setTimeout(r, 50)); }
  process.kill(pid, "SIGKILL");
  assert.fail("The app is still running.");
}));
test("ends an app in the background with all its processes, also one that is started again at that moment", () => withApp(async (run, cwd) => {
  // It starts its worker again until it is ended itself.
  writeFileSync(join(cwd, "loader.mjs"), `import { fork } from "node:child_process"; process.on("SIGTERM", () => {});
(function start() { fork("worker.mjs").on("exit", () => setTimeout(start, 400)); })();`);
  writeFileSync(join(cwd, "worker.mjs"), `import { appendFileSync } from "node:fs"; setInterval(() => appendFileSync("alive", "."), 50); setTimeout(() => process.exit(), 15_000);`);
  writeFileSync(join(cwd, "start.mjs"), `import { spawn } from "node:child_process"; spawn(process.execPath, ["loader.mjs"], { detached: true, stdio: "ignore" }).unref();
setTimeout(() => {}, 1000);`);
  const { code, text } = await run(["--", "node start.mjs"]);
  assert.equal(code, 2, text);
  await new Promise(r => setTimeout(r, 2000));
  const before = readFileSync(join(cwd, "alive"), "utf8");
  await new Promise(r => setTimeout(r, 500));
  assert.equal(readFileSync(join(cwd, "alive"), "utf8"), before);
}));
test("does not report a crash when the start command waits for the app in the background and then ends", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "start.mjs"), `import { spawn } from "node:child_process"; spawn(process.execPath, ["main.mjs"], { detached: true, stdio: "ignore" }).unref();
while (!await fetch("http://127.0.0.1:" + process.env.PORT).catch(() => {})) await new Promise(r => setTimeout(r, 50));
setTimeout(() => {}, 1000);`);
  const { code, text } = await run(["--faults", "down", "--path", "/orders", "--", "node start.mjs"], { FIXED: "1" });
  assert.match(text, /the app went on in the background/);
  assert.equal(code, 2, text);
}));
test("says when no endpoint uses a service that the app connects to, and when the app was not seen at all", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "main.mjs"), `import http from "node:http";
setInterval(() => fetch(process.env.UPSTREAM).catch(() => {}), 500); await fetch(process.env.UPSTREAM);
http.createServer((_, res) => res.end("ok")).listen(process.env.PORT);`);
  const alone = await run(["--faults", "down"]);
  assert.match(alone.text, /No problems found\.\nBut none of these endpoints uses 127\.0\.0\.1:\d+, so/);
  assert.equal(alone.code, 0, alone.text);
  writeFileSync(join(cwd, "start.sh"), "NODE_OPTIONS= exec node main.mjs\n");
  const unseen = await run(["--fresh", "--faults", "down", "--", "sh start.sh"]);
  assert.match(unseen.text, /Nothing was tested[^]*started without outage-proof/);
  assert.equal(unseen.code, 2, unseen.text);
}));
test("prints its version", () => withApp(async run => {
  assert.equal((await run(["--version"])).text.trim(), JSON.parse(readFileSync(here("../package.json"), "utf8")).version);
}));
test("refuses an unknown fault or number", () => withApp(async run => {
  for (const [args, text] of [[["--faults", "dwon"], /Unknown fault: dwon/], [["--outage", "long"], /--outage needs a number/], [["--parallel", "0"], /--parallel needs a number/], [["--path", "orders"], /must start with "\/".*orders/], [["--header", "secret"], /--header needs a name and a value, [^]*\.\n$/]]) {
    const { code, text: output } = await run(args);
    assert.equal(code, 2, output);
    assert.match(output, text);
  }
}));
test("stops the copies of the app when it is interrupted", () => withApp(async (_, cwd) => {
  writeFileSync(join(cwd, "main.mjs"), 'import http from "node:http"; import { writeFileSync } from "node:fs"; writeFileSync("pid", String(process.pid)); http.createServer((_, res) => res.end("ok")).listen(process.env.PORT);');
  const tool = spawn(process.execPath, [here("../src/cli.mjs")], { cwd, stdio: "ignore" }), ended = new Promise(r => tool.once("exit", r));
  for (let i = 0; !existsSync(join(cwd, "pid")); i++) { assert.ok(i < 400 && tool.exitCode === null, "The app did not start."); await new Promise(r => setTimeout(r, 50)); }
  await new Promise(r => setTimeout(r, 300));
  tool.kill("SIGINT");
  assert.equal(await ended, 130);
  const pid = Number(readFileSync(join(cwd, "pid"), "utf8"));
  // Give the system a moment to clean up the process.
  for (let i = 0; i < 40; i++) { try { process.kill(pid, 0); } catch { return; } await new Promise(r => setTimeout(r, 50)); }
  assert.fail("The copy of the app is still running.");
}));
test("says that the app crashed only after the hung connections were dropped", () => withApp(async (run, cwd) => {
  writeFileSync(join(cwd, "options.json"), JSON.stringify({ budgetMs: 2000 }));
  const args = ["--faults", "hang", "--config", "options.json"], saved = join(cwd, ".outage-proof/report.json");
  const first = await run(args);
  assert.match(first.text, /stops answering and then drops its connections, the whole app crashes/);
  assert.match(readFileSync(join(cwd, ".outage-proof/fix.md"), "utf8"), /kept running while the dependency was silent/);
  // Version 0.2.1 did not record this, but its finding must not look fixed.
  const report = JSON.parse(readFileSync(saved, "utf8"));
  for (const f of report.findings) { delete f.dropped; delete f.first; }
  writeFileSync(saved, JSON.stringify(report));
  assert.match((await run(args)).text, /still broken .*the whole app crashes/);
}));
});
