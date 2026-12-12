import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AffinityObservation } from "../observation.ts";
import { decideAffinityRetention, type AffinityRetentionInput } from "../retention.ts";

const currentEligible: AffinityObservation = Object.freeze({
  version: 1,
  status: "current_eligible",
  snapshotAsOf: 250,
  anchor: { modelKey: "fixture/a", provider: "fixture", lastSuccessfulDispatchAt: 100, ageMs: 150 },
  baseStrategyWinner: "fixture/b",
  baseStrategyComparison: "selected_other",
});
const notApplicable: AffinityObservation = Object.freeze({ version: 1, status: "not_applicable", snapshotAsOf: 250 });

function decide(overrides: Partial<AffinityRetentionInput>) {
  return decideAffinityRetention({
    mode: "retain-within-tier",
    observation: currentEligible,
    anchorModelKey: "fixture/a",
    eligibleModelKeys: ["fixture/a", "fixture/b"],
    strategyWinner: "fixture/b",
    ...overrides,
  });
}

describe("affinity retention decision", () => {
  it("keeps an eligible anchor over a different strategy winner", () => {
    assert.deepEqual(decide({}), { selection: "retained_anchor", retainedModelKey: "fixture/a" });
  });

  it("reports the strategy result when the anchor already won", () => {
    assert.deepEqual(decide({ strategyWinner: "fixture/a" }), { selection: "strategy" });
  });

  it("does not retain without a strategy selection", () => {
    assert.deepEqual(decide({ strategyWinner: undefined }), { selection: "strategy" });
  });

  it("rejects an anchor outside the final eligible pool", () => {
    assert.deepEqual(decide({ eligibleModelKeys: ["fixture/b"] }), { selection: "anchor_not_eligible" });
    assert.deepEqual(decide({ eligibleModelKeys: [] }), { selection: "anchor_not_eligible" });
  });

  it("reports no anchor and not-applicable observations without retaining", () => {
    assert.deepEqual(decide({ anchorModelKey: undefined }), { selection: "no_anchor" });
    assert.deepEqual(decide({ observation: notApplicable }), { selection: "not_applicable" });
  });

  it("never retains in observe or off mode", () => {
    assert.deepEqual(decide({ mode: "observe" }), { selection: "strategy" });
    assert.deepEqual(decide({ mode: "off" }), { selection: "strategy" });
  });
});
