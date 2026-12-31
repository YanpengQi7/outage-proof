import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { candidates, choose, examples, replacesNodeOptions, scanComparisons, scanSource, scanWrites, startCommand, writeCandidates } from "../src/detect.mjs";

/** Paths found in an app made of these files. */
function scan(files, find = scanSource) {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-scan-"));
  try {
    for (const [name, source] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), source); }
    return candidates(find(cwd)).sort();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

test("finds the file routes of a Next.js app, its home page included", () => {
  const app = { "app/layout.tsx": "", "app/page.tsx": "", "app/(shop)/cart/page.tsx": "", "app/api/items/route.ts": "", "app/items/[id]/page.tsx": "" };
  const expected = ["/", "/api/items", "/cart", "/items/1"];
  assert.deepEqual(scan(app), expected);
  assert.deepEqual(scan(Object.fromEntries(Object.entries(app).map(([k, v]) => [`src/${k}`, v]))), expected);
  assert.deepEqual(scan({ "app/(shop)/page.js": "" }), ["/"]);
  assert.deepEqual(scan({ "pages/index.js": "", "pages/_app.js": "", "pages/api/items.js": "" }), ["/", "/api/items"]);
});
test("finds routes behind a prefix that the router is given", () => {
  const koa = scan({ "server.js": 'const r = new Router({ prefix: "/api/v1" }); r.get("/hits", hits).get("/users/:id", user);' });
  assert.ok(koa.includes("/api/v1/hits") && koa.includes("/api/v1/users/1"), koa.join());
  const hono = scan({ "routes/hits.js": 'export const hits = new Hono(); hits.get("/hits", h); hits.get("/", all); hits.get("/users/:id{[0-9]+}", h);', "index.js": 'const app = new Hono().basePath("/api"); app.route("/v1", hits);' });
  for (const path of ["/hits", "/api/v1/hits", "/api/v1", "/api/v1/users/1"]) assert.ok(hono.includes(path), `${path} is not in ${hono}`);
});
test("does not put a prefix in front of a path that looks destructive", () => {
  assert.deepEqual(scan({ "a.js": 'r.get("/logout", x)', "b.js": 'app.use("/reset", r); r.get("/ok", x)' }), ["/ok"]);
});
test("finds the paths that a server without a framework compares with the request", () => {
  const found = source => scan({ "server.js": source }, scanComparisons);
  for (const [source, ...paths] of [
    ['if (req.url === "/a") a(); else if (req.url == \'/b\') b(); if ("/c" === req.url) c(); if (req.url !== "/d") return;', "/a", "/b", "/c", "/d"],
    ['const { pathname } = new URL(req.url, "http://x"); if (pathname === "/a" && req.method === "GET") a(); if (new URL(req.url, "http://x").pathname === "/b") b();', "/a", "/b"],
    ['if (req.url?.split("?")[0] === "/a") a(); const path = req.url.split("?")[0]; if (path === "/b") b();', "/a", "/b"],
    ['if (req.url.startsWith("/users/")) user(); if (url.pathname.startsWith("/items")) items();', "/items", "/users/1"],
    ['switch (req.url) { case "/a": case "/b": return b(); }', "/a", "/b"],
    ['switch (`${req.method} ${url.pathname}`) { case "GET /a": return a(); case "POST /b": return b(); }', "/a"],
    ['const handlers = { "/a": a, "GET /b": b, "POST /c": c, "/d"(req, res) {} }; handlers[req.url]?.(req, res);', "/a", "/b", "/d"],
  ]) assert.deepEqual(found(source), paths, source);
  // Another method than GET, a path that looks destructive, and strings that are no paths of a request.
  for (const source of [
    'if (req.method === "POST" && req.url === "/pay") pay(); if (req.url === "/pay" &&\n  req.method === "DELETE") pay();', 'if (req.url === "/logout") out();',
    'import a from "/opt/a.js"; const path = "/tmp/x"; fs.readFile("/etc/hosts"); if (filePath === "/index.html") b(); fetch(`${url}/orders`);',
    'if (url === "https://example.com/a") b(); const url = "/a"; const files = { "/a": 1 }; switch (kind) { case "/a": b(); }',
  ]) assert.deepEqual(found(source), [], source);
});
test("finds compared paths in regular expressions, lists and names", () => {
  const found = source => scan({ "server.js": source }, scanComparisons);
  for (const [source, ...paths] of [
    ['if (/^\\/users\\/(\\d+)$/.test(req.url)) a(); const m = url.pathname.match(/^\\/items\\/([^/]+)\\/?$/); if (/^\\/(b|c)$/.exec(pathname)) b();', "/b", "/c", "/items/1", "/users/1"],
    ['const USER = /^\\/users\\/(?<id>[a-f0-9]{4})$/i; const ITEM = /^\\/items/; const m = USER.exec(req.url); if (pathname.match(ITEM)) b();', "/items", "/users/1111"],
    ['if (["/a", "/b"].includes(req.url)) a(); const LIST = ["/c"], other = ["/no"]; if (LIST.includes(pathname)) b();', "/a", "/b", "/c"],
    ['const PAGES: Set<string> = new Set([\n  "/a",\n  "/b",\n]); const map = new Map([["/c", () => ["/no"]], ["/d", d]]); if (PAGES.has(pathname)) a(); map.get(pathname)?.();', "/a", "/b", "/c", "/d"],
    ['const A = "/a"; const PATHS = { b: "/b", c: "/c", d: "/no" }; if (req.url === A || PATHS.b === pathname) a(); switch (pathname) { case PATHS.c: c(); }', "/a", "/b", "/c"],
    ['const routes = [{ method: "GET", path: "/a", run: a }, { method: "POST", path: "/pay" }, { path: "/pay", method: "DELETE" }]; routes.find(r => r.path === pathname);', "/a"],
    ['const routes = [{ method: "GET", pattern: /^\\/a\\/(\\w+)$/ }, { method: "POST", pattern: /^\\/pay$/ }]; for (const route of routes) route.pattern.exec(pathname);', "/a/1"],
  ]) assert.deepEqual(found(source), paths, source);
  for (const source of [
    'const A = "/pay"; if (req.method === "POST" && req.url === A) pay(); if (req.method === "POST" && ["/pay"].includes(req.url)) pay(); if (req.method === "PUT" && /^\\/pay$/.test(req.url)) pay();',
    'const OUT = "/logout"; if (req.url === OUT || /^\\/(delete|reset)\\/(\\d+)$/.test(req.url) || ["/purge"].includes(req.url)) out();',
    'const FILES = ["/etc/hosts"], A = "/tmp/a"; if (FILES.includes(file) || /^\\/tmp/.test(name) || file === A) b(); if (/\\.css$/.test(req.url)) c();',
  ]) assert.deepEqual(found(source), [], source);
});
test("takes a compared path that looks like an action only if it is compared as text or for GET", () => {
  const found = (source, hasRoutes) => scan({ "server.js": source }, cwd => scanComparisons(cwd, hasRoutes));
  const source = `if (req.path === "/send-mails") a(); if (/^\\/orders\\/(\\d+)\\/(cancel|items)$/.test(req.path)) b(); if (["/pay", "/payments"].includes(req.path)) c();
    if (req.method === "GET" && ["/verify"].includes(req.path)) d(); if (req.method !== "GET" && ["/seed"].includes(req.path)) e();`;
  assert.deepEqual(found(source, false), ["/orders/1/items", "/payments", "/send-mails", "/verify"]);
  assert.deepEqual(found(source, true), ["/orders/1/items", "/payments", "/verify"]);
});
test("makes a path only from a regular expression that it understands", () => {
  for (const [pattern, ...paths] of [
    [/^\/a(?:\/(\d+))?\/?$/, "/a"], [/^\/v[12]\/(a|b)\.json$/, "/v1/a.json", "/v1/b.json"], [/^\/files\/(.*)$/, "/files/1"], [/^\/[a-z]{2,3}\/x+$/, "/aa/x"],
    [/^\/(?!api)\w+$/], [/^\/(a)\/\1$/], [/^\/a\b/], [/\/a$/], [/^(GET|POST) \/a$/],
  ]) assert.deepEqual(examples(String(pattern)), paths, String(pattern));
});
test("finds requests with another method, to suggest them", () => {
  const writes = (files, given) => { let found; scan(files, cwd => { found = scanWrites(cwd); return []; }); return { sure: writeCandidates(found.sure, given), unsure: writeCandidates(found.unsure, given) }; };
  for (const [files, ...sure] of [
    [{ "a.js": 'const r = new Router({ prefix: "/v1" }); r.post("/orders/:id", x); r.delete("/orders", x); await api.post("/charge"); axios.post("/charge");' }, "POST /v1/orders/1"],
    [{ "orders.js": 'export const orders = new Hono(); orders.put("/", x);', "index.js": 'app.route("/api/orders", orders);' }, "PUT /api/orders"],
    [{ "a.js": 'if (req.method === "POST" && req.url === "/orders") a(); if (req.method === "POST" && req.url === "/logout") b(); if (req.method === "DELETE" && req.url === "/x") c();' }, "POST /orders"],
    [{ "a.js": 'const routes = { "GET /a": a, "PATCH /b": b }; routes[`${req.method} ${req.url}`]();' }, "PATCH /b"],
    [{ "app/api/orders/route.ts": "export async function POST() {}", "app/api/items/route.ts": "export async function GET() {}" }, "POST /api/orders"],
  ]) assert.deepEqual(writes(files).sure, sure, JSON.stringify(files));
  const nested = { "a.js": 'if (req.method !== "POST") { return no(); } if (req.url === "/orders") { a(); }' };
  assert.deepEqual(writes(nested), { sure: [], unsure: ["POST /orders"] });
  assert.deepEqual(writes(nested, ['POST /orders {"item":1}']).unsure, []);
});
test("reads a file with a very long word or gap without a delay", () => {
  scan({ "a.js": `const image = "${"abcdef0123".repeat(29_000)}"; app.post("/orders", x);`, "b.js": " ".repeat(290_000) }, cwd => {
    const began = Date.now();
    assert.deepEqual(scanWrites(cwd).sure, ["POST /orders"]);
    assert.ok(Date.now() - began < 5000);
    return [];
  });
});
test("records the full paths that Fastify gives to its router", () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-routes-"));
  try {
    mkdirSync(join(cwd, "node_modules/find-my-way"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/find-my-way/index.js"), "module.exports = class Router { on() {} };");
    const routes = JSON.stringify(fileURLToPath(new URL("../src/routes.cjs", import.meta.url)));
    writeFileSync(join(cwd, "app.cjs"), `const read = require(${routes})(); const Router = require("find-my-way"), r = new Router(); r.on("GET", "/v1/hits", {}, () => {}); r.on(["HEAD", "GET"], "/both", {}, () => {}); r.on("POST", "/v1/new", {}, () => {}); r.on(["GET", "POST"], "/both", {}, () => {}); console.log(JSON.stringify(read()));`);
    // POST alone is only suggested. A route for all methods is one for GET.
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [join(cwd, "app.cjs")], { encoding: "utf8" })), ["/v1/hits", "/both", "POST /v1/new"]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("sends someone in the root of a monorepo to one app", () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-start-")), start = pkg => { writeFileSync(join(cwd, "package.json"), JSON.stringify(pkg)); return () => startCommand(cwd); };
  try {
    assert.throws(start({ workspaces: ["packages/*"] }), /in the folder of one app/);
    assert.throws(start({}), /Pass the start command/);
    assert.equal(start({ workspaces: ["packages/*"], scripts: { start: "node api" } })(), "node api");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("records the routes of an Express app inside another, and paths given as a list", () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-routes-"));
  try {
    mkdirSync(join(cwd, "node_modules/express"), { recursive: true });
    // The parts of Express 5 that matter here: the router is a getter, and an app inside another is wrapped in a function.
    writeFileSync(join(cwd, "node_modules/express/index.js"), `function Router() { const r = () => {}; return Object.setPrototypeOf(r, Router.prototype); }
Router.prototype = Object.assign(Object.create(Function.prototype), { use() {}, route() { return { get() {} }; } });
const application = { set() {}, handle() {}, get(path) { this.router.route(path); }, use(path, f) { this.router.use(path, f.handle ? function mounted_app() {} : f); } };
module.exports = () => { const app = Object.assign(() => {}, application); let router; Object.defineProperty(app, "router", { get: () => router ??= new Router() }); return app; };
Object.assign(module.exports, { Router, application });`);
    const routes = JSON.stringify(fileURLToPath(new URL("../src/routes.cjs", import.meta.url)));
    writeFileSync(join(cwd, "app.cjs"), `const read = require(${routes})(); const express = require("express"), app = express(), inner = express(); inner.get(["/jobs", "/tasks"]); app.use("/ui", inner); app.get("/own"); console.log(JSON.stringify(read().sort()));`);
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [join(cwd, "app.cjs")], { encoding: "utf8" })), ["/own", "/ui/jobs", "/ui/tasks"]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("names the script to use when there is no start script", () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-start-"));
  try {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { dev: "tsx src/index.ts" } }));
    assert.throws(() => startCommand(cwd), /npx outage-proof -- npm run dev$/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("records the routes of a Koa router with its prefixes", () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-scan-")), routes = JSON.stringify(fileURLToPath(new URL("../src/routes.cjs", import.meta.url)));
  try {
    mkdirSync(join(cwd, "node_modules/koa"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/koa/index.js"), "module.exports = class Koa { use(f) { if (typeof f !== 'function') throw new TypeError(); return this; } };");
    // What @koa/router gives to the app. A middleware of the router has no methods.
    writeFileSync(join(cwd, "app.cjs"), `const read = require(${routes})(); const Koa = require("koa"), app = new Koa();
const stack = [{ path: "/api/articles", methods: ["HEAD", "GET"] }, { path: "/api/articles/:id", methods: ["HEAD", "GET"] }, { path: "/api/articles", methods: ["POST"] }, { path: "/api/orders", methods: ["POST"] }, { path: "([^/]*)", methods: [] }, { path: /x/, methods: ["GET"] }];
app.use(Object.assign(() => {}, { router: { stack } })).use(() => {}); console.log(JSON.stringify(read()));`);
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, ["app.cjs"], { cwd, encoding: "utf8" })), ["/api/articles", "/api/articles/:id", "POST /api/articles", "POST /api/orders"]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("notices a start command that sets NODE_OPTIONS, also in a script that it runs", () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-scan-"));
  try {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { serve: "cross-env NODE_OPTIONS=--no-deprecation next start", all: "npm run serve", loop: "npm run loop", test: "NODE_OPTIONS=--experimental-vm-modules jest" } }));
    for (const [start, expected] of [["NODE_OPTIONS='--a b' node x.js", true], ["npm run serve", true], ["yarn -s all", true], ["pnpm loop", false], ["node server.js", false], ["node test/serve.js", false]]) assert.equal(replacesNodeOptions(cwd, start), expected, start);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("chooses endpoints that may use a service of the app itself, next to others", () => {
  const probe = (path, ...maybe) => ({ path, healthy: true, status: 200, dependencies: [], maybe });
  assert.deepEqual(choose([..."abcdef"].map(p => probe(p)).concat(probe("db", "x"))).map(p => p.path), ["a", "db", "b", "c"]);
});
