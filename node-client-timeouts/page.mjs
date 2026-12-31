// Writes README.md from results.json, or prints it with --print. Every result on the page comes from there.
// Ends with an error, and writes nothing, if a control or a fix did not do what the page would say.
import { readFileSync, writeFileSync } from "node:fs";
import { inspect } from "node:util";
import { CLIENTS } from "./clients.mjs";

const at = name => new URL(name, import.meta.url);
const { date, node, limitMs, exitMs, clients, servers, rounds } = JSON.parse(readFileSync(at("./results.json"), "utf8"));
const LIMIT = `${limitMs / 1000} s`, SOON = 1500;
const TEXT = {
  pg: { title: "pg (node-postgres): query hangs, pool.connect() waits, \"Connection terminated unexpectedly\"", make: "new Pool" },
  postgres: { title: "postgres (Postgres.js): query hangs, sql.end() never returns", make: "postgres" },
  mysql2: { title: "mysql2: query hangs, pool.end() waits", make: "mysql.createPool" },
  ioredis: { title: "ioredis: command hangs, quit() waits, \"max retries per request\"", make: "new Redis" },
  redis: { title: "redis (node-redis): connect() hangs, command never returns, \"Socket closed unexpectedly\"", make: "createClient" },
  mongodb: { title: "mongodb: slow to fail, \"Topology is closed\"", make: "new MongoClient" },
  // `before` is an argument in front of the options, and `send` what takes the options of one message.
  amqplib: { title: "amqplib: connect() hangs, waitForConfirms() waits, \"Channel closed\"", make: "amqplib.connect", before: "url, " },
  "amqp-connection-manager": { title: "amqp-connection-manager: sendToQueue() never settles, \"channel closed\"", make: "amqp.connect", before: "urls, ", send: "sendToQueue()" },
  kafkajs: { title: "kafkajs: producer.send() hangs, \"Broker not connected\", \"Request Produce timed out\"", make: "new Kafka", send: "send()" },
  "@confluentinc/kafka-javascript": { title: "@confluentinc/kafka-javascript: send() hangs, \"Local: Message timed out\", \"broker transport failure\"", make: "new Kafka" },
  // `tells` is how the client reports a lost server to the app, and `event` how a listener for another event is written.
  "amqplib consumer": { title: "amqplib consumer: stops receiving messages, \"Heartbeat timeout\"", make: "amqplib.connect", before: "url, ", tells: "The client reports a lost server as an `error` event on the connection. What the [section on the producer](#amqplib-connect-hangs-waitforconfirms-waits-channel-closed) says about `heartbeat` holds here too: use 5 to 20 seconds." },
  "amqp-connection-manager consumer": { title: "amqp-connection-manager consumer: waitForConnect() never settles", make: "amqp.connect", before: "urls, ", event: e => `connection.on("${e}", …)`, tells: "The client reports a lost server as a `disconnect` event, and connects again by itself. That also holds after `connectFailed`: the client keeps trying, so do not start a second one." },
  "kafkajs consumer": { title: "kafkajs consumer: stops receiving messages, \"Request Fetch timed out\"", make: "new Kafka", event: e => `consumer.on(consumer.events.${e}, …)`, tells: "The client reports a lost server as a `CRASH` event, and then starts the consumer again by itself. `REQUEST_TIMEOUT` comes earlier, with the first request that got no answer. A consumer asks for messages with a request that the server may hold for `maxWaitTimeInMs`, 5 seconds by default. The client gives that request `requestTimeout`, or 0.1 seconds more than `maxWaitTimeInMs` if that is longer. So lower both, and keep them well apart. How soon a report comes also depends on when the last request was sent." },
  "@confluentinc/kafka-javascript consumer": { title: "@confluentinc/kafka-javascript consumer: disconnect() hangs, \"all broker connections are down\"", make: "new Kafka", tells: "The client has no events for this. The only sign of a lost server is an error in its log, and an app sees that only through a `logger` of its own." },
};
const WHEN = { refused: "Nothing listens on the port", connect: "The server accepts the connection and says nothing", query: "The server goes silent, then a query", closeIdle: "Closing an idle client, server silent", closeBusy: "Closing while a query waits, server silent" };
const QUEUE_WHEN = { ...WHEN, query: "The server goes silent, then a message", closeBusy: "Closing while a message waits, server silent" };
const CONSUMER_WHEN = { refused: "Starting, nothing listens on the port", connect: "Starting, the server accepts the connection and says nothing", silent: "The server goes silent while the consumer waits for messages", closeIdle: "Closing the consumer, server silent" };
const isQueue = client => CLIENTS[client].kind === "queue", isConsumer = client => CLIENTS[client].kind === "consumer", packageOf = client => CLIENTS[client].package ?? client;
const whenOf = client => isConsumer(client) ? CONSUMER_WHEN : isQueue(client) ? QUEUE_WHEN : WHEN, when = (client, kind) => whenOf(client)[kind];
/** Settings that make the client stop waiting for the server's answer. Success then says nothing about the message. */
const unconfirmed = c => c?.confirm === false || c?.query?.acks === 0;

/** All rounds of one measurement. */
const rowsOf = (client, kind, variant, change) => rounds.map(r => r.find(x => x.client === client && x.case === kind && x.variant === variant && (!change || JSON.stringify(x.change) === JSON.stringify(change)))).filter(Boolean);
const seconds = rows => { const s = rows.map(r => r.ms / 1000), low = Math.min(...s), high = Math.max(...s), show = n => n < 10 ? n.toFixed(1) : String(Math.round(n)); return show(low) === show(high) ? `${show(low)} s` : `${show(low)} to ${show(high)} s`; };
/** Reports of a lost server from an idle consumer whose server did answer. */
const alarms = ({ client, variant, change }) => rowsOf(client, "healthy", variant, change).filter(r => !r.waitingMs);
/** One result in words. Rounds that ended in different ways are all shown. */
function result(rows, kind) {
  const said = rows.map(r => {
    if (r.died) return `the process crashes: \`${r.died}\``;
    if (kind === "silent") return r.waitingMs ? `**reports nothing within ${r.waitingMs / 1000} s**` : `reports it after ${seconds(rows.filter(x => x.ms !== undefined))}${alarms(r).length ? ", but **also reports it when the server answers**" : ""}`;
    if (kind === "receives") return r.ok ? `receives messages again${rows.some(x => x.ok && x.ms >= SOON) ? `, after up to ${seconds([{ ms: Math.max(...rows.filter(x => x.ok).map(x => x.ms)) }])}` : ""}` : /no message within/.test(r.error) ? `**receives ${r.error.replace("no message", "nothing")}**` : `fails: \`${r.error}\``;
    if (r.waitingMs) return `**still waiting after ${r.waitingMs / 1000} s**`;
    const same = rows.filter(x => x.ms !== undefined), soon = same.every(x => x.ms < SOON);
    if (kind === "restart") return r.ok ? "works again" : `fails: \`${r.error}\``;
    if (kind.startsWith("close")) return `${r.ok ? "closes" : "gives up"} ${soon ? "at once" : `after ${seconds(same)}`}${r.stillRunningMs ? `, but **the process is still running ${exitMs / 1000} s later**` : r.exitMs > SOON ? `, and the process ends ${seconds(rows.map(x => ({ ms: x.exitMs })))} later` : ""}`;
    if (r.ok && unconfirmed(r.change)) return "**reports success at once**, though the server has not answered";
    return `${r.ok ? "works" : "error"} ${soon ? "at once" : `after ${seconds(same)}`}`;
  });
  return [...new Set(said)].join(", or ");
}
const code = value => inspect(value, { breakLength: Infinity, depth: 5 });
function change(client, c) {
  const { options, query, awaitConnect, heartbeat, confirm } = c, { make, before = "", send, event } = TEXT[client], parts = [];
  if (c.kill) return "[a time limit around the close](#close-with-a-time-limit), and then `process.kill(process.pid, \"SIGKILL\")` instead of `process.exit(0)`";
  if (c.limit) return "[a time limit around the close](#close-with-a-time-limit)";
  if (options) parts.push(`\`${make}(${before}${code(options)})\``);
  if (query?.signalMs) parts.push(`\`{ signal: AbortSignal.timeout(${query.signalMs}) }\` as a query option`);
  else if (query) parts.push(`\`${code(query)}\` as ${send ? `an option of \`${send}\`` : "a query option"}`);
  if (heartbeat) parts.push(`\`?heartbeat=${heartbeat}\` in the URL`);
  if (c.consumer) parts.push(`\`kafka.consumer({ groupId, ${code(c.consumer).slice(2)})\``);
  if (c.event) parts.push(`\`${event(c.event)}\``);
  if (c.logger) parts.push("a `logger` of your own");
  if (confirm === false) parts.push("`createChannel()` instead of `createConfirmChannel()`");
  if (awaitConnect === true) parts.push("`await client.connect()` before each query");
  if (awaitConnect === false) parts.push("`connect()` without `await`, with a `catch`");
  return parts.join(" and ");
}

const wrong = rounds.flat().filter(r => r.died !== undefined && !/^\w*error: [^\n]+$/i.test(r.died)).map(r => `${r.client}, ${r.case}: ended for an unknown reason: ${r.died}`);
for (const [client, { fix }] of Object.entries(CLIENTS)) {
  for (const r of rowsOf(client, "control", "default")) if (!r.ok || r.exitMs === undefined) wrong.push(`${client}: closing did not end the process while the server answered`);
  for (const [kind, c] of Object.entries(fix)) {
    const rows = rowsOf(client, kind, "fix", c);
    if (kind === "silent" && (rowsOf(client, "healthy", "fix", c).length !== rounds.length || alarms(rows[0] ?? {}).length)) wrong.push(`${client}: the fix for "silent" reports a lost server while the server answers`);
    if (rows.length !== rounds.length || rows.some(r => r.ms === undefined || r.ms > (kind === "silent" ? 30_000 : 10_000) || r.stillRunningMs || (r.again && !r.again.ok && !r.again.fresh?.ok) || r.again === "still waiting")) wrong.push(`${client}: the fix for "${kind}" did not work: ${JSON.stringify(rows)}`);
  }
}
if (wrong.length) { console.error(wrong.join("\n")); process.exit(1); }

const table = (head, rows) => [head, head.map(() => "---"), ...rows].map(r => `| ${r.join(" | ")} |`).join("\n");
const names = Object.keys(CLIENTS), databases = names.filter(n => !isQueue(n) && !isConsumer(n)), queues = names.filter(isQueue), consumers = names.filter(isConsumer);
/** After a silence or a restart: does the same consumer get the next message? */
const receives = (n, kind, variant) => result(rowsOf(n, kind, variant).filter(r => r.again || kind === "restart").map(r => kind === "restart" ? r : r.again), "receives");
const restarted = (n, variant) => isConsumer(n) && !rowsOf(n, "restart", variant).some(r => r.died) ? receives(n, "restart", variant) : result(rowsOf(n, "restart", variant), "restart");
const list = all => all.map(n => `\`${n}\``).join(", ").replace(/, ([^,]*)$/, " and $1");
const summary = names => table(["", ...names.map(n => `\`${packageOf(n)}\` ${clients[packageOf(n)]}`)], [
  ...Object.keys(whenOf(names[0])).flatMap(k => [
    [when(names[0], k), ...names.map(n => result(rowsOf(n, k, "default"), k))],
    ...(k === "silent" ? [["Then the server answers again", ...names.map(n => receives(n, k, "default"))]] : []),
  ]),
  ["The server restarts while the client is idle, and nobody listens for `error`", ...names.map(n => restarted(n, "default"))],
]);

/** What the tables do not show: a client that stays broken after the server is back, and what a change costs. */
function queueNotes(n) {
  const notes = [], broken = rounds.flat().filter(r => r.client === n && (r.case === "restart" ? r.fresh : r.again?.fresh)), by = new Map(), counts = new Map(), tries = rounds.flat().filter(r => r.client === n && ["silent", "restart"].includes(r.case) && (r.again || r.fresh || (r.case === "restart" && !r.died))).length;
  for (const r of broken) {
    const { error, fresh } = r.case === "restart" ? r : r.again;
    if (!fresh.ok) continue;
    if (!by.has(error)) by.set(error, new Set());
    counts.set(error, (counts.get(error) ?? 0) + 1);
    by.get(error).add({ connect: "a failed first connection", query: "a lost connection", silent: "a lost connection", restart: "a restart" }[r.case]);
  }
  for (const [error, after] of by) notes.push(/no message within/.test(error) ? `${counts.get(error) < tries ? `In ${counts.get(error)} of ${tries} measurements, after` : "After"} ${[...after].join(" or ")}, the server answered again, but the same consumer got ${error}, and nothing failed. A new consumer got messages at once. ${counts.get(error) < tries ? "In the others, messages arrived again by themselves." : "So your app has to start a new one itself."}` : `After ${[...after].join(" or ")}, the server answered again, but ${isConsumer(n) ? "starting the same consumer again" : "the next message on the same client"} failed with \`${error}\`. A new ${isConsumer(n) ? "consumer" : "client"} worked. So your app has to make a new one itself.`);
  if (n === "amqplib") notes.push("With `heartbeat`, the client drops a connection on which it hears nothing for about two intervals. The time runs from when it connected, so the error can come a little earlier or later. 1 second is only for this test: [RabbitMQ](https://www.rabbitmq.com/docs/heartbeats) says that less than 5 seconds is likely to drop healthy connections, and suggests 5 to 20. Without a change, the server suggests 60. To limit the wait for one message, put your own time limit around `waitForConfirms()`.");
  if (isConsumer(n)) notes.unshift(TEXT[n].tells);
  if (n === "kafkajs") notes.push("With `retries: 0`, a short problem that the client would have got over by itself becomes an error too. With `requestTimeout` alone, each of up to six attempts gets that time.");
  return notes;
}

const sections = names.map(n => {
  const { fix, tried = {}, listen } = CLIENTS[n], notes = [];
  const fixes = Object.entries(fix).map(([k, c]) => [when(n, k), result(rowsOf(n, k, "default"), k), change(n, c), result(rowsOf(n, k, "fix", c), k)]);
  if (listen && rowsOf(n, "restart", "default").some(r => r.died)) fixes.push(["The server restarts while the client is idle", result(rowsOf(n, "restart", "default"), "restart"), "[a listener for `error`](#listen-for-errors)", restarted(n, "fix")]);
  // A setting that was added to clients.mjs after the last measurement is left out until the next one.
  const others = Object.entries(tried).flatMap(([k, list]) => list.map(c => [c, rowsOf(n, k, "tried", c)]).filter(([, rows]) => rows.length).map(([c, rows]) => [when(n, k), change(n, c), result(rows, k)]));
  const stuck = rowsOf(n, "connect", "default").filter(r => r.again?.ok === false);
  if (stuck.length && databases.includes(n)) notes.push(`After the first query failed, the server answered again, but the next query on the same client failed at once with \`${stuck[0].again.error}\`. An explicit \`connect()\` made the client work again.`);
  if (isQueue(n) || isConsumer(n)) notes.push(...queueNotes(n));
  if (n === "pg") notes.push("Set both timeouts. The pool closes a connection that was idle for 10 seconds (`idleTimeoutMillis`), and the next query then waits for a new one, which `query_timeout` does not cover.");
  if (n === "postgres" && rowsOf(n, "query", "fix").every(r => r.ms > 4000)) notes.push("The error comes later than `query_timeout`, because the client first asks the server to cancel the query and waits `cancel_timeout` for that, 5 seconds by default.");
  return [`## ${TEXT[n].title}`, `Version ${clients[packageOf(n)]}, with ${servers[CLIENTS[n].server].image.split(":")[0]} ${servers[CLIENTS[n].server].version}.`,
    table(["What happens", "By default", "Change", "Then"], fixes), ...notes,
    ...(others.length ? ["Other settings that sound right, measured the same way:", table(["What happens", "Setting", "Result"], others)] : [])].join("\n\n");
});

const page = `<!-- Written by page.mjs from results.json. Do not edit it by hand. -->
# Node.js database and message queue client timeouts: what happens when the server hangs

Your query never returns, your message is never confirmed, your consumer gets no more messages, or your app does not shut down. Then the server may not be down but silent: the connection is open, and no answer comes. This page shows what the database clients ${list(databases)} and the queue clients ${list(queues)} do then with their default settings, and which setting changes it.

Everything here was measured against real servers on ${date}, with Node.js ${node}. Each case ran ${rounds.length === 1 ? "once" : `${rounds.length} times`}, and waited up to ${LIMIT}.

## Databases

${summary(databases)}

## Message queues

Here the query is one message, and it ends when the server confirms that it has the message.

${summary(queues)}

## Message consumers

A consumer only waits for messages, so to it a silent server looks like an empty queue. The question is when the client tells the app that something is wrong, and whether messages arrive again when the server is back.

${summary(consumers)}

"Still waiting after ${LIMIT}" is what was measured. It does not say that the client waits forever.

The changes below use 2 seconds, to keep the test short. Choose a limit that is longer than your slowest normal query. A client that gives up does not stop the server: a write may still have happened, and a message may still arrive. Sending it again can then deliver it twice.

${sections.join("\n\n")}

## Close with a time limit

The same few lines work for every client here that needs them:

\`\`\`js
process.on("SIGTERM", async () => {
  const limit = new Promise(resolve => setTimeout(resolve, 2000));
  await Promise.race([pool.end(), limit]); // or quit(), close(), disconnect(), sql.end()
  process.exit(0);
});
\`\`\`

\`process.exit\` matters too. A client can report that it is closed while its connection still keeps the process alive. For ${list(names.filter(n => Object.values(CLIENTS[n].fix).some(c => c.kill)).map(packageOf))} consumers even \`process.exit\` hangs while the server is silent, and only \`process.kill(process.pid, "SIGKILL")\` ended the process. With more than one thing to close, [bowout](https://github.com/YanpengQi7/bowout) shares one time limit between them.

## Listen for errors

${list([...new Set(names.filter(n => rowsOf(n, "restart", "default").some(r => r.died)).map(packageOf))])} report a lost idle connection as an \`error\` event. In Node.js, an \`error\` event that nobody listens for ends the process.

\`\`\`js
pool.on("error", error => console.error("postgres:", error.message));
\`\`\`

## How it was measured

- The servers run in Docker: ${Object.values(servers).map(s => `${s.image.split(":")[0]} ${s.version}`).join(", ")}. \`docker pause\` freezes them. The system still accepts connections and data for a frozen server, but nothing answers.
- Each case runs in its own process with the client's default settings, plus an \`error\` listener where the client has one. The query is as small as possible, such as \`SELECT 1\`, or one message of one byte. RabbitMQ messages go through a confirm channel, and Kafka messages use the default \`acks\`. The client answers one query before the server is frozen, except in the first two rows.
- As a control, each client is also closed while the server answers. Then the process ends by itself.
- After the freeze, each client gets another query, to see if it works again. If it does not, a new client tries too.
- Each setting for a consumer also ran for 45 seconds with a server that answers and no messages, to see if it reports a lost server when there is none.
- Each consumer has a queue or topic of its own, and gets one message before the server is frozen. When the server is back, another client sends one more, and the consumer has 90 seconds to receive it. "Closing while a query waits" does not apply to a consumer.
- Not measured: messages that were being processed when the server went silent, TLS, clusters, and networks that lose packets. When packets are lost, the operating system can end the connection after a while, which it does not do for a frozen server.

The numbers are in [results.json](results.json), and the code is in [measure.mjs](measure.mjs) and [clients.mjs](clients.mjs). To run it again on Linux with Docker:

\`\`\`sh
npm install && npm run measure && npm run page
\`\`\`

A [weekly job](../.github/workflows/node-client-timeouts.yml) does this with the newest versions of the clients.

## Related

- [outage-proof](../README.md) does the same to your own app: it freezes each service the app uses and shows what else stops working.
- [node-timeouts](https://github.com/ankane/node-timeouts) lists the timeout settings of more Node.js packages.
`;
if (process.argv.includes("--print")) process.stdout.write(page); else writeFileSync(at("./README.md"), page);
