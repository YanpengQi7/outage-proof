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
  throw new Error("No start script found. Pass the start command: outage-proof -- node server.js");
}

/** Paths that look like GET routes in the source. Wrong guesses are dropped once requested. */
export function scanSource(cwd) {
  const paths = new Set();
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
      for (const m of source.matchAll(/\.(?:get|all|route)\(\s*["'`](\/[^"'`\s$]*)["'`]/g)) paths.add(m[1]);
      for (const m of source.matchAll(/\burl:\s*["'`](\/[^"'`\s$]*)["'`]/g)) paths.add(m[1]);
      // Next.js file routes. Both groups are empty for the home page, app/page.
      const next = /^(?:\/src)?\/(?:app(\/.*)?\/(?:route|page)|pages(\/.*))\.[jt]sx?$/.exec(`${route}/${name}`);
      if (next) paths.add((next[1] ?? next[2] ?? "").replace(/\/\([^)]*\)/g, "").replace(/\/index$/, "") || "/");
    }
  };
  visit(cwd, "");
  return [...paths];
}

/** Turn route patterns into safe, requestable paths. */
export function candidates(...sources) {
  const seen = new Set(["/"]);
  for (const path of sources.flat()) {
    const url = path.replace(/:\w+(\([^)]*\))?\??|\[+(\.\.\.)?\w+\]+|\{\w+\}/g, "1");
    if (/^\/[\w\-./~%@]*$/.test(url) && !UNSAFE.test(url) && !/\/_/.test(url)) seen.add(url);
  }
  return [...seen].slice(0, 40);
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
