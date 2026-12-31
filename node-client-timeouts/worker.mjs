// Runs one client through one case in its own process, and tells measure.mjs what happened.
import { CLIENTS, SEND } from "./clients.mjs";

const { client: name, kind, port, fix = {}, bare } = JSON.parse(process.argv[2]);
const spec = CLIENTS[name], early = ["refused", "connect"].includes(kind), consumes = spec.kind === "consumer", queue = `node-client-timeouts-${process.pid}-${Date.now()}`, RECEIVE = 90_000;
/** What a consumer calls. `received` waits for one message, and `told` ends when the client reports a problem. */
function events() {
  const waits = new Map(), seen = new Set();
  let lost;
  const told = new Promise((_, reject) => { lost = reject; });
  told.catch(() => {});
  return { queue, told, lost, got: text => { seen.add(text); waits.get(text)?.(); }, received: text => seen.has(text) ? undefined : new Promise(r => waits.set(text, r)) };
}
const open = async () => { const opened = await spec.open(port, fix.options ?? {}, fix, consumes ? events() : undefined); if (!bare) spec.listen?.(opened); return opened; };
// Some clients connect as soon as they are made, so in these two cases that waits until the server is silent.
let client = early ? undefined : await open();
const said = word => new Promise(r => process.on("message", function hear(m) { if (m === word) { process.off("message", hear); r(); } }));
const describe = e => String(e?.code && !String(e.message).includes(e.code) ? `${e.code}: ${e.message}` : e?.message || e?.code || e).slice(0, 200);
const timed = async work => { const t = performance.now(); try { await work(); return { ms: Math.round(performance.now() - t), ok: true }; } catch (e) { return { ms: Math.round(performance.now() - t), ok: false, error: describe(e.errors?.[0] ?? e) }; } };
const start = async () => { await spec.start(client); client.started = true; };
let sent = 0;
/** For a consumer, a query is one message from somebody else, and it ends when the consumer has it. */
const receive = async () => {
  if (!client.started) await start();
  const text = `message ${++sent}`;
  await SEND[spec.server](port, queue, text);
  let timer;
  await Promise.race([client.received(text), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no message within ${RECEIVE / 1000} s`)), RECEIVE); })]).finally(() => clearTimeout(timer));
};
const query = consumes ? receive : () => spec.query(client, fix.query, fix.awaitConnect);
/** One more query, and if the client did not recover, one on a new client. */
const retry = async () => {
  const result = await timed(query);
  if (result.ok) return result;
  client = await open();
  return { ...result, fresh: await timed(query) };
};

// The topic has to be there before a consumer subscribes to it.
if (consumes && kind !== "refused") await SEND[spec.server](port, queue, "first");
if (!early) await query();
const go = said("go"), again = said("again");
process.send({ type: "ready" });
await go;
client ??= await open();
if (kind === "restart") {
  await again;
  process.send({ type: "again", ...await retry() });
} else if (kind.startsWith("close") || kind === "control") {
  let busy;
  if (kind === "closeBusy") { busy = timed(query); await new Promise(r => setTimeout(r, 500)); }
  const closed = await timed(() => Promise.race([spec.close(client), ...(fix.limit ? [new Promise(r => setTimeout(r, fix.limit))] : [])]));
  // Exiting before the message is out would lose it.
  await new Promise(r => process.send({ type: "done", ...closed }, r));
  if (fix.kill) process.kill(process.pid, "SIGKILL");
  if (fix.limit) process.exit(0);
  // Nothing of ours keeps the process alive from here on, so it ends as soon as the client lets go.
  process.removeAllListeners("message");
  process.disconnect();
} else if (kind === "silent" || kind === "healthy") {
  timed(() => client.told).then(result => process.send({ type: "done", ...result }));
  await again;
  process.send({ type: "again", ...await retry() });
} else {
  process.send({ type: "done", ...await timed(consumes ? start : query) });
  await again;
  process.send({ type: "again", ...await retry() });
}
