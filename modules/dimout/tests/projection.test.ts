import assert from "node:assert/strict";
import { it } from "node:test";
import type { EconomicSignal, ReservePolicy } from "../../economics/contracts.ts";
import { emptyEconomicSnapshot, publishEconomicEvidence } from "../../economics/publication.ts";
import { inspectDimoutConfig } from "../configuration.ts";
import { projectDimout } from "../projection.ts";

const policy: ReservePolicy = {
  mode: "policy", admission: [], scopes: { premium: { kind: "provider", provider: "p" } },
  sources: ["older", "newer"].map((id) => ({ id, scopeRef: "premium", authority: "declared" })),
};
const candidates = [
  { model: "p/a", provider: "p" }, { model: "p/b", provider: "p" },
  { model: "q/y", provider: "q" }, { model: "q/x", provider: "q" },
];

function evaluate({ reverse, maxAgeMs, now, remaining = 0.25 }: { reverse?: boolean; maxAgeMs?: number; now: number; remaining?: number }) {
  const rule = { scopeRef: "premium", windowId: "weekly", alternatives: ["q/x", "p/b", "q/y"], maxAgeMs };
  const parsed = inspectDimoutConfig({ tiers: { routine: rule } }, policy.scopes);
  assert.equal(parsed.valid, true);
  let snapshot = emptyEconomicSnapshot();
  const observations: EconomicSignal[] = [100, 110].map((observedAt, index) => ({
    sourceId: index ? "newer" : "older", scopeRef: "premium", billing: "subscription", observedAt, expiresAt: 200, revision: 1,
    windows: [{ id: "weekly", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining, resetsAt: 180 }],
  }));
  for (const observation of reverse ? observations.reverse() : observations) {
    const result = publishEconomicEvidence(snapshot, policy, observation);
    assert.equal(result.accepted, true);
    snapshot = result.snapshot;
  }
  return projectDimout({ policy, snapshot, dimout: parsed.policy, intent: "automatic_classified_tier",
    requestedTier: "routine", evaluatedTier: "routine", now, candidates });
}

it("requires every equivalent winning fact to pass age and includes threshold equality", () => {
  for (const reverse of [false, true]) {
    assert.deepEqual(evaluate({ reverse, maxAgeMs: 20, now: 120 }), {
      status: "preferred", reason: "pressure_reached", modelKeys: ["q/y", "q/x"],
    });
    assert.deepEqual(evaluate({ reverse, maxAgeMs: 20, now: 121 }), { status: "neutral", reason: "stale_fact" });
  }
  assert.deepEqual(evaluate({ now: 120, remaining: 0.251 }), { status: "neutral", reason: "above_threshold" });
  assert.deepEqual(evaluate({ now: 180 }), { status: "neutral", reason: "stale_fact" });
});
