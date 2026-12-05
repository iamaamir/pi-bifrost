import assert from "node:assert/strict";
import { test } from "node:test";
import { authorityEvidence, classifierEvidence } from "../../../runtime-state.ts";
import { affinityEvidence } from "../../../affinity.ts";
import { modelV1Evidence } from "../../../reliability.ts";
import { modelV2Evidence } from "../../../reliability-v2.ts";
import { providerEvidence } from "../../../provider-cooldowns.ts";

test("structural projections preserve unknowns and do not grant eligibility", () => {
  assert.equal(authorityEvidence(true, false, false).status, "partial");
  assert.equal(authorityEvidence(true, false, false, { provider: "fake", id: "demo" }).facts?.mode, "physical");
  assert.equal(classifierEvidence(true).reason, "session_not_observed");
  assert.equal(affinityEvidence("off", "config").status, "disabled");
  assert.equal(affinityEvidence("observe", "config").reason, "anchor_not_collected");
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
