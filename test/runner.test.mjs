import assert from "node:assert/strict";
import http from "node:http";
import { describe, it as test } from "node:test";
import { fileURLToPath } from "node:url";
import { freePorts } from "../src/detect.mjs";
import { copies, inspect } from "../src/runner.mjs";

const cwd = fileURLToPath(new URL("./fixtures", import.meta.url));
async function check(port, fixed, probes, { env, ...options } = {}) {
  const upstream = http.createServer((_, res) => res.end("42")).listen(0, "127.0.0.1");
  await new Promise(r => upstream.once("listening", r));
  try {
    const url = `http://127.0.0.1:${upstream.address().port}/`;
    return { key: `127.0.0.1:${upstream.address().port}`, report: await inspect({ cwd, port, probes, start: "exec node app.mjs", env: { UPSTREAM: url, FIXED: fixed ? "1" : "0", ...env }, stopMs: 3000, budgetMs: 7000, recoverMs: 1000, slowMs: 1500, load: 20, parallel: 3, ...options }) };
  } finally { upstream.closeAllConnections(); upstream.close(); }
}
const kinds = (report, fault) => report.findings.filter(f => f.fault === fault).map(f => f.kind).sort();

describe("outage-proof", { concurrency: 5 }, () => {
test("picks ports that outgoing connections do not use", async () => {
  for (let i = 0; i < 20; i++) { const base = await freePorts(5); assert.ok(base >= 1024 && base + 5 <= 32_768, String(base)); }
});
test("maps dependencies and catches a hang that takes down unrelated endpoints", async () => {
  const { key, report } = await check(26110, false, ["/price", "/static"]);
  assert.deepEqual(report.map.probes.map(p => p.dependencies), [[key], []]);
  assert.match(report.map.sites[key][0], /app\.mjs/);
  assert.deepEqual(kinds(report, "hang"), ["collateral", "long_wait"]);
  assert.deepEqual(kinds(report, "down"), []);
});
test("catches a crash when the dependency refuses connections", async () => {
  const { report } = await check(26120, false, ["/boom", "/static"]);
  assert.deepEqual(kinds(report, "down"), ["crash"]);
  const { crash } = report.findings.find(f => f.kind === "crash");
  assert.equal(crash.kind, "unhandled_error_event");
  assert.match(crash.origin[0], /app\.mjs/);
});
test("names the code that left a promise unhandled", async () => {
  const { report } = await check(26150, false, ["/forgotten"]);
  const { crash } = report.findings.find(f => f.kind === "crash" && f.fault === "down");
  assert.equal(crash.kind, "unhandled_rejection");
  assert.match(crash.origin[0], /^forgotten .*app\.mjs/);
});
test("catches a crash that happens after the requests have finished", async () => {
  const { report } = await check(26140, false, ["/late"]);
  assert.deepEqual(kinds(report, "down"), ["crash"]);
});
test("catches an app that waits for a silent dependency when it shuts down", async () => {
  const { report } = await check(26160, false, ["/price"], { env: { STOP: "save" }, faults: ["stop"] });
  assert.ok(report.map.stopMs < 3000);
  assert.deepEqual(kinds(report, "stop"), ["stuck_shutdown"]);
});
test("a silent dependency does not answer when the app closes its connection", async () => {
  const { report } = await check(26190, false, ["/held"], { env: { STOP: "close" }, faults: ["stop"] });
  assert.ok(report.map.stopMs < 3000);
  assert.deepEqual(kinds(report, "stop"), ["stuck_shutdown"]);
});
test("waits for an app that listens before it is ready", async () => {
  const { report } = await check(26200, false, ["/price"], { env: { STOP: "save", READY_MS: "3000" }, faults: ["stop"] });
  assert.deepEqual(report.map.probes.map(p => p.healthy), [true]);
  assert.deepEqual(kinds(report, "stop"), ["stuck_shutdown"]);
});
test("accepts a shutdown that gives up on a silent dependency", async () => {
  const { report } = await check(26170, true, ["/price"], { env: { STOP: "save" }, faults: ["stop"] });
  assert.equal(report.scenarios.length, 1);
  assert.deepEqual(report.findings, []);
});
test("does not test the shutdown of an app that ignores SIGTERM anyway", async () => {
  const { report } = await check(26180, false, ["/price"], { env: { STOP: "never" }, faults: ["stop"] });
  assert.equal(report.map.stopMs, undefined);
  assert.deepEqual(report.scenarios, []);
});
test("catches a crash that needs an open connection", async () => {
  const { report } = await check(26210, false, ["/pooled", "/static"], { faults: ["down"] });
  assert.deepEqual(kinds(report, "down"), ["crash"]);
  assert.match(report.findings[0].crash.origin[0], /app\.mjs/);
  assert.equal(report.findings[0].first, false);
});
test("catches an app that breaks only when its first connection fails", async () => {
  const { report } = await check(26220, false, ["/once"], { faults: ["down"] });
  assert.deepEqual(kinds(report, "down"), ["no_recovery"]);
  assert.equal(report.findings[0].first, true);
});
test("does not blame a service on every endpoint when the app connects after it listens", async () => {
  const { key, report } = await check(26230, false, ["/price", "/static"], { env: { LATE_MS: "700" }, faults: ["hang"], confirm: false });
  assert.deepEqual(report.map.background, [key]);
  assert.deepEqual(report.map.probes.map(p => p.dependencies), [[key], []]);
  assert.deepEqual(kinds(report, "hang"), ["collateral", "long_wait"]);
});
test("waits for an app that is not ready when it looks for endpoints", async () => {
  const { report } = await check(26240, false, undefined, { env: { READY_MS: "3000" }, faults: ["down"] });
  assert.deepEqual(report.map.probes.map(p => [p.path, p.status]), [["/", 200]]);
});
test("tests a service that no endpoint uses", async () => {
  const { key, report } = await check(26250, false, ["/static"], { env: { SUBSCRIBE: "1" }, faults: ["down", "stop"] });
  assert.deepEqual(report.map.probes[0].dependencies, []);
  assert.deepEqual(report.scenarios.map(s => [s.dependency, s.fault]), [[key, "down"], [key, "stop"]]);
  assert.deepEqual(kinds(report, "down"), ["crash"]);
});
test("tells a crash while the service is silent from one after its connections are dropped", async () => {
  const [silent, dropped] = await Promise.all([check(26260, false, ["/impatient"], { faults: ["hang"] }), check(26270, false, ["/boom"], { faults: ["hang"] })]);
  assert.deepEqual([kinds(silent.report, "hang"), silent.report.findings[0].dropped], [["crash"], false]);
  assert.deepEqual([kinds(dropped.report, "hang"), dropped.report.findings.find(f => f.kind === "crash").dropped], [["crash"], true]);
});
test("catches crashed workers of a cluster that replaces them", async () => {
  const start = "exec node cluster.mjs", options = { faults: ["down"], start, recoverMs: 5000 };
  const [broken, fixed] = await Promise.all([check(26280, false, ["/pooled", "/static"], options), check(26290, true, ["/pooled", "/static"], options)]);
  assert.deepEqual(kinds(broken.report, "down"), ["crash"]);
  const [finding] = broken.report.findings;
  assert.equal(finding.worker, true);
  assert.match(finding.crash.origin[0], /app\.mjs/);
  assert.deepEqual(fixed.report.findings, []);
});
test("names the code that ended the process on purpose", async () => {
  const { report } = await check(26300, false, ["/giveup"], { faults: ["down"] });
  const { crash } = report.findings.find(f => f.kind === "crash");
  assert.equal(crash.kind, "process_exit");
  assert.equal(crash.message, "process.exit(3)");
  assert.match(crash.origin[0], /^giveUp .*app\.mjs/);
});
test("catches requests that wait while a service refuses connections", async () => {
  const { report } = await check(26310, false, ["/retry"], { faults: ["down"] });
  assert.deepEqual(kinds(report, "down"), ["long_wait"]);
});
test("catches a page that asks for a login after the service is back", async () => {
  const reports = await Promise.all([[26320, "status"], [26330, "redirect"]].map(([port, LOGIN]) => check(port, false, ["/session", "/static"], { env: { LOGIN }, faults: ["down"] })));
  for (const { report } of reports) {
    assert.deepEqual(kinds(report, "down"), ["no_recovery"]);
    assert.deepEqual(report.findings[0].paths, ["/session"]);
  }
});
test("does not blame a service for answers that change by themselves or for a rate limit", async () => {
  const { report } = await check(26340, true, ["/once-only", "/limited"], { faults: ["down"] });
  assert.deepEqual(report.findings, []);
});
test("catches a client that gives up only in a longer outage", async () => {
  const run = (port, fixed, outageMs) => check(port, fixed, ["/reconnect"], { faults: ["down"], outageMs });
  const [short, long, repaired] = await Promise.all([run(26350, false, 3000), run(26360, false, 10_000), run(26370, true, 10_000)]);
  assert.deepEqual(kinds(short.report, "down"), []);
  assert.deepEqual(kinds(long.report, "down"), ["no_recovery"]);
  assert.deepEqual(kinds(repaired.report, "down"), []);
});
test("leaves a core free", () => { assert.deepEqual([1, 2, 4, 16].map(copies), [1, 1, 3, 4]); });
test("reports nothing for the repaired app", async () => {
  const { report } = await check(26130, true, ["/price", "/boom", "/late", "/forgotten", "/pooled", "/once", "/giveup", "/retry", "/session", "/static"], { env: { SUBSCRIBE: "1" } });
  assert.ok(report.map.probes.every(p => p.healthy));
  assert.deepEqual(report.findings, []);
});
});
