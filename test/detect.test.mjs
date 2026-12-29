import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { candidates, scanSource } from "../src/detect.mjs";

/** Paths found in an app made of these files. */
function scan(files) {
  const cwd = mkdtempSync(join(tmpdir(), "outage-proof-scan-"));
  try {
    for (const [name, source] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), source); }
    return candidates(scanSource(cwd)).sort();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

test("finds the file routes of a Next.js app, its home page included", () => {
  const app = { "app/layout.tsx": "", "app/page.tsx": "", "app/(shop)/cart/page.tsx": "", "app/api/items/route.ts": "", "app/items/[id]/page.tsx": "" };
  const expected = ["/", "/api/items", "/cart", "/items/1"];
  assert.deepEqual(scan(app), expected);
  assert.deepEqual(scan(Object.fromEntries(Object.entries(app).map(([k, v]) => [`src/${k}`, v]))), expected);
  assert.deepEqual(scan({ "app/(shop)/page.js": "" }), ["/"]);
  assert.deepEqual(scan({ "pages/index.js": "", "pages/_app.js": "", "pages/api/items.js": "" }), ["/", "/api/items"]);
});
