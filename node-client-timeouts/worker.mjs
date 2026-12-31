// Runs one client through one case in its own process, and tells measure.mjs what happened.
import { CLIENTS } from "./clients.mjs";

const { client: name, kind, port, fix = {}, bare } = JSON.parse(process.argv[2]);
const spec = CLIENTS[name], early = ["refused", "connect"].includes(kind);
const open = async () => { const opened = await spec.open(port, fix.options ?? {}, fix); if (!bare) spec.listen?.(opened); return opened; };
// Some clients connect as soon as they are made, so in these two cases that waits until the server is silent.
let client = early ? undefined : await open();
const said = word => new Promise(r => process.on("message", function hear(m) { if (m === word) { process.off("message", hear); r(); } }));
const describe = e => String(e?.code && !String(e.message).includes(e.code) ? `${e.code}: ${e.message}` : e?.message || e?.code || e).slice(0, 200);
const timed = async work => { const t = performance.now(); try { await work(); return { ms: Math.round(performance.now() - t), ok: true }; } catch (e) { return { ms: Math.round(performance.now() - t), ok: false, error: describe(e.errors?.[0] ?? e) }; } };
const query = () => spec.query(client, fix.query, fix.awaitConnect);
/** One more query, and if the client did not recover, one on a new client. */
const retry = async () => {
  const result = await timed(query);
  if (result.ok) return result;
  client = await open();
  return { ...result, fresh: await timed(query) };
};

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
  if (fix.limit) process.exit(0);
  // Nothing of ours keeps the process alive from here on, so it ends as soon as the client lets go.
  process.removeAllListeners("message");
  process.disconnect();
} else {
  process.send({ type: "done", ...await timed(query) });
  await again;
  process.send({ type: "again", ...await retry() });
}
