import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR;

// Disposable research witness; never merge this test or its controller.
test("LB1 ordinary child-auto provider actual caller cancellation and fault qualification", {
  skip: process.platform !== "linux" || !artifacts,
  timeout: 180_000,
}, () => {
  const output = join(artifacts, "lb1-provider-qualification.json");
  execFileSync("python3", [join(root, "tests/fixtures/lb1-provider-qualification.py"), root, output], {
    cwd: root, encoding: "utf8", timeout: 170_000, stdio: ["ignore", "pipe", "pipe"],
  });
  const results = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(results.length, 7);
  assert.match(results[0].settlement, /^RED:/u);
  for (const index of [1, 2, 6]) assert.equal(results[index].settlement, "GREEN");
  assert.equal(results[3].normalStop, "GREEN");
  assert.match(results[4].startupFailure, /exited before startup/u);
  assert.match(results[5].cleanupFailure, /must close before teardown/u);
  assert.ok(results.every(row => row.sentinelUnchanged && row.networkViolations === 0));
  // Separate invocation: cancellation must fail the controller, not return success.
  assert.throws(() => execFileSync("python3", [
    join(root, "tests/fixtures/lb1-provider-qualification.py"), root, output, "--controller-only",
  ], { cwd: root, encoding: "utf8", timeout: 25_000, stdio: ["ignore", "pipe", "pipe"] }),
  (error) => error.status === 1 && /qualification controller cancelled/.test(error.stderr));
  const cancellation = JSON.parse(readFileSync(join(artifacts, "lb1-controller-cancellation.json"), "utf8"));
  assert.deepEqual(cancellation, {
    signal: "SIGTERM", detachedProviderSettled: true, ownerSettled: true,
    gateSettled: true, sentinelUnchanged: true, networkViolations: 0,
  });
});
