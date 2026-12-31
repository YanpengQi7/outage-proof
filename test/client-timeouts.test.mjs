import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = p => fileURLToPath(new URL(p, import.meta.url));
test("the page about client timeouts says what the measured results say", () => {
  const page = execFileSync(process.execPath, [here("../node-client-timeouts/page.mjs"), "--print"], { encoding: "utf8" });
  assert.equal(readFileSync(here("../node-client-timeouts/README.md"), "utf8"), page);
});
test("the page leaves out a setting that was not measured yet", () => {
  const dir = mkdtempSync(join(tmpdir(), "outage-proof-page-"));
  try {
    for (const name of ["page.mjs", "clients.mjs", "results.json"]) cpSync(here(`../node-client-timeouts/${name}`), join(dir, name));
    const results = JSON.parse(readFileSync(join(dir, "results.json"), "utf8")), setting = "new Redis\\({ socketTimeout: 2000 }\\)", print = () => execFileSync(process.execPath, [join(dir, "page.mjs"), "--print"], { encoding: "utf8" });
    assert.match(print(), new RegExp(setting));
    results.rounds = results.rounds.map(round => round.filter(r => !r.change?.options?.socketTimeout));
    writeFileSync(join(dir, "results.json"), JSON.stringify(results));
    const page = print();
    assert.doesNotMatch(page, new RegExp(setting));
    assert.doesNotMatch(page, /\| {2}\|$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("the page is not written if a change leaves the app without a working client", () => {
  const dir = mkdtempSync(join(tmpdir(), "outage-proof-page-"));
  try {
    for (const name of ["page.mjs", "clients.mjs", "results.json"]) cpSync(here(`../node-client-timeouts/${name}`), join(dir, name));
    const results = JSON.parse(readFileSync(join(dir, "results.json"), "utf8")), print = () => execFileSync(process.execPath, [join(dir, "page.mjs"), "--print"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    // kafkajs does not recover after a failed first connection. The page says so, because a new client does work.
    const row = results.rounds[0].find(r => r.client === "kafkajs" && r.case === "connect" && r.variant === "fix");
    assert.equal(row.again.ok, false);
    assert.match(print(), /After a failed first connection, .*`Broker not connected`\. A new client worked\./);
    row.again.fresh = { ms: 1, ok: false, error: "still broken" };
    writeFileSync(join(dir, "results.json"), JSON.stringify(results));
    assert.throws(print, /kafkajs: the fix for "connect" did not work/);
    // A setting that reports a lost server to a consumer whose server answers is no fix either.
    const quiet = results.rounds[0].find(r => r.client === "kafkajs consumer" && r.case === "healthy" && r.variant === "fix");
    delete quiet.waitingMs;
    Object.assign(quiet, { ms: 5000, ok: false, error: "REQUEST_TIMEOUT: Fetch" });
    writeFileSync(join(dir, "results.json"), JSON.stringify(results));
    assert.throws(print, /kafkajs consumer: the fix for "silent" reports a lost server while the server answers/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
