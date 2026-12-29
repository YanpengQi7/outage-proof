#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { brief } from "./brief.mjs";
import { startCommand } from "./detect.mjs";
import { copies, FAULTS, inspect, isLocal } from "./runner.mjs";

const HELP = `Usage: outage-proof [options] [-- start command]

Run it in your app's folder. It starts copies of the app, breaks each service
the app connects to, and reports what goes down. Run it again after a fix to compare.

The copies use the real services in your app's settings. Never point it at production.

  --path <path>      Test this path. Repeat for more. Default: found automatically
  --header <k: v>    Send this header, e.g. for authentication. Repeat for more
  --faults <list>    down,hang,stop,slow. Default: down,hang,stop
  --outage <seconds> How long each outage lasts at least. Default: 3. Use 30 or more to find
                     clients that give up after a while
  --parallel <n>     Copies of the app to run at once. Default: one less than the CPU cores, at most 4
  --config <file>    Read options from a JSON file
  --fresh            Ignore the previous report
  --demo             Show it on a small shop that comes with it. Takes about a minute
  --help`;
const args = process.argv.slice(2), split = args.indexOf("--"), flags = split < 0 ? args : args.slice(0, split);
const cli = { path: [], header: [] };
for (let i = 0; i < flags.length; i++) {
  const name = flags[i].replace(/^--/, "");
  if (["help", "fresh", "demo"].includes(name)) cli[name] = true;
  else if (["path", "header"].includes(name) && flags[i + 1]) cli[name].push(flags[++i]);
  else if (["faults", "config", "outage", "parallel"].includes(name) && flags[i + 1]) cli[name] = flags[++i];
  else { console.error(`Unknown or incomplete option: ${flags[i]}\n\n${HELP}`); process.exit(2); }
}
const unknown = cli.faults?.split(",").filter(f => ![...FAULTS, "slow"].includes(f));
if (unknown?.length) { console.error(`Unknown fault: ${unknown.join(", ")}. Use down, hang, stop or slow.`); process.exit(2); }
for (const name of ["outage", "parallel"]) if (cli[name] && !(Number(cli[name]) >= 1)) { console.error(`--${name} needs a number of at least 1.`); process.exit(2); }
// Copies of the app run in their own process groups, so Ctrl+C does not reach them. Ending normally stops them.
for (const [name, number] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]]) process.on(name, () => process.exit(128 + number));
if (cli.help) { console.log(HELP); process.exit(0); }

const color = (code, text) => (process.env.FORCE_COLOR || process.stdout.isTTY) && !process.env.NO_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
const red = t => color(31, t), green = t => color(32, t), yellow = t => color(33, t), dim = t => color(2, t);
const WORDS = { down: "goes down", hang: "stops answering", slow: "gets slow", stop: "stops answering during shutdown" };
const when = f => `When ${f.dependency} ${WORDS[f.fault]}${f.dropped ? " and then drops its connections" : ""}${f.first ? " before its first use" : ""}`;
const title = f => f.worker ? "a server process crashes" : TITLE[f.kind];
const TITLE = { crash: "the whole app crashes", collateral: "endpoints that don't use it fail too", no_recovery: "the app stays broken after it comes back", long_wait: "requests wait over 15s", stuck_shutdown: "the app doesn't stop" };

if (cli.demo) await import("../examples/demo/run.mjs");
else try {
  const file = cli.config ? JSON.parse(readFileSync(cli.config, "utf8")) : {};
  const cwd = resolve(cli.config ? dirname(cli.config) : ".", file.cwd ?? ".");
  const out = join(cwd, ".outage-proof"), saved = join(out, "report.json");
  let before = !cli.fresh && existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : undefined;
  // A run that found nothing to test must not decide what later runs test.
  if (!before?.map.probes.some(p => p.healthy)) before = undefined;
  const headers = Object.fromEntries(cli.header.map(h => [h.slice(0, h.indexOf(":")).trim().toLowerCase(), h.slice(h.indexOf(":") + 1).trim()]));
  const config = {
    parallel: copies(availableParallelism()), ...file, cwd,
    start: split >= 0 ? args.slice(split + 1).join(" ") : file.start ?? startCommand(cwd),
    headers: { ...file.headers, ...headers },
    probes: cli.path.length ? cli.path : file.probes ?? (before?.map.chosen ? before.map.probes.map(p => p.path) : undefined),
    // Test the same endpoints again, and look for new ones.
    ...(before && !before.map.chosen && { also: before.map.probes.map(p => p.path), seen: before.map.tried?.filter(p => p.status < 400).map(p => p.path) }),
    ...(cli.faults && { faults: cli.faults.split(",") }),
    ...(cli.outage && { outageMs: Number(cli.outage) * 1000 }),
    ...(cli.parallel && { parallel: Math.floor(Number(cli.parallel)) }),
  };
  console.log(`${dim("start")}  ${config.start}`);
  const skipped = new Set();
  const report = await inspect(config, event => {
    if (event.type === "map") {
      const { map, scenarios: total, unused, untested } = event, external = [...new Set([...map.probes.flatMap(p => p.dependencies), ...unused])], remote = external.filter(d => !isLocal(d));
      const fresh = config.also ? map.probes.filter(p => !config.also.includes(p.path)).length : 0;
      console.log(`${dim("found")}  ${map.probes.length} endpoints to test${fresh ? `, ${fresh} of them new since the last run` : ""}`);
      for (const p of map.probes) console.log(`       ${p.healthy ? " " : red("x")} ${p.path} ${dim(`${p.status ?? p.error}  uses ${p.dependencies.join(", ") || "nothing external"}`)}`);
      if (unused.length) console.log(`         ${dim(`no endpoint uses ${unused.join(", ")}, but the app connects to it`)}`);
      if (remote.length) console.log(yellow(`note   not on this machine: ${remote.join(", ")}. Make sure these are not production.`));
      if (untested.length) console.log(yellow(`note   not tested: ${untested.join(", ")}. Only endpoints that are not in the list above use it.`));
      if (event.neverStops && total) console.log(yellow("note   the app does not stop on SIGTERM even when all is well, so shutdown is not tested."));
      if (total) console.log(`${dim("test")}   ${total} outage${total === 1 ? "" : "s"}\n`);
      else if (map.probes.some(p => p.healthy)) console.log(`\n${yellow(untested.length ? "None of these endpoints use an external service, so nothing was broken." : "The app does not connect to an external service, so there is nothing to break.")}\nTry --path for an endpoint that does, and --header if it needs a login.`);
      else console.log(`\n${yellow("No endpoint answered normally, so nothing was tested.")}\nTried: ${map.tried.slice(0, 5).map(p => `${p.path} (${p.status ?? p.error})`).join(", ")}${map.tried.length > 5 ? ` and ${map.tried.length - 5} more` : ""}\nTry --path for one that works, and --header if it needs a login.`);
    } else {
      const { dependency, findings, untested } = event.result;
      if (untested && !skipped.has(dependency)) console.log(`${yellow("skip")}   ${dependency}: not tested, because the new copy of the app did not connect to it`);
      if (untested) skipped.add(dependency);
      else if (!findings.length) console.log(`${green("ok")}     ${when(event.result)}, the app copes`);
      for (const f of findings) {
        console.log(`${f.kind === "stuck_shutdown" ? yellow("stuck ") : f.severity === "medium" ? yellow("slow  ") : red("BROKEN")} ${when(f)}, ${title(f)}`);
        if (f.crash?.origin.length) console.log(dim(`       ${f.crash.message.slice(0, 110)}\n       at ${(f.crash.origin.some(l => !l.includes("node_modules")) ? f.crash.origin.filter(l => !l.includes("node_modules")).slice(0, 1) : f.crash.origin.slice(0, 2)).join("\n       at ")}`));
      }
    }
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, ".gitignore"), "*\n");
  writeFileSync(saved, `${JSON.stringify(report, null, 2)}\n`);
  const serious = report.findings.filter(f => f.severity !== "medium");
  let lost = [];
  if (before) {
    const id = f => [f.dependency, f.fault, f.kind].join(), now = new Set(report.findings.map(id));
    lost = before.map.probes.filter(p => p.healthy && !report.map.probes.some(q => q.path === p.path && q.healthy));
    const ran = f => report.scenarios.some(s => s.dependency === f.dependency && s.fault === f.fault);
    if (before.findings.length) console.log("\nSince the last run:");
    for (const f of before.findings) console.log(`  ${now.has(id(f)) ? red("still broken") : lost.length || !ran(f) ? yellow("not tested  ") : green("fixed       ")} ${when(f).slice(5)}: ${title(f)}`);
    // A broken endpoint must not look like a fix.
    for (const p of lost) console.log(`  ${red("no longer works")} ${p.path}`);
  }
  if (report.findings.length) {
    writeFileSync(join(out, "fix.md"), report.findings.map(brief).join("\n---\n\n"));
    console.log(`\nGive this to your coding agent: "Fix the problems in .outage-proof/fix.md"\nThen run outage-proof again to check the fix.`);
  } else if (report.scenarios.length) { writeFileSync(join(out, "fix.md"), "No problems found.\n"); console.log(green("\nNo problems found.")); if (!config.outageMs) console.log(dim("Each outage lasted a few seconds. Try --outage 30 for clients that give up after a while.")); }
  process.exitCode = serious.length || lost.length ? 1 : report.scenarios.length ? 0 : 2;
} catch (error) { console.error(red(error.message)); process.exitCode = 2; }
