"use strict";
// Loaded only when a crash is being explained. Finds the code behind an
// unhandled promise or an "error" event nobody listens to: the crash's own
// stack usually contains only Node.js or library frames.
const { createHook } = require("node:async_hooks");
const EventEmitter = require("node:events");

module.exports = function trace(record) {
  const promises = new WeakMap(), emitters = new WeakMap();
  const capture = below => { const holder = {}, limit = Error.stackTraceLimit; Error.stackTraceLimit = 40; Error.captureStackTrace(holder, below); Error.stackTraceLimit = limit; return holder; };
  const frames = holder => String(holder?.stack ?? "").split("\n").slice(1).map(l => l.trim().replace(/^at /, "").replaceAll("file://", "").replaceAll(`${process.cwd()}/`, ""))
    .filter(l => /:\d+:\d+\)?$/.test(l) && !l.includes("node:") && !l.includes(__dirname)).slice(0, 12);
  const report = (kind, error, holder, extra) => record({ type: "crash", kind, message: String(error?.message ?? error).slice(0, 300), stack: frames(error), origin: frames(holder), ...extra });

  createHook({ init(_id, type, _trigger, resource) { if (type === "PROMISE") promises.set(resource, capture()); } }).enable();

  const init = EventEmitter.init;
  EventEmitter.init = function (...args) { emitters.set(this, capture()); return init.apply(this, args); };
  const emit = EventEmitter.prototype.emit;
  EventEmitter.prototype.emit = function (name, ...args) {
    if (name === "error" && this !== process && !this.listenerCount("error")) report("unhandled_error_event", args[0], emitters.get(this), { emitter: this.constructor?.name });
    return emit.call(this, name, ...args);
  };
  process.on("unhandledRejection", (error, promise) => {
    report("unhandled_rejection", error, promises.get(promise));
    if (process.listenerCount("unhandledRejection") === 1) throw error; // same outcome as without this listener
  });
  const exit = process.exit;
  process.exit = function ended(code) { report("process_exit", `process.exit(${code ?? process.exitCode ?? 0})`, capture(ended)); return exit.apply(this, arguments); };
  process.on("uncaughtExceptionMonitor", error => report("uncaught_exception", error));
};
