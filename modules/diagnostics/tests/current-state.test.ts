import assert from "node:assert/strict";
import { test } from "node:test";
import { authorityEvidence, classifierEvidence } from "../../../runtime-state.ts";
import { affinityEvidence } from "../../affinity/evidence.ts";
import { modelV1Evidence } from "../../../reliability.ts";
import { modelV2Evidence } from "../../../reliability-v2.ts";
import { providerEvidence } from "../../../provider-cooldowns.ts";

test("structural projections preserve unknowns and do not grant eligibility", () => {
  assert.equal(authorityEvidence(true, false, false).status, "partial");
  assert.equal(authorityEvidence(true, false, false, { provider: "fake", id: "demo" }).facts?.mode, "physical");
  assert.equal(classifierEvidence(true).status, "unknown");
  assert.equal(classifierEvidence(true).reason, "session_not_observed");
  assert.equal(affinityEvidence("off", "config").status, "disabled");
  assert.equal(affinityEvidence("off", "config").reason, undefined);
  assert.equal(affinityEvidence("observe", "config").status, "unknown");
  assert.equal(affinityEvidence("observe", "config").reason, "anchor_not_collected");
  const anchored = affinityEvidence("observe", "config", { modelKey: "fake/demo", provider: "fake", lastSuccessfulDispatchAt: 1 });
  assert.equal(anchored.status, "available");
  assert.equal(anchored.reason, undefined);
});

test("V1 input limit rejects rather than clips failures", () => {
  const state = { version: 1 as const, models: { "fake/demo": { failures: Array(4097).fill(1) } } };
  assert.equal(modelV1Evidence(state, undefined, "fake/demo", 100).reason, "input_limit");
  assert.equal(state.models["fake/demo"].failures.length, 4097);
});

test("independent V2 and provider observations retain source identity", () => {
  const v2 = modelV2Evidence({ version: 2, revision: 7, scopes: {}, dispatches: {}, settledOutcomes: {} }, "fake/demo", 100);
  const provider = providerEvidence({ providerId: "fake", openUntil: 200, trialActive: false, recoveryPending: false });
  assert.equal(v2.facts?.revision, 7);
  assert.equal(provider.facts?.paused, true);
  assert.notEqual(v2.source, provider.source);
});


test("passive cache evidence rejects stale, mismatched, future and bootstrap facts", async () => {
  const { cachedExclusionEvidence, currentClassifierEvidence } = await import("../../pi/diagnostic-peeks.ts");
  const entry = Object.freeze({ at: 100, generation: 2, excluded: new Set(["fake"]) });
  assert.equal(cachedExclusionEvidence(entry, "fake", 110, 60, 2, true).sourceObservedAt, 100);
  assert.equal(cachedExclusionEvidence(entry, "other", 110, 60, 2, true).status, "unknown");
  assert.equal(cachedExclusionEvidence(entry, "fake", 160, 60, 2, true).status, "unknown");
  assert.equal(cachedExclusionEvidence(entry, "fake", 99, 60, 2, true).status, "unknown");
  assert.equal(cachedExclusionEvidence(entry, "fake", 110, 60, 3, true).status, "unknown");
  assert.equal(cachedExclusionEvidence(entry, "fake", 110, 60, 2, false).status, "unknown");
  assert.deepEqual([...entry.excluded], ["fake"]);
  const controller = new AbortController();
  const session = Object.freeze({ sessionId: "current", controller, pipelineConfigGeneration: 2, pipelineEnabled: true, pipelineBackend: "prompt" });
  assert.equal(currentClassifierEvidence(session, "current", 2, true).facts?.backend, "prompt");
  assert.equal(currentClassifierEvidence(session, "current", 3, true).facts?.backend, undefined);
  assert.equal(currentClassifierEvidence(session, "other", 2, true).reason, "session_not_observed");
  controller.abort();
  assert.equal(currentClassifierEvidence(session, "current", 2, true).reason, "session_not_observed");
});
