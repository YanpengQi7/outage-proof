import assert from "node:assert/strict";
import http from "node:http";
import { describe, it as test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "../src/runner.mjs";

const cwd = fileURLToPath(new URL("./fixtures", import.meta.url));
async function check(port, fixed, probes) {
  const upstream = http.createServer((_, res) => res.end("42")).listen(0, "127.0.0.1");
  await new Promise(r => upstream.once("listening", r));
  try {
    const url = `http://127.0.0.1:${upstream.address().port}/`;
    return { key: `127.0.0.1:${upstream.address().port}`, report: await inspect({ cwd, port, probes, start: "exec node app.mjs", env: { UPSTREAM: url, FIXED: fixed ? "1" : "0" }, budgetMs: 7000, recoverMs: 1000, slowMs: 1500, load: 20, parallel: 3 }) };
  } finally { upstream.closeAllConnections(); upstream.close(); }
}
const kinds = (report, fault) => report.findings.filter(f => f.fault === fault).map(f => f.kind).sort();

describe("outage-proof", { concurrency: 5 }, () => {
test("maps dependencies and catches a hang that takes down unrelated endpoints", async () => {
  const { key, report } = await check(45110, false, ["/price", "/static"]);
  assert.deepEqual(report.map.probes.map(p => p.dependencies), [[key], []]);
  assert.match(report.map.sites[key][0], /app\.mjs/);
  assert.deepEqual(kinds(report, "hang"), ["collateral", "long_wait"]);
  assert.deepEqual(kinds(report, "down"), []);
});
test("catches a crash when the dependency refuses connections", async () => {
  const { report } = await check(45120, false, ["/boom", "/static"]);
  assert.deepEqual(kinds(report, "down"), ["crash"]);
  const { crash } = report.findings.find(f => f.kind === "crash");
  assert.equal(crash.kind, "unhandled_error_event");
  assert.match(crash.origin[0], /app\.mjs/);
});
test("names the code that left a promise unhandled", async () => {
  const { report } = await check(45150, false, ["/forgotten"]);
  const { crash } = report.findings.find(f => f.kind === "crash" && f.fault === "down");
  assert.equal(crash.kind, "unhandled_rejection");
  assert.match(crash.origin[0], /^forgotten .*app\.mjs/);
});
test("catches a crash that happens after the requests have finished", async () => {
  const { report } = await check(45140, false, ["/late"]);
  assert.deepEqual(kinds(report, "down"), ["crash"]);
});
test("reports nothing for the repaired app", async () => {
  const { report } = await check(45130, true, ["/price", "/boom", "/late", "/forgotten", "/static"]);
  assert.deepEqual(report.map.probes.map(p => p.healthy), [true, true, true, true, true]);
  assert.deepEqual(report.findings, []);
});
});
