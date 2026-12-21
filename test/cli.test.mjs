import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = p => fileURLToPath(new URL(p, import.meta.url));
test("finds everything itself, then confirms the fix on the second run", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-cli-"));
  cpSync(here("./fixtures/simple"), cwd, { recursive: true });
  const upstream = http.createServer((_, res) => res.end("42")).listen(0, "127.0.0.1");
  await new Promise(r => upstream.once("listening", r));
  const run = FIXED => new Promise(r => execFile(process.execPath, [here("../src/cli.mjs"), "--faults", "down"], { cwd, env: { ...process.env, FIXED, UPSTREAM: `http://127.0.0.1:${upstream.address().port}/` } }, (error, stdout, stderr) => r({ code: error?.code ?? 0, text: stdout + stderr })));
  try {
    const broken = await run("0");
    assert.equal(broken.code, 1, broken.text);
    assert.match(broken.text, /goes down, the whole app crashes/);
    assert.doesNotMatch(broken.text, /logout/);
    assert.match(readFileSync(join(cwd, ".outage-proof/fix.md"), "utf8"), /main\.mjs/);
    const fixed = await run("1");
    assert.equal(fixed.code, 0, fixed.text);
    assert.match(fixed.text, /fixed .*the whole app crashes/);
    assert.ok(existsSync(join(cwd, ".outage-proof/report.json")));
  } finally { upstream.closeAllConnections(); upstream.close(); rmSync(cwd, { recursive: true, force: true }); }
});
