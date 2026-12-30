import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { annotations, table } from "../action/result.mjs";
import { brief } from "../src/brief.mjs";

const here = p => fileURLToPath(new URL(p, import.meta.url));
const finding = more => ({ kind: "crash", severity: "critical", dependency: "db:5432", fault: "down", paths: ["/a|b"], detail: "", sites: [], ...more });
const crash = (origin, message = "bad url postgres://me:secret@db") => ({ kind: "uncaught_exception", message, origin, stack: [] });
const report = (...findings) => ({ findings, scenarios: [{ dependency: "db:5432", fault: "down" }], map: { probes: [{ path: "/", healthy: true }] } });

test("shows each finding, without error messages that can hold a secret", () => {
  const text = table(report(finding({ crash: crash(["new Pool (node_modules/pg/index.js:1:1)", "start (src/db.js:52:15)"]) }), finding({ kind: "long_wait", severity: "medium", fault: "hang" })));
  assert.match(text, /2 problems/);
  assert.match(text, /\| \*\*Problem\*\* \| When `db:5432` goes down, the whole app crashes \| `start \(src\/db\.js:52:15\)` \|/);
  assert.match(text, /\| Warning \| When `db:5432` stops answering, requests wait over 15s \| `\/a\\\|b` \|/);
  assert.doesNotMatch(text, /secret/);
  assert.match(table(report()), /copes with every outage/);
  assert.match(table({ ...report(), scenarios: [] }), /nothing was tested/);
});
test("asks for a fix that fits the problem", () => {
  const goal = (kind, fault = "hang") => brief(finding({ kind, fault })).split("## Goal\n")[1];
  assert.match(goal("crash"), /must survive/);
  assert.match(goal("collateral"), /that do not use this dependency must answer/);
  assert.match(goal("no_recovery"), /without a restart/);
  assert.match(goal("long_wait"), /time limit/);
  assert.match(goal("stuck_shutdown", "stop"), /must stop on SIGTERM/);
  assert.match(brief(finding({ kind: "long_wait", fault: "hang" })), /^# When db:5432 stops answering, requests wait over 15s\n/);
});
test("puts a finding next to the code when its place is known", () => {
  const at = (origin, directory) => annotations(report(finding({ crash: crash(origin) })), directory)[0];
  assert.match(at(["start (src/db.js:52:15)"], "apps/shop"), /^::error file=apps\/shop\/src\/db\.js,line=52,title=outage-proof::When db:5432 goes down, the whole app crashes\.$/);
  assert.match(at(["server.js:2:14"]), /^::error file=server\.js,line=2,/);
  assert.match(at(["new Pool (/x/node_modules/pg/index.js:1:1)"]), /^::error title=/);
  assert.match(annotations(report(finding({ kind: "long_wait", severity: "medium" })))[0], /^::warning title=/);
});
test("runs the tool, writes the summary, and keeps one comment", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-action-")), comments = [{ id: 1, user: { type: "User" }, body: "hello" }], tokens = [];
  cpSync(here("./fixtures/simple"), join(cwd, "app"), { recursive: true });
  // Stands in for both GitHub and the service that the app uses.
  const server = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    if (req.url === "/") return res.end("42");
    tokens.push(req.headers.authorization);
    const edit = /comments\/(\d+)$/.exec(req.url);
    if (req.method === "POST") comments.push({ id: comments.length + 1, user: { type: "Bot" }, ...JSON.parse(body) });
    if (req.method === "PATCH") comments.find(c => c.id === Number(edit[1])).body = JSON.parse(body).body;
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(req.method === "GET" ? comments : {}));
  }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(cwd, "event.json"), JSON.stringify({ pull_request: { number: 7 } }));
  const run = env => new Promise(r => execFile(process.execPath, [here("../action/run.mjs")], { cwd, env: { ...process.env, NO_COLOR: "1", UPSTREAM: `${url}/`, OP_DIRECTORY: "app", OP_FAULTS: "down", OP_TOKEN: "t0ken", GITHUB_EVENT_PATH: join(cwd, "event.json"), GITHUB_STEP_SUMMARY: join(cwd, "summary.md"), GITHUB_API_URL: url, GITHUB_SERVER_URL: "https://github.example", GITHUB_REPOSITORY: "me/app", GITHUB_RUN_ID: "5", GITHUB_WORKFLOW: "ci", GITHUB_JOB: "test", ...env } }, (error, stdout, stderr) => r({ code: error?.code ?? 0, text: stdout + stderr })));
  try {
    const broken = await run({});
    assert.equal(broken.code, 1, broken.text);
    assert.match(broken.text, /::error file=app\/main\.mjs,line=\d+,/);
    assert.match(readFileSync(join(cwd, "summary.md"), "utf8"), /1 problem\n[\s\S]*For your coding agent[\s\S]*What ended the process/);
    assert.equal(comments.length, 2);
    assert.match(comments[1].body, /1 problem\n[\s\S]*github\.example\/me\/app\/actions\/runs\/5/);
    assert.ok(tokens.every(t => t === "Bearer t0ken"));
    const allowed = await run({ OP_FAIL: "false", OP_COMMENT: "false", OP_PATHS: "/orders\n/about" });
    assert.equal(allowed.code, 0, allowed.text);
    assert.match(allowed.text, /found {2}2 endpoints/);
    const fixed = await run({ FIXED: "1" });
    assert.equal(fixed.code, 0, fixed.text);
    assert.equal(comments.length, 2);
    assert.match(comments[1].body, /copes with every outage/);
    // A run that fails early must not show the result from before, and one that tested nothing always fails.
    const wrong = await run({ OP_FAULTS: "dwon", OP_FAIL: "false" });
    assert.equal(wrong.code, 2, wrong.text);
    assert.equal(existsSync(join(cwd, "app/.outage-proof/report.json")), false);
  } finally { server.closeAllConnections(); server.close(); rmSync(cwd, { recursive: true, force: true }); }
});
