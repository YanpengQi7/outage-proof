import { posix } from "node:path";
import { places, title, when } from "../src/words.mjs";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Text from the app, made safe for a table cell. */
const code = text => `\`${String(text).replace(/[`\r\n]/g, " ").replaceAll("|", "\\|")}\``;
const serious = f => f.severity !== "medium";

/**
 * The result as Markdown. It leaves out error messages: GitHub hides secrets in logs and summaries,
 * but not in comments, and a message can hold a password from a connection string.
 */
export function table(report) {
  const { findings, scenarios, map } = report, problems = findings.length;
  const head = problems ? `### outage-proof: ${plural(problems, "problem")}` : scenarios.length ? "### outage-proof: the app copes with every outage" : "### outage-proof: nothing was tested";
  const rows = findings.map(f => `| ${serious(f) ? "**Problem**" : "Warning"} | ${when(f, code(f.dependency))}, ${title(f)} | ${places(f).map(code).join("<br>") || f.paths.slice(0, 5).map(code).join("<br>")} |`);
  const services = [...new Set(scenarios.map(s => s.dependency))];
  return [head, ...(rows.length ? [["| | What happens | Where |", "| --- | --- | --- |", ...rows].join("\n")] : []),
    `${plural(scenarios.length, "outage")} of ${plural(services.length, "service")}, seen from ${plural(map.probes.filter(p => p.healthy).length, "endpoint")}.`].join("\n\n") + "\n";
}

const escape = text => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
/** Workflow commands that show each finding next to the code, where its place is known. */
export function annotations(report, directory = ".") {
  return report.findings.map(f => {
    const [, file, line] = /\(?((?:\.{0,2}\/)?[^\s()]+):(\d+):\d+\)?$/.exec(places(f)[0] ?? "") ?? [];
    // An absolute path is outside the app, or in a package.
    const at = file && !file.startsWith("/") && !file.includes("node_modules") ? `file=${escape(posix.join(directory, file)).replaceAll(":", "%3A").replaceAll(",", "%2C")},line=${line},` : "";
    return `::${serious(f) ? "error" : "warning"} ${at}title=outage-proof::${escape(`${when(f)}, ${title(f)}.`)}`;
  });
}
