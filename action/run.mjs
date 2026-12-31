// Runs outage-proof for the GitHub Action, then shows the result in the job and the pull request.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { annotations, table } from "./result.mjs";

const { OP_START, OP_DIRECTORY = ".", OP_PATHS, OP_HEADERS, OP_PORT, OP_FAULTS, OP_OUTAGE, OP_PARALLEL, OP_FAIL, OP_COMMENT, OP_TOKEN, ...env } = process.env;
if (Number(process.versions.node.split(".")[0]) < 22) { console.log(`::error::outage-proof needs Node.js 22 or newer, and this job has ${process.versions.node}. Add actions/setup-node before it.`); process.exit(2); }

const lines = text => (text ?? "").split("\n").map(l => l.trim()).filter(Boolean);
const option = (name, value) => value ? [name, value] : [];
const args = ["--fresh", ...lines(OP_PATHS).flatMap(p => ["--path", p]), ...lines(OP_HEADERS).flatMap(h => ["--header", h]),
  ...option("--port", OP_PORT), ...option("--faults", OP_FAULTS), ...option("--outage", OP_OUTAGE), ...option("--parallel", OP_PARALLEL), ...(OP_START ? ["--", OP_START] : [])];
const cwd = resolve(OP_DIRECTORY || "."), out = join(cwd, ".outage-proof");
// A result from before must not pass for this one.
rmSync(join(out, "report.json"), { force: true });
// The app does not get the token.
const code = await new Promise(r => spawn(process.execPath, [fileURLToPath(new URL("../src/cli.mjs", import.meta.url)), ...args], { cwd, env, stdio: "inherit" }).on("exit", c => r(c ?? 2)));

if (existsSync(join(out, "report.json"))) {
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")), text = table(report);
  for (const line of annotations(report, OP_DIRECTORY || ".")) console.log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report.findings.length ? `${text}\n<details><summary>For your coding agent</summary>\n\n${readFileSync(join(out, "fix.md"), "utf8")}\n</details>\n` : text);
  if (OP_COMMENT !== "false" && OP_TOKEN) await comment(text).catch(error => console.log(`::warning title=outage-proof::The result is not in the pull request: ${error.message}. The job needs "permissions: pull-requests: write", which GitHub does not give to pull requests from forks.`));
}
process.exitCode = code === 1 && OP_FAIL === "false" ? 0 : code;

/** Write the result to one comment, and to the same one next time. */
async function comment(text) {
  const { pull_request: pull } = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : {};
  if (!pull) return;
  // One comment for each app and job.
  const mark = `<!-- outage-proof ${JSON.stringify([env.GITHUB_WORKFLOW, env.GITHUB_JOB, OP_DIRECTORY]).replaceAll("--", "- -").replaceAll(">", "")} -->`;
  const call = async (path, method = "GET", body) => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues/${path}`, { method, signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${OP_TOKEN}`, accept: "application/vnd.github+json", "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return response.json();
  };
  const body = `${mark}\n${text}\n[Details and fix.md](${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID})`;
  for (let page = 1; ; page++) {
    const comments = await call(`${pull.number}/comments?per_page=100&page=${page}`);
    const mine = comments.find(c => c.user?.type === "Bot" && c.body?.startsWith(mark));
    if (mine) return call(`comments/${mine.id}`, "PATCH", { body });
    if (comments.length < 100) break;
  }
  await call(`${pull.number}/comments`, "POST", { body });
}
