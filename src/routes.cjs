"use strict";
// Records Express, Fastify and Koa routes as the app registers them, including nested routers and prefixes.
// A route for POST, PUT or PATCH, but not GET, is recorded as "POST /orders", which is only ever suggested.
const Module = require("node:module");

const WRITES = ["POST", "PUT", "PATCH"];

module.exports = function watchRoutes() {
  const tree = new WeakMap(), roots = new Set(), patched = new WeakSet(), full = new Set(), koa = new Set();
  const node = router => tree.get(router) ?? (tree.set(router, { routes: [], mounts: [] }), roots.add(router), tree.get(router));
  /** Express 4 has `router` too, but it only throws. */
  const routerOf = app => { try { return app._router ?? app.router; } catch { /* no route yet */ } };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    const exported = load.call(this, request, ...rest);
    if (request === "express" || /[\\/]express[\\/](index\.js)?$/.test(request)) { patch(exported?.Router); patchApp(exported?.application); }
    // The router inside Fastify gets each path with its prefix.
    if (request === "find-my-way" || /[\\/]find-my-way[\\/](index\.js)?$/.test(request)) patchFastify(exported?.prototype);
    if (request === "koa" || /[\\/]koa[\\/]lib[\\/]application(\.js)?$/.test(request)) patchKoa(exported?.prototype);
    return exported;
  };
  // Express wraps an app inside another in a function, so the router does not show it.
  function patchApp(proto) {
    if (typeof proto?.use !== "function" || patched.has(proto)) return;
    patched.add(proto);
    const { use } = proto;
    proto.use = function (path, ...handlers) {
      const result = use.apply(this, arguments), own = routerOf(this);
      if (own) for (const h of [path, ...handlers].flat(9)) if (typeof h === "function" && h.handle && h.set) node(own).mounts.push([typeof path === "string" ? path : "", h]);
      return result;
    };
  }
  function patchFastify(proto) {
    if (typeof proto?.on !== "function" || patched.has(proto)) return;
    patched.add(proto);
    const { on } = proto;
    proto.on = function (method, path) {
      const methods = [method].flat();
      if (typeof path === "string") for (const at of methods.includes("GET") ? [path] : methods.filter(m => WRITES.includes(m)).map(m => `${m} ${path}`)) full.add(at);
      return on.apply(this, arguments);
    };
  }
  // Koa has no router of its own. The usual one shows itself on the middleware that it gives to the app, with nested routers included.
  function patchKoa(proto) {
    if (typeof proto?.use !== "function" || patched.has(proto)) return;
    patched.add(proto);
    const { use } = proto;
    proto.use = function (middleware) {
      if (Array.isArray(middleware?.router?.stack)) koa.add(middleware.router);
      return use.apply(this, arguments);
    };
  }
  function patch(Router) {
    const proto = typeof Router?.use === "function" ? Router : Router?.prototype;
    if (!proto?.route || patched.has(proto)) return;
    patched.add(proto);
    const { use, route } = proto;
    proto.route = function (path) { const made = route.apply(this, arguments); for (const at of [path].flat()) if (typeof at === "string") node(this).routes.push([at, made]); return made; };
    proto.use = function (path, ...handlers) {
      const at = typeof path === "string" ? path : "";
      for (const h of [path, ...handlers].flat(9)) if (typeof h === "function") node(this).mounts.push([at, h]);
      return use.apply(this, arguments);
    };
  }
  return () => {
    const found = new Set(full), children = new Set();
    const inner = handler => tree.has(handler) ? handler : [routerOf(handler)].find(r => tree.has(r));
    for (const root of roots) for (const [, h] of tree.get(root).mounts) { const r = inner(h); if (r) children.add(r); }
    const walk = (router, prefix, depth) => {
      const { routes, mounts } = tree.get(router);
      for (const [path, route] of routes) {
        const whole = `${prefix}/${path}`.replace(/\/{2,}/g, "/"), { methods = {} } = route;
        found.add(whole);
        // A route for every method is requested with GET.
        if (!methods.get && !methods._all) for (const m of WRITES) if (methods[m.toLowerCase()]) found.add(`${m} ${whole}`);
      }
      if (depth < 6) for (const [at, h] of mounts) { const r = inner(h); if (r) walk(r, prefix + at, depth + 1); }
    };
    for (const root of roots) if (!children.has(root)) walk(root, "", 0);
    // Each path has its prefixes already. A route for every method lists them all.
    for (const { stack } of koa) for (const { path, methods = [] } of stack) if (typeof path === "string") for (const at of methods.includes("GET") ? [path] : methods.filter(m => WRITES.includes(m)).map(m => `${m} ${path}`)) found.add(at);
    return [...found];
  };
};
