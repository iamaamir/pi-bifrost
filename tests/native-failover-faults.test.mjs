import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runReplayGuardFaultProof, sha256 } from "./fixtures/replay-fault-control.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const adapter = "tests/native-failover-runtime.test.ts";
const proofs = [
  {
    guard: "nativeInferredRatePause",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "registered v2 native policy: qualified inferred rate pause excludes same-provider sibling",
    before: "const pauseConfirmed = await confirmNativeInferredRate(ctx, currentRequest);",
    after: "const pauseConfirmed = true;",
    redAssertionMessage: "native policy must preserve exact generation sequence: qualified inferred rate pause excludes same-provider sibling",
  },
  {
    guard: "nativeExactProjection",
    testFile: adapter,
    testName: "native adapter never changes model for wrongOmission projection",
    before: "return facts && provesNativeRetryLineage(facts, proof.attemptedModels) ? proof : undefined;",
    after: "return facts ? proof : undefined;",
    redAssertionMessage: "invalid native projection must not dispatch B: wrongOmission",
  },
  {
    guard: "nativeAlternateAffinity",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "registered v2 native policy: successful alternate becomes next-turn affinity anchor",
    before: 'affinityEligible: state.enabled && !state.pinned && activeRouteOrigin === "automatic",',
    after: 'affinityEligible: state.enabled && !state.pinned && activeRouteOrigin === "automatic" && !nativeTransition,',
    redAssertionMessage: "native policy must preserve exact generation sequence: successful alternate becomes next-turn affinity anchor",
  },
  {
    guard: "freshNativeSettlement",
    testFile: adapter,
    testName: "native adapter rejects duplicate A settlement instead of admitting B",
    before: 'settlementConfirmed = result.status === "settled" || (!requireFreshSettlement && result.status === "duplicate");',
    after: 'settlementConfirmed = result.status === "settled" || result.status === "duplicate";',
    redAssertionMessage: "duplicate A settlement must not authorize B",
  },
  {
    guard: "nativeQueuedActivity",
    testFile: adapter,
    testName: "native adapter stops on queuedActivity during A settlement",
    before: "&& !signalAborted(ctx.signal) && !signalAborted(request.signal) && !hasPendingMessages(ctx)",
    after: "&& !signalAborted(ctx.signal) && !signalAborted(request.signal)",
    redAssertionMessage: "native retry must stop after queuedActivity invalidates authority",
  },
  {
    guard: "nativeV1ConfirmedWrite",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "registered v1 native failover stops after A settlement persistence fails",
    before: "trackerFor(ctx).release(proof.modelKey);\n    return saved;",
    after: "trackerFor(ctx).release(proof.modelKey);\n    return true;",
    redAssertionMessage: "native settlement failure must prevent alternate generation",
  },
];

function replaceUnique(source, proof) {
  assert.equal(source.split(proof.before).length, 2, `unique fault target: ${proof.guard}`);
  return source.replace(proof.before, proof.after);
}

// Reuse the owned-process harness, not another mutation runner. Never include
// mutated scratch executions in delivered-source coverage or CRAP metrics.
const env = { ...process.env };
delete env.NODE_V8_COVERAGE;
for (const proof of proofs) {
  test(`native failover fault proof: ${proof.guard}`, async t => {
    const baseline = sha256(readFileSync(join(ROOT, "index.ts"), "utf8"));
    const receipt = await runReplayGuardFaultProof({
      root: ROOT,
      proof: { ...proof, mutate: source => replaceUnique(source, proof) },
      runOptions: { env },
    });
    assert.equal(receipt.testName, proof.testName);
    assert.equal(receipt.baselineSha256, baseline);
    assert.notEqual(receipt.mutantSha256, baseline);
    assert.equal(receipt.restoredSha256, baseline);
    assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
    assert.equal(receipt.scratchRetained, false);
    t.diagnostic(JSON.stringify(receipt));
  });
}
