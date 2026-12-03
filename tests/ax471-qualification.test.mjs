import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
// This disposable research witness needs the pinned native UI environment and
// Linux process inspection, supplied by the acceptance producer, not CRAP.
test("AX471: real entrypoint signals, late reader settlement and exact restored fault controls", {
  skip: !process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR || process.platform !== "linux",
  timeout: 360000,
}, () => {
  const result = execFileSync("python3", ["tests/fixtures/ax471-qualification.py", root], {
    cwd: root, encoding: "utf8", timeout: 340000, maxBuffer: 1024 * 1024,
  });
  const receipt = JSON.parse(result.trim().split("\n").at(-1));
  assert.equal(receipt.signal.length, 3);
  assert.equal(receipt.faults.length, 2);
  assert.equal(receipt.lateReader.length, 4);
});
