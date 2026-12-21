const FAULT = { hang: "accepts connections but never answers", down: "refuses connections and drops existing ones", slow: "answers slowly" };
const CRASH = { unhandled_rejection: "A promise was rejected and nothing handled it.", unhandled_error_event: "An `error` event was emitted on an object with no `error` listener.", uncaught_exception: "An exception was thrown and never caught." };
const list = lines => lines.map(l => `- \`${l}\``).join("\n");

/** Instructions for whoever fixes the finding, person or coding agent. */
export function brief(finding) {
  const { kind, dependency, fault, paths, detail, crash, sites } = finding;
  const parts = [`# ${kind}: ${dependency} is ${fault}`, `When \`${dependency}\` ${FAULT[fault]}, this happens: ${detail}`, `Requests sent during the outage:\n${list(paths)}`];
  if (crash) {
    parts.push(`## What ended the process\n${CRASH[crash.kind]}\nError: \`${crash.message}\`${crash.emitter ? `\nObject type: \`${crash.emitter}\`` : ""}`);
    if (crash.origin.length) parts.push(`${crash.kind === "unhandled_rejection" ? "The unhandled promise was created here" : "That object was created here"} (innermost call first):\n${list(crash.origin)}`);
    if (crash.stack.length) parts.push(`Stack of the error itself:\n${list(crash.stack)}`);
  } else if (sites.length) parts.push(`Connections to it are opened here:\n${list(sites)}`);
  parts.push("## Goal\nThe process must survive this outage and work normally once the dependency is back. Requests that need the dependency may fail with an error while it is away. Make the smallest change that fixes the cause, check for the same mistake nearby, and do not hide unrelated errors with a process-wide handler.");
  return `${parts.join("\n\n")}\n`;
}
