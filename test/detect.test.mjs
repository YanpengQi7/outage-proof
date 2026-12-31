import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { candidates, scanSource, startCommand } from "../src/detect.mjs";

/** Paths found in an app made of these files. */
function scan(files) {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-scan-"));
  try {
    for (const [name, source] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), source); }
    return candidates(scanSource(cwd)).sort();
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
test("records the full paths that Fastify gives to its router", () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-routes-"));
  try {
    mkdirSync(join(cwd, "node_modules/find-my-way"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/find-my-way/index.js"), "module.exports = class Router { on() {} };");
    const routes = JSON.stringify(fileURLToPath(new URL("../src/routes.cjs", import.meta.url)));
    writeFileSync(join(cwd, "app.cjs"), `const read = require(${routes})(); const Router = require("find-my-way"), r = new Router(); r.on("GET", "/v1/hits", {}, () => {}); r.on(["HEAD", "GET"], "/both", {}, () => {}); r.on("POST", "/v1/new", {}, () => {}); console.log(JSON.stringify(read()));`);
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [join(cwd, "app.cjs")], { encoding: "utf8" })), ["/v1/hits", "/both"]);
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
