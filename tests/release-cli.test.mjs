import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/release.mjs", import.meta.url));

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000 });
}

test("release help describes both phases", () => {
  const result = run("--help");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--prepare/);
  assert.match(result.stdout, /--finalize/);
});

test("release rejects unknown and incomplete arguments before acting", () => {
  for (const args of [["--surprise"], ["--help", "--surprise"], ["--prepare", "--version"], ["--finalize"], ["--version", "01.2.3"]]) {
    const result = run(...args);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.doesNotMatch(result.stdout, /\[release\] (prepared|tagged)/);
  }
});
