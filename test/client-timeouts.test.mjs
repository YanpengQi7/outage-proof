import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = p => fileURLToPath(new URL(p, import.meta.url));
test("the page about client timeouts says what the measured results say", () => {
  const page = execFileSync(process.execPath, [here("../node-client-timeouts/page.mjs"), "--print"], { encoding: "utf8" });
  assert.equal(readFileSync(here("../node-client-timeouts/README.md"), "utf8"), page);
});
