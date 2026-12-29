"use strict";
// Records Express and Fastify routes as the app registers them, including nested routers and prefixes.
const Module = require("node:module");

module.exports = function watchRoutes() {
  const tree = new WeakMap(), roots = new Set(), patched = new WeakSet(), full = new Set();
  const node = router => tree.get(router) ?? (tree.set(router, { routes: [], mounts: [] }), roots.add(router), tree.get(router));
  const load = Module._load;
  Module._load = function (request, ...rest) {
    const exported = load.call(this, request, ...rest);
    if (request === "express" || /[\\/]express[\\/](index\.js)?$/.test(request)) patch(exported?.Router);
    // The router inside Fastify gets each path with its prefix.
    if (request === "find-my-way" || /[\\/]find-my-way[\\/](index\.js)?$/.test(request)) patchFastify(exported?.prototype);
    return exported;
  };
  function patchFastify(proto) {
    if (typeof proto?.on !== "function" || patched.has(proto)) return;
    patched.add(proto);
    const { on } = proto;
    proto.on = function (method, path) { if (typeof path === "string" && [method].flat().includes("GET")) full.add(path); return on.apply(this, arguments); };
  }
  function patch(Router) {
    const proto = typeof Router?.use === "function" ? Router : Router?.prototype;
    if (!proto?.route || patched.has(proto)) return;
    patched.add(proto);
    const { use, route } = proto;
    proto.route = function (path) { if (typeof path === "string") node(this).routes.push(path); return route.apply(this, arguments); };
    proto.use = function (path, ...handlers) {
      const at = typeof path === "string" ? path : "";
      for (const h of [path, ...handlers].flat(9)) if (typeof h === "function") node(this).mounts.push([at, h]);
      return use.apply(this, arguments);
    };
  }
  return () => {
    const found = new Set(full), children = new Set();
    const inner = handler => tree.has(handler) ? handler : [handler._router, Object.getOwnPropertyDescriptor(handler, "router")?.value].find(r => r && tree.has(r));
    for (const root of roots) for (const [, h] of tree.get(root).mounts) { const r = inner(h); if (r) children.add(r); }
    const walk = (router, prefix, depth) => {
      const { routes, mounts } = tree.get(router);
      for (const path of routes) found.add(`${prefix}/${path}`.replace(/\/{2,}/g, "/"));
      if (depth < 6) for (const [at, h] of mounts) { const r = inner(h); if (r) walk(r, prefix + at, depth + 1); }
    };
    for (const root of roots) if (!children.has(root)) walk(root, "", 0);
    return [...found];
  };
};
