import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { BifrostState } from "../modules/pi/state.ts";
import { CLASSIFIER_BACKEND_IDS } from "../classifier-backends.ts";
import type { ClassifierBackend } from "../classifier-backends.ts";
import { classifierActivityFact } from "../modules/pi/commands/classifier.ts";

describe("classifier activity model identity", () => {
  it("suppresses persisted activity when the configured model differs", () => {
    const state = {
      config: { classifier: { backend: "typesafe", typesafe: { model: "jev-1.16.0" } } },
      classifierMetricsStore: { snapshot: () => ({ model: "jev-1.13.0", total: 5, outcomes: {}, tiers: {}, confidenceBands: {}, latencyBuckets: {}, totalLatencyMs: 10, totalAttempts: 5, version: 1 }) },
    } as unknown as BifrostState;
    const result = classifierActivityFact(state, CLASSIFIER_BACKEND_IDS.typesafe as ClassifierBackend);
    assert.deepEqual(result, {});
  });

  it("shows persisted activity when the configured model matches", () => {
    const state = {
      config: { classifier: { backend: "typesafe", typesafe: { model: "jev-1.13.0" } } },
      classifierMetricsStore: { snapshot: () => ({ model: "jev-1.13.0", total: 5, outcomes: {}, tiers: {}, confidenceBands: {}, latencyBuckets: {}, totalLatencyMs: 10, totalAttempts: 5, version: 1 }) },
    } as unknown as BifrostState;
    const result = classifierActivityFact(state, CLASSIFIER_BACKEND_IDS.typesafe as ClassifierBackend);
    assert.equal((result as { activity?: { observations?: number } }).activity?.observations, 5);
  });
});