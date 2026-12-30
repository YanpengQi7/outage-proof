const WORDS = { down: "goes down", hang: "stops answering", slow: "gets slow", stop: "stops answering during shutdown" };
const TITLE = { crash: "the whole app crashes", collateral: "endpoints that don't use it fail too", no_recovery: "the app stays broken after it comes back", long_wait: "requests wait over 15s", stuck_shutdown: "the app doesn't stop" };
/** What was done to which service. */
export const when = (f, name = f.dependency) => `When ${name} ${WORDS[f.fault]}${f.dropped ? " and then drops its connections" : ""}${f.first ? " before its first use" : ""}`;
/** What happened to the app. */
export const title = f => f.worker ? "a server process crashes" : TITLE[f.kind];
/** The calls that led to a crash, without library code if there is anything else. */
export const places = f => { const own = f.crash?.origin.filter(l => !l.includes("node_modules")) ?? []; return own.length ? own.slice(0, 1) : f.crash?.origin.slice(0, 2) ?? []; };
/** Where the app's own code opens its connections to the service. */
export const opened = f => f.sites.filter(l => !l.includes("node_modules")).map(l => l.replace(/^Object\.<anonymous> \((.*)\)$/, "$1"));
