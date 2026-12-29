// Runs app.mjs in two workers and replaces one that ends, so the start command keeps running.
import cluster from "node:cluster";
if (cluster.isPrimary) {
  cluster.fork(); cluster.fork();
  cluster.on("exit", () => cluster.fork());
  process.on("SIGTERM", () => process.exit(0));
} else await import("./app.mjs");
