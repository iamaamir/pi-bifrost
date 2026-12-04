import { runtimeEconomicSource } from "../../economics/immutability.ts";
import { publishSparseEconomicEvidence } from "../../economics/publication.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import type { EconomicSignal, ReservePolicy } from "../../economics/contracts.ts";
import { emptyEconomicSnapshot, publishEconomicEvidence } from "../../economics/publication.ts";
import { inspectDimoutConfig } from "../configuration.ts";
import { assessDimoutRule, projectDimout } from "../projection.ts";

const policy: ReservePolicy = {
  mode: "policy", admission: [], scopes: { premium: { kind: "provider", provider: "p" } },
  sources: ["older", "newer"].map((id) => ({ id, scopeRef: "premium", authority: "declared" })),
};
const candidates = [
  { model: "p/a", provider: "p" }, { model: "p/b", provider: "p" },
  { model: "q/y", provider: "q" }, { model: "q/x", provider: "q" },
];

function evaluate({ reverse, maxAgeMs, now, remaining = 0.25, mode = "policy", allowSameScope }: { reverse?: boolean; maxAgeMs?: number; now: number; remaining?: number; mode?: ReservePolicy["mode"]; allowSameScope?: boolean }) {
  const effectivePolicy = { ...policy, mode };
  const rule = { scopeRef: "premium", windowId: "weekly", alternatives: ["q/x", "p/b", "q/y"], maxAgeMs, allowSameScope };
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

it("permits explicitly listed same-scope alternatives only with opt-in", () => {
  assert.deepEqual(evaluate({ now: 120, allowSameScope: true }), {
    status: "preferred", reason: "pressure_reached", modelKeys: ["p/b", "q/y", "q/x"],
  });
  assert.deepEqual(evaluate({ now: 120, allowSameScope: false }), {
    status: "preferred", reason: "pressure_reached", modelKeys: ["q/y", "q/x"],
  });
  const observed = evaluate({ now: 120, mode: "observe", allowSameScope: true });
  assert.ok(observed.status === "would_prefer");
  assert.deepEqual(observed.modelKeys, ["p/b", "q/y", "q/x"]);
  assert.deepEqual(evaluate({ now: 120, remaining: 0.26, allowSameScope: true }), { status: "neutral", reason: "above_threshold" });
  assert.deepEqual(evaluate({ now: 180, allowSameScope: true }), { status: "neutral", reason: "stale_fact" });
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


function withRuntimeSource(base: ReservePolicy): ReservePolicy {
  const source = runtimeEconomicSource({ id: "runtime", scopeRef: "premium", authority: "declared" }, { provider: "openai-codex", expectedWindowIds: ["5h", "weekly"] });
  return { ...base, sources: [...base.sources, source] };
}

function automaticRuleFixture() {
  const base = { ...policy, mode: "observe" as const, scopes: { premium: { kind: "provider" as const, provider: "openai-codex" } }, sources: [] };
  const parsed = inspectDimoutConfig({ tiers: { routine: { scopeRef: "premium", alternatives: ["q/y"] } } }, base);
  assert.ok(parsed.valid);
  const current = withRuntimeSource(base);
  const source = current.sources[0]!;
  const publish = (values: [string, number][], observedAt = 100, revision = 1, prior = emptyEconomicSnapshot()) => publishSparseEconomicEvidence(prior, current, {
    sourceId: source.id, scopeRef: "premium", billing: "unknown", observedAt, expiresAt: observedAt + 100, revision,
    windows: values.map(([id, remaining]) => ({ id, period: { id: "p1", sequence: 1 }, unit: "ratio", remaining })),
  }).snapshot;
  return { current, dimout: parsed.policy, publish };
}

for (const [five, week, state, status, triggers] of [
  [0.31, 0.18, "pressure", "would_prefer", ["weekly"]],
  [0.20, 0.8, "pressure", "would_prefer", ["5h"]],
  [0.25, 0.25, "pressure", "would_prefer", ["5h", "weekly"]],
  [0.31, 0.8, "healthy", "neutral", []],
] as const) {
  it(`D451 any-window rule: 5h=${five}, weekly=${week}`, () => {
    const { current, dimout, publish } = automaticRuleFixture();
    const snapshot = publish([["5h", five], ["weekly", week]]);
    assert.equal(assessDimoutRule({ policy: current, snapshot, now: 150 }, dimout.tiers.routine!).state, state);
    const projection = projectDimout({ policy: current, snapshot, dimout, intent: "automatic_classified_tier",
      requestedTier: "routine", evaluatedTier: "routine", now: 150,
      candidates: [{ model: "openai-codex/m", provider: "openai-codex" }, candidates[2]!] });
    assert.equal(projection.status, status);
    assert.deepEqual(triggeringWindows(projection), triggers);
  });
}

it("D451 any-window freshness stays independent across sparse samples", () => {
  const { current, dimout, publish } = automaticRuleFixture();
  const pressured = publish([["weekly", 0.18]]);
  assert.equal(assessDimoutRule({ policy: current, snapshot: pressured, now: 150 }, dimout.tiers.routine!).state, "pressure");
  const partial = publish([["weekly", 0.8]]);
  assert.equal(assessDimoutRule({ policy: current, snapshot: partial, now: 150 }, dimout.tiers.routine!).state, "incomplete");
  assert.equal(assessDimoutRule({ policy: current, snapshot: partial, now: 200 }, dimout.tiers.routine!).state, "inactive");
  const initial = publish([["5h", 0.8], ["weekly", 0.18]]);
  const sparse = publish([["5h", 0.8]], 190, 2, initial);
  assert.equal(assessDimoutRule({ policy: current, snapshot: sparse, now: 200 }, dimout.tiers.routine!).state, "incomplete", "expired pressured peer cannot borrow fresh healthy peer stamp");
});

it("D451 exact legacy selector, authority, age and manual conflicts remain per-rule", () => {
  const base = { ...policy, scopes: { premium: { kind: "provider" as const, provider: "openai-codex" } } };
  const parsed = inspectDimoutConfig({ tiers: {
    exact: { scopeRef: "premium", windowId: "weekly", alternatives: ["q/y"] },
    any: { scopeRef: "premium", alternatives: ["q/y"] },
    high: { scopeRef: "premium", alternatives: ["q/y"], minimumAuthority: "authoritative" },
    tight: { scopeRef: "premium", alternatives: ["q/y"], maxAgeMs: 1 },
  } }, base);
  assert.ok(parsed.valid);
  const current = withRuntimeSource(base);
  const source = current.sources.at(-1)!;
  let snapshot = publishSparseEconomicEvidence(emptyEconomicSnapshot(), current, {
    sourceId: source.id, scopeRef: "premium", billing: "unknown", observedAt: 100, expiresAt: 200, revision: 1,
    windows: [{ id: "5h", period: { id: "auto", sequence: 1 }, unit: "ratio", remaining: 0.2 }],
  }).snapshot;
  const assess = (tier: string, now = 102) => assessDimoutRule({ policy: current, snapshot, now }, parsed.policy.tiers[tier]!);
  assert.equal(assess("exact").state, "inactive");
  assert.equal(assess("any").state, "pressure");
  assert.equal(assess("high").reason, "insufficient_authority");
  assert.equal(assess("tight").state, "inactive");
  snapshot = publishEconomicEvidence(snapshot, current, { sourceId: "older", scopeRef: "premium", billing: "subscription",
    observedAt: 100, expiresAt: 300, revision: 1, windows: [{ id: "5h", period: { id: "manual", sequence: 1 }, unit: "ratio", remaining: 0.2 }] }).snapshot;
  assert.equal(assess("any").reason, "conflicting_fact", "period conflict remains explicit");
  assert.equal(assess("any").state, "inactive", "equal ratio does not erase a period conflict");
  assert.equal(assess("any", 200).state, "pressure", "valid manual fallback survives automatic expiry");
});

it("D451 omitted selector admits no wildcard, list, alias or changed exact spelling", () => {
  const rule = { scopeRef: "premium", alternatives: ["q/y"] };
  assert.equal(inspectDimoutConfig({ tiers: { routine: rule } }, policy).valid, true);
  for (const extra of [{ windowIds: ["day"] }, { windowId: ["day"] }, { windowId: "" }, { windowId: null }]) {
    assert.equal(inspectDimoutConfig({ tiers: { routine: { ...rule, ...extra } } }, policy).valid, false);
  }
  const literal = inspectDimoutConfig({ tiers: { routine: { ...rule, windowId: "*" } } }, policy);
  assert.ok(literal.valid);
  assert.equal(literal.policy.tiers.routine!.windowId, "*", "asterisk remains an exact legacy string, not an alias");
});

it("D451 registered-but-unqualified source cannot establish complete manual window inventory", () => {
  const base = { ...policy, scopes: { premium: { kind: "provider" as const, provider: "openai-codex" } } };
  const parsed = inspectDimoutConfig({ tiers: { routine: { scopeRef: "premium", alternatives: ["q/y"] } } }, base);
  assert.ok(parsed.valid);
  const current = withRuntimeSource(base);
  const snapshot = publishEconomicEvidence(emptyEconomicSnapshot(), current, { sourceId: "older", scopeRef: "premium", billing: "subscription",
    observedAt: 100, expiresAt: 300, revision: 1, windows: ["5h", "weekly"].map(id => ({ id, period: { id: "manual", sequence: 1 }, unit: "ratio", remaining: 0.8 })) }).snapshot;
  assert.equal(assessDimoutRule({ policy: current, snapshot, now: 150 }, parsed.policy.tiers.routine!).state, "incomplete");
});

function triggeringWindows(projection: ReturnType<typeof projectDimout>): readonly string[] {
  return projection.status === "would_prefer" ? projection.evidence?.triggeringWindowIds ?? [] : [];
}
