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
    assert.equal(Object.keys(measured.results).length, 9);
    for (const count of [200, 2_000, 10_000]) {
      assert.equal(measured.results[count].entries, count);
      assert.equal(measured.results[count].expectHistory, true);
      assert.equal(measured.results[count].pairs.length, 30);
    }
    assert.equal(measured.results["10000-missing"].entries, 10_000);
    const pairs = [];
    // Six independent matched blocks of five measured turns after one warmup.
    // Alternate OFF/ON then ON/OFF; each condition starts in an isolated
    // session with the same seeded cache, model and synthetic prompt.
    for (let block = 0; block < 6; block++) {
      const order = block % 2 === 0 ? [false, true] : [true, false];
      const runs = {};
      for (const enabled of order) {
        const stdout = await execute(["--test", "--experimental-strip-types", "tests/fixtures/native-typesafe-context-child.mjs"], {
          BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, `block-${block}-${enabled ? "on" : "off"}`),
          BIFROST_CONTEXT_TIMING: "1", BIFROST_CONTEXT_ENABLED: enabled ? "1" : "0",
        });
        const native = receipt(stdout, "D03_NATIVE_TIMING ");
        assert.equal(native.samplesMs.length, 5);
        assert.equal(native.enabled, enabled);
        runs[enabled ? "on" : "off"] = native;
      }
      pairs.push({ block, order, ...runs, deltasMs: runs.on.samplesMs.map((value, i) => value - runs.off.samplesMs[i]) });
    }
    assert.equal(pairs.flatMap(pair => pair.deltasMs).length, 30);
    await measureDebugPairs(execute, scratch);
    await measureDebugPairs(execute, scratch, true);
    pairs.forEach(pair => console.log("D03_NATIVE_PAIRED " + JSON.stringify(pair)));
    // Timing targets are reported independently of functional correctness:
    // noisy CI measurements outside the target remain unqualified, never a pass.
  } finally {
    if (cleanup) rmSync(scratch, { recursive: true, force: true });
    else console.error("retained benchmark scratch:", scratch);
  }
});

async function measureDebugPairs(execute, scratch, nativeSystemOne = false) {
  const pairs = [];
  for (let block = 0; block < 6; block++) {
    const order = block % 2 === 0 ? [false, true] : [true, false];
    const runs = {};
    for (const debugEnabled of order) {
      const stdout = await execute(["--test", "--experimental-strip-types", "tests/fixtures/native-typesafe-context-child.mjs"],
        debugTimingEnvironment(scratch, block, nativeSystemOne, debugEnabled));
      const native = receipt(stdout, "D03_NATIVE_TIMING ");
      const logging = receipt(stdout, "D03_DEBUG_TIMING ");
      assert.equal(native.enabled, true);
      assert.equal(native.debugEnabled, debugEnabled);
      assert.equal(logging.debugEnabled, debugEnabled);
      assert.equal(native.samplesMs.length, 5);
      assert.equal(native.classifierCalls, 6);
      assert.equal(native.generationCalls, 6);
      runs[debugEnabled ? "on" : "off"] = { ...native, logging };
    }
    const deltasMs = runs.on.samplesMs.map((value, index) => value - runs.off.samplesMs[index]);
    const pair = { nativeSystemOne, block, order, ...runs, deltasMs };
    pairs.push(pair);
    console.log("D03_DEBUG_PAIRED " + JSON.stringify(pair));
  }
  const deltas = pairs.flatMap(pair => pair.deltasMs).sort((a, b) => a - b);
  assert.equal(deltas.length, 30);
  console.log("D03_DEBUG_SUMMARY " + JSON.stringify({
    nativeSystemOne, samples: deltas.length, medianDeltaMs: (deltas[14] + deltas[15]) / 2,
    p95DeltaMs: deltas[Math.ceil(deltas.length * 0.95) - 1], maxDeltaMs: deltas.at(-1),
  }));
}

function debugTimingEnvironment(scratch, block, nativeSystemOne, debugEnabled) {
  return {
    BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, `debug-${nativeSystemOne ? "native" : "direct"}-${block}-${debugEnabled ? "on" : "off"}`),
    BIFROST_CONTEXT_TIMING: "1", BIFROST_CONTEXT_ENABLED: "1",
    BIFROST_DEBUG_TIMING: "1", BIFROST_DEBUG_ENABLED: debugEnabled ? "1" : "0",
    BIFROST_NATIVE_SYSTEM_ONE: nativeSystemOne ? "1" : "0",
  };
}
