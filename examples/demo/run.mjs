// Runs outage-proof on a copy of the demo shop, repairs the shop, and runs it again.
// Everything stays on this machine.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = p => fileURLToPath(new URL(p, import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), "outage-proof-demo-"));
const warehouse = http.createServer((_, res) => res.end("42")).listen(0, "127.0.0.1");
await new Promise(r => warehouse.once("listening", r));
const env = { ...process.env, WAREHOUSE: `http://127.0.0.1:${warehouse.address().port}` };
const run = () => new Promise(r => { console.log("$ outage-proof"); spawn(process.execPath, [here("../../src/cli.mjs")], { cwd, env, stdio: "inherit" }).on("exit", r); });
const lines = f => readFileSync(here(f), "utf8").split("\n").slice(1).map(l => l.trim());
try {
  for (const f of ["package.json", "server.mjs"]) cpSync(here(f), join(cwd, f));
  const broken = await run();
  const old = lines("server.mjs");
  console.log("\n# server.mjs after the fix");
  for (const line of lines("fixed.mjs").filter(l => !old.includes(l))) console.log(`+ ${line}`);
  cpSync(here("fixed.mjs"), join(cwd, "server.mjs"));
  console.log();
  const fixed = await run();
  process.exitCode = broken === 1 && fixed === 0 ? 0 : 1;
} finally { warehouse.closeAllConnections(); warehouse.close(); rmSync(cwd, { recursive: true, force: true }); }
