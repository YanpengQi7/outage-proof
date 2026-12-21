// Records `npm run demo` as an animated SVG. Long waits are shortened to MAX_WAIT.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const OUT = fileURLToPath(new URL("../docs/demo.svg", import.meta.url));
const MAX_WAIT = 1.6, HOLD = 6, LINE = 20, PAD = 18, WIDTH = 960;
const child = spawn(process.execPath, [fileURLToPath(new URL("../examples/demo/run.mjs", import.meta.url))], { env: { ...process.env, FORCE_COLOR: "1" }, stdio: ["ignore", "pipe", "inherit"] });
const lines = [];
let last = performance.now(), clock = 0.4, rest = "";
child.stdout.setEncoding("utf8").on("data", chunk => {
  const now = performance.now();
  clock += Math.min(MAX_WAIT, (now - last) / 1000); last = now;
  const parts = (rest + chunk).split("\n"); rest = parts.pop();
  for (const text of parts) lines.push({ text, at: clock });
});
const code = await new Promise(r => child.on("close", r));
if (code !== 0) { console.error("The demo did not end as expected, nothing recorded."); process.exit(1); }

const COLORS = { 2: "#8b949e", 31: "#ff7b72", 32: "#56d364", 33: "#e3b341" };
const escape = t => t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const total = clock + HOLD;
let color, css = "", body = "";
lines.forEach(({ text, at }, i) => {
  let spans = "";
  for (const part of text.split(/(\x1b\[\d+m)/)) {
    const code = /^\x1b\[(\d+)m$/.exec(part);
    if (code) color = COLORS[code[1]];
    else if (part) spans += `<tspan${color ? ` fill="${color}"` : ""}>${escape(part)}</tspan>`;
  }
  if (!spans) return;
  const p = (at / total * 100).toFixed(2);
  css += `@keyframes l${i}{0%,${p}%{opacity:0}${(Number(p) + 0.01).toFixed(2)}%,100%{opacity:1}}#l${i}{animation:l${i} ${total.toFixed(1)}s linear infinite}`;
  body += `<text id="l${i}" x="${PAD}" y="${PAD + LINE * (i + 0.7)}"${text.startsWith("$") ? ' font-weight="bold"' : ""}>${spans}</text>\n`;
});
const height = PAD * 2 + LINE * lines.length;
writeFileSync(OUT, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="outage-proof finds a crash, then confirms the fix">
<style>text{font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;fill:#e6edf3;white-space:pre}${css}@media (prefers-reduced-motion:reduce){text{animation:none!important}}</style>
<rect width="100%" height="100%" rx="8" fill="#0d1117"/>
${body}</svg>
`);
console.log(`Wrote ${OUT} (${lines.length} lines, ${total.toFixed(0)}s)`);
