import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it as test } from "node:test";
import { fileURLToPath } from "node:url";
import { freePorts } from "../src/detect.mjs";
import { copies, inspect } from "../src/runner.mjs";

const cwd = fileURLToPath(new URL("./fixtures", import.meta.url));
async function check(port, fixed, probes, { env, tls, ...options } = {}) {
  const answer = (_, res) => res.end("42"), upstream = (tls ? https.createServer(tls, answer) : http.createServer(answer)).listen(0, "127.0.0.1");
  await new Promise(r => upstream.once("listening", r));
  try {
    const url = `${tls ? "https" : "http"}://127.0.0.1:${upstream.address().port}/`;
    return { key: `127.0.0.1:${upstream.address().port}`, report: await inspect({ cwd, port, probes, start: "exec node app.mjs", env: { UPSTREAM: url, FIXED: fixed ? "1" : "0", ...env }, stopMs: 3000, budgetMs: 7000, recoverMs: 1000, slowMs: 1500, load: 20, parallel: 3, ...options }) };
  } finally { upstream.closeAllConnections(); upstream.close(); }
}
/** The same, with options that need the address of the upstream. */
async function checkUrl(port, fixed, probes, options) {
  const upstream = http.createServer((_, res) => res.end("42")).listen(0, "127.0.0.1");
  await new Promise(r => upstream.once("listening", r));
  const key = `127.0.0.1:${upstream.address().port}`;
  try { return { key, report: (await check(port, fixed, probes, options(key))).report }; } finally { upstream.closeAllConnections(); upstream.close(); }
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
  assert.deepEqual(report.map.probes.map(p => [p.path, p.status]), [["/", 200], ["/price", 200], ["/boom", 200], ["/held", 200]]);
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
test("slow answers arrive late, and are not a problem by themselves", async () => {
  const { report } = await check(26380, false, ["/price", "/static"], { faults: ["slow"] });
  const [{ dependent }] = report.scenarios;
  assert.deepEqual(dependent.map(p => [p.path, p.outcomes]), [["/price", { 200: 5 }]]);
  assert.ok(dependent[0].slowest_ms >= 1500, `${dependent[0].slowest_ms} ms`);
  assert.deepEqual(report.findings, []);
});
test("catches a crash when a service answers later than the app waits", async () => {
  const { report } = await check(26390, false, ["/impatient", "/static"], { faults: ["slow"] });
  assert.deepEqual(kinds(report, "slow"), ["crash"]);
});
test("works with a service that uses TLS, and leaves the certificate check on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "outage-proof-tls-")), key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "pipe" });
    const tls = { key: readFileSync(key), cert: readFileSync(cert) }, probes = ["/price", "/static"];
    const [trusted, unknown] = await Promise.all([
      check(26400, false, probes, { tls, env: { NODE_EXTRA_CA_CERTS: cert }, faults: ["hang"], confirm: false }),
      check(26410, false, probes, { tls, faults: ["hang"], readyMs: 2000 })]);
    assert.deepEqual(trusted.report.map.probes.map(p => [p.status, p.dependencies]), [[200, [trusted.key]], [200, []]]);
    assert.deepEqual(kinds(trusted.report, "hang"), ["collateral", "long_wait"]);
    assert.deepEqual(unknown.report.map.probes.map(p => p.status), [503, 200]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("reaches an app that listens on IPv6 only, as localhost can", async () => {
  const { key, report } = await check(26420, true, ["/price"], { env: { HOST: "::1" }, faults: ["down"], bootMs: 10_000 });
  assert.deepEqual(report.map.probes.map(p => [p.status, p.dependencies]), [[200, [key]]]);
  assert.deepEqual(report.map.missing, []);
});
test("tests the server on PORT, and moves the other ports of the app out of the way", async () => {
  // As if the app already runs outside.
  const taken = http.createServer().listen(26510), start = "exec node ports.mjs", env = { METRICS: "26510", API: "26512" };
  try {
    const [one, two] = await Promise.all([
      check(26430, true, ["/", "/list"], { start, env, faults: ["down", "hang"] }),
      check(26440, true, ["/", "/list"], { start: "ROLE=api node ports.mjs & ROLE=web node ports.mjs & wait", env, faults: ["down", "hang"] })]);
    for (const { key, report } of [one, two]) {
      assert.equal(report.map.web, "PORT");
      assert.deepEqual(report.map.probes.map(p => [p.status, p.dependencies]), [[200, []], [200, [key]]]);
      assert.deepEqual(report.map.seen, [key]);
      assert.equal(report.scenarios.length, 2);
      assert.deepEqual(report.findings, []);
    }
  } finally { taken.close(); }
});
test("tests the server on the chosen port", async () => {
  const options = { start: "exec node ports.mjs", env: { METRICS: "26520", API: "26522", WEB: "26523" }, faults: ["down"] };
  const [first, chosen] = await Promise.all([check(26450, true, ["/list"], options), check(26460, true, ["/list"], { ...options, webPort: 26523 })]);
  assert.deepEqual([first.report.map.web, first.report.map.otherWeb, first.report.map.probes[0].dependencies], [26520, [26522, 26523], []]);
  assert.deepEqual([chosen.report.map.web, chosen.report.map.probes[0].dependencies], [26523, [chosen.key]]);
});
test("does not take the second server that Fastify opens for localhost for another one", async () => {
  const { report } = await check(26470, true, ["/"], { start: "exec node ports.mjs", env: { API: "26532", BOTH: "1" }, faults: ["down"], bootMs: 5000 });
  assert.deepEqual([report.map.web, report.map.otherWeb, report.map.probes[0].status], [26532, [], 200]);
});
test("tests an app whose port is searched for or random, and does not take its own servers for services", async () => {
  const options = { start: "exec node ports.mjs", faults: ["down"], bootMs: 5000 };
  const both = await Promise.all([check(26480, true, ["/"], { ...options, env: { SEARCH: "1", API: "26542", METRICS: "26540" } }), check(26490, true, ["/"], { ...options, env: { ANY_PORT: "1" } })]);
  for (const { key, report } of both) {
    assert.deepEqual([report.map.seen, report.map.probes[0].dependencies], [[key], [key]]);
    assert.deepEqual([report.scenarios.length, report.untested, report.findings], [1, [], []]);
  }
});
test("breaks the connections that Prisma opens from its native library", async () => {
  const run = (port, fixed, params = "") => {
    const options = { start: "exec node engine.mjs", faults: ["down", "hang"], load: 2, budgetMs: 4000 };
    return checkUrl(port, fixed, ["/users", "/static"], at => ({ ...options, env: { NODE_OPTIONS: `--require ${JSON.stringify(join(cwd, "prisma.cjs"))}`, DATABASE_URL: `postgresql://me:p%40ss@${at}/shop${params}` } }));
  };
  const [broken, fixed, tls] = await Promise.all([run(26550, false), run(26560, true), run(26570, true, "?sslmode=require")]);
  assert.deepEqual(broken.report.map.probes.map(p => p.dependencies), [[broken.key], []]);
  assert.deepEqual([kinds(broken.report, "down"), kinds(broken.report, "hang")], [[], ["long_wait"]]);
  const outcomes = broken.report.scenarios.find(s => s.fault === "down").dependent[0].outcomes;
  assert.deepEqual(outcomes, { 503: 2 });
  assert.deepEqual([fixed.report.scenarios.length, fixed.report.findings], [2, []]);
  // TLS can depend on the name of the server, so such a connection stays as it is, and the run says so.
  assert.deepEqual([tls.report.map.unseen, tls.report.map.probes.map(p => p.status), tls.report.scenarios], [[tls.key], [200, 200], []]);
});
test("does not take the app's own traffic for that of an endpoint, and keeps a service that only the first request uses", async () => {
  // Like a queue worker or the heartbeat of a database client.
  const { key, report } = await check(26580, true, undefined, { start: "exec node worker.mjs", faults: ["hang"], budgetMs: 3000 });
  assert.deepEqual(report.map.background, []);
  assert.deepEqual(report.map.probes.map(p => [p.path, p.dependencies]), [["/", [key]], ["/slow", []]]);
  assert.deepEqual(report.findings.map(f => [f.kind, f.first, f.paths]), [["long_wait", true, ["/"]]]);
});
test("finds the endpoints that use a service which the app also uses on its own, one that keeps its answer included", async () => {
  const { key, report } = await check(26600, true, undefined, { start: "exec node habits.mjs", env: { HABIT: "poll" }, faults: ["hang"], budgetMs: 3000 });
  assert.deepEqual(report.map.background, [key]);
  assert.deepEqual(report.map.probes.filter(p => p.dependencies.length).map(p => p.path).sort(), ["/kept", "/stock"]);
  assert.deepEqual(report.findings.map(f => [f.kind, f.first, f.paths.sort()]), [["long_wait", false, ["/kept", "/stock"]]]);
});
test("does not take a job that the app does once after its start for the use of an endpoint", async () => {
  const paths = Array.from({ length: 10 }, (_, i) => `/a?${i}`), { key, report } = await check(26610, true, paths, { start: "exec node habits.mjs", env: { HABIT: "update" }, faults: ["down"] });
  assert.deepEqual(report.map.probes.filter(p => p.dependencies.length), []);
  assert.deepEqual([report.map.startup, report.scenarios.length, report.findings], [[key], 1, []]);
});
test("breaks a service before the first request of all, if that one connects whichever it is", async () => {
  const { report } = await check(26620, true, ["/a", "/b"], { start: "exec node habits.mjs", env: { HABIT: "connect" }, faults: ["hang"], budgetMs: 3000 });
  assert.deepEqual(report.findings.map(f => [f.kind, f.first, f.paths]), [["long_wait", true, ["/a"]]]);
});
test("lets an app finish its start before it breaks a service, if requests wait for that", async () => {
  const { key, report } = await check(26650, true, ["/stock", "/a"], { start: "exec node habits.mjs", env: { HABIT: "boot" }, faults: ["down"] });
  assert.deepEqual(report.map.probes.map(p => p.dependencies), [[key], []]);
  assert.deepEqual([report.scenarios.length, report.findings], [1, []]);
});
test("reads the events of the app while it writes them", async () => {
  const { report } = await check(26630, true, ["/stock"], { start: "exec node habits.mjs", env: { HABIT: "write" }, faults: ["down"] });
  assert.deepEqual([report.scenarios.length, report.findings], [1, []]);
});
test("sees the connections of an app whose start command sets NODE_OPTIONS", async () => {
  const { key, report } = await check(26640, true, ["/price", "/static"], { start: "NODE_OPTIONS=--no-warnings exec node app.mjs", faults: ["down"] });
  assert.deepEqual(report.map.probes.map(p => p.dependencies), [[key], []]);
  assert.equal(report.scenarios.length, 1);
});
test("shows what an app printed that opened its port and then ended", async () => {
  await assert.rejects(check(26590, true, undefined, { start: `exec node -e 'http.createServer().listen(process.env.PORT, () => setTimeout(() => { console.log("run the build first"); process.exit(1); }, 900))'` }), /opened a port and then exited \(code 1\)[^]*run the build first/);
});
test("leaves a core free", () => { assert.deepEqual([1, 2, 4, 16].map(copies), [1, 1, 3, 4]); });
test("reports nothing for the repaired app", async () => {
  const { report } = await check(26130, true, ["/price", "/boom", "/late", "/forgotten", "/pooled", "/once", "/giveup", "/retry", "/session", "/static"], { env: { SUBSCRIBE: "1" } });
  assert.ok(report.map.probes.every(p => p.healthy));
  assert.deepEqual(report.findings, []);
});
});
