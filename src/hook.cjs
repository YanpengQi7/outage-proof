"use strict";
// Preloaded into the app under test. Every outbound TCP connection is routed
// through a proxy inside the same process, so dependencies are discovered and
// broken without changing the app's configuration or TLS setup.
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const http2 = require("node:http2").createSecureServer().constructor;
const { syncBuiltinESMExports } = require("node:module");
const { AsyncLocalStorage } = require("node:async_hooks");
const { errorMonitor } = require("node:events");

const dir = process.env.OUTAGE_PROOF_DIR;
if (dir && !net.Socket.prototype.connect.outageProof) install();

function install() {
  const controlFile = path.join(dir, "control.json"), eventFile = path.join(dir, "events.jsonl");
  const appPort = Number(process.env.OUTAGE_PROOF_APP_PORT);
  const slowMs = Number(process.env.OUTAGE_PROOF_SLOW_MS || 5000);
  const original = net.Socket.prototype.connect;
  const INTERNAL = Symbol("outage-proof");
  const bridges = new Set(), targets = new Map(), waiting = new Map();
  let control = {};

  const readControl = () => {
    const before = control;
    try { control = JSON.parse(fs.readFileSync(controlFile, "utf8")); } catch (error) { if (error.code === "ENOENT") leave(); return; /* or being rewritten */ }
    for (const b of bridges) {
      const was = before[b.key] || "pass", now = modeOf(b.key);
      // Leaving "hang" resets connections, so held requests never reach the real service.
      if (was !== now && (now === "down" || was === "hang")) b.reset();
    }
  };
  // The folder is deleted once the app has been stopped. A process that is still there went to the background, and nobody else would end it.
  // One without the folder from its start replaces another that has just left.
  let leaving = false;
  const leave = () => {
    if (leaving) return;
    leaving = true;
    setTimeout(() => process.kill(process.pid, "SIGKILL"), 1000).unref();
    process.kill(process.pid, "SIGTERM");
  };
  const modeOf = key => control[key] || "pass";
  const record = event => { try { fs.appendFileSync(eventFile, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...event })}\n`); } catch { /* run ended */ } };
  if (process.env.OUTAGE_PROOF_TRACE) require("./trace.cjs")(record);
  // A cluster or process manager replaces a crashed server, so the start command keeps running.
  process.on("exit", code => record({ type: "exit", code }));
  record({ type: "start" });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms).unref());

  setInterval(readControl, 50).unref();
  readControl();

  // Half-open, so a hung service does not answer the app's goodbye either.
  const proxy = net.createServer({ allowHalfOpen: true }, client => {
    client.unref(); client.on("error", () => {});
    const attach = target => bridge(client, target), port = client.remotePort;
    if (targets.has(port)) { const t = targets.get(port); targets.delete(port); attach(t); }
    else {
      waiting.set(port, attach);
      setTimeout(() => { if (waiting.get(port) === attach) { waiting.delete(port); client.destroy(); } }, 5000).unref();
    }
  });
  proxy.on("error", error => record({ type: "proxy_error", message: error.message }));
  // Not exclusive, a cluster would share this port and hand one worker's connection to another.
  proxy.listen({ port: 0, host: "127.0.0.1", exclusive: true }); proxy.unref();

  async function bridge(client, { key, host, port }) {
    // This connection was let in just before the outage began.
    if (modeOf(key) === "down") return void client.resetAndDestroy();
    const upstream = new net.Socket();
    upstream[INTERNAL] = true;
    const b = { key, reset() { bridges.delete(b); client.destroyed || client.resetAndDestroy(); upstream.destroy(); } };
    bridges.add(b);
    const close = () => b.reset();
    // Tells a service that was never there from one that this tool broke. The name differs from "key", which marks a use.
    let reached = false;
    upstream.on("connect", () => { reached = true; record({ type: "reached", service: key }); });
    upstream.on("error", error => { if (!reached) record({ type: "unreachable", service: key, code: error.code }); close(); });
    client.on("error", close); client.on("close", () => { bridges.delete(b); upstream.destroy(); });
    let delayNext = false;
    const held = async () => { while (modeOf(key) === "hang" && bridges.has(b)) await sleep(50); return bridges.has(b); };
    const pump = (from, to, toUpstream) => {
      let queue = Promise.resolve();
      from.on("data", chunk => {
        from.pause();
        queue = queue.then(async () => {
          if (toUpstream) { record({ type: "use", key }); delayNext = true; }
          if (!await held()) return;
          if (!toUpstream && delayNext && modeOf(key) === "slow") await sleep(slowMs);
          if (!toUpstream) delayNext = false;
          if (!to.destroyed && !to.write(chunk)) await new Promise(r => { to.once("drain", r); to.once("close", r); });
          from.resume();
        });
      });
      from.on("end", () => { queue = queue.then(async () => { if (await held()) to.end(); }); });
    };
    pump(client, upstream, true);
    if (!await held()) return;
    original.call(upstream, { host, port });
    upstream.unref();
    pump(upstream, client, false);
  }

  // fetch and some HTTP clients open the socket after the caller's stack is gone.
  const origin = new AsyncLocalStorage();
  const remember = (object, name) => {
    const inner = object[name];
    if (typeof inner !== "function") return;
    object[name] = function (...args) { return origin.run(origin.getStore() ?? stackSite(), () => Reflect.apply(inner, this, args)); };
  };
  remember(globalThis, "fetch");
  for (const m of [http, https]) { remember(m, "request"); remember(m, "get"); }
  syncBuiltinESMExports();

  require("./prisma.cjs")({
    listen: net.Server.prototype.listen,
    isDown: key => modeOf(key) === "down",
    connected(client, target) {
      client.unref(); client.on("error", () => {});
      record({ type: "connect", key: target.key, mode: modeOf(target.key) });
      bridge(client, target);
    },
    seen: service => record({ type: "unseen", service }),
  });

  const callSite = () => { const here = stackSite(); return here && !here.includes("node_modules") ? here : origin.getStore() ?? here; };
  // With source maps, a library can name its own sources, such as src/driver/MysqlDriver.ts, as if they were in the app's folder.
  const known = new Map();
  function phantom(line) {
    const [, file] = /(?:^at |\()(?:async )?(?:file:\/\/)?(\/[^()]*?):\d+:\d+\)?$/.exec(line) ?? [];
    // A name with % comes from a URL.
    if (!file || file.includes("%")) return false;
    if (!known.has(file)) known.set(file, !fs.existsSync(file));
    return known.get(file);
  }
  function stackSite() {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 60;
    const lines = (new Error().stack || "").split("\n").slice(1).map(l => l.trim()).filter(l => /[\\/][^()]*:\d+:\d+\)?$/.test(l) && !l.includes("node:") && !l.includes(__filename));
    Error.stackTraceLimit = limit;
    const own = lines.find(l => !l.includes("node_modules") && !phantom(l));
    return (own || lines[0] || "").replace(/^at (async )?/, "").replace("file://", "").replace(`${process.cwd()}/`, "") || undefined;
  }

  // Move the app's web server to the port chosen for this copy, even if its own is hard-coded.
  const routes = process.env.OUTAGE_PROOF_ROUTES ? require("./routes.cjs")() : undefined;
  // Every other port that the app opens moves to a free one. Two copies cannot both have port 9090, and the app may already run outside.
  // The files in this folder tell all processes of the copy where each port went.
  const movedFile = port => path.join(dir, `port-${port}`);
  const movedTo = port => { try { return Number(fs.readFileSync(movedFile(port), "utf8")) || undefined; } catch { /* not a port of this app */ } };
  const isWeb = server => server instanceof http.Server || server instanceof https.Server || server instanceof http2;
  let main, onLocalhost = false;
  /** Whether this is the server to test: the one on a port that was chosen before, or else the first one. */
  function isMain(server, port) {
    if (!isWeb(server) || (main && main !== server)) return false;
    if (process.env.OUTAGE_PROOF_WEB_PORT) return port === Number(process.env.OUTAGE_PROOF_WEB_PORT);
    const claim = path.join(dir, "web-port"), mine = `${claim}-${process.pid}`;
    // A link appears with its content, so that no other process can read an empty file.
    fs.writeFileSync(mine, String(port));
    try { fs.linkSync(mine, claim); } catch { /* another server was first, or this one in another process */ }
    return Number(fs.readFileSync(claim, "utf8")) === port;
  }
  // The app sees the port that it asked for. Otherwise a search for a free port, such as detect-port, ends at a different one in every copy.
  const askedPort = new WeakMap(), { address, listen } = net.Server.prototype;
  net.Server.prototype.address = function () {
    const real = address.call(this), port = askedPort.get(this);
    return port && real?.port ? { ...real, port } : real;
  };
  net.Server.prototype.listen = function (...args) {
    const [options, callback] = net._normalizeArgs(args), asked = Number(options.port), web = isWeb(this);
    // For "localhost", Fastify opens a second server on ::1. It reads the port from the first one, which has moved already.
    const second = main && onLocalhost && /^(127\.|::1$)/.test(options.host);
    askedPort.delete(this);
    if (!asked || (asked === appPort && (!web || second))) return listen.apply(this, args);
    const chosen = isMain(this, asked);
    if (!chosen) askedPort.set(this, asked);
    this.once("listening", () => {
      const port = chosen ? appPort : address.call(this)?.port;
      // Workers of a cluster share a port, and write the same.
      try { if (movedTo(asked) !== port) fs.writeFileSync(movedFile(asked), String(port)); } catch { /* run ended */ }
      // Some apps open a port only to see if it is free.
      if (!web) this.once("close", () => { if (movedTo(asked) === port) fs.rmSync(movedFile(asked), { force: true }); });
      record({ type: "opened", port: asked, web });
      if (web) record({ type: "serve" });
    });
    if (chosen) {
      main = this; onLocalhost = options.host === "localhost";
      const free = () => { if (main === this) main = undefined; };
      this.once("close", free); this.once(errorMonitor, free);
      this.once("listening", () => setTimeout(() => record({ type: "listen", port: appPort, own: asked, secure: !(this instanceof http.Server), routes: routes?.() }), 200).unref());
    }
    // The tool asks on 127.0.0.1. An app on "localhost" can be on ::1 only, so give any single address up for it.
    const single = options.host && !/^(0\.0\.0\.0|::)$/.test(options.host);
    return listen.call(this, { ...options, port: chosen ? appPort : 0, ...(single && { host: "127.0.0.1" }) }, callback ?? undefined);
  };

  function connect(...args) {
    const [options, callback] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
    const port = Number(options.port), host = options.host || "localhost";
    const local = /^(localhost|127\.|::1$)/.test(host);
    const moved = local && !this[INTERNAL] ? movedTo(port) : undefined;
    if (moved) return original.call(this, { ...options, host: "127.0.0.1", port: moved }, callback);
    if (this[INTERNAL] || options.path || !port || (local && port === appPort)) return original.apply(this, args);
    const key = `${host}:${port}`;
    readControl();
    const mode = modeOf(key);
    record({ type: "connect", key, mode, at: callSite() });
    const go = (to) => original.call(this, { ...options, host: "127.0.0.1", port: to, lookup: undefined, family: undefined, localAddress: undefined, autoSelectFamily: false }, callback);
    if (mode === "down") return go(1);
    this.once("connect", () => {
      const from = this.localPort, target = { key, host, port };
      if (waiting.has(from)) { const attach = waiting.get(from); waiting.delete(from); attach(target); } else targets.set(from, target);
    });
    const address = proxy.address();
    if (address) return go(address.port);
    proxy.once("listening", () => { if (!this.destroyed) go(proxy.address().port); });
    return this;
  }
  connect.outageProof = true;
  net.Socket.prototype.connect = connect;
}
