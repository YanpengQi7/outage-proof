import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("breaks every connection when an outage begins, also those of that moment", () => {
  const dir = mkdtempSync(join(tmpdir(), "outage-proof-hook-"));
  writeFileSync(join(dir, "control.json"), "{}");
  // The library that stands in for Prisma's only says which address it was given.
  const app = `
    const net = require("node:net"), fs = require("node:fs"), sleep = ms => new Promise(r => setTimeout(r, ms));
    const open = async port => { const s = net.connect(port, "127.0.0.1"); s.on("error", () => {}); await new Promise(r => s.once("connect", r).once("close", r)); s.write("hi"); return s; };
    (async () => {
      const service = net.createServer(s => s.on("error", () => {}).on("data", d => s.write(d))).listen(0, "127.0.0.1"); await new Promise(r => service.once("listening", r));
      const port = service.address().port, library = { exports: {} };
      process.dlopen(library, "libquery_engine.so.node");
      const door = Number(new URL(new library.exports.QueryEngine({ datamodel: 'datasource db {\\n url = "postgresql://me@127.0.0.1:' + port + '/shop"\\n}' }).url).port);
      const held = await open(port); await sleep(200);
      const before = [held.destroyed, door !== port];
      fs.writeFileSync(${JSON.stringify(join(dir, "control.json"))}, JSON.stringify({ ["127.0.0.1:" + port]: "down" }));
      // Both start before the tool looks at its file the next time.
      const sockets = [held, await open(port), await open(door)];
      await sleep(300);
      console.log(JSON.stringify([before, sockets.map(s => s.destroyed)])); process.exit();
    })();`;
  try {
    const library = join(dir, "library.cjs"), hook = fileURLToPath(new URL("../src/hook.cjs", import.meta.url));
    writeFileSync(library, "process.dlopen = module => { module.exports = { QueryEngine: class { constructor(o) { this.url = o.datasourceOverrides.db; } } }; };");
    const { stdout, stderr } = spawnSync(process.execPath, ["--require", library, "--require", hook, "-e", app], { encoding: "utf8", timeout: 20_000, env: { ...process.env, NODE_OPTIONS: "", OUTAGE_PROOF_DIR: dir, OUTAGE_PROOF_APP_PORT: "9" } });
    assert.equal(stdout.trim(), "[[false,true],[true,true,true]]", stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("never shows a part of the password of a database that Prisma connects to by itself", () => {
  const { dlopen } = process, seen = [], library = { exports: {} };
  process.dlopen = module => { module.exports = { QueryEngine: class {} }; };
  try {
    createRequire(import.meta.url)("../src/prisma.cjs")({ seen: service => seen.push(service) });
    process.dlopen(library, "libquery_engine.so.node");
  } finally { process.dlopen = dlopen; }
  const named = {
    "sqlserver://db.example.com:1433;database=shop;user=sa;password=P@ssw0rd": "db.example.com:1433",
    "sqlserver://db\\main;password={a;b@c}": "db\\main",
    "postgresql://me:se/cr@et@db.example.com:5432/shop?sslmode=require": "db.example.com:5432",
    "postgresql://me:secret@db.example.com/shop?sslidentity=me.p12&sslpassword=P@ss": "its database",
    "postgresql://me:a?b=c@db.example.com/shop": "its database",
    "postgresql://me:secret@/shop?host=/var/run/postgresql": "its database",
    "mongodb://me:secret@one:27017,two:27017/shop?replicaSet=rs0": "one:27017,two:27017",
    "mongodb+srv://me:secret@cluster.example.com/?w=majority": "cluster.example.com",
  };
  for (const url of Object.keys(named)) new library.exports.QueryEngine({ datamodel: 'datasource db {\n url = env("URL")\n}', env: { URL: url } });
  assert.deepEqual(seen, Object.values(named));
});
