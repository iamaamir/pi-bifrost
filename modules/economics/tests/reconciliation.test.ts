import assert from "node:assert/strict";
import { it } from "node:test";
import type { EconomicConfig, EconomicSignal, EconomicSnapshot, EconomicWindowWatermark, ReservePolicy } from "../contracts.ts";
import { reconcileEconomicEvidence, reconcileEconomicSnapshot } from "../reconciliation.ts";
import { publishEconomicEvidence } from "../publication.ts";

const modelA = { kind: "model", model: "fixture/a" } as const;
const modelB = { kind: "model", model: "fixture/b" } as const;

function signal(sourceId = "manual", scopeRef = "selected", revision = 1, windows = [window()]) : EconomicSignal {
  return {
    sourceId, scopeRef, billing: "metered", observedAt: 100 + revision, expiresAt: 2_000 + revision,
    revision, windows,
  };
}

function window(id = "day", sequence = 1, periodId = `p${sequence}`) {
  return { id, period: { id: periodId, sequence }, unit: "ratio" as const, remaining: 0.4 };
}

function policy(options: {
  id?: string;
  scopeRef?: string;
  authority?: "declared" | "estimated";
  scope?: EconomicConfig["scopes"][string];
  observations?: readonly EconomicSignal[];
} = {}): EconomicConfig {
  const scopeRef = options.scopeRef ?? "selected";
  return {
    mode: "observe",
    scopes: { [scopeRef]: options.scope ?? modelA },
    sources: [{ id: options.id ?? "manual", scopeRef, authority: options.authority ?? "declared" }],
    admission: [],
    observations: options.observations ?? [],
  };
}

function snapshot(
  signals: readonly EconomicSignal[] = [],
  watermarks: readonly EconomicWindowWatermark[] = [],
  revision = 8,
): EconomicSnapshot {
  return { revision, signals, watermarks };
}

function watermark(sourceId = "manual", scopeRef = "selected", windowId = "day", revision = 1): EconomicWindowWatermark {
  return { sourceId, scopeRef, windowId, periodId: `p${revision}`, periodSequence: revision, revision };
}

it("keeps absent/disabled policy identity and carries prior policy history", () => {
  const priorPolicy = policy();
  const prior = snapshot([signal()], [watermark()]);
  const quarantine = new Map([["z", 9], ["a", 4]]);
  const disabled = reconcileEconomicSnapshot(prior, priorPolicy, undefined, quarantine);
  assert.equal(disabled.snapshot, prior);
  assert.equal(disabled.quarantinedSourceRevisions, quarantine);
  assert.equal(disabled.historyPolicy, priorPolicy);
  assert.equal(disabled.policy, undefined);
  assert.deepEqual(disabled.diagnostics, []);

  const absent = reconcileEconomicSnapshot(undefined, undefined, undefined, quarantine);
  assert.deepEqual(absent.snapshot, { revision: 0, signals: [], watermarks: [] });
  assert.equal(absent.quarantinedSourceRevisions, quarantine);
  assert.equal("historyPolicy" in absent, false);
});

it("retains only compatible facts and watermarks in order as frozen copies", () => {
  const priorPolicy: ReservePolicy = {
    mode: "observe", scopes: { selected: modelA, alternate: { kind: "provider", provider: "fixture" } },
    sources: [
      { id: "manual", scopeRef: "selected", authority: "declared" },
      { id: "other", scopeRef: "alternate", authority: "estimated" },
    ], admission: [],
  };
  const first = signal();
  const second = signal("other", "alternate", 2);
  const firstMark = watermark();
  const secondMark = watermark("other", "alternate", "hour", 2);
  const lastMark = watermark("manual", "selected", "week", 3);
  const prior = snapshot([first, second], [firstMark, secondMark, lastMark]);
  const next: EconomicConfig = {
    mode: "observe",
    scopes: { selected: modelA, alternate: { kind: "provider", provider: "fixture" } },
    sources: [
      { id: "manual", scopeRef: "selected", authority: "declared" },
      { id: "other", scopeRef: "alternate", authority: "estimated" },
    ],
    admission: [], observations: [],
  };
  const result = reconcileEconomicSnapshot(prior, priorPolicy, next);

  assert.deepEqual(result.snapshot.signals.map((item) => item.sourceId), ["manual", "other"]);
  assert.deepEqual(result.snapshot.watermarks, [firstMark, secondMark, lastMark]);
  assert.notEqual(result.snapshot.signals[0], first);
  assert.notEqual(result.snapshot.signals[0]?.windows[0], first.windows[0]);
  assert.notEqual(result.snapshot.watermarks[0], firstMark);
  assert.equal(Object.isFrozen(first), false);
  assert.equal(Object.isFrozen(firstMark), false);
  assert.equal(Object.isFrozen(result.snapshot), true);
  assert.equal(Object.isFrozen(result.snapshot.signals[0]?.windows[0]?.period), true);
  assert.equal(Object.isFrozen(result.snapshot.watermarks[0]), true);
});

it("quarantines scope changes at equality, retains same-alias watermarks, and reports diagnostics in order", () => {
  const prior = snapshot([signal()], [watermark(), watermark("manual", "selected", "week", 2)]);
  const priorPolicy = policy();
  const quarantine = new Map([["z", 9], ["a", 4]]);
  const result = reconcileEconomicSnapshot(prior, priorPolicy, policy({ scope: modelB, observations: [signal()] }), quarantine);

  assert.deepEqual(result.snapshot.signals, []);
  assert.deepEqual(result.snapshot.watermarks, prior.watermarks);
  assert.deepEqual([...result.quarantinedSourceRevisions], [["z", 9], ["a", 4], ["manual", 1]]);
  assert.deepEqual(result.diagnostics.map(({ code, sourceId, scopeRef }) => [code, sourceId, scopeRef]), [
    ["observation.binding_invalidated", "manual", "selected"],
    ["observation.binding_invalidated", "manual", "selected"],
  ]);
  assert.equal(result.snapshot.revision, prior.revision);
  assert.notEqual(result.quarantinedSourceRevisions, quarantine);
});

it("rejects invalid evidence without replacing state and preserves rebind history", () => {
  const previous = snapshot([signal()], [watermark()]);
  const binding = policy();
  const quarantine = new Map([["other", 9]]);
  const invalid = { ...binding, sourceOrder: { selected: ["unregistered"] } };
  assert.equal(publishEconomicEvidence(previous, invalid, signal()).snapshot, previous);
  const rejected = reconcileEconomicEvidence(previous, binding, invalid, quarantine);
  assert.equal(rejected.snapshot, previous);
  assert.equal(rejected.quarantinedSourceRevisions, quarantine);
  assert.deepEqual(rejected.diagnostics.map(({ code }) => code), ["policy.invalid_source_order"]);
  const rebound = policy({ scope: modelB, observations: [signal()] });
  const stale = reconcileEconomicEvidence(previous, binding, rebound, quarantine);
  assert.deepEqual(stale.snapshot.signals, []);
  assert.deepEqual(stale.snapshot.watermarks, previous.watermarks);
  assert.equal(stale.quarantinedSourceRevisions.get("manual"), 1);
  const fresh = reconcileEconomicEvidence(stale.snapshot, rebound, {
    ...rebound, observations: [signal("manual", "selected", 2, [window("day", 2)])],
  }, stale.quarantinedSourceRevisions);
  assert.equal(fresh.snapshot.signals[0]?.revision, 2);
  assert.equal(fresh.snapshot.watermarks[0]?.periodSequence, 2);
  assert.deepEqual([...fresh.quarantinedSourceRevisions], [["other", 9]]);
});

it("quarantines authority changes and drops watermarks when source alias changes", () => {
  const priorPolicy = policy();
  const prior = snapshot([signal()], [watermark()]);
  const changedAuthority = reconcileEconomicSnapshot(
    prior, priorPolicy, policy({ authority: "estimated", observations: [signal("manual", "selected", 2, [window("day", 2)])] }),
  );
  assert.equal(changedAuthority.snapshot.signals[0]?.revision, 2);
  assert.deepEqual(changedAuthority.diagnostics.map(({ code }) => code), ["observation.binding_invalidated"]);
  assert.equal(changedAuthority.quarantinedSourceRevisions.has("manual"), false);

  const renamed = reconcileEconomicSnapshot(
    prior, priorPolicy,
    policy({ scopeRef: "renamed", observations: [signal("manual", "renamed", 2, [window("day", 2)])] }),
  );
  assert.equal(renamed.snapshot.signals[0]?.scopeRef, "renamed");
  assert.deepEqual(renamed.snapshot.watermarks.map(({ sourceId, scopeRef }) => [sourceId, scopeRef]), [["manual", "renamed"]]);
  assert.deepEqual(renamed.diagnostics.map(({ code }) => code), ["observation.binding_invalidated"]);
  assert.equal(renamed.quarantinedSourceRevisions.has("manual"), false);
});

it("drops removed-source facts and watermarks without changing unrelated quarantine", () => {
  const priorPolicy = policy();
  const prior = snapshot([signal()], [watermark()]);
  const quarantine = new Map([["unrelated", 5]]);
  const next = { ...policy(), sources: [], observations: [] };
  const result = reconcileEconomicSnapshot(prior, priorPolicy, next, quarantine);

  assert.deepEqual(result.snapshot.signals, []);
  assert.deepEqual(result.snapshot.watermarks, []);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual([...result.quarantinedSourceRevisions], [["unrelated", 5]]);
  assert.notEqual(result.quarantinedSourceRevisions, quarantine);
});

it("re-enables from saved policy history and clears quarantine only after accepted replay", () => {
  const priorPolicy = policy();
  const prior = snapshot([signal()], [watermark()]);
  const quarantine = new Map([["manual", 1], ["tail", 7]]);
  const disabled = reconcileEconomicSnapshot(prior, priorPolicy, undefined, quarantine);
  const reenabled = reconcileEconomicSnapshot(
    disabled.snapshot, disabled.historyPolicy,
    policy({ observations: [signal("manual", "selected", 2, [window("day", 2)])] }),
    disabled.quarantinedSourceRevisions,
  );

  assert.equal(disabled.historyPolicy, priorPolicy);
  assert.equal(disabled.quarantinedSourceRevisions, quarantine);
  assert.equal(reenabled.snapshot.revision, prior.revision + 1);
  assert.equal(reenabled.snapshot.signals[0]?.revision, 2);
  assert.deepEqual([...reenabled.quarantinedSourceRevisions], [["tail", 7]]);
  assert.equal(reenabled.quarantinedSourceRevisions.has("manual"), false);
});

it("uses the highest prior revision, preserves higher quarantine, and blocks lower or equal replay", () => {
  const priorPolicy = policy();
  const prior = snapshot([signal("manual", "selected", 2), signal("manual", "selected", 7)], [watermark()]);
  const changed = policy({ scope: modelB, observations: [signal("manual", "selected", 7)] });
  const higher = reconcileEconomicSnapshot(prior, priorPolicy, changed, new Map([["before", 1], ["manual", 10], ["after", 2]]));
  assert.deepEqual([...higher.quarantinedSourceRevisions], [["before", 1], ["manual", 10], ["after", 2]]);
  assert.equal(higher.snapshot.signals.length, 0);
  assert.equal(higher.diagnostics.length, 2);

  const lower = reconcileEconomicSnapshot(prior, priorPolicy,
    policy({ scope: modelB, observations: [signal("manual", "selected", 8)] }), new Map([["manual", 4]]));
  assert.equal(lower.snapshot.signals[0]?.revision, 8);
  assert.equal(lower.quarantinedSourceRevisions.has("manual"), false);
  assert.equal(lower.diagnostics.length, 1);

  const progression = reconcileEconomicSnapshot(prior, priorPolicy, policy({
    scope: modelB,
    observations: [signal("manual", "selected", 6), signal("manual", "selected", 7), signal("manual", "selected", 8)],
  }));
  assert.deepEqual(progression.diagnostics.map(({ code }) => code), [
    "observation.binding_invalidated", "observation.binding_invalidated", "observation.binding_invalidated",
  ]);
  assert.equal(progression.snapshot.signals[0]?.revision, 8);
  assert.equal(progression.quarantinedSourceRevisions.has("manual"), false);
});

it("accepts revision zero when changed binding has no prior fact and handles prototype IDs in Maps", () => {
  const priorPolicy = policy();
  const empty = snapshot([], [], 0);
  const zero = reconcileEconomicSnapshot(empty, priorPolicy,
    policy({ scope: modelB, observations: [signal("manual", "selected", 0, [])] }));
  assert.equal(zero.snapshot.signals[0]?.revision, 0);
  assert.deepEqual(zero.diagnostics, []);

  for (const sourceId of ["__proto__", "constructor"]) {
    const before = policy({ id: sourceId });
    const previous = snapshot([signal(sourceId)], [watermark(sourceId)]);
    const result = reconcileEconomicSnapshot(previous, before,
      policy({ id: sourceId, scope: modelB, observations: [signal(sourceId)] }));
    assert.equal(result.quarantinedSourceRevisions.get(sourceId), 1);
    assert.deepEqual(result.diagnostics.map(({ code }) => code), [
      "observation.binding_invalidated", "observation.binding_invalidated",
    ]);
  }
});

it("replays observations in order, suppresses duplicates, and preserves publisher diagnostics", () => {
  const config = policy({ observations: [
    signal(),
    signal(),
    signal("manual", "selected", 0),
    signal("manual", "selected", 2, [window("day", 1, "other")]),
    signal("manual", "selected", 3, [window("day", 3)]),
  ] });
  const result = reconcileEconomicSnapshot(undefined, undefined, config);

  assert.deepEqual(result.diagnostics.map(({ code }) => code), ["observation.stale_signal", "observation.period_conflict"]);
  assert.equal(result.snapshot.revision, 2);
  assert.equal(result.snapshot.signals[0]?.revision, 3);
  assert.deepEqual(result.snapshot.watermarks.map(({ periodSequence }) => periodSequence), [3]);
  assert.equal(result.policy, result.historyPolicy);
});

it("compares declared scopes including undefined and retains the legacy NUL-delimited watermark key", () => {
  for (const declared of [
    modelA,
    { kind: "provider", provider: "fixture" } as const,
    { kind: "account", provider: "fixture", accountRef: "team", epoch: "one" } as const,
  ]) {
    const before = policy({ scope: declared, observations: [] });
    const after = policy({ scope: { ...declared }, observations: [] });
    const prior = snapshot([signal()], []);
    const result = reconcileEconomicSnapshot(prior, before, after);
    assert.equal(result.snapshot.signals.length, 1);
  }

  const absentScopePolicy = { mode: "observe", scopes: {}, sources: [{ id: "manual", scopeRef: "missing", authority: "declared" }], admission: [] } as const;
  const absentScope = reconcileEconomicSnapshot(snapshot([signal("manual", "missing")]), absentScopePolicy, absentScopePolicy);
  assert.equal(absentScope.snapshot.signals.length, 1);

  const oldPolicy: ReservePolicy = {
    mode: "observe", scopes: { ["b\u0000c"]: { kind: "provider", provider: "fixture" } },
    sources: [{ id: "a", scopeRef: "b\u0000c", authority: "declared" }], admission: [],
  };
  const nextPolicy: EconomicConfig = {
    mode: "observe", scopes: { c: { kind: "provider", provider: "fixture" } },
    sources: [{ id: "a\u0000b", scopeRef: "c", authority: "declared" }], admission: [], observations: [],
  };
  const oldWatermark = watermark("a", "b\u0000c");
  const retained = reconcileEconomicSnapshot(snapshot([], [oldWatermark]), oldPolicy, nextPolicy);
  assert.deepEqual(retained.snapshot.watermarks, [oldWatermark]);
});

it("copies caller inputs before freezing the reconciled result", () => {
  const sourceSignal = signal();
  const sourceWatermark = watermark();
  const prior = snapshot([sourceSignal], [sourceWatermark]);
  const observation = signal("manual", "selected", 2, [window("day", 2)]);
  const config = policy({ observations: [observation] });
  const originalPrior = structuredClone(prior);
  const result = reconcileEconomicSnapshot(prior, policy(), config);

  assert.deepEqual(prior, originalPrior);
  assert.equal(Object.isFrozen(prior), false);
  assert.equal(Object.isFrozen(sourceSignal), false);
  assert.equal(Object.isFrozen(sourceWatermark), false);
  assert.equal(Object.isFrozen(observation), false);
  assert.equal(result.snapshot.signals[0] === observation, false);
  assert.equal(Object.isFrozen(result.snapshot), true);
  assert.equal(Object.isFrozen(result.snapshot.signals[0]?.windows[0]?.period), true);
  assert.equal(Object.isFrozen(result.snapshot.watermarks[0]), true);
});
