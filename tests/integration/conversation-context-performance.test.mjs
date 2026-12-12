import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    const directContext = await measureContextPairs(execute, scratch, "typesafe");
    const nativeContext = await measureContextPairs(execute, scratch, "pi-native");
    const directDebug = await measureDebugPairs(execute, scratch, "typesafe");
    const nativeDebug = await measureDebugPairs(execute, scratch, "pi-native");
    const adapters = await measureAdapterPairs(execute, scratch);
    retainPerformance({ capture: measured, directContext, nativeContext, directDebug, nativeDebug, adapters });
    // Timing targets are reported independently of functional correctness:
    // noisy CI measurements outside the target remain unqualified, never a pass.
  } finally {
    if (cleanup) rmSync(scratch, { recursive: true, force: true });
    else console.error("retained benchmark scratch:", scratch);
  }
});

function retainPerformance(measurements) {
  const artifactRoot = process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR;
  if (!artifactRoot) return;
  const directory = join(artifactRoot, "cases", "d04-context-performance");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "performance.json"), JSON.stringify({
    schemaVersion: 1,
    node: process.version,
    // Samples use the native registry and simulated HTTP responses. They measure
    // Bifrost/Pi overhead, not a paid provider's network latency.
    ...measurements,
  }, null, 2) + "\n");
}

async function measureContextPairs(execute, scratch, backend) {
  const pairs = [];
  const nativeFlag = String(Number(backend === "pi-native"));
  // Six independent matched blocks of five measured turns after one warmup.
  for (let block = 0; block < 6; block++) {
    const order = block % 2 === 0 ? [false, true] : [true, false];
    const runs = {};
    for (const enabled of order) {
      const condition = enabled ? "on" : "off";
      const stdout = await execute(["--test", "--experimental-strip-types", "tests/fixtures/native-typesafe-context-child.mjs"], {
        BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, `context-${backend}-${block}-${condition}`),
        BIFROST_CONTEXT_TIMING: "1", BIFROST_CONTEXT_ENABLED: String(Number(enabled)),
        BIFROST_NATIVE_SYSTEM_ONE: nativeFlag,
      });
      const native = receipt(stdout, "D03_NATIVE_TIMING ");
      assert.equal(native.samplesMs.length, 5);
      assert.equal(native.enabled, enabled);
      assert.equal(native.classifierCalls, 6 * Number(enabled));
      assert.equal(native.generationCalls, 6);
      runs[condition] = native;
    }
    const pair = { backend, block, order, ...runs, deltasMs: runs.on.samplesMs.map((value, index) => value - runs.off.samplesMs[index]) };
    pairs.push(pair);
    console.log("D03_NATIVE_PAIRED " + JSON.stringify(pair));
  }
  return { pairs, summary: summarizePairs(pairs) };
}

function summarizePairs(pairs) {
  const deltas = pairs.flatMap(pair => pair.deltasMs).sort((a, b) => a - b);
  assert.equal(deltas.length, 30);
  return {
    samples: deltas.length,
    medianDeltaMs: (deltas[14] + deltas[15]) / 2,
    p95DeltaMs: deltas[Math.ceil(deltas.length * 0.95) - 1],
    maxDeltaMs: deltas.at(-1),
  };
}

async function measureDebugPairs(execute, scratch, backend) {
  const pairs = [];
  for (let block = 0; block < 6; block++) {
    const order = block % 2 === 0 ? [false, true] : [true, false];
    const runs = {};
    for (const debugEnabled of order) {
      const stdout = await execute(["--test", "--experimental-strip-types", "tests/fixtures/native-typesafe-context-child.mjs"],
        debugTimingEnvironment(scratch, block, backend, debugEnabled));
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
    const pair = { backend, block, order, ...runs, deltasMs };
    pairs.push(pair);
    console.log("D03_DEBUG_PAIRED " + JSON.stringify(pair));
  }
  const summary = summarizePairs(pairs);
  console.log("D03_DEBUG_SUMMARY " + JSON.stringify({ backend, ...summary }));
  return { pairs, summary };
}

function debugTimingEnvironment(scratch, block, backend, debugEnabled) {
  return {
    BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, `debug-${backend}-${block}-${debugEnabled ? "on" : "off"}`),
    BIFROST_CONTEXT_TIMING: "1", BIFROST_CONTEXT_ENABLED: "1",
    BIFROST_DEBUG_TIMING: "1", BIFROST_DEBUG_ENABLED: debugEnabled ? "1" : "0",
    BIFROST_NATIVE_SYSTEM_ONE: backend === "pi-native" ? "1" : "0",
  };
}

// Two matched blocks in reverse order retain 30 observations per condition.
// The uncached arm isolates wire/capture cost from additional cache-bypass sends.
async function measureAdapterPairs(execute, scratch) {
  const results = {};
  for (const api of ["cloudflare-workers-ai-system-one", "openai-decisions", "pi-decision"]) {
    results[api] = await measureAdapter(execute, scratch, api);
  }
  return results;
}

async function measureAdapter(execute, scratch, api) {
  const pairs = [];
  for (const block of [0, 1]) {
    const order = block === 0 ? ["cached", "uncached", "context"] : ["context", "uncached", "cached"];
    const runs = {};
    for (const condition of order) {
      runs[condition] = await measureAdapterArm(execute, scratch, api, block, condition);
    }
    pairs.push({ block, order, ...runs,
      deltasMs: runs.context.samplesMs.map((value, index) => value - runs.uncached.samplesMs[index]) });
  }
  const bypass = pairs.map(pair => ({ deltasMs: pair.uncached.samplesMs.map((value, index) => value - pair.cached.samplesMs[index]) }));
  return { pairs, matchedTransport: summarizePairs(pairs), cacheBypass: summarizePairs(bypass) };
}

async function measureAdapterArm(execute, scratch, api, block, condition) {
  const enabled = condition === "context";
  const uncached = condition === "uncached";
  const stdout = await execute(["--expose-gc", "--test", "--experimental-strip-types", "tests/fixtures/native-typesafe-context-child.mjs"], {
    BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, `adapter-${api}-${block}-${condition}`),
    BIFROST_CONTEXT_TIMING: "1", BIFROST_CONTEXT_TIMING_SAMPLES: "15",
    BIFROST_CONTEXT_ENABLED: String(Number(enabled)), BIFROST_CONTEXT_TIMING_UNCACHED: String(Number(uncached)),
    BIFROST_NATIVE_SYSTEM_ONE: "1", BIFROST_NATIVE_TRANSPORT_API: api,
  });
  const value = receipt(stdout, "D05_ADAPTER_TIMING ");
  assert.equal(value.api, api);
  assert.equal(value.enabled, enabled);
  assert.equal(value.uncachedTiming, uncached);
  assert.equal(value.samplesMs.length, 15);
  assert.equal(value.heapDeltas.length, 15);
  assert.equal(value.sends, condition === "cached" ? 0 : 16);
  assert.equal(value.historySends, enabled ? 15 : 0);
  assert.equal(value.wireBytes.length, value.sends);
  assert.ok(value.wireBytes.every(bytes => bytes > 0));
  assert.ok([...value.samplesMs, ...value.heapDeltas, value.retainedHeapDelta].every(Number.isFinite));
  return value;
}
