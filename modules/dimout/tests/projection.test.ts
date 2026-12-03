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

function evaluate({ reverse, maxAgeMs, now, remaining = 0.25, mode = "policy" }: { reverse?: boolean; maxAgeMs?: number; now: number; remaining?: number; mode?: ReservePolicy["mode"] }) {
  const effectivePolicy = { ...policy, mode };
  const rule = { scopeRef: "premium", windowId: "weekly", alternatives: ["q/x", "p/b", "q/y"], maxAgeMs };
  const parsed = inspectDimoutConfig({ tiers: { routine: rule } }, effectivePolicy);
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
  return projectDimout({ policy: effectivePolicy, snapshot, dimout: parsed.policy, intent: "automatic_classified_tier",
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

it("attaches exact observed pressure evidence with an exclusive age/reset deadline", () => {
  const result = evaluate({ mode: "observe", maxAgeMs: 20, now: 120 });
  assert.ok(result.status === "would_prefer");
  assert.deepEqual(result.evidence, {
    evaluatedAt: 120, scopeRef: "premium", windowId: "weekly", periodId: "p1", periodSequence: 1,
    sourceId: "older", revision: 1, authority: "declared", observedAt: 100, oldestObservedAt: 100, ratio: 0.25, threshold: 0.25, validUntil: 121,
  });
  const reset = evaluate({ mode: "observe", now: 179 });
  assert.ok(reset.status === "would_prefer");
  assert.equal(reset.evidence?.validUntil, 180);
  assert.deepEqual(evaluate({ mode: "observe", maxAgeMs: 20, now: 121 }), { status: "neutral", reason: "stale_fact" });
});

it("expires observation evidence at a future accepted source transition", () => {
  const before = evaluate({ mode: "observe", now: 109 });
  assert.ok(before.status === "would_prefer");
  assert.equal(before.evidence?.validUntil, 110);
  const at = evaluate({ mode: "observe", now: 110 });
  assert.ok(at.status === "would_prefer");
  assert.equal(at.evidence?.validUntil, 180);
});
