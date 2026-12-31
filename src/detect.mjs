import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

const SKIP_DIR = /^(node_modules|\..*|test|tests|__tests__|spec|dist|build|coverage|public|static|docs|examples?|migrations)$/;
const UNSAFE = /log-?out|sign-?out|delete|remove|destroy|reset|clear|flush|purge|shutdown|restart|unsubscribe|revoke/i;
/** Names of actions, such as /send-mails or /orders/1/cancel. A GET route may have one, but a comparison does not say that GET is meant. */
const ACTION = /(?<![a-z])(?:re-?send|send|cancel|(?:de)?activate|enable|disable|pay|charge|refund|approve|reject|accept|confirm|verify|(?:un)?publish|trigger|execute|run|cron|migrate|seed|sync|import|create|update|add|save|drop|truncate|archive|invite|ban|block)(?![a-z])/;

export function startCommand(cwd) {
  const file = join(cwd, "package.json");
  if (!existsSync(file)) throw new Error(`No package.json in ${cwd}. Run this inside a Node.js app, or pass the start command: outage-proof -- node server.js`);
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (pkg.scripts?.start) return pkg.scripts.start;
  const entry = ["server.js", "app.js", "index.js", pkg.main].find(f => f && existsSync(join(cwd, f)));
  if (entry) return `node ${JSON.stringify(entry)}`;
  if (pkg.workspaces || existsSync(join(cwd, "pnpm-workspace.yaml"))) throw new Error("No start script found. This looks like a monorepo: run this in the folder of one app instead.");
  const other = ["dev", "start:dev", "serve", "start:prod"].find(name => pkg.scripts?.[name]);
  throw new Error(`No start script found. ${other ? `To use the ${other} script, run: npx outage-proof -- npm run ${other}` : "Pass the start command: outage-proof -- node server.js"}`);
}

/** Whether `npm start` would run another script first, often a build. Every copy would have to repeat it, so none does. */
export const prestart = cwd => { const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")); return !!(scripts?.start && scripts.prestart); };

/** Whether the app depends on a package with this in its name. */
export const depends = (cwd, name) => { try { return Object.keys(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).dependencies ?? {}).some(d => d.includes(name)); } catch { return false; } };

/** Whether the start command, or a script that it runs, sets NODE_OPTIONS itself. */
export function replacesNodeOptions(cwd, start) {
  let scripts = {};
  try { scripts = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts ?? {}; } catch { /* the command says it all */ }
  const runs = new Set([start]);
  for (const text of runs) for (const [, name] of text.matchAll(/\b(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?(?:-\S+\s+)*([\w:.-]+)/g)) if (typeof scripts[name] === "string") runs.add(scripts[name]);
  return [...runs].some(text => /\bNODE_OPTIONS=/.test(text));
}

/** Calls use(source, route) for every source file of the app. */
function eachFile(cwd, use) {
  let files = 0;
  const visit = (dir, route) => {
    for (const name of readdirSync(dir).sort()) {
      if (files > 2000) return;
      const full = join(dir, name), info = statSync(full, { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isDirectory()) { if (!SKIP_DIR.test(name)) visit(full, `${route}/${name}`); continue; }
      if (!/\.[cm]?[jt]sx?$/.test(name) || /\.(test|spec|d)\./.test(name) || info.size > 300_000) continue;
      files++;
      use(readFileSync(full, "utf8"), `${route}/${name}`);
    }
  };
  visit(cwd, "");
}

/**
 * Paths that look like GET routes in the source, then the same paths behind every prefix
 * that a router is given: first those from the same file. Wrong guesses are dropped once requested.
 */
export function scanSource(cwd) {
  const paths = new Set(), perFile = [];
  eachFile(cwd, (source, route) => {
    const all = pattern => [...source.matchAll(pattern)].map(m => m[1]);
    const own = [...all(/\.(?:get|all|route)\(\s*["'`](\/[^"'`\s$]*)["'`]/g), ...all(/\burl:\s*["'`](\/[^"'`\s$]*)["'`]/g)];
    const prefixes = [...all(/\bprefix:\s*["'`](\/[^"'`\s$]+)["'`]/g), ...all(/\.(?:use|route|mount|group|prefix|basePath)\(\s*["'`](\/[^"'`\s$]+)["'`]/g)];
    for (const path of own) paths.add(path);
    if (own.length || prefixes.length) perFile.push({ own, prefixes });
    const next = nextRoute(route);
    if (next) paths.add(next);
  });
  const prefixes = [...new Set(perFile.flatMap(f => f.prefixes))], own = [...new Set(perFile.flatMap(f => f.own))];
  const behind = (before, after) => { for (const a of before) for (const b of after) if (a !== b) paths.add(`${a}/${b}`.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1")); };
  for (const f of perFile) behind(f.prefixes, f.own);
  behind(prefixes, own);
  // One router inside another, e.g. /api and /v1. Large apps would give too many of these.
  if (prefixes.length ** 2 * own.length <= 400) for (const a of prefixes) behind(prefixes.filter(b => b !== a).map(b => a + b), own);
  return [...paths];
}

/** The path of a request under its usual names, and what is done to it before it is compared, such as .split("?")[0]. */
const REQUEST_PATH = String.raw`\b(?:url|pathname|path)\b(?:\??\.(?!startsWith)\w+\([^()\n]*\)|\[0\])*`, PATH = String.raw`["'\x60](?:GET )?(\/[^"'\x60\s$]*)["'\x60]`;
/** A name such as ORDERS or PATHS.orders, a regular expression, and a request path as the argument of a function. */
const NAME = String.raw`(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[\w$]+)*)`, REGEX = String.raw`(\/\^(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\/\\\n\[])+\/[a-z]*)`, ARGUMENT = String.raw`\([^;\n()]{0,60}?${REQUEST_PATH}`;
const OTHER_METHOD = /\bmethods?\s*(?:[!=]==?|:)\s*\[?\s*["'`](?!GET|HEAD)/;

/** A few paths that a regular expression from the source matches, such as /users/1 for /^\/users\/(\d+)$/. None if it has parts that are not understood. */
export function examples(literal) {
  const [, source, flags] = /^\/(.*)\/([a-z]*)$/s.exec(literal) ?? [], MOST = 8;
  if (!/^\^\\?\//.test(source ?? "")) return [];
  let i = 1;
  const either = () => {
    const found = [];
    do found.push(...sequence()); while (source[i] === "|" && ++i);
    return found.slice(0, MOST);
  };
  const sequence = () => {
    let texts = [""];
    while (i < source.length && !"|)".includes(source[i])) {
      const group = source[i] === "(", part = atom(), [quantifier, min] = /^(?:[*+?]|\{(\d+)(?:,\d*)?\})\??/.exec(source.slice(i)) ?? [""];
      i += quantifier.length;
      // What may be left out is left out, except for something like .* that stands for an id.
      const times = quantifier[0] === "?" || (quantifier[0] === "*" && group) ? 0 : Math.min(min ?? 1, 64);
      if (texts.some(text => text.length > 200)) throw new Error("not understood");
      texts = texts.flatMap(text => (times ? part : [""]).map(p => text + p.repeat(times || 1))).slice(0, MOST);
    }
    return texts;
  };
  const atom = () => {
    const [token] = /^(?:\((?:\?:|\?<\w+>|(?!\?))|\[(?:\\.|[^\]\\])*\]|\\[dw\W]|[^\\(\[])/.exec(source.slice(i)) ?? [];
    if (!token) throw new Error("not understood");
    i += token.length;
    if (token[0] === "(") { const found = either(); i++; return found; }
    if (token === "$") return [""];
    if (token === "." || token === "\\d" || token === "\\w") return ["1"];
    if (token[0] === "[") { const one = [..."1a8A-_"].find(c => new RegExp(`^${token}$`, flags).test(c)); if (!one) throw new Error("not understood"); return [one]; }
    return [token.at(-1)];
  };
  try { const pattern = new RegExp(source, flags.replace(/[gy]/g, "")); return either().filter(path => pattern.test(path)); } catch { return []; }
}

/** The text from this bracket to the one that closes it. */
function bracketed(source, start) {
  let depth = 0;
  for (let i = start; i < Math.min(source.length, start + 20_000); i++) {
    if ("[{(".includes(source[i])) depth++;
    else if ("]})".includes(source[i]) && !--depth) return source.slice(start, i + 1);
  }
  return "";
}
/** The code around a comparison or an entry of a table, up to the next bracket or semicolon. */
const around = (source, index) => source.slice(Math.max(0, index - 300), index).match(/[^;{}]*$/)[0] + source.slice(index, index + 300).match(/^[^;{}]*/)[0];

/**
 * Paths that the source compares with the one of the request: as text, or through a regular expression, a list
 * or a name from the same file. Calls add(path, code, literal) with the code around it, which can name a method.
 */
function eachComparison(source, add) {
  const matches = pattern => source.matchAll(new RegExp(pattern, "g"));
  const each = (literal, code) => { for (const path of literal.startsWith("/^") ? examples(literal) : [literal]) add(path, code); };
  /** What a name stands for. The last part of a longer one is looked for in objects, also for route.path in a list of routes. */
  const named = (name, value, code) => {
    const parts = name.split(".");
    if (parts.length === 1) for (const m of matches(String.raw`\bconst\s+${name.replaceAll("$", "\\$")}\s*(?::[^=\n]+)?=\s*${value}`)) each(m[1], code);
    // The request itself also has a path and a url.
    else if (!/^(?:req|request|ctx|c|url|location|this)$/.test(parts.at(-2))) for (const m of matches(String.raw`[{,\s]${parts.at(-1).replaceAll("$", "\\$")}\s*:\s*${value}`)) each(m[1], `${code} ${around(source, m.index + 1)}`);
  };
  const list = (text, code) => { for (const m of text.matchAll(new RegExp(String.raw`[\[,]\s*${PATH}`, "g"))) add(m[1], code); };
  // startsWith("/users/") needs something behind it.
  const direct = pattern => { for (const m of matches(pattern)) add(m[0].includes("startsWith") ? m[1].replace(/(.)\/$/, "$1/1") : m[1], around(source, m.index), true); };
  direct(String.raw`${REQUEST_PATH}\s*[!=]==?\s*${PATH}`);
  direct(String.raw`${PATH}\s*[!=]==?\s*(?:\w+\.)*${REQUEST_PATH}`);
  direct(String.raw`${REQUEST_PATH}\??\.startsWith\(\s*${PATH}`);
  const switched = new RegExp(String.raw`\bswitch\s*\([^\n]*${REQUEST_PATH}`).test(source);
  if (switched) direct(String.raw`\bcase\s+${PATH}\s*:`);
  // An object of handlers, as in handlers[req.url].
  if (new RegExp(String.raw`\w\[[^\]\n]*${REQUEST_PATH}`).test(source)) direct(String.raw`[{,]\s*${PATH}\s*[:(]`);

  for (const pattern of [String.raw`${REQUEST_PATH}\s*[!=]==?\s*${NAME}`, String.raw`${NAME}\s*[!=]==?\s*(?:\w+\.)*${REQUEST_PATH}`, ...(switched ? [String.raw`\bcase\s+${NAME}\s*:`] : [])])
    for (const m of matches(pattern)) named(m[1], PATH, around(source, m.index));
  for (const pattern of [String.raw`${REGEX}\.(?:test|exec)${ARGUMENT}`, String.raw`${REQUEST_PATH}\??\.match\(\s*${REGEX}`])
    for (const m of matches(pattern)) each(m[1], around(source, m.index));
  for (const pattern of [String.raw`${NAME}\.(?:test|exec)${ARGUMENT}`, String.raw`${REQUEST_PATH}\??\.match\(\s*${NAME}`])
    for (const m of matches(pattern)) named(m[1], REGEX, around(source, m.index));
  for (const m of matches(String.raw`(\[[^\[\]]*\])\.(?:includes|indexOf)${ARGUMENT}`)) list(m[1], around(source, m.index));
  for (const m of matches(String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\.(?:includes|indexOf|has|get)${ARGUMENT}`)) {
    const start = new RegExp(String.raw`\bconst\s+${m[1].replaceAll("$", "\\$")}\s*(?::[^=\n]+)?=\s*(?:new\s+(Set|Map)\b[^(\n]*\(\s*)?(?=\[)`).exec(source);
    if (!start) continue;
    const text = bracketed(source, start.index + start[0].length), code = around(source, m.index);
    // Only the first text of each pair in a Map is a path.
    if (start[1] === "Map") for (const pair of text.matchAll(new RegExp(String.raw`\[\s*${PATH}\s*,`, "g"))) add(pair[1], code); else list(text, code);
  }
}

/**
 * Paths that a server without a framework compares with the one of the request, unless it does so for another method than GET.
 * One that looks like an action must be compared as text, or for GET. In an app that has routes, only the latter counts.
 */
export function scanComparisons(cwd, hasRoutes = false) {
  const paths = new Set();
  eachFile(cwd, source => eachComparison(source, (path, code, literal) => {
    if (!OTHER_METHOD.test(code) && ((literal && !hasRoutes) || !ACTION.test(path) || /(?<!!==?\s*)["'`]GET\b/.test(code))) paths.add(path);
  }));
  return [...paths];
}

/** Next.js file routes. Both groups are empty for the home page, app/page. */
function nextRoute(route) {
  const next = /^(?:\/src)?\/(?:app(\/.*)?\/(?:route|page)|pages(\/.*))\.[jt]sx?$/.exec(route);
  return next && ((next[1] ?? next[2] ?? "").replace(/\/\([^)]*\)/g, "").replace(/\/index$/, "") || "/");
}

/**
 * Requests that change data, such as "POST /orders". They are never sent, only suggested. Those that DELETE are left out.
 * Unsure are paths in a file that looks at the method in another place.
 */
export function scanWrites(cwd) {
  const writes = new Set(), unsure = new Set(), files = [], mounts = new Map();
  eachFile(cwd, (source, route) => files.push([source, route]));
  // The prefix of a router, by the name of its variable.
  for (const [source] of files) {
    for (const m of source.matchAll(/\b(\w+)\s*=\s*new \w+\(\s*\{[^{}]*\bprefix:\s*["'`](\/[^"'`\s$]+)["'`]/g)) mounts.set(m[1], m[2]);
    for (const m of source.matchAll(/\.(?:use|route)\(\s*["'`](\/[^"'`\s$]+)["'`]\s*,\s*(\w+)\s*\)/g)) mounts.set(m[2], m[1]);
  }
  for (const [source, route] of files) {
    // Clients have the same methods, but are asked for the answer.
    for (const m of source.matchAll(/\b(?=\w)(?<!\b(?:await|return)\s+)(?!(?:axios|http|client|ky|got)\.)(\w+)\.(post|put|patch)\(\s*["'`](\/[^"'`\s$]*)["'`]/g)) writes.add(`${m[2].toUpperCase()} ${`${mounts.get(m[1]) ?? ""}${m[3]}`.replace(/(.)\/$/, "$1")}`);
    const other = /\bmethod\s*[!=]==?\s*["'`](POST|PUT|PATCH)\b/.exec(source)?.[1], next = nextRoute(route);
    if (other && next?.startsWith("/api/")) unsure.add(`${other} ${next}`);
    eachComparison(source, (path, code) => { const method = /\bmethods?\s*(?:===?|:)\s*\[?\s*["'`](POST|PUT|PATCH)\b/.exec(code)?.[1]; if (method) writes.add(`${method} ${path}`); else if (other) unsure.add(`${other} ${path}`); });
    if (new RegExp(REQUEST_PATH).test(source)) for (const m of source.matchAll(/["'`]((?:POST|PUT|PATCH) \/[^"'`\s$]*)["'`]\s*[:(]/g)) writes.add(m[1]);
    if (next) for (const m of source.matchAll(/\bexport\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH)\b/g)) writes.add(`${m[1]} ${next}`);
  }
  return { sure: [...writes], unsure: [...unsure] };
}

/** Turn route patterns into safe, requestable paths. */
export function candidates(...sources) {
  const seen = new Set();
  for (const path of sources.flat()) {
    const url = path.replace(/:\w+(\([^)]*\)|\{[^}]*\})?\??|\[+(\.\.\.)?\w+\]+|\{\w+\}/g, "1");
    if (/^\/[\w\-./~%@]*$/.test(url) && !UNSAFE.test(url) && !/\/_/.test(url)) seen.add(url);
  }
  return [...seen];
}
/** The same for "POST /orders/:id", without a request that was given already. */
export const writeCandidates = (writes, given = []) => [...new Set(writes.flatMap(write => {
  const [method, path] = write.split(" ");
  return path ? candidates([path]).map(url => `${method} ${url}`) : [];
}))].filter(write => !given.some(g => g === write || g.startsWith(`${write} `)));
export const links = html => [...html.matchAll(/(?:href|src)=["'](\/(?!\/)[^"'#?]*)/g)].map(m => m[1]);

/** Images, styles and scripts that a page links to. They say nothing that the page does not. */
const ASSET = /\.(?:svg|png|ico|jpe?g|gif|webp|avif|css|m?js|map|woff2?|ttf)$/i;
/** A few endpoints that together cover every dependency, plus some that use none. */
export function choose(probes, limit = 8) {
  const rank = p => !p.healthy || ((p.status >= 400 || ASSET.test(p.path)) && !p.dependencies.length) ? 9 : p.status < 400 ? 0 : 1;
  const groups = Object.values(Object.groupBy(probes.filter(p => rank(p) < 9).sort((a, b) => rank(a) - rank(b)), p => [...p.dependencies, "", ...p.maybe ?? []].sort().join()));
  const chosen = [];
  for (let i = 0; chosen.length < limit && groups.some(g => g[i]); i++) for (const g of groups) if (g[i] && chosen.length < limit && i < 3) chosen.push(g[i]);
  return chosen;
}

/** Stays below 32768: above that, Linux hands ports to outgoing connections, which could take one before the app does. */
export async function freePorts(count) {
  const free = port => new Promise(r => { const s = net.createServer().once("error", () => r(false)).listen(port, () => s.close(() => r(true))); });
  for (let base = 20_000 + Math.floor(Math.random() * 5000); base + count <= 32_768; base += count) {
    if ((await Promise.all(Array.from({ length: count }, (_, i) => free(base + i)))).every(Boolean)) return base;
  }
  throw new Error("No free ports found.");
}
