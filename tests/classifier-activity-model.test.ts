import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifierActivityFact } from "../modules/pi/commands/classifier.ts";

describe("classifier activity model identity", () => {
  it("suppresses persisted activity when the configured model differs", () => {
    const state = {
      config: { classifier: { backend: "typesafe", typesafe: { model: "jev-1.16.0" } } },
      classifierMetricsStore: { snapshot: () => ({ model: "jev-1.13.0", total: 5, outcomes: {}, tiers: {}, confidenceBands: {}, latencyBuckets: {}, totalLatencyMs: 10, totalAttempts: 5, version: 1 }) },
    } as any;
    const result = classifierActivityFact(state, "typesafe" as any);
    assert.deepEqual(result, {});
  });

  it("shows persisted activity when the configured model matches", () => {
    const state = {
      config: { classifier: { backend: "typesafe", typesafe: { model: "jev-1.13.0" } } },
      classifierMetricsStore: { snapshot: () => ({ model: "jev-1.13.0", total: 5, outcomes: {}, tiers: {}, confidenceBands: {}, latencyBuckets: {}, totalLatencyMs: 10, totalAttempts: 5, version: 1 }) },
    } as any;
    const result = classifierActivityFact(state, "typesafe" as any);
    assert.equal((result as any).activity?.observations, 5);
  });
});
