// Measures what Node.js clients do when their server is down or silent. Needs Linux and Docker.
// The servers are real. "Silent" means that `docker pause` freezes them: the system still accepts connections, and nothing answers.
import { execFileSync, fork } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { CLIENTS, SERVERS } from "./clients.mjs";

const LIMIT = Number(process.env.LIMIT ?? 240) * 1000, ROUNDS = Number(process.env.ROUNDS ?? 3), EXIT = 10_000, HEALTHY = 45_000, AGAIN = 30_000, CONSUMER_AGAIN = 200_000, CLOSED_PORT = 1;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms)), box = name => `node-client-timeouts-${name}`;
const within = (promise, ms) => Promise.race([promise, sleep(ms)]);

/** The cases that need a silent server. A consumer has no query that could wait, so "silent" asks when it says that something is wrong. */
const KINDS = { default: ["refused", "connect", "query", "closeIdle", "closeBusy"], consumer: ["refused", "connect", "silent", "closeIdle"] };
const again = w => CLIENTS[w.job.client].kind === "consumer" ? CONSUMER_AGAIN : AGAIN;

/** Starts one worker. `next(type)` gives its next message of that type, and `exit` how it ended. */
function start(job) {
  const child = fork(fileURLToPath(new URL("./worker.mjs", import.meta.url)), [JSON.stringify(job)], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const got = {}, wait = {};
  let stderr = "";
  child.stderr.on("data", c => { stderr = (stderr + c).slice(0, 20_000); });
  child.on("message", m => { got[m.type] = { ...m, at: performance.now() }; wait[m.type]?.(got[m.type]); });
  const next = type => got[type] ? Promise.resolve(got[type]) : new Promise(r => { wait[type] = r; });
  const exit = new Promise(r => child.on("exit", (code, signal) => { const at = performance.now(); child.on("close", () => r({ code, signal, at, stderr })); }));
  return { job, next, exit, got, send: m => { if (child.connected) child.send(m); }, kill: () => child.kill("SIGKILL"), ended: () => child.exitCode !== null || child.signalCode !== null };
}
async function ready(workers) {
  await Promise.all(workers.map(async w => {
    const first = await Promise.race([w.next("ready"), w.exit, sleep(60_000)]);
    if (first?.type !== "ready") throw new Error(`${w.job.client} ${w.job.kind} ${JSON.stringify(w.job.fix ?? {})} did not get ready: ${first?.stderr ?? "timeout"}`);
  }));
}
const row = (w, more) => ({ client: w.job.client, case: w.job.kind, variant: w.job.variant, ...(w.job.fix && { change: w.job.fix }), ...more });
// The errors of a Postgres server are called "error", in lower case.
const reason = stderr => /^(?:Uncaught )?\w*error: .*$/im.exec(stderr)?.[0].slice(0, 200) ?? `unknown: ${stderr.slice(-300)}`;
const pick = m => m && { ms: m.ms, ok: m.ok, ...(m.error && { error: m.error }), ...(m.fresh && { fresh: pick(m.fresh) }) };

async function untilUp(name) {
  const { port } = SERVERS[name], named = Object.keys(CLIENTS).filter(c => CLIENTS[c].server === name), consumer = named.find(c => CLIENTS[c].kind === "consumer");
  await answers(name, named[0], port, 5000);
  // Kafka sets up its consumer groups when the first consumer comes, and consumers that come during that can fail.
  if (consumer) await answers(name, consumer, port, 30_000);
}
async function answers(name, client, port, limit) {
  let problem;
  for (let i = 0; i < 90; i++) {
    const w = start({ client, kind: "query", port });
    const up = await Promise.race([w.next("ready"), w.exit, sleep(limit)]);
    w.kill();
    if (up?.type === "ready") return;
    problem = up?.stderr ?? "no answer";
    await sleep(1000);
  }
  throw new Error(`${name} did not start. ${client} says: ${problem}\n${execFileSync("sh", ["-c", `docker logs --tail 30 ${box(name)} 2>&1`], { encoding: "utf8" })}`);
}

/** Everything that needs a silent server runs in the same frozen period, each in its own process. */
async function round() {
  const rows = [], jobs = [];
  for (const [client, { server, fix, tried = {} }] of Object.entries(CLIENTS)) {
    for (const kind of KINDS[CLIENTS[client].kind] ?? KINDS.default) {
      const port = kind === "refused" ? CLOSED_PORT : SERVERS[server].port;
      jobs.push({ client, kind, port, variant: "default" });
      if (fix[kind]) jobs.push({ client, kind, port, variant: "fix", fix: fix[kind] });
      for (const change of tried[kind] ?? []) jobs.push({ client, kind, port, variant: "tried", fix: change });
    }
    // The same close with a server that answers, to know that the process does end then.
    jobs.push({ client, kind: "control", port: SERVERS[server].port, variant: "default" });
  }
  const finish = async (w, limit) => {
    const from = performance.now();
    w.send("go");
    const done = await within(Promise.race([w.next("done"), w.exit.then(() => w.got.done)]), limit);
    const closes = w.job.kind.startsWith("close") || w.job.kind === "control";
    const exit = closes && done ? await within(w.exit, EXIT) : undefined;
    return row(w, { ...(done ? pick(done) : w.ended() ? { died: reason((await w.exit).stderr) } : { waitingMs: limit }), ...(closes && done && (exit ? { exitMs: Math.max(0, Math.round(exit.at - done.at)) } : { stillRunningMs: EXIT })), startedAt: Math.round(from) });
  };
  const workers = [];
  // A setting that reports a lost server also has to stay quiet while an idle consumer has a server that answers.
  const healthy = jobs.filter(j => j.kind === "silent").map(j => start({ ...j, kind: "healthy" }));
  await ready(healthy);
  rows.push(...await Promise.all(healthy.map(w => finish(w, HEALTHY))));
  for (const w of healthy) w.kill();
  // Consumers need some seconds to join their group and to leave it. The others start after that: a pool that is idle for long closes its connection, and then a query measures something else.
  for (const slow of [true, false]) {
    const some = jobs.filter(j => (CLIENTS[j.client].kind === "consumer") === slow).map(start), isControl = w => w.job.kind === "control";
    await ready(some);
    rows.push(...await Promise.all(some.filter(isControl).map(w => finish(w, 10_000))));
    workers.push(...some.filter(w => !isControl(w)));
  }
  for (const name of Object.keys(SERVERS)) docker("pause", box(name));
  const measured = await Promise.all(workers.map(w => finish(w, LIMIT)));
  for (const name of Object.keys(SERVERS)) docker("unpause", box(name));
  // Did the waiting query end now, and does the client work again?
  await sleep(5000);
  await Promise.all(workers.map(async (w, i) => {
    if (!["query", "connect", "silent"].includes(w.job.kind)) return;
    if (measured[i].waitingMs) measured[i].afterwards = pick(w.got.done) ?? "still waiting";
    if (!w.got.done && w.job.kind !== "silent") return;
    w.send("again");
    measured[i].again = pick(await within(w.next("again"), again(w))) ?? "still waiting";
  }));
  for (const w of workers) w.kill();
  rows.push(...measured);

  // The server is killed while the clients are idle, first with nobody listening for errors.
  const restarts = Object.entries(CLIENTS).flatMap(([client, { server, listen }]) => [true, false].filter(bare => bare || listen).map(bare => start({ client, kind: "restart", port: SERVERS[server].port, bare, variant: bare ? "default" : "fix" })));
  await ready(restarts);
  for (const w of restarts) w.send("go");
  for (const name of Object.keys(SERVERS)) docker("kill", box(name));
  await sleep(5000);
  for (const name of Object.keys(SERVERS)) docker("start", box(name));
  await Promise.all(Object.keys(SERVERS).map(untilUp));
  await sleep(5000);
  rows.push(...await Promise.all(restarts.map(async w => {
    if (w.ended()) return row(w, { died: reason((await w.exit).stderr) });
    w.send("again");
    const result = await within(Promise.race([w.next("again"), w.exit.then(() => undefined)]), again(w));
    w.kill();
    return row(w, result ? pick(result) : w.ended() ? { died: reason((await w.exit).stderr) } : { waitingMs: again(w) });
  })));
  return rows.map(({ startedAt, ...r }) => r);
}

const out = new URL("./results.json", import.meta.url);
const installed = name => JSON.parse(readFileSync(new URL(`./node_modules/${name}/package.json`, import.meta.url), "utf8")).version;
try {
  await new Promise((resolve, reject) => net.connect(CLOSED_PORT, "127.0.0.1").on("error", resolve).on("connect", () => reject(new Error(`Something listens on port ${CLOSED_PORT}.`))));
  for (const [name, { image, env }] of Object.entries(SERVERS)) docker("run", "-d", "--name", box(name), "--network", "host", ...env.flatMap(e => ["-e", e]), image);
  await Promise.all(Object.keys(SERVERS).map(untilUp));
  const servers = Object.fromEntries(Object.entries(SERVERS).map(([name, { image, version }]) => [name, { image, version: /\d+\.\d+(\.\d+)?/.exec(docker("exec", box(name), ...version))[0] }]));
  const rounds = [];
  for (let i = 0; i < ROUNDS; i++) { console.log(`round ${i + 1} of ${ROUNDS}`); rounds.push(await round()); }
  writeFileSync(out, `${JSON.stringify({ date: new Date().toISOString().slice(0, 10), node: process.versions.node, limitMs: LIMIT, exitMs: EXIT, clients: Object.fromEntries(Object.entries(CLIENTS).filter(([, spec]) => !spec.package).map(([c]) => [c, installed(c)])), servers, rounds }, null, 1)}\n`);
  for (const r of rounds.flat()) console.log(JSON.stringify(r));
} finally {
  for (const name of Object.keys(SERVERS)) try { docker("rm", "-f", box(name)); } catch { /* never started */ }
}
