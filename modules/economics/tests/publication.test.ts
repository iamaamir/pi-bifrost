import assert from "node:assert/strict";
import { it } from "node:test";
import type { AllowanceWindow, EconomicSignal, EconomicSnapshot, ReservePolicy } from "../contracts.ts";
import { emptyEconomicSnapshot, publishEconomicObservation } from "../publication.ts";
import { MAX_WINDOWS_PER_ECONOMIC_SIGNAL } from "../observation-validation.ts";
import { MAX_ECONOMIC_SIGNALS, MAX_ECONOMIC_WATERMARKS } from "../snapshot-validation.ts";
import { validateEconomicPolicy } from "../policy-validation.ts";

const policy: ReservePolicy = {
  mode: "observe",
  scopes: { selected: { kind: "provider", provider: "fixture" } },
  sources: [{ id: "api", scopeRef: "selected", authority: "declared" }],
  admission: [],
};
const window = (id = "day", sequence = 1, periodId = `p${sequence}`, remaining = 5): AllowanceWindow => ({
  id, period: { id: periodId, sequence }, unit: "requests", remaining, limit: 10,
});
const signal = (overrides: Partial<EconomicSignal> = {}): EconomicSignal => ({
  sourceId: "api", scopeRef: "selected", billing: "subscription", observedAt: 10, expiresAt: 100,
  revision: 1, windows: [window()], ...overrides,
});
const watermark = (fact: ReturnType<typeof window>, revision = 1) => ({
  sourceId: "api", scopeRef: "selected", windowId: fact.id, periodId: fact.period.id,
  periodSequence: fact.period.sequence, revision,
});
const snapshot = (signals: readonly EconomicSignal[] = [], watermarks = signals.flatMap((item) => item.windows.map((fact) => watermark(fact, item.revision)))): EconomicSnapshot => ({
  revision: signals.length, signals, watermarks,
});
const publish = (prior: EconomicSnapshot, observation: EconomicSignal, currentPolicy = policy) => publishEconomicObservation(prior, currentPolicy, observation);

it("publishes new and replacement signals as frozen copies with monotonic snapshot revisions", () => {
  const prior = emptyEconomicSnapshot();
  const input = signal();
  const initial = publish(prior, input);
  assert.equal(initial.accepted, true);
  assert.equal(initial.snapshot.revision, 1);
  assert.deepEqual(initial.snapshot.signals, [input]);
  assert.deepEqual(initial.snapshot.watermarks, [watermark(window())]);
  assert.equal(initial.snapshot === prior, false);
  assert.equal(Object.isFrozen(initial.snapshot.signals[0]?.windows[0]?.period), true);
  assert.equal(Object.isFrozen(input), false);

  const nextInput = signal({ revision: 2, observedAt: 11, windows: [window("day", 2)] });
  const replacement = publish(initial.snapshot, nextInput);
  assert.equal(replacement.accepted, true);
  assert.equal(replacement.snapshot.revision, 2);
  assert.deepEqual(replacement.snapshot.signals, [nextInput]);
  assert.deepEqual(replacement.snapshot.watermarks, [watermark(window("day", 2), 2)]);
  assert.notEqual(replacement.snapshot.signals[0], nextInput);
  assert.equal(Object.isFrozen(replacement.snapshot.signals[0]), true);
  assert.equal(Object.isFrozen(nextInput), false);
});

it("clones retained signals and preserves retained-before-new signal and watermark order", () => {
  const twoSources: ReservePolicy = {
    ...policy,
    sources: [policy.sources[0]!, { id: "local", scopeRef: "selected", authority: "declared" }],
  };
  const first = publishEconomicObservation(emptyEconomicSnapshot(), twoSources, signal());
  const mutablePrior = structuredClone(first.snapshot);
  const originalSignal = mutablePrior.signals[0]!;
  const originalWindow = originalSignal.windows[0]!;
  const added = publishEconomicObservation(mutablePrior, twoSources, signal({ sourceId: "local" }));
  assert.equal(added.accepted, true);
  assert.deepEqual(added.snapshot.signals.map((item) => item.sourceId), ["api", "local"]);
  assert.deepEqual(added.snapshot.watermarks.map((item) => item.sourceId), ["api", "local"]);
  assert.notEqual(added.snapshot.signals[0], originalSignal);
  assert.notEqual(added.snapshot.signals[0]?.windows[0]?.period, originalWindow.period);
  assert.equal(Object.isFrozen(added.snapshot.signals[0]?.windows[0]?.period), true);
  assert.equal(Object.isFrozen(mutablePrior), false);
  assert.equal(Object.isFrozen(originalSignal), false);
});

it("preserves the legacy max-safe snapshot revision overflow behavior", () => {
  const prior = { revision: Number.MAX_SAFE_INTEGER, signals: [], watermarks: [] } as const;
  const result = publishEconomicObservation(prior, policy, signal());
  assert.equal(result.accepted, true);
  assert.equal(result.snapshot.revision, Number.MAX_SAFE_INTEGER + 1);
});

it("uses sorted object keys but preserves array order in equal-revision duplicate comparison", () => {
  const first = publish(emptyEconomicSnapshot(), signal({ windows: [window("a"), window("b")] })).snapshot;
  const reorderedKeys = {
    billing: "subscription", scopeRef: "selected", sourceId: "api", expiresAt: 100, observedAt: 10,
    revision: 1, windows: [
      { unit: "requests", remaining: 5, limit: 10, period: { sequence: 1, id: "p1" }, id: "a" },
      { unit: "requests", remaining: 5, limit: 10, period: { sequence: 1, id: "p1" }, id: "b" },
    ],
  } as EconomicSignal;
  assert.equal(publish(first, reorderedKeys).code, "observation_duplicate");
  assert.equal(publish(first, signal({ windows: [window("b"), window("a")] })).code, "observation_revision_conflict");
  for (const changed of [
    signal({ billing: "free" }), signal({ observedAt: 11 }), signal({ expiresAt: 101 }),
  ]) assert.equal(publish(publish(emptyEconomicSnapshot(), signal()).snapshot, changed).code, "observation_revision_conflict");
});

it("rejects stale signal revision or time before equal-revision comparison", () => {
  const first = publish(emptyEconomicSnapshot(), signal()).snapshot;
  const lowerRevision = publish(first, signal({ revision: 0, observedAt: 9 }));
  const olderTime = publish(first, signal({ revision: 2, observedAt: 9 }));
  for (const result of [lowerRevision, olderTime]) {
    assert.equal(result.code, "observation_stale");
    assert.equal(result.snapshot, first);
    assert.deepEqual(result.diagnostics.map((item) => item.code), ["observation.stale_signal"]);
  }
});

it("retains omitted-window watermarks and rejects their later regression", () => {
  const initial = publish(emptyEconomicSnapshot(), signal({ windows: [window("day"), window("week", 4)] })).snapshot;
  const omitted = publish(initial, signal({ revision: 2, observedAt: 11, windows: [window("day", 2)] }));
  assert.equal(omitted.accepted, true);
  assert.deepEqual(omitted.snapshot.watermarks.map((item) => item.windowId), ["week", "day"]);
  const regression = publish(omitted.snapshot, signal({ revision: 3, observedAt: 12, windows: [window("week", 3)] }));
  assert.equal(regression.code, "observation_stale");
  assert.equal(regression.snapshot, omitted.snapshot);
  assert.deepEqual(regression.diagnostics.map((item) => item.code), ["observation.stale_period"]);
});

it("checks period identity before revision and accepts a newer period", () => {
  const first = publish(emptyEconomicSnapshot(), signal()).snapshot;
  const conflict = publish(first, signal({ revision: 2, observedAt: 11, windows: [window("day", 1, "other")] }));
  assert.equal(conflict.code, "observation_period_conflict");
  assert.deepEqual(conflict.diagnostics.map((item) => item.code), ["observation.period_conflict"]);
  const stale = publish(snapshot([signal()], [watermark(window(), 3)]), signal({ revision: 2, observedAt: 11 }));
  assert.equal(stale.code, "observation_stale");
  assert.deepEqual(stale.diagnostics.map((item) => item.code), ["observation.stale_revision"]);
  const next = publish(first, signal({ revision: 2, observedAt: 11, windows: [window("day", 2)] }));
  assert.equal(next.accepted, true);
  assert.deepEqual(next.snapshot.watermarks, [watermark(window("day", 2), 2)]);
});

it("rejects multi-window updates atomically at first regressing input window", () => {
  const original = publish(emptyEconomicSnapshot(), signal({ windows: [window("a"), window("b")] })).snapshot;
  const candidate = signal({ revision: 2, observedAt: 11, windows: [window("b", 0), window("a", 0)] });
  const rejected = publish(original, candidate);
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.snapshot, original);
  assert.deepEqual(rejected.diagnostics.map(({ code, windowId }) => [code, windowId]), [["observation.stale_period", "b"]]);
  assert.deepEqual(original.signals[0]?.windows.map((fact) => fact.id), ["a", "b"]);
});

it("short-circuits policy, then reports snapshot shape before observation diagnostics", () => {
  const badPolicy = { ...policy, mode: "invalid" } as unknown as ReservePolicy;
  const badSnapshot = { revision: -1, signals: [null], watermarks: [null] } as unknown as EconomicSnapshot;
  const badObservation = signal({ windows: [{ ...window(), remaining: -1 }] });
  const policyFailure = publish(badSnapshot, badObservation, badPolicy);
  assert.equal(policyFailure.snapshot, badSnapshot);
  assert.deepEqual(policyFailure.diagnostics.map((item) => item.code), ["policy.invalid_mode"]);

  const shapeFailure = publish(badSnapshot, badObservation);
  assert.equal(shapeFailure.snapshot, badSnapshot);
  assert.deepEqual(shapeFailure.diagnostics.map((item) => item.code), [
    "snapshot.invalid_revision", "snapshot.invalid_signal", "snapshot.invalid_watermark", "observation.invalid_remaining",
  ]);
});

it("preserves caller-owned data and prior-snapshot identity on rejection", () => {
  const input = signal();
  const originalInput = structuredClone(input);
  const prior = emptyEconomicSnapshot();
  const rejected = publish(prior, signal({ windows: [{ ...window(), remaining: -1 }] }));
  assert.equal(rejected.snapshot, prior);
  assert.equal(publish(prior, input).accepted, true);
  assert.deepEqual(input, originalInput);
  assert.equal(Object.isFrozen(input), false);
  assert.equal(Object.isFrozen(prior), false);
});

it("accepts the watermark limit and rejects only a valid insertion beyond it", () => {
  const sources = Array.from({ length: 16 }, (_, index) => ({ id: `src${index}`, scopeRef: `scope${index}`, authority: "declared" as const }));
  const limitPolicy: ReservePolicy = {
    mode: "observe",
    scopes: Object.fromEntries(sources.map((source, index) => [source.scopeRef, { kind: "provider" as const, provider: `provider${index}` }])),
    sources,
    admission: [],
  };
  const watermarks = sources.flatMap((source) => Array.from({ length: 256 }, (_, index) => ({
    sourceId: source.id, scopeRef: source.scopeRef, windowId: `w${index}`, periodId: "period", periodSequence: 1, revision: 1,
  })));
  const full = { revision: 0, signals: [], watermarks } as const;
  const atCapacity = publishEconomicObservation(full, limitPolicy, {
    sourceId: "src0", scopeRef: "scope0", billing: "subscription", observedAt: 1, expiresAt: 10, revision: 1,
    windows: [window("w255", 1, "period")],
  });
  assert.equal(atCapacity.accepted, true);
  assert.equal(atCapacity.snapshot.watermarks.length, MAX_ECONOMIC_WATERMARKS);
  assert.equal(atCapacity.snapshot.watermarks.at(-1)?.windowId, "w255");
  const overflow = publishEconomicObservation(full, limitPolicy, {
    sourceId: "src0", scopeRef: "scope0", billing: "subscription", observedAt: 1, expiresAt: 10, revision: 1,
    windows: [window("new-window")],
  });
  assert.equal(overflow.code, "snapshot_full");
  assert.equal(overflow.snapshot, full);
  assert.deepEqual(overflow.diagnostics.map((item) => item.code), ["snapshot.watermark_limit"]);
  assert.equal(full.watermarks.length, MAX_ECONOMIC_WATERMARKS);
  assert.equal(MAX_ECONOMIC_SIGNALS, 256);
  assert.equal(MAX_ECONOMIC_WATERMARKS, MAX_ECONOMIC_SIGNALS * MAX_WINDOWS_PER_ECONOMIC_SIGNAL);
  const overSourceLimit: ReservePolicy = {
    mode: "observe",
    scopes: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`s${index}`, { kind: "provider" as const, provider: `p${index}` }])),
    sources: Array.from({ length: 17 }, (_, index) => ({ id: `source${index}`, scopeRef: `s${index}`, authority: "declared" as const })),
    admission: [],
  };
  assert.ok(validateEconomicPolicy(overSourceLimit).diagnostics.some((item) => item.code === "policy.source_limit"));
  // A valid policy has at most 16 registered source entries; duplicate signal keys are rejected, so 256 signals are unreachable.
});
