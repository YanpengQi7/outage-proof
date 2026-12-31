#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { brief } from "./brief.mjs";
import { depends, prestart, startCommand } from "./detect.mjs";
import { asBefore, copies, FAULTS, inspect, isLocal } from "./runner.mjs";
import { opened, places, title, when } from "./words.mjs";

const HELP = `Usage: outage-proof [options] [-- start command]

Run it in your app's folder. It starts copies of the app, breaks each service
the app connects to, and reports what goes down. Run it again after a fix to compare.

The copies use the real services in your app's settings. Never point it at production.

  --path <path>      Test this path. Repeat for more. Default: found automatically.
                     Can hold a method and a JSON body: 'POST /orders {"item":1}'
  --header <k: v>    Send this header, e.g. for authentication. Repeat for more
  --port <n>         Test the web server on this port, if the app opens several.
                     Default: the one that listens on $PORT, or else the first one
  --faults <list>    down,hang,stop,slow. Default: down,hang,stop
  --outage <seconds> How long each outage lasts at least. Default: 3. Use 30 or more to find
                     clients that give up after a while
  --parallel <n>     Copies of the app to run at once. Default: one less than the CPU cores, at most 4
  --config <file>    Read options from a JSON file
  --fresh            Ignore the previous report
  --demo             Show it on a small shop that comes with it. Takes about a minute
  --version
  --help

Exit code: 1 for a crash, damage to other endpoints, no recovery or a lost endpoint, 0 for none of
these, 2 if nothing could be tested. Details are in .outage-proof/fix.md and .outage-proof/report.json.`;
if (Number(process.versions.node.split(".")[0]) < 22) { console.error(`outage-proof needs Node.js 22 or newer. This is ${process.versions.node}.`); process.exit(2); }
const args = process.argv.slice(2), split = args.indexOf("--");
// Both "--path /a" and "--path=/a" are common.
const flags = (split < 0 ? args : args.slice(0, split)).flatMap(a => { const [, name, value] = /^(--[a-z]+)=(.*)$/s.exec(a) ?? []; return name ? [name, value] : [a]; });
const cli = { path: [], header: [] };
for (let i = 0; i < flags.length; i++) {
  const name = flags[i].replace(/^--/, "");
  if (["help", "fresh", "demo", "version"].includes(name)) cli[name] = true;
  else if (["path", "header"].includes(name) && flags[i + 1]) cli[name].push(flags[++i]);
  else if (["faults", "config", "outage", "parallel", "port"].includes(name) && flags[i + 1]) cli[name] = flags[++i];
  else { console.error(`Unknown or incomplete option: ${flags[i]}\n\n${HELP}`); process.exit(2); }
}
const unknown = cli.faults?.split(",").filter(f => ![...FAULTS, "slow"].includes(f));
if (unknown?.length) { console.error(`Unknown fault: ${unknown.join(", ")}. Use down, hang, stop or slow.`); process.exit(2); }
for (const name of ["outage", "parallel", "port"]) if (cli[name] && !(Number(cli[name]) >= 1)) { console.error(`--${name} needs a number of at least 1.`); process.exit(2); }
if (cli.header.some(h => !(h.indexOf(":") > 0))) { console.error('--header needs a name and a value, such as "authorization: Bearer ...".'); process.exit(2); }
// Copies of the app run in their own process groups, so Ctrl+C does not reach them. Ending normally stops them.
for (const [name, number] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]]) process.on(name, () => process.exit(128 + number));
if (cli.help) { console.log(HELP); process.exit(0); }
if (cli.version) { console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version); process.exit(0); }

const color = (code, text) => (process.env.FORCE_COLOR || process.stdout.isTTY) && !process.env.NO_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
const red = t => color(31, t), green = t => color(32, t), yellow = t => color(33, t), dim = t => color(2, t);

const quote = arg => /^[\w./:=,@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
/** This command with another path, ready to paste. The value of a header can be a secret, so it is left out. */
function commandFor(path) {
  const kept = flags.flatMap((flag, i) => ["--path", "--header"].includes(flag) || ["--path", "--header"].includes(flags[i - 1]) ? [] : [flag]);
  return ["npx outage-proof", ...[...kept, ...cli.header.flatMap(h => ["--header", `${h.slice(0, h.indexOf(":"))}: ...`]), "--path", path, ...(split < 0 ? [] : args.slice(split))].map(quote)].join(" ");
}
const list = (items, most = 5) => `${items.slice(0, most).join(", ")}${items.length > most ? ` and ${items.length - most} more` : ""}`;

// A run is silent for up to a minute at a time, so a terminal shows that it goes on. Logs and pipes do not get this line.
const live = process.stdout.isTTY && !process.env.CI, began = Date.now();
let doing = "";
const draw = () => { if (live && doing) process.stdout.write(`\r\x1b[2K${dim(`       ${doing}, ${Math.round((Date.now() - began) / 1000)}s`)}`); };
const clear = () => { if (live && doing) process.stdout.write("\r\x1b[2K"); };
const say = text => { clear(); console.log(text); draw(); };
if (live) { setInterval(draw, 1000).unref(); process.on("exit", clear); }

if (cli.demo) await import("../examples/demo/run.mjs");
else {
let out;
try {
  const file = cli.config ? JSON.parse(readFileSync(cli.config, "utf8")) : {};
  const cwd = resolve(cli.config ? dirname(cli.config) : ".", file.cwd ?? ".");
  out = join(cwd, ".outage-proof");
  const saved = join(out, "report.json");
  let before = !cli.fresh && existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : undefined;
  // A run that tested nothing must not decide what later runs test, or make its endpoints look lost after the suggested --path.
  // Paths that were given by hand stay.
  if (!before?.map.probes.some(p => p.healthy) || !(before.map.chosen || before.scenarios.length)) before = undefined;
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
    ...(cli.port && { webPort: Number(cli.port) }),
    ...(cli.parallel && { parallel: Math.floor(Number(cli.parallel)) }),
  };
  const bad = config.probes?.find(p => !/^([A-Z]+ )?\//.test(p));
  if (bad !== undefined) throw new Error(`A path must start with "/", such as /orders. This one does not: ${bad}`);
  doing = "starting the app and looking for endpoints";
  say(`${dim("start")}  ${config.start}`);
  if (split < 0 && !file.start && prestart(cwd)) say(yellow("note   package.json has a prestart script, which is not run here. If the app needs it, run it first: npm run prestart"));
  const skipped = new Set();
  let done = 0, all = 0;
  const report = await inspect(config, event => {
    if (event.type === "map") {
      clear(); doing = "";
      const { map, scenarios: total, unused, untested } = event, missing = map.missing.map(m => m.service), external = [...new Set([...map.probes.flatMap(p => p.dependencies), ...unused])], remote = external.filter(d => !isLocal(d));
      const fresh = config.also ? map.probes.filter(p => !config.also.includes(p.path)).length : 0;
      say(`${dim("found")}  ${map.probes.length} endpoint${map.probes.length === 1 ? "" : "s"} to test${fresh ? `, ${fresh} of them new since the last run` : ""}`);
      for (const p of map.probes) say(`       ${p.healthy ? " " : red("x")} ${p.path} ${dim(`${p.status ?? p.error}  uses ${p.dependencies.join(", ") || "nothing external"}`)}`);
      if (unused.length) say(`         ${dim(`no endpoint uses ${unused.join(", ")}, but the app connects to it`)}`);
      if (remote.length) say(yellow(`note   not on this machine: ${remote.join(", ")}. Make sure these are not production.`));
      if (map.otherWeb.length && map.web > 0 && !config.webPort) say(yellow(`note   the app opens several web servers. This run tests the one on port ${map.web}. Use --port ${map.otherWeb[0]} for ${map.otherWeb.length > 1 ? "another" : "the other"}.`));
      for (const m of map.missing) say(yellow(`note   the app could not reach ${m.service} (${m.code}) before anything was broken. Is it running?`));
      const failing = map.tried.filter(p => !(p.status < 500) && !map.probes.some(q => q.path === p.path));
      if (failing.length) say(yellow(`note   not tested, because they fail without an outage: ${list(failing.map(p => `${p.path} (${p.status ?? p.error})`))}`));
      const refused = codes => map.tried.filter(p => codes.includes(p.status) && !map.probes.some(q => q.path === p.path)).map(p => p.path);
      const login = refused([401, 403]), limited = refused([429]);
      if (login.length) say(yellow(`note   not tested, because they need a login: ${list(login)}. Add one with --header "authorization: Bearer ..." or --header "cookie: ..."`));
      if (limited.length) say(yellow(`note   the app's rate limit refused some requests (429): ${list(limited)}. Raise it for this test.`));
      for (const service of map.unseen) say(yellow(`note   Prisma connects to ${service} by itself, so that connection cannot be broken.`));
      const other = untested.filter(d => !missing.includes(d));
      if (other.length) say(yellow(`note   not tested: ${other.join(", ")}. Only endpoints that are not in the list above use it.`));
      if (event.neverStops && total) say(yellow("note   the app does not stop on SIGTERM even when all is well, so shutdown is not tested."));
      if (total) say(`${dim("test")}   ${total} outage${total === 1 ? "" : "s"}\n`);
      else if (missing.length) say(`\n${yellow("Nothing was tested.")} Start ${missing.join(" and ")} first, or change the address in the app's settings.`);
      else if (map.secure && !map.probes.some(p => p.healthy)) say(`\n${yellow("The app serves HTTPS, so nothing was tested.")} Start it with plain HTTP.`);
      else {
        const found = map.probes.some(p => p.healthy), guess = found ? undefined : map.tried.find(p => p.path.startsWith("/") && p.path !== "/" && ![404, 405].includes(p.status));
        say(`\n${yellow(`Nothing was tested: ${!found ? "no endpoint answered normally" : untested.length ? "none of these endpoints uses an external service" : "these endpoints did not make the app connect to an external service"}.`)}${found ? "" : `\nTried: ${list(map.tried.map(p => `${p.path} (${p.status ?? p.error})`))}`}`);
        if (found && !map.hooked) say(`The app's server started without outage-proof, so its connections were not seen. This happens when the start command sets NODE_OPTIONS, or runs something else than Node.js. Pass the command that starts the server itself, such as: npx outage-proof -- node server.js`);
        else if (map.writes && !guess) say(`The app seems to accept ${list(map.writes, 3)}. Such a request can change data, so it is only sent if you ask for it,
and then many times. Use a test database, and a body that the endpoint accepts:

  ${commandFor(`${map.writes[0]} {"item":1}`)}`);
        else say(`Run it with an endpoint that uses a service${guess ? "" : " in place of /your-endpoint"}, and with --header if it needs a login:

  ${commandFor(guess?.path ?? "/your-endpoint")}

For another method than GET, use --path 'POST /orders {"item":1}'.${depends(cwd, "graphql") ? ` For GraphQL: --path 'POST /graphql {"query":"{ users { id } }"}'.` : ""}`);
      }
      all = total;
    } else {
      const { dependency, findings, untested } = event.result;
      done++;
      if (untested && !skipped.has(dependency)) say(`${yellow("skip")}   ${dependency}: not tested, because the new copy of the app did not connect to it`);
      if (untested) skipped.add(dependency);
      else if (!findings.length) say(`${green("ok")}     ${when(event.result)}, the app copes`);
      for (const f of findings) {
        say(`${f.kind === "stuck_shutdown" ? yellow("stuck ") : f.severity === "medium" ? yellow("slow  ") : red("BROKEN")} ${when(f)}, ${title(f)}`);
        if (f.crash?.origin.length) say(dim(`       ${f.crash.message.slice(0, 110)}\n       at ${places(f).join("\n       at ")}`));
        else if (f.kind !== "crash") say(dim(`       ${list(f.paths) || "no endpoint uses it"}${opened(f).length ? `, connects at ${opened(f)[0]}` : ""}`));
      }
    }
    clear();
    doing = done < all ? `${done} of ${all} outages done` : "";
    draw();
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, ".gitignore"), "*\n");
  writeFileSync(saved, `${JSON.stringify(report, null, 2)}\n`);
  const serious = report.findings.filter(f => f.severity !== "medium");
  let lost = [];
  if (before) {
    const id = f => [f.dependency, f.fault, f.kind].join(), now = new Set(report.findings.map(id));
    // With another --path, the endpoints of the last run were not asked.
    const asked = path => !report.map.chosen || report.map.probes.some(q => q.path === path);
    // One that now asks for a login never gets to the service, which must not look like a fix.
    const works = (p, q) => q.path === p.path && asBefore(p, q);
    lost = before.map.probes.filter(p => p.healthy && asked(p.path) && !report.map.probes.some(q => works(p, q)));
    const ran = f => report.scenarios.some(s => s.dependency === f.dependency && s.fault === f.fault);
    if (before.findings.length) console.log("\nSince the last run:");
    for (const f of before.findings) console.log(`  ${now.has(id(f)) ? red("still broken") : lost.length || !ran(f) || !f.paths.every(asked) ? yellow("not tested  ") : green("fixed       ")} ${when(f).slice(5)}: ${title(f)}`);
    // A broken endpoint must not look like a fix.
    for (const p of lost) {
      const { status, error } = report.map.tried.find(q => q.path === p.path) ?? {}, login = [401, 403].includes(status) ? `. Add the login with --header` : "";
      console.log(`  ${red("no longer works")} ${p.path}${status || error ? ` (${status ?? error})${login}` : ""}`);
    }
  }
  if (report.findings.length) {
    writeFileSync(join(out, "fix.md"), report.findings.map(brief).join("\n---\n\n"));
    console.log(`\nGive this to your coding agent: "Fix the problems in .outage-proof/fix.md"\nThen run outage-proof again to check the fix.`);
  } else if (lost.length) console.log(yellow("\nThis run does not confirm a fix, because not everything that worked before still does."));
  else if (report.scenarios.length) {
    writeFileSync(join(out, "fix.md"), "No problems found.\n"); console.log(green("\nNo problems found."));
    // Port 443 is mostly a check for updates or the like.
    const idle = report.map.startup.filter(d => !d.endsWith(":443") && !report.map.probes.some(p => p.healthy && p.dependencies.includes(d)) && report.scenarios.some(s => s.dependency === d));
    if (idle.length) console.log(yellow(`But none of these endpoints uses ${list(idle)}, so no request was sent that needs it. Use --path for one that does.`));
    if (!config.outageMs) console.log(dim("Each outage lasted a few seconds. Try --outage 30 for clients that give up after a while."));
  }
  process.exitCode = serious.length || lost.length ? 1 : report.scenarios.length ? 0 : 2;
} catch (error) {
  clear(); doing = ""; console.error(red(error.message)); process.exitCode = 2;
  const { scenarios = [], findings = [] } = error.partial ?? {};
  if (scenarios.length) console.log(`\nThe run stopped early. ${scenarios.length === 1 ? "The outage" : `The ${scenarios.length} outages`} above still count${scenarios.length === 1 ? "s" : ""}.`);
  // report.json stays as it is: the next run must not take an outage that is missing here for one that is fixed.
  if (findings.length) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, ".gitignore"), "*\n");
    writeFileSync(join(out, "fix.md"), findings.map(brief).join("\n---\n\n"));
    console.log(`What it found is in .outage-proof/fix.md.`);
  }
}
}
