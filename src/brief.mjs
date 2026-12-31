import { title, when } from "./words.mjs";

const FAULT = { hang: "accepts connections but never answers", down: "refuses connections and drops existing ones", slow: "answers slowly", stop: "stops answering just before the app gets SIGTERM, without closing its connections" };
const CRASH = { unhandled_rejection: "A promise was rejected and nothing handled it.", unhandled_error_event: "An `error` event was emitted on an object with no `error` listener.", uncaught_exception: "An exception was thrown and never caught.", process_exit: "The app ended the process itself." };
const ORIGIN = { unhandled_rejection: "The unhandled promise was created here", process_exit: "`process.exit` was called here" };
const CARE = "Make the smallest change that fixes the cause, check for the same mistake nearby, and do not hide unrelated errors with a process-wide handler.";
const GOAL = {
  crash: `The process must survive this outage and work normally once the dependency is back. Requests that need the dependency may fail with an error while it is away. ${CARE}`,
  collateral: `Endpoints that do not use this dependency must answer as usual while it is away. Look for what they share with the ones that do: a connection pool or queue that fills up with waiting calls, middleware that runs for every request, or work that blocks the event loop. ${CARE}`,
  no_recovery: `The app must work normally again once the dependency is back, without a restart. Look for a failure that is kept: a rejected promise or an error result in a cache, a client that gave up reconnecting, or connections that are never given back to a pool. ${CARE}`,
  long_wait: `Every request must get an answer in a few seconds while this dependency is away. An error is fine. Give each call to the dependency a time limit: connecting, waiting for a free connection in a pool, and waiting for the answer often have separate settings. End the call when its limit is reached, so that it does not keep a connection. Some settings that sound right do not end the wait: for the usual database and queue clients, https://github.com/YanpengQi7/outage-proof/blob/main/node-client-timeouts/README.md shows what each one does. ${CARE}`,
  stuck_shutdown: "The process must stop on SIGTERM even if this dependency never answers. Find every shutdown step that waits for it (final writes, queue or buffer flushes, closing the connection pool) and give each one a time limit. Fixing only the first one often just moves the wait to the next, so run outage-proof again. Do not skip cleanup when the dependency does answer.",
};
const list = lines => lines.map(l => `- \`${l}\``).join("\n");

/** Instructions for whoever fixes the finding, person or coding agent. */
export function brief(finding) {
  const { kind, dependency, fault, first, dropped, paths, detail, crash, sites } = finding;
  const stop = fault === "stop";
  const parts = [`# ${when(finding)}, ${title(finding)}`, `When \`${dependency}\` ${FAULT[fault]}${dropped ? ", and then drops them" : ""}${first ? ", and no request has used it before" : ""}, this happens: ${detail}`, paths.length ? `Requests sent ${stop ? "before" : "during"} the outage:\n${list(paths)}` : "No tested endpoint uses it. The app connects to it on its own."];
  if (crash) {
    parts.push(`## What ended the process\n${CRASH[crash.kind]}\n${crash.kind === "process_exit" ? "Call" : "Error"}: \`${crash.message}\`${crash.emitter ? `\nObject type: \`${crash.emitter}\`` : ""}`);
    if (crash.origin.length) parts.push(`${ORIGIN[crash.kind] ?? "That object was created here"} (innermost call first):\n${list(crash.origin)}`);
    if (crash.stack.length) parts.push(`Stack of the error itself:\n${list(crash.stack)}`);
  } else if (sites.length) parts.push(`Connections to it are opened here:\n${list(sites)}`);
  parts.push(`## Goal\n${GOAL[kind]}`);
  return `${parts.join("\n\n")}\n`;
}
