import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

const SKIP_DIR = /^(node_modules|\..*|test|tests|__tests__|spec|dist|build|coverage|public|static|docs|examples?|migrations)$/;
const UNSAFE = /log-?out|sign-?out|delete|remove|destroy|reset|clear|flush|purge|shutdown|restart|unsubscribe|revoke/i;

export function startCommand(cwd) {
  const file = join(cwd, "package.json");
  if (!existsSync(file)) throw new Error(`No package.json in ${cwd}. Run this inside a Node.js app, or pass the start command: outage-proof -- node server.js`);
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (pkg.scripts?.start) return pkg.scripts.start;
  const entry = ["server.js", "app.js", "index.js", pkg.main].find(f => f && existsSync(join(cwd, f)));
  if (entry) return `node ${JSON.stringify(entry)}`;
  if (pkg.workspaces || existsSync(join(cwd, "pnpm-workspace.yaml"))) throw new Error("No start script found. This looks like a monorepo: run this in the folder of one app instead.");
  throw new Error("No start script found. Pass the start command: outage-proof -- node server.js");
}

/** Whether `npm start` would run another script first, often a build. Every copy would have to repeat it, so none does. */
export const prestart = cwd => { const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")); return !!(scripts?.start && scripts.prestart); };

/**
 * Paths that look like GET routes in the source, then the same paths behind every prefix
 * that a router is given: first those from the same file. Wrong guesses are dropped once requested.
 */
export function scanSource(cwd) {
  const paths = new Set(), perFile = [];
  let files = 0;
  const visit = (dir, route) => {
    for (const name of readdirSync(dir).sort()) {
      if (files > 2000) return;
      const full = join(dir, name), info = statSync(full, { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isDirectory()) { if (!SKIP_DIR.test(name)) visit(full, `${route}/${name}`); continue; }
      if (!/\.[cm]?[jt]sx?$/.test(name) || /\.(test|spec|d)\./.test(name) || info.size > 300_000) continue;
      files++;
      const source = readFileSync(full, "utf8");
      const all = pattern => [...source.matchAll(pattern)].map(m => m[1]);
      const own = [...all(/\.(?:get|all|route)\(\s*["'`](\/[^"'`\s$]*)["'`]/g), ...all(/\burl:\s*["'`](\/[^"'`\s$]*)["'`]/g)];
      const prefixes = [...all(/\bprefix:\s*["'`](\/[^"'`\s$]+)["'`]/g), ...all(/\.(?:use|route|mount|group|prefix|basePath)\(\s*["'`](\/[^"'`\s$]+)["'`]/g)];
      for (const path of own) paths.add(path);
      if (own.length || prefixes.length) perFile.push({ own, prefixes });
      // Next.js file routes. Both groups are empty for the home page, app/page.
      const next = /^(?:\/src)?\/(?:app(\/.*)?\/(?:route|page)|pages(\/.*))\.[jt]sx?$/.exec(`${route}/${name}`);
      if (next) paths.add((next[1] ?? next[2] ?? "").replace(/\/\([^)]*\)/g, "").replace(/\/index$/, "") || "/");
    }
  };
  visit(cwd, "");
  const prefixes = [...new Set(perFile.flatMap(f => f.prefixes))], own = [...new Set(perFile.flatMap(f => f.own))];
  const behind = (before, after) => { for (const a of before) for (const b of after) if (a !== b) paths.add(`${a}/${b}`.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1")); };
  for (const f of perFile) behind(f.prefixes, f.own);
  behind(prefixes, own);
  // One router inside another, e.g. /api and /v1. Large apps would give too many of these.
  if (prefixes.length ** 2 * own.length <= 400) for (const a of prefixes) behind(prefixes.filter(b => b !== a).map(b => a + b), own);
  return [...paths];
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
export const links = html => [...html.matchAll(/(?:href|src)=["'](\/(?!\/)[^"'#?]*)/g)].map(m => m[1]);

/** A few endpoints that together cover every dependency, plus some that use none. */
export function choose(probes, limit = 8) {
  const rank = p => !p.healthy || (p.status >= 400 && !p.dependencies.length) ? 9 : p.status < 400 ? 0 : 1;
  const groups = Object.values(Object.groupBy(probes.filter(p => rank(p) < 9).sort((a, b) => rank(a) - rank(b)), p => [...p.dependencies].sort().join()));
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
