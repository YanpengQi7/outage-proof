import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { candidates, choose, freePorts, links, scanSource } from "./detect.mjs";

const HOOK = fileURLToPath(new URL("./hook.cjs", import.meta.url));
export const FAULTS = ["down", "hang"];
const running = new Set();
process.on("exit", () => { for (const pid of running) try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } });
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** One request on its own connection. A probe is "/path" or "POST /path {json}". Never throws. */
export function request({ port, headers }, path, timeoutMs, keepBody = false) {
  return new Promise(resolve => {
    const started = performance.now();
    let settled = false;
    const done = result => { if (settled) return; settled = true; clearTimeout(timer); req.destroy(); resolve({ path, ms: Math.round(performance.now() - started), ...result }); };
    const [, method = "GET", url, body] = /^(?:([A-Z]+) )?(\S+)(?: (.*))?$/s.exec(path);
    const req = http.request({ host: "127.0.0.1", port, method, path: url, agent: false, headers: { accept: "*/*", "user-agent": "outage-proof", ...(body && { "content-type": "application/json", "content-length": Buffer.byteLength(body) }), ...headers } }, res => {
      let text = ""; res.setEncoding("utf8").on("data", c => { if (text.length < 200_000) text += c; });
      res.on("end", () => done({ status: res.statusCode, ...(keepBody && { text }) }));
      res.on("error", error => done({ error: error.code || error.message }));
    });
    const timer = setTimeout(() => done({ error: "timeout" }), timeoutMs);
    req.on("error", error => done({ error: error.code || error.message }));
    req.end(body);
  });
}
export const isLocal = key => /^(localhost|127\.|::1|\[::1)/.test(key);
const healthy = r => r.status !== undefined && r.status < 500;

async function startApp(config) {
  const dir = mkdtempSync(join(tmpdir(), "outage-proof-"));
  const control = value => writeFileSync(join(dir, "control.json"), JSON.stringify(value));
  control({}); writeFileSync(join(dir, "events.jsonl"), "");
  const log = openSync(join(dir, "app.log"), "w");
  const child = spawn(config.start.replaceAll("{port}", String(config.port)), {
    cwd: config.cwd, shell: true, detached: true, stdio: ["ignore", log, log],
    env: { ...process.env, PATH: `${join(config.cwd, "node_modules", ".bin")}${delimiter}${process.env.PATH}`, PORT: String(config.port), ...config.env, OUTAGE_PROOF_DIR: dir, OUTAGE_PROOF_APP_PORT: String(config.port), OUTAGE_PROOF_SLOW_MS: String(config.slowMs), ...(config.routes && { OUTAGE_PROOF_ROUTES: "1" }), ...(config.trace && { OUTAGE_PROOF_TRACE: "1" }),
      NODE_OPTIONS: `${config.env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ""} --require ${JSON.stringify(HOOK)}`.trim() },
  });
  closeSync(log);
  running.add(child.pid);
  const app = { exited: null, control, events: () => readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)), log: () => readFileSync(join(dir, "app.log"), "utf8").slice(-3000) };
  child.on("exit", (code, signal) => { app.exited = { code, signal }; });
  app.stop = async () => {
    const signal = s => { try { process.kill(-child.pid, s); } catch { /* already gone */ } };
    signal("SIGTERM");
    for (let i = 0; i < 20 && !app.exited; i++) await sleep(50);
    signal("SIGKILL");
    running.delete(child.pid);
    rmSync(dir, { recursive: true, force: true });
  };
  const deadline = Date.now() + config.bootMs;
  for (;;) {
    if (app.exited) { const log = app.log(); await app.stop(); throw new Error(`The app exited before listening on port ${config.port}.\n${log}`); }
    if (await new Promise(r => { const s = net.connect(config.port, "127.0.0.1", () => { s.destroy(); r(true); }); s.on("error", () => r(false)); })) break;
    if (Date.now() > deadline) { const log = app.log(), tail = app.events().slice(-8).map(e => `${e.type} ${e.key} ${e.mode ?? ""}`).join("; "); await app.stop(); throw new Error(`The app did not listen on port ${config.port} within ${config.bootMs}ms.\n${log}\nLast connections: ${tail}`); }
    await sleep(100);
  }
  await sleep(300);
  return app;
}

/** Learn which dependencies each probe uses, one request at a time. */
export async function discover(config) {
  const app = await startApp({ ...config, routes: !config.probes });
  try {
    const idleFrom = Date.now();
    await sleep(1000);
    const background = new Set(app.events().filter(e => e.key && e.t >= idleFrom).map(e => e.key));
    let probes = [];
    const sites = {};
    const home = config.probes ? undefined : await request(config, "/", 5000, true);
    const paths = config.probes ?? candidates(app.events().filter(e => e.type === "listen").flatMap(e => e.routes ?? []), links(home.text ?? ""), scanSource(config.cwd));
    for (const path of paths) {
      const from = Date.now();
      const first = await request(config, path, config.probes ? config.budgetMs : 5000);
      await sleep(config.probes ? 200 : 100);
      const used = app.events().filter(e => e.key && e.t >= from && !background.has(e.key));
      for (const e of used) if (e.at) (sites[e.key] ??= new Set()).add(e.at);
      probes.push({ ...first, healthy: healthy(first), dependencies: [...new Set(used.map(e => e.key))] });
    }
    if (!config.probes) probes = choose(probes);
    // The app also uses these on its own, so traffic cannot be tied to a request.
    // Instead, hang each one and see which probes fail when sent alone to a fresh copy.
    const pairs = [...background].flatMap(key => probes.filter(p => p.healthy).map(probe => ({ key, probe })));
    const worker = async (_, index) => {
      for (let pair = pairs.shift(); pair; pair = pairs.shift()) {
        const copy = await startApp({ ...config, port: config.port + 1 + index });
        try {
          copy.control({ [pair.key]: "hang" }); await sleep(150);
          if (!healthy(await request({ ...config, port: config.port + 1 + index }, pair.probe.path, 6000))) pair.probe.dependencies.push(pair.key);
        } finally { await copy.stop(); }
      }
    };
    await Promise.all(Array.from({ length: config.parallel }, worker));
    return { probes, background: [...background], sites: Object.fromEntries(Object.entries(sites).map(([k, v]) => [k, [...v]])) };
  } finally { await app.stop(); }
}

/** Break one dependency in a fresh copy of the app, then restore it. */
export async function runScenario(config, map, dependency, fault) {
  const usable = map.probes.filter(p => p.healthy);
  const dependent = usable.filter(p => p.dependencies.includes(dependency)), independent = usable.filter(p => !p.dependencies.includes(dependency));
  const app = await startApp(config);
  try {
    app.control({ [dependency]: fault });
    await sleep(150);
    let running = true;
    // Go easy on other services outside this machine: they may see real traffic.
    const remote = dependent.some(p => p.dependencies.some(d => d !== dependency && !isLocal(d)));
    const load = fault === "slow" || remote ? Math.min(5, config.load) : config.load;
    const broken = Promise.all(dependent.flatMap(p => Array.from({ length: load }, () => request(config, p.path, config.budgetMs)))).then(r => { running = false; return r; });
    const samples = [];
    // Sample endpoints that do not use the dependency while it is broken.
    do {
      await sleep(500);
      samples.push(...await Promise.all(independent.map(p => request(config, p.path, 5000))));
    } while ((running || samples.length < independent.length * 3) && !app.exited);
    const results = await broken;
    let crashed = app.exited;
    app.control({});
    let recovery = [], recoveredMs;
    if (!crashed) {
      const restored = Date.now();
      do {
        await sleep(1000);
        recovery = await Promise.all([...dependent, ...independent].map(p => request(config, p.path, 5000)));
        recoveredMs = Date.now() - restored;
      } while (!recovery.every(healthy) && recoveredMs < config.recoverMs && !app.exited);
    }
    // The process can also end a while after it last answered.
    for (const until = Date.now() + config.settleMs; !app.exited && Date.now() < until;) await sleep(100);
    crashed ??= app.exited;
    const log = app.log(), findings = [];
    const add = (kind, severity, paths, detail) => findings.push({ kind, severity, dependency, fault, paths, detail, sites: map.sites[dependency] ?? [] });
    if (crashed) add("crash", "critical", dependent.map(p => p.path), `The process exited (code ${crashed.code}, signal ${crashed.signal}).`);
    if (crashed) findings[0].crash = explain(app.events());
    else {
      const collateral = independent.filter(p => samples.filter(s => s.path === p.path && (!healthy(s) || s.ms > Math.max(1000, p.ms * 10))).length >= 2);
      if (collateral.length) add("collateral", "high", collateral.map(p => p.path), "Endpoints that never use this dependency failed or slowed down too.");
      const stuck = recovery.filter(r => !healthy(r));
      if (stuck.length) add("no_recovery", "high", stuck.map(r => r.path), `Still failing ${config.recoverMs}ms after the dependency came back.`);
      const open = [...new Set(results.filter(r => r.error === "timeout").map(r => r.path))];
      if (open.length && fault === "hang") add("long_wait", "medium", open, `Requests were still waiting after ${config.budgetMs}ms.`);
    }
    return { dependency, fault, load, findings, dependent: summarize(results), independent: summarize(samples), recovery, recoveredMs, log: findings.some(f => f.kind === "crash") ? log : undefined };
  } finally { await app.stop(); }
}
// Prefer a report that names the origin: the final one is often the same error passing through.
function explain(events) {
  const reports = events.filter(e => e.type === "crash"), last = reports.at(-1);
  const found = last && (reports.findLast(e => e.origin.length && e.message === last.message) ?? last);
  return found && { kind: found.kind, message: found.message, emitter: found.emitter, origin: found.origin, stack: found.stack };
}
function summarize(results) {
  return Object.values(Object.groupBy(results, r => r.path)).map(rows => ({ path: rows[0].path, requests: rows.length, outcomes: rows.reduce((o, r) => { const k = r.error ?? r.status; o[k] = (o[k] ?? 0) + 1; return o; }, {}), slowest_ms: Math.max(...rows.map(r => r.ms)) }));
}

export async function inspect(input, report = () => {}) {
  const config = { load: 30, budgetMs: 15_000, bootMs: 60_000, recoverMs: 30_000, settleMs: 3000, slowMs: 5000, faults: FAULTS, confirm: true, parallel: 1, ...input };
  config.port ??= await freePorts(config.parallel + 1);
  const map = await discover(config);
  const dependencies = [...new Set(map.probes.filter(p => p.healthy).flatMap(p => p.dependencies))];
  const scenarios = [];
  report({ type: "map", map, scenarios: dependencies.length * config.faults.length });
  const jobs = dependencies.flatMap(dependency => config.faults.map(fault => ({ dependency, fault })));
  // Each worker runs its own copy of the app on its own port.
  const worker = async (_, index) => { for (let job = jobs.shift(); job; job = jobs.shift()) await runJob({ ...config, port: config.port + index }, job); };
  const runJob = async (config, { dependency, fault }) => {
    const result = await runScenario(config, map, dependency, fault);
    // Keep only findings that happen again in a second fresh process.
    if (config.confirm && result.findings.some(f => f.kind !== "long_wait")) {
      const again = await runScenario(config, map, dependency, fault);
      result.unconfirmed = result.findings.filter(f => f.kind !== "long_wait" && !again.findings.some(g => g.kind === f.kind));
      result.findings = result.findings.filter(f => f.kind === "long_wait" || again.findings.some(g => g.kind === f.kind));
    }
    // Tracing slows the app, so it runs only to explain a crash already seen.
    const crash = result.findings.find(f => f.kind === "crash");
    if (crash) crash.crash = (await runScenario({ ...config, trace: true }, map, dependency, fault)).findings.find(f => f.kind === "crash")?.crash;
    scenarios.push(result);
    report({ type: "scenario", result });
  };
  await Promise.all(Array.from({ length: config.parallel }, worker));
  scenarios.sort((a, b) => a.dependency.localeCompare(b.dependency) || a.fault.localeCompare(b.fault));
  return { version: 1, map, scenarios, findings: scenarios.flatMap(s => s.findings) };
}
