"use strict";
// Up to version 6, Prisma connects from a native library, which net.Socket never sees.
// The library takes the address when it is created, so it gets one inside this process instead.
const net = require("node:net");

const SERVICE = /^((?:postgres(?:ql)?|mysql):\/\/(?:[^@/?#]*@)?)(\[[^\]]+\]|[^@:/?#[\]]+)(?::(\d+))?(?=[/?#]|$)/;
/** Only for names that TLS cannot depend on. A hosted database can need its own name to accept a connection. */
const plain = (host, url) => (/^(\[.*\]|[\d.]+|[^.]+)$/.test(host) && !/[?&](sslmode=(?!disable|prefer)|sslaccept=|sslcert=|sslidentity=|host=|socket=)/i.test(url));

/** The service in an address, without the user and the password, which can hold any character. */
function named(url) {
  const [main, ...rest] = url.slice(url.indexOf("://") + 3).split(url.startsWith("sqlserver:") ? ";" : /\?(?=\w+=|$)/);
  const service = main.slice(main.lastIndexOf("@") + 1).split(/[/?]/)[0];
  // A password for SQL Server or for a certificate comes later in the address. If it is not clear where the first part ends, name nothing.
  const clear = url.startsWith("sqlserver:") || !rest.join().includes("@");
  return clear && /^((\[[^\]]+\]|[^\s:@,[\]]+)(:\d+)?(,(?=.)|$))+$/.test(service) ? service : "its database";
}

/** Calls connected(client, target) for each connection that the library opens, and seen(service) for one that cannot be moved. */
module.exports = function watchPrisma({ listen, isDown, connected, seen }) {
  const doors = new Map();
  /** A port that stands for the service. It is closed while the service is down, so that connections are refused. */
  function door(key, host, port) {
    const open = at => {
      const handle = net._createServerHandle("127.0.0.1", at, 4);
      if (typeof handle === "number") return; // taken for a moment, so the next turn tries again
      const server = net.createServer({ allowHalfOpen: true }, client => connected(client, { key, host, port }));
      server.on("error", () => {});
      listen.call(server, handle); server.unref();
      return server;
    };
    let server = open(0);
    if (!server) return;
    const own = server.address().port, turn = () => { if (isDown(key)) { server?.close(); server = undefined; } else server ??= open(own); };
    setInterval(turn, 50).unref();
    turn();
    return own;
  }
  function move(url) {
    const [whole, before, name, given] = SERVICE.exec(url) ?? [];
    if (!whole || !plain(name, url)) {
      if (/^(postgres(ql)?|mysql|mongodb(\+srv)?|sqlserver):/.test(url)) seen(named(url));
      return url;
    }
    const host = name.replace(/^\[|\]$/g, ""), port = Number(given ?? (url.startsWith("mysql") ? 3306 : 5432)), key = `${host}:${port}`;
    if (!doors.has(key)) doors.set(key, door(key, host, port));
    return doors.get(key) ? `${before}127.0.0.1:${doors.get(key)}${url.slice(whole.length)}` : url;
  }
  /** The address is in the schema, in a variable that the schema names, or in what the app gave to PrismaClient. */
  function moved(options) {
    const [, name, body] = /\bdatasource\s+(\w+)\s*\{([^}]*)\}/.exec(options.datamodel) ?? [], [, variable, literal] = /^\s*url\s*=\s*(?:env\(\s*"([^"]+)"\s*\)|"([^"]+)")/m.exec(body ?? "") ?? [];
    const url = options.datasourceOverrides?.[name] ?? literal ?? options.env?.[variable];
    return typeof url === "string" ? { ...options, datasourceOverrides: { ...options.datasourceOverrides, [name]: move(url) } } : options;
  }
  const { dlopen } = process;
  process.dlopen = function (module, file) {
    const result = dlopen.apply(this, arguments);
    const Engine = /query_engine/.test(file) && module.exports?.QueryEngine;
    if (Engine) module.exports = { ...module.exports, QueryEngine: new Proxy(Engine, { construct(target, [options, ...rest]) {
      // With a driver adapter, Prisma connects through a client that is seen already.
      let given = options;
      try { if (!rest[1]) given = moved(options); } catch { /* the app must start as it would without this tool */ }
      return new target(given, ...rest);
    } }) };
    return result;
  };
};
