import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Execute the actual test-local helpers without importing the suite or exposing a new API.
function ownershipHelpers() {
  const source = readFileSync(new URL("./receipt-closure.test.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function bounded<");
  const end = source.indexOf("async function cleanupFixture(");
  assert.ok(start >= 0 && end > start, "ownership helper source boundaries exist");
  return source.slice(start, end);
}

test("permanently stalled fixture work reaches its deadline without continuing teardown", () => {
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module-typescript", "-e", `
    ${ownershipHelpers()}
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((callback, delay, ...args) => originalSetTimeout(() => {
      process.stdout.write("deadline-fired\\n");
      callback(...args);
    }, delay));
    // Keep the child alive: unresolved Promises alone do not hold the event loop.
    setInterval(() => {}, 1_000);
    try {
      await drainOwned(new Promise(() => {}), "permanent shutdown");
    } finally {
      process.stdout.write("teardown-continued\\n");
    }
  `], { encoding: "utf8", timeout: 7_000, killSignal: "SIGKILL", maxBuffer: 16_384 });
  assert.equal(child.error?.code, "ETIMEDOUT", child.stderr);
  assert.equal(child.signal, "SIGKILL", "parent contains permanently stalled child");
  assert.match(child.stdout, /deadline-fired/, "fixture deadline executes before parent containment");
  assert.doesNotMatch(child.stdout, /teardown-continued/, "teardown cannot continue before owned work completion");
});
