// Stands in for the native library of Prisma up to version 6. It connects from another process, so net.Socket does not see it.
const { execFile } = require("node:child_process");
class QueryEngine {
  constructor({ datamodel, datasourceOverrides, env }) {
    const [, name, variable] = /datasource (\w+) \{[^}]*env\("(\w+)"\)/.exec(datamodel);
    this.address = new URL(datasourceOverrides?.[name] ?? env[variable]).host;
  }
  query() {
    return new Promise((resolve, reject) => execFile(process.execPath, ["-e", `fetch("http://${this.address}/", { signal: AbortSignal.timeout(${process.env.FIXED === "1" ? 1000 : 60_000}) }).then(r => r.text()).then(t => process.stdout.write(t), () => process.exit(1))`], { env: {} }, (error, out) => error ? reject(error) : resolve(out)));
  }
}
const { dlopen } = process;
process.dlopen = function (module, file) { if (!file.includes("query_engine")) return dlopen.apply(this, arguments); module.exports = { QueryEngine, version: "1" }; };
