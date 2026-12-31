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
