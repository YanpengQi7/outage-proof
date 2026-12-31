import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { candidates, choose, freePorts, links, replacesNodeOptions, scanComparisons, scanSource, scanWrites, writeCandidates } from "./detect.mjs";

const HOOK = fileURLToPath(new URL("./hook.cjs", import.meta.url));
export const FAULTS = ["down", "hang", "stop"];
/** The app mostly waits, so copies can share cores. One core stays free, because a busy machine makes answers slow. */
export const copies = cores => Math.max(1, Math.min(4, cores - 1));
const running = new Map();
process.on("exit", () => {
  for (const dir of running.values()) endPm2(dir);
  for (const [pid, dir] of running) {
    for (let i = 0; i < 60 && pm2Runs(dir); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* left to the system */ }
  }
});
/**
 * pm2 leaves the group of the start command when it goes to the background. It stops the app itself.
 * Before it ends, it writes the app's whole environment to its folder, so the folder is deleted after that.
 */
const pm2File = dir => join(dir, "pm2", "pm2.pid");
const signalPm2 = (dir, signal) => { try { return process.kill(Number(readFileSync(pm2File(dir), "utf8")) || undefined, signal); } catch { return false; /* no pm2 */ } };
const endPm2 = dir => signalPm2(dir, "SIGTERM"), pm2Runs = dir => signalPm2(dir, 0) && existsSync(pm2File(dir));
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
      res.on("end", () => done({ status: res.statusCode, ...(keepBody && { text, location: res.headers.location }) }));
      res.on("error", error => done({ error: error.code || error.message }));
    });
    const timer = setTimeout(() => done({ error: "timeout" }), timeoutMs);
    req.on("error", error => done({ error: error.code || error.message }));
    req.end(body);
  });
}
export const isLocal = key => /^(localhost|127\.|::1|\[::1)/.test(key);
const healthy = r => r.status !== undefined && r.status < 500;
/** 429 is left out: our own requests can cause it. */
const level = status => status === 429 ? 0 : Math.floor(status / 100);
/** Healthy, and no worse than without an outage: a page must not turn into an error or a redirect to the login. */
export const asBefore = (probe, r) => healthy(r) && level(r.status) <= Math.max(level(probe.status), level(probe.later ?? probe.status), 2);
/** Services that the app could not reach even once, although nothing was broken. */
const unreachable = events => {
  const reached = new Set(events.filter(e => e.type === "reached").map(e => e.service));
  return Object.entries(Object.fromEntries(events.filter(e => e.type === "unreachable" && !reached.has(e.service)).map(e => [e.service, e.code]))).map(([service, code]) => ({ service, code }));
};
/** The app can be writing the last line at this moment, so it only counts with its end. */
const finished = text => text.split("\n").slice(0, -1).filter(Boolean);
const BACKGROUND = "The start command ended, but the app went on in the background, where it cannot be tested. Pass one that stays in the foreground, such as: npx outage-proof -- node server.js.";
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * A start script such as `NODE_OPTIONS=--max-old-space-size=4096 node server.js` replaces the option that loads the hook.
 * This folder comes first in the PATH then. Its "node" runs the usual one with the hook as an argument.
 */
function wrapNode(dir, path) {
  const node = path.split(delimiter).map(d => join(d, "node")).find(f => { try { accessSync(f, constants.X_OK); return true; } catch { return false; } }) ?? process.execPath;
  const text = value => `'${value.replaceAll("'", "'\\''")}'`, bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), `#!/bin/sh\nexec ${text(node)} --require ${text(HOOK)} "$@"\n`, { mode: 0o755 });
  return bin + delimiter + path;
}

async function startApp(config) {
  const dir = mkdtempSync(join(tmpdir(), "outage-proof-"));
  const control = value => writeFileSync(join(dir, "control.json"), JSON.stringify(value));
  control({}); writeFileSync(join(dir, "events.jsonl"), "");
  const log = openSync(join(dir, "app.log"), "w");
  // Last comes the folder of this Node.js, for a shell that has no other.
  const path = [join(config.cwd, "node_modules", ".bin"), process.env.PATH, dirname(process.execPath)].join(delimiter);
  const child = spawn(config.start.replaceAll("{port}", String(config.port)), {
    cwd: config.cwd, shell: true, detached: true, stdio: ["ignore", log, log],
    env: { ...process.env, PATH: replacesNodeOptions(config.cwd, config.start) ? wrapNode(dir, path) : path, PORT: String(config.port),
      // Copies with one PM2_HOME would all start their app in the first copy's pm2.
      PM2_HOME: join(dir, "pm2"), ...config.env, OUTAGE_PROOF_DIR: dir, OUTAGE_PROOF_APP_PORT: String(config.port), OUTAGE_PROOF_SLOW_MS: String(config.slowMs), ...(config.web && { OUTAGE_PROOF_WEB_PORT: String(config.web === "PORT" ? config.port : config.web) }), ...(config.routes && { OUTAGE_PROOF_ROUTES: "1" }), ...(config.trace && { OUTAGE_PROOF_TRACE: "1" }),
      NODE_OPTIONS: `${config.env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ""} --require ${JSON.stringify(HOOK)}`.trim() },
  });
  closeSync(log);
  running.set(child.pid, dir);
  const app = { exited: null, control, events: () => finished(readFileSync(join(dir, "events.jsonl"), "utf8")).map(l => JSON.parse(l)), log: () => readFileSync(join(dir, "app.log"), "utf8").slice(-3000) };
  /** Processes that serve requests. There are several in a cluster, and new ones replace those that end. */
  app.servers = () => [...new Set(app.events().filter(e => e.type === "serve").map(e => e.pid))];
  /** Those that ended with an error since then, while the start command may go on. A signal leaves no exit event. */
  app.lost = (since, before) => app.servers().filter(pid => !alive(pid)).map(pid => app.events().findLast(e => e.type === "exit" && e.pid === pid) ?? { t: before.includes(pid) ? Date.now() : 0, code: null }).filter(e => e.code !== 0 && e.t >= since);
  /** The ports that the app asked for. It got others, so that copies do not get in each other's way. */
  app.opened = webOnly => [...new Set(app.events().filter(e => e.type === "opened" && (e.web || !webOnly)).map(e => e.port))];
  child.on("exit", (code, signal) => { app.exited = { code, signal }; });
  const signal = s => { try { process.kill(-child.pid, s); } catch { /* already gone */ } };
  /** Ask the app to stop. Returns how long that took, or undefined if it is still running after limitMs. */
  app.shutdown = async limitMs => {
    // The start command can be a shell or npm, which may end before the server does.
    const pid = app.events().findLast(e => e.type === "listen")?.pid ?? child.pid, started = performance.now();
    signal("SIGTERM");
    while (alive(pid)) { if (performance.now() - started > limitMs) return; await sleep(50); }
    return Math.round(performance.now() - started);
  };
  app.stop = async () => {
    if (!running.has(child.pid)) return;
    signal("SIGTERM");
    for (let i = 0; i < 20 && !app.exited; i++) await sleep(50);
    endPm2(dir);
    for (let i = 0; i < 200 && pm2Runs(dir); i++) await sleep(50);
    signal("SIGKILL");
    running.delete(child.pid);
    // Something of the app can still be writing there.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* left to the system */ }
  };
  const deadline = Date.now() + config.bootMs;
  const failed = app.fail = async what => {
    const missing = unreachable(app.events()).map(m => `The app could not reach ${m.service} (${m.code}). Is it running?\n`).join(""), log = app.log();
    await app.stop();
    throw new Error(`${what} Start command: ${config.start}\n${missing}${log ? `\nLast output of the app:\n${log}` : "The app printed nothing."}`);
  };
  const inBackground = async () => {
    for (let i = 0; i < 20; i++) { if (app.events().some(e => e.type === "start" && alive(e.pid))) return true; await sleep(50); }
    return false;
  };
  for (;;) {
    if (app.exited?.code === 0 && await inBackground()) await failed(BACKGROUND);
    if (app.exited) await failed(`The app exited (${app.exited.signal ?? `code ${app.exited.code}`}) before it listened on a port.`);
    if (await new Promise(r => { const s = net.connect(config.port, "127.0.0.1", () => { s.destroy(); r(true); }); s.on("error", () => r(false)); })) break;
    if (Date.now() > deadline) await failed(`The app did not serve HTTP${config.webPort ? ` on port ${config.webPort}` : ""} within ${config.bootMs / 1000} seconds.${config.webPort && app.opened().length ? ` It opened port ${app.opened().join(", ")}.` : ""}`);
    await sleep(100);
  }
  await sleep(300);
  return app;
}

/** An app can listen before it is ready, e.g. while it still connects to its database. */
async function ready(config, app, paths, limitMs) {
  for (const until = Date.now() + limitMs;;) {
    const results = await Promise.all(paths.map(p => request(config, p, 5000)));
    if (results.every(healthy)) return results;
    if (app.exited || Date.now() > until) return;
    await sleep(500);
  }
}

/** Like ready, but an app that never gets there ends the run. */
async function mustBeReady(config, app, paths, dependency) {
  const results = await ready(config, app, paths, config.bootMs);
  if (!results) throw new Error(`The app did not become ready for the test of ${dependency}.\n${app.log()}`);
  return results;
}

/** Use the app once, so it holds connections. Returns nothing if it never connects to the dependency. */
async function warmUp(config, app, paths, dependency) {
  const results = await mustBeReady(config, app, paths, dependency);
  for (const until = Date.now() + 5000; !app.events().some(e => e.key === dependency); await sleep(100)) if (Date.now() > until) return;
  return results;
}

/** Ask failing paths again for a while. Returns when the last of them began to work, or undefined if none did. */
async function improved(config, app, failing, limitMs) {
  let last, left = failing;
  for (const until = Date.now() + limitMs; left.length && !app.exited && Date.now() < until;) {
    await sleep(500);
    const results = await Promise.all(left.map(p => request(config, p.path, 5000)));
    const still = left.filter((p, i) => !healthy(results[i]) || (healthy(p) && results[i].status >= 400));
    if (still.length < left.length) last = Date.now();
    left = still;
  }
  return last;
}

/** Learn which dependencies each probe uses, one request at a time. */
export async function discover(config, delayMs = 0) {
  const MOST = 40, also = config.also ?? [];
  const app = await startApp({ ...config, routes: !config.probes }), started = Date.now();
  // One process of the app can call another. That is not a service.
  const own = key => isLocal(key) && app.opened().includes(Number(key.slice(key.lastIndexOf(":") + 1)));
  const connections = () => app.events().filter(e => e.key && !own(e.key)), keys = events => [...new Set(events.map(e => e.key))];
  let readyAfter, background, startup;
  /** Services that seemed to belong to an endpoint, but that the app uses by itself. */
  const itself = new Set();
  const usedSince = from => [...new Set(connections().filter(e => e.t >= from && !background.has(e.key)).map(e => e.key))];
  // An app can open several web servers. The first one was taken for the app, but one that asks for PORT is a better choice.
  const unsure = config.web === undefined, mainPort = () => app.events().find(e => e.type === "listen")?.own;
  const web = () => mainPort() === config.port ? "PORT" : mainPort();
  const mistaken = () => unsure && mainPort() !== config.port && app.opened(true).includes(config.port);
  const again = async () => { await app.stop(); return discover({ ...config, web: "PORT" }, delayMs); };
  const sites = {};
  try {
    await sleep(delayMs);
    const idleFrom = Date.now();
    await sleep(1000);
    if (mistaken()) return await again();
    // From now on, every copy uses the same server. A single one needs no port, and may take another at each start.
    if (unsure && mainPort() && app.opened(true).length > 1) config = { ...config, web: web() };
    background = new Set(keys(connections().filter(e => e.t >= idleFrom)));
    startup = connections();
    const same = (r, path) => `${r.status} ${r.text?.replaceAll(path, "")}`;
    let tried = [], early = [], paths = config.probes, guesses = new Set(), extra = new Set(), routes = [], registered = [], unknown;
    if (!paths) {
      const asked = Date.now(), home = await request(config, "/", 5000, true);
      await sleep(100);
      // Some apps connect only once, at the first request.
      early = usedSince(asked);
      registered = app.events().filter(e => e.type === "listen").flatMap(e => e.routes ?? []);
      paths = [...new Set([...also, "/", ...candidates(registered, links(home.text ?? ""), home.location ?? []).slice(0, MOST)])];
      routes = candidates(registered, scanSource(config.cwd));
      guesses = new Set(routes.filter(p => !paths.includes(p)).slice(0, 300));
      // Some apps answer every unknown path with the same page.
      const path = "/outage-proof/no-such-page", from = Date.now(), answer = await request(config, path, 5000, true);
      await sleep(100);
      unknown = { answer: same(answer, path), dependencies: usedSince(from) };
    }
    const tryAll = async list => { for (const path of list) {
      if (guesses.has(path) && tried.filter(p => !p.missing).length >= MOST) break;
      const from = Date.now();
      const { text, location, ...first } = await request(config, path, config.probes ? config.budgetMs : 5000, !config.probes);
      const known = used => used.every(d => unknown.dependencies.includes(d));
      const missing = used => guesses.has(path) && healthy(first) && (same({ ...first, text }, path) === unknown.answer ? known(used) : [404, 405].includes(first.status) && !used.length);
      // There can be hundreds of wrong guesses, so do not wait after each.
      if (!missing(usedSince(from))) await sleep(config.probes ? 200 : 100);
      const dependencies = [...new Set([...path === "/" ? early : [], ...usedSince(from)])];
      // The app may have used these by itself. That is found out later, but only for the endpoints that are chosen.
      const maybe = keys(connections().filter(e => e.t >= from && background.has(e.key)));
      tried.push({ ...first, healthy: healthy(first), dependencies, maybe, at: from - started, ...((missing(dependencies) || (extra.has(path) && healthy(first) && known(dependencies))) && { missing: true }) });
    } };
    await tryAll([...paths, ...guesses]);
    // Paths that are only compared. Many of them belong to a middleware if the app has routes, and then only those that use a service count.
    if (!config.probes) {
      const hasRoutes = tried.some(p => p.path !== "/" && !p.missing && routes.includes(p.path));
      const compared = candidates(scanComparisons(config.cwd, hasRoutes)).filter(path => !tried.some(p => p.path === path)).slice(0, 300);
      for (const path of compared) guesses.add(path);
      if (hasRoutes) extra = new Set(compared);
      await tryAll(compared);
    }
    let probes = tried;
    if (!config.probes) {
      // Keep what the last run tested, and add what is new since then.
      const old = p => also.includes(p.path), added = tried.filter(p => !old(p) && !p.missing && !config.seen?.includes(p.path));
      probes = [...tried.filter(old), ...choose(added)];
    }
    // The app may have needed more time. Some guessed paths never work, so wait less when others do.
    const failing = (probes.length ? tried.filter(p => !healthy(p)) : tried).slice(0, MOST);
    const last = !delayMs && await improved(config, app, failing, config.probes || !probes.length || failing.some(p => also.includes(p.path)) ? config.readyMs : 5000);
    if (mistaken()) return await again();
    // Early requests leave open connections behind, so such an app is mapped again in a fresh copy.
    if (last) readyAfter = last - started;
    else return await finish(probes, tried, registered);
  } finally { await app.stop(); }
  return discover(config, readyAfter);

  /**
   * These endpoints used a service only once. Either they keep the answer or the connection, or it was the app itself,
   * e.g. a queue worker that asks for jobs every few seconds. Such an app also uses the service while nobody asks it anything.
   */
  async function settle(doubts) {
    const from = Date.now(), alone = () => keys(connections().filter(e => e.t >= from));
    while (!app.exited && Date.now() - from < config.idleMs && !doubts.every(d => alone().includes(d.key))) await sleep(200);
    // Others can be a job that the app does once after its start, such as a check for updates. It happens again in a copy.
    const often = alone(), left = doubts.filter(d => often.includes(d.key) || d.probe.at < config.idleMs);
    const worker = async (_, index) => {
      for (let doubt = left.shift(); doubt; doubt = left.shift()) {
        const { probe, key } = doubt, own = { ...config, port: config.port + 1 + index }, copy = await startApp(own), born = Date.now();
        const usedAfter = t => copy.events().some(e => e.key === key && e.t >= t);
        try {
          await sleep(delayMs + 1000);
          const first = Date.now();
          await request(own, probe.path, config.budgetMs);
          await sleep(100);
          if (usedAfter(first)) continue;
          if (!often.includes(key)) while (Date.now() < born + probe.at + 2000 && !usedAfter(first + 1000)) await sleep(100);
          if (often.includes(key) || usedAfter(first + 1000)) { probe.dependencies = probe.dependencies.filter(d => d !== key); itself.add(key); }
        } finally { await copy.stop(); }
      }
    };
    await Promise.all(Array.from({ length: config.parallel }, worker));
  }

  async function finish(probes, tried, registered) {
    // It can wait for the app to answer before it ends. Every copy would then look as if it had crashed.
    if (app.exited?.code === 0 && app.servers().some(alive)) await app.fail(BACKGROUND);
    if (app.exited && !probes.some(p => p.healthy)) await app.fail(`The app opened a port and then exited (${app.exited.signal ?? `code ${app.exited.code}`}).`);
    for (const e of connections()) if (e.at) (sites[e.key] ??= new Set()).add(e.at);
    // The app also uses these on its own, so traffic cannot be tied to a request.
    // Instead, hang each one in a fresh copy and see which probes stop working.
    const pairs = [...background].flatMap(key => probes.filter(p => p.healthy).map(probe => ({ key, probe })));
    const worker = async (_, index) => {
      for (let pair = pairs.shift(); pair; pair = pairs.shift()) {
        const { key, probe, first } = pair, own = { ...config, port: config.port + 1 + index }, copy = await startApp(own);
        try {
          // A copy that is still starting fails for any reason, so the probe must work first.
          if (first) await sleep(delayMs + 1000); else await warmUp(own, copy, [probe.path], key);
          copy.control({ [key]: "hang" }); await sleep(150);
          if (!healthy(await request(own, probe.path, 6000))) probe.dependencies.push(key);
          // It may have kept its first answer. If the service was used at that time, see what happens without one.
          else if (!first && probe.maybe.includes(key)) pairs.push({ key, probe, first: true });
        } finally { await copy.stop(); }
      }
    };
    await Promise.all(Array.from({ length: config.parallel }, worker));
    // Some answers change by themselves, so ask again before an outage gets the blame.
    const doubts = [];
    for (const probe of probes) if (probe.healthy) {
      const from = Date.now();
      probe.later = (await request(config, probe.path, config.budgetMs)).status;
      const others = probe.dependencies.filter(key => !background.has(key));
      if (others.length) await sleep(100);
      const used = usedSince(from);
      for (const key of others) if (!used.includes(key)) doubts.push({ probe, key });
    }
    if (doubts.length) {
      await settle(doubts);
      if (!config.probes) probes = probes.filter(p => also.includes(p.path) || choose([p]).length);
    }
    // Without an endpoint that uses a service, name requests that the user can choose to send.
    let writes = [];
    if (!probes.some(p => p.healthy && p.dependencies.length)) {
      const { sure, unsure } = scanWrites(config.cwd), works = write => tried.some(p => write.endsWith(` ${p.path}`) && ![404, 405].includes(p.status));
      writes = [registered, sure, unsure.filter(write => !works(write))].map(found => writeCandidates(found, config.probes)).find(found => found.length) ?? [];
    }
    // Only an app that stops by itself while all is well can be tested for getting stuck.
    const stopMs = config.faults?.includes("stop") ? await app.shutdown(config.stopMs) : undefined;
    return { probes: probes.map(({ maybe, at, ...probe }) => probe), chosen: !!config.probes, ...(writes.length && { writes }), web: config.web ?? web(), hooked: app.events().some(e => e.type === "opened"), otherWeb: app.opened(true).filter(port => port !== mainPort()), tried: tried.map(({ path, status, error }) => ({ path, status, error })), stopMs, readyMs: delayMs + 1000, missing: unreachable(app.events()), secure: app.events().some(e => e.type === "listen" && e.secure), unseen: [...new Set(app.events().filter(e => e.type === "unseen").map(e => e.service))], background: [...background], startup: [...new Set([...keys(startup), ...itself])], seen: keys(connections()), sites: Object.fromEntries(Object.entries(sites).map(([k, v]) => [k, [...v]])) };
  }
}

/** Let a dependency go silent in a fresh copy of the app, then ask the app to shut down. */
async function runShutdown(config, map, dependency) {
  const fault = "stop", findings = [], usable = map.probes.filter(p => p.healthy), dependent = usable.filter(p => p.dependencies.includes(dependency));
  const paths = dependent.map(p => p.path), app = await startApp(config);
  try {
    // Use the dependency first, so the app holds connections to it.
    const warmup = await warmUp(config, app, (dependent.length ? dependent : usable).map(p => p.path), dependency);
    if (!warmup) return { dependency, fault, findings, untested: true };
    await sleep(config.settleMs);
    app.control({ [dependency]: "hang" });
    await sleep(150);
    const stopMs = await app.shutdown(config.stopMs);
    if (stopMs === undefined) findings.push({ kind: "stuck_shutdown", severity: "medium", dependency, fault, paths, detail: `The app was still running ${config.stopMs}ms after SIGTERM. With the dependency answering, it stopped in ${map.stopMs}ms.`, sites: map.sites[dependency] ?? [] });
    return { dependency, fault, findings, stopMs, dependent: summarize(warmup) };
  } finally { await app.stop(); }
}

/**
 * Break one dependency in a fresh copy of the app, then restore it.
 * With `first`, no request has used the dependency yet. Otherwise the app holds open connections to it, as in a real restart.
 */
export async function runScenario(config, map, dependency, fault, first = false, waitMs) {
  if (fault === "stop") return runShutdown(config, map, dependency);
  const usable = map.probes.filter(p => p.healthy), dependent = usable.filter(p => p.dependencies.includes(dependency));
  // For a background dependency, the map says which probes work without it once the app is warm. Their first request can still need it.
  let independent = first && map.background.includes(dependency) ? [] : usable.filter(p => !p.dependencies.includes(dependency));
  const app = await startApp(config), born = Date.now(), use = since => app.events().find(e => e.key === dependency && e.t >= since);
  try {
    if (first) {
      // Requests that use the dependency would open connections, so give the app the time it needed before.
      await sleep(waitMs ?? map.readyMs);
      // Some apps connect at their very first request, whichever it is. Then leave these out.
      if (waitMs && !use(born + map.readyMs)) independent = [];
      const asked = Date.now();
      await mustBeReady(config, app, independent.map(p => p.path), dependency);
      // Others were still starting, and the requests waited for that. A new copy shows which, if nobody asks it anything until then.
      const used = !waitMs && use(asked);
      if (used) { await app.stop(); return await runScenario(config, map, dependency, fault, first, Math.max(map.readyMs, used.t - born) + 1000); }
    } else if (!await warmUp(config, app, usable.map(p => p.path), dependency)) return { dependency, fault, findings: [], untested: true };
    const servers = app.servers().filter(alive), brokenAt = Date.now();
    app.control({ [dependency]: fault });
    const until = Date.now() + config.outageMs;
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
    } while ((running || Date.now() < until || samples.length < independent.length * 3) && !app.exited);
    const results = await broken;
    // The app's own time limit can equal ours and end it a moment later.
    if (fault === "hang" && !app.exited) await sleep(300);
    let crashed = app.exited;
    // Ending a hang drops the app's connections, which it can take worse than the silence.
    const dropped = fault === "hang" && !crashed;
    app.control({});
    const restoredAt = Date.now(), tested = [...dependent, ...independent];
    let recovery = [], recoveredMs;
    if (!crashed) {
      do {
        await sleep(1000);
        recovery = await Promise.all(tested.map(p => request(config, p.path, 5000)));
        recoveredMs = Date.now() - restoredAt;
      } while (!recovery.every((r, i) => asBefore(tested[i], r)) && recoveredMs < config.recoverMs && !app.exited);
    }
    // The process can also end a while after it last answered.
    for (const until = Date.now() + config.settleMs; !app.exited && Date.now() < until;) await sleep(100);
    const during = !!crashed;
    crashed ??= app.exited;
    const log = app.log(), findings = [];
    const add = (kind, severity, paths, detail) => findings.push({ kind, severity, dependency, fault, first, paths, detail, sites: map.sites[dependency] ?? [] });
    if (crashed) {
      add("crash", "critical", dependent.map(p => p.path), `The process exited (code ${crashed.code}, signal ${crashed.signal})${during ? "" : dropped ? ". It kept running while the dependency was silent and exited after its connections were dropped" : " after the dependency was back"}.`);
      Object.assign(findings[0], { dropped, crash: explain(app.events()) });
    } else {
      const lost = app.lost(brokenAt, servers), died = lost[0];
      if (died) {
        // Requests that were open on it fail as well, so other endpoints are not looked at.
        const dropped = fault === "hang" && died.t >= restoredAt;
        add("crash", "critical", dependent.map(p => p.path), `${lost.length} server process${lost.length === 1 ? "" : "es"} exited (${died.code === null ? "killed by a signal" : `code ${died.code}`})${dropped ? " after the silent connections were dropped" : ""}. The start command kept running.`);
        Object.assign(findings[0], { worker: true, dropped, crash: explain(app.events()) });
      }
      const collateral = independent.filter(p => samples.filter(s => s.path === p.path && (!asBefore(p, s) || s.ms > Math.max(1000, p.ms * 10))).length >= 2);
      if (collateral.length && !died) add("collateral", "high", collateral.map(p => p.path), "Endpoints that never use this dependency failed or slowed down too.");
      const stuck = recovery.filter((r, i) => !asBefore(tested[i], r));
      if (stuck.length) add("no_recovery", "high", stuck.map(r => r.path), `Still failing ${config.recoverMs}ms after the dependency came back: ${[...new Set(stuck.map(r => r.error ?? `status ${r.status}`))].join(", ")}.`);
      const open = [...new Set(results.filter(r => r.error === "timeout").map(r => r.path))];
      if (open.length && fault !== "slow") add("long_wait", "medium", open, `Requests were still waiting after ${config.budgetMs}ms.`);
    }
    return { dependency, fault, load, findings, dependent: summarize(results), independent: summarize(samples), recovery, recoveredMs, log: findings.some(f => f.kind === "crash") ? log : undefined };
  } finally { await app.stop(); }
}
// Prefer a report that names the origin: the final one is often the same error passing through.
function explain(events) {
  const all = events.filter(e => e.type === "crash"), errors = all.filter(e => e.kind !== "process_exit");
  // npm and other parents end themselves too, so only a server counts.
  const servers = new Set(events.filter(e => e.type === "serve").map(e => e.pid)), exit = all.findLast(e => e.kind === "process_exit" && servers.has(e.pid));
  // An app can also end itself after an error that it caught globally. Then the error says more.
  const reports = exit && !errors.some(e => e.pid === exit.pid && exit.t - e.t < 10_000) ? [exit] : errors, last = reports.at(-1);
  const found = last && (reports.findLast(e => e.origin.length && e.message === last.message) ?? last);
  return found && { kind: found.kind, message: found.message, emitter: found.emitter, origin: found.origin, stack: found.stack };
}
function summarize(results) {
  return Object.values(Object.groupBy(results, r => r.path)).map(rows => ({ path: rows[0].path, requests: rows.length, outcomes: rows.reduce((o, r) => { const k = r.error ?? r.status; o[k] = (o[k] ?? 0) + 1; return o; }, {}), slowest_ms: Math.max(...rows.map(r => r.ms)) }));
}

export async function inspect(input, report = () => {}) {
  const config = { load: 30, budgetMs: 15_000, bootMs: 60_000, readyMs: 15_000, outageMs: 3000, recoverMs: 30_000, settleMs: 3000, idleMs: 11_000, stopMs: 30_000, slowMs: 5000, faults: FAULTS, confirm: true, parallel: 1, ...input };
  config.port ??= await freePorts(config.parallel + 1);
  // A server that reads PORT must open the chosen port too.
  if (config.webPort) Object.assign(config, { web: config.webPort, env: { PORT: String(config.webPort), ...config.env } });
  const map = await discover(config);
  if (map.otherWeb.length) config.web = map.web;
  const usable = map.probes.filter(p => p.healthy), used = new Set(usable.flatMap(p => p.dependencies));
  // The app can also use a service on its own, e.g. a subscriber opened at startup.
  const dependencies = usable.length ? [...new Set([...used, ...map.startup])] : [];
  const scenarios = [], untested = [], faults = config.faults.filter(f => f !== "stop" || map.stopMs !== undefined);
  report({ type: "map", map, scenarios: dependencies.length * faults.length, neverStops: faults.length < config.faults.length, unused: dependencies.filter(d => !used.has(d)), untested: usable.length ? map.seen.filter(d => !dependencies.includes(d)) : [] });
  const jobs = dependencies.flatMap(dependency => faults.map(fault => ({ dependency, fault })));
  // Some connections are made once and not by every copy, e.g. a check for updates.
  const gone = new Set();
  // Each worker runs its own copy of the app on its own port.
  let failure;
  const worker = async (_, index) => {
    try { for (let job = jobs.shift(); job; job = jobs.shift()) await runJob({ ...config, port: config.port + index }, job); }
    // The other workers finish the outage they are at, and start no more.
    catch (error) { failure ??= error; jobs.length = 0; }
  };
  const runJob = async (config, { dependency, fault }) => {
    const result = gone.has(dependency) ? { dependency, fault, findings: [], untested: true } : await runState(config, dependency, fault, false);
    if (result.untested && !used.has(dependency)) gone.add(dependency);
    // A first connection can fail in other ways than one that is already open. After a crash that can wait for the next run.
    if (fault !== "stop" && used.has(dependency) && !result.findings.some(f => f.kind === "crash")) {
      const { findings, ...beforeFirstUse } = await runState(config, dependency, fault, true);
      for (const f of findings) {
        const same = result.findings.find(g => g.kind === f.kind);
        if (same) same.paths = [...new Set([...same.paths, ...f.paths])]; else result.findings.push(f);
      }
      Object.assign(result, { beforeFirstUse, untested: result.untested && !findings.length });
    }
    (result.untested ? untested : scenarios).push(result);
    report({ type: "scenario", result });
  };
  const runState = async (config, dependency, fault, first) => {
    const result = await runScenario(config, map, dependency, fault, first);
    // Keep only findings that happen again in a second fresh process.
    if (config.confirm && result.findings.some(f => f.kind !== "long_wait")) {
      const again = await runScenario(config, map, dependency, fault, first);
      result.unconfirmed = result.findings.filter(f => f.kind !== "long_wait" && !again.findings.some(g => g.kind === f.kind));
      result.findings = result.findings.filter(f => f.kind === "long_wait" || again.findings.some(g => g.kind === f.kind));
    }
    // Tracing slows the app, so it runs only to explain a crash already seen.
    const crash = result.findings.find(f => f.kind === "crash");
    if (crash) crash.crash = (await runScenario({ ...config, trace: true }, map, dependency, fault, first)).findings.find(f => f.kind === "crash")?.crash;
    return result;
  };
  await Promise.all(Array.from({ length: config.parallel }, worker));
  scenarios.sort((a, b) => a.dependency.localeCompare(b.dependency) || a.fault.localeCompare(b.fault));
  const result = { version: 1, map, scenarios, untested: untested.map(({ dependency, fault }) => ({ dependency, fault })), findings: scenarios.flatMap(s => s.findings) };
  if (failure) throw Object.assign(failure, { partial: result });
  return result;
}
