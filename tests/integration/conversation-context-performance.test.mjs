import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { REPO_ROOT, fixtureChildEnv, runOwnedNode, assertNoViolations } from "../fixtures/faux-harness.mjs";

function receipt(stdout, prefix) {
  const line = stdout.split("\n").find(line => line.includes(prefix));
  assert.ok(line, `missing ${prefix} receipt`);
  return JSON.parse(line.slice(line.indexOf(prefix) + prefix.length));
}

it("records paired D03 extraction and native cache-bypass performance samples", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-context-perf-"));
  const violations = join(scratch, "violations.log");
  let cleanup = true;
  async function execute(args, extra = {}) {
    writeFileSync(violations, "");
    cleanup = false;
    const env = fixtureChildEnv({ scratch, violations, denyAll: true, extra });
    const result = await runOwnedNode(args, { cwd: REPO_ROOT, env, timeoutMs: 120_000 });
    cleanup = result.closeObserved && result.groupGone;
    assert.ok(cleanup, "owned benchmark child must exit");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assertNoViolations(violations);
    return result.stdout;
  }
  try {
    const capture = await execute(["--expose-gc", "--experimental-strip-types", "tests/fixtures/conversation-context-performance.mjs"]);
    const measured = receipt(capture, "D03_CAPTURE_TIMING ");
    console.log("D03_CAPTURE_TIMING " + JSON.stringify(measured));
    assert.equal(measured.sampleCount, 30);
    assert.equal(Object.keys(measured.results).length, 6);
    const runs = [];
    for (const enabled of [false, true]) {
      const stdout = await execute(["--test", "--experimental-strip-types", "tests/fixtures/native-typesafe-context-child.mjs"], {
        BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, enabled ? "on" : "off"),
        BIFROST_CONTEXT_TIMING: "1", BIFROST_CONTEXT_ENABLED: enabled ? "1" : "0",
      });
      const native = receipt(stdout, "D03_NATIVE_TIMING ");
      assert.equal(native.samplesMs.length, 30);
      runs.push(native);
    }
    console.log("D03_NATIVE_PAIRED " + JSON.stringify({ runs, deltasMs: runs[1].samplesMs.map((value, i) => value - runs[0].samplesMs[i]) }));
    // Timing targets are reported independently of functional correctness:
    // noisy CI measurements outside the target remain unqualified, never a pass.
  } finally {
    if (cleanup) rmSync(scratch, { recursive: true, force: true });
    else console.error("retained benchmark scratch:", scratch);
  }
});
