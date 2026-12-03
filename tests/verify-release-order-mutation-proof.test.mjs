// Temporary AX474-02 receipt; never merge this characterization branch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const files = new Map([
  ["scripts/verify-release.mjs", "76a597eb563a3bf822c8a77413395d74b72b1e96"],
  ["tests/verify-release.test.mjs", "c88059d2ef7d630336b5f426820f192de358b8fe"],
  ["scripts/resolve-test-binary.mjs", "b8fabef79e56f260e2e4646d6a15c41bb857adfe"],
  ["tests/fixtures/pack-lock.mjs", "02eeab5e6b0abd8d8aa2be94fbcd60670c8e6909"],
  ["tests/fixtures/git-env.mjs", "2ea14e88a919b755e11ff3b59e641a494ce0dffa"],
]);
function gitBlob(bytes) {
  return createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}
test("AX474-02: exact candidate ordering test passes, unit-first mutant fails by assertion, restored candidate passes", { timeout: 30_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-474-mutation-"));
  try {
    for (const [path, sha] of files) {
      const bytes = readFileSync(join(process.cwd(), path));
      assert.equal(gitBlob(bytes), sha, path + " must be the exact #474 blob");
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(process.cwd(), path), join(root, path));
    }
    const target = join(root, "scripts/verify-release.mjs");
    const original = readFileSync(target, "utf8");
    const anchor = '["typecheck", "unit", "router-build", "pinned-pi-ui", "pinned-pi-reliability-ui"]';
    assert.equal(original.split(anchor).length, 2);
    const mutation = original.replace(anchor, '["unit", "typecheck", "router-build", "pinned-pi-ui", "pinned-pi-reliability-ui"]');
    assert.notEqual(mutation, original);
    const args = ["--test", "--test-reporter=tap", "--test-name-pattern=^typecheck runs before unit while a failure retains every gate in manifest order$", "tests/verify-release.test.mjs"];
    // The nested runner must emit its own TAP, not inherit the parent test worker protocol.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = () => {
      const r = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 7000 });
      assert.equal(r.error, undefined, r.stderr);
      assert.equal(r.signal, null, r.stderr);
      return r;
    };
    const green = run();
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.match(green.stdout, /# pass 1\b/u);
    writeFileSync(target, mutation);
    const red = run();
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /not ok 1 - typecheck runs before unit while a failure retains every gate in manifest order/u);
    assert.match(red.stdout, /ERR_ASSERTION/u);
    assert.match(red.stdout, /deepStrictEqual/u);
    assert.match(red.stdout, /# fail 1\b/u);
    writeFileSync(target, original);
    assert.equal(gitBlob(readFileSync(target)), files.get("scripts/verify-release.mjs"));
    const restored = run();
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    assert.match(restored.stdout, /# pass 1\b/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
