import { publishReportedAllowance, publishEconomicEvidence, publishSparseEconomicEvidence, retireRuntimeEconomicEvidence } from "../publication.ts";
import { runtimeEconomicSource, runtimeAllowanceBinding, retireRuntimeEconomicSource, effectiveWindowStamp, cloneEconomicSignal } from "../immutability.ts";
import { selectWindowFact, windowEvidenceDeadline } from "../allowance-window-selection.ts";
import { validateEconomicEvidenceSnapshot } from "../snapshot-validation.ts";
import { candidateFact } from "../billing-facts.ts";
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

// D451 tests use trusted synthetic facts, not claims about a live bucket/reset protocol.

function sparseFixture() {
  const source = runtimeEconomicSource({ id: "runtime", scopeRef: "selected", authority: "declared" }, { provider: "fixture" });
  const current = { ...policy, sources: [...policy.sources, source] };
  const sample = (revision: number, observedAt: number, windows: readonly AllowanceWindow[]): EconomicSignal => ({
    sourceId: "runtime", scopeRef: "selected", billing: "unknown", observedAt, expiresAt: observedAt + 120_000, revision, windows,
  });
  const fact = (id: string, reset = 200_000, remaining = 0.2): AllowanceWindow => ({
    id, period: { id: `synthetic-${reset}`, sequence: reset }, unit: "ratio", remaining, resetsAt: reset,
  });
  return { source, current, sample, fact, publish: (snapshot: EconomicSnapshot, observation: EconomicSignal) => publishSparseEconomicEvidence(snapshot, current, observation) };
}

it("reported allowance derives local ordering and revisions at the canonical owner", () => {
  const f = sparseFixture();
  const report = { id: "5h", remaining: 0.2, resetsAt: 200_000, period: { id: "caller-cannot-order", sequence: 999 } };
  const first = publishReportedAllowance(emptyEconomicSnapshot(), f.current, f.source, [report], 1000);
  assert.equal(first.accepted, true);
  assert.deepEqual(first.snapshot.signals[0]!.windows[0]!.period, { id: "200000", sequence: 1 });
  const second = publishReportedAllowance(first.snapshot, f.current, f.source, [report], 2000);
  assert.equal(second.accepted, true);
  assert.equal(second.snapshot.signals[0]!.revision, 2);
  assert.equal(second.snapshot.signals[0]!.windows[0]!.period.sequence, 1);
  const sparse = publishReportedAllowance(second.snapshot, f.current, f.source, [{ id: "weekly", remaining: 0.8, resetsAt: 600_000 }], 3000);
  assert.equal(effectiveWindowStamp(sparse.snapshot.signals[0]!, sparse.snapshot.signals[0]!.windows[0]!).observedAt, 2000);
  const next = publishReportedAllowance(sparse.snapshot, f.current, f.source, [{ ...report, resetsAt: 300_000 }], 200_000);
  assert.equal(next.accepted, true);
  assert.equal(next.snapshot.signals[0]!.revision, 4);
  assert.equal(next.snapshot.signals[0]!.windows.find((item) => item.id === "5h")!.period.sequence, 2);
});

it("D451 canonical sparse ingress preserves independent stamps, deadlines and watermarks without freezing inputs", () => {
  const f = sparseFixture();
  const input = f.sample(1, 1000, [f.fact("5h"), f.fact("weekly", 600_000)]);
  const first = f.publish(emptyEconomicSnapshot(), input);
  assert.equal(first.accepted, true);
  const firstStamp = effectiveWindowStamp(first.snapshot.signals[0]!, first.snapshot.signals[0]!.windows[1]!);
  const cloned = cloneEconomicSignal(first.snapshot.signals[0]!);
  const stamp = effectiveWindowStamp(cloned, cloned.windows[1]!);
  assert.notEqual(stamp, firstStamp, "clone must copy internal stamp");
  assert.equal(Object.isFrozen(stamp), false);
  const secondInput = f.sample(2, 100_000, [f.fact("5h")]);
  const second = f.publish(first.snapshot, secondInput);
  assert.equal(second.accepted, true);
  assert.equal(validateEconomicEvidenceSnapshot(second.snapshot, f.current, 121_000).valid, true);
  assert.equal(selectWindowFact(second.snapshot, f.current, "selected", "weekly", 121_000), "stale_fact", "peer must not re-age");
  assert.equal(typeof selectWindowFact(second.snapshot, f.current, "selected", "5h", 121_000), "object");
  assert.equal(windowEvidenceDeadline(second.snapshot, "selected", "weekly", 120_999), 121_000);
  assert.equal(second.snapshot.watermarks.find((mark) => mark.windowId === "weekly")?.revision, 1);
  assert.equal(Object.isFrozen(input.windows[0]?.period), false);
  assert.equal(Object.isFrozen(secondInput.windows[0]?.period), false);
  assert.equal(Object.isFrozen(firstStamp), true);
  assert.equal(first.snapshot.revision, 1);
  assert.equal(second.snapshot.revision, 2);
});

it("D451 rejects forged internal fields on every canonical ingress and untrusted snapshot copies", () => {
  const f = sparseFixture();
  const stamp = { observedAt: 1, expiresAt: 100, revision: 1 };
  for (const forged of [
    { ...signal(), runtime: true },
    { ...signal(), windows: [{ ...window(), stamp }] },
    { ...signal(), windows: [{ ...window(), stamp: { observedAt: 10, expiresAt: 9, revision: -1 } }] },
  ]) {
    assert.equal(publishEconomicObservation(emptyEconomicSnapshot(), policy, forged).code, "observation_invalid");
    assert.equal(publishEconomicEvidence(emptyEconomicSnapshot(), policy, forged).code, "observation_invalid");
    assert.equal(f.publish(emptyEconomicSnapshot(), { ...forged, sourceId: "runtime", billing: "unknown" }).code, "observation_invalid");
  }
  const first = f.publish(emptyEconomicSnapshot(), f.sample(1, 1000, [f.fact("5h")]));
  assert.equal(validateEconomicEvidenceSnapshot(structuredClone(first.snapshot), f.current, 1001).valid, false);
  const untrusted = { ...f.current, sources: f.current.sources.map((source) => ({ ...source })) };
  assert.equal(publishSparseEconomicEvidence(emptyEconomicSnapshot(), untrusted, f.sample(1, 1000, [f.fact("5h")])).accepted, false);
  assert.equal(publishEconomicObservation(emptyEconomicSnapshot(), f.current, f.sample(1, 1000, [f.fact("5h")])).accepted, false);
  assert.equal(Object.isFrozen(stamp), false);
  const malformed = { revision: 1, signals: null, watermarks: [] } as unknown as EconomicSnapshot;
  assert.equal(f.publish(malformed, f.sample(1, 1000, [f.fact("5h")])).snapshot, malformed);
  assert.equal(publishSparseEconomicEvidence(emptyEconomicSnapshot(), { ...f.current, sources: null } as unknown as ReservePolicy,
    f.sample(1, 1000, [f.fact("5h")])).accepted, false);
});

it("D451 reset conflict withdraws only affected fact, latches original reset and requires a later qualified sample", () => {
  const f = sparseFixture();
  let snapshot = f.publish(emptyEconomicSnapshot(), f.sample(1, 1000, [f.fact("5h"), f.fact("weekly", 600_000)])).snapshot;
  snapshot = f.publish(snapshot, f.sample(2, 2000, [f.fact("5h", 201_000), f.fact("weekly", 600_000, 0.8)])).snapshot;
  assert.equal(selectWindowFact(snapshot, f.current, "selected", "5h", 2001), "missing_fact");
  assert.equal(typeof selectWindowFact(snapshot, f.current, "selected", "weekly", 2001), "object");
  const mark = snapshot.watermarks.find((item) => item.windowId === "5h");
  assert.equal((mark as typeof mark & { conflictedUntil: number }).conflictedUntil, 200_000);
  assert.equal(mark?.periodSequence, 200_000);
  for (const [revision, now, reset] of [[3, 3000, 200_000], [4, 4000, 300_000], [5, 200_000, 200_000]] as const) {
    snapshot = f.publish(snapshot, f.sample(revision, now, [f.fact("5h", reset)])).snapshot;
    assert.equal(selectWindowFact(snapshot, f.current, "selected", "5h", now), "missing_fact", "conflict cannot recover on same/early period");
  }
  assert.equal(selectWindowFact(snapshot, f.current, "selected", "5h", 250_000), "missing_fact", "clock alone cannot recover");
  snapshot = f.publish(snapshot, f.sample(6, 250_000, [f.fact("5h", 300_000)])).snapshot;
  assert.equal(typeof selectWindowFact(snapshot, f.current, "selected", "5h", 250_000), "object");
  assert.equal(Object.hasOwn(snapshot.watermarks.find((item) => item.windowId === "5h")!, "conflictedUntil"), false);
});

it("D451 runtime retirement preserves manual history and permits lower revision in a new epoch, not an old handle", () => {
  const f = sparseFixture();
  const manual = publishEconomicObservation(emptyEconomicSnapshot(), f.current, signal()).snapshot;
  const live = f.publish(manual, f.sample(99, 1000, [f.fact("5h")])).snapshot;
  const retired = retireRuntimeEconomicEvidence(live);
  retireRuntimeEconomicSource(f.source);
  assert.equal(retired.revision, live.revision + 1);
  assert.deepEqual(retired.signals, manual.signals);
  assert.deepEqual(retired.watermarks, manual.watermarks);
  assert.equal(f.publish(retired, f.sample(100, 1001, [f.fact("5h")])).accepted, false, "stale source handle cannot commit");
  const next = sparseFixture();
  const newEpoch = next.publish(retired, next.sample(1, 1001, [next.fact("5h")]));
  assert.equal(newEpoch.accepted, true);
  assert.equal(newEpoch.snapshot.revision, retired.revision + 1);
  assert.deepEqual(newEpoch.snapshot.signals.find((item) => item.sourceId === "api"), manual.signals[0]);
});

it("D451 runtime facts are not billing facts and do not suppress a valid manual billing declaration", () => {
  const f = sparseFixture();
  let snapshot = f.publish(emptyEconomicSnapshot(), f.sample(1, 1000, [f.fact("5h")])).snapshot;
  assert.equal(candidateFact({ model: "fixture/m", provider: "fixture" }, { policy: f.current, snapshot, now: 1001 }, { accountDispatch: false }).freshness, "missing");
  snapshot = publishEconomicEvidence(snapshot, f.current, signal({ observedAt: 1000, expiresAt: 10000 })).snapshot;
  const billing = candidateFact({ model: "fixture/m", provider: "fixture" }, { policy: f.current, snapshot, now: 1001 }, { accountDispatch: false });
  assert.equal(billing.billingClass, "subscription");
  assert.deepEqual(billing.sourceAliases, ["api"]);
});

it("D451 runtime allowance evidence has no hard-admission authority even if a caller supplies a mixed policy", async () => {
  const { evaluateReserves } = await import("../reserve-evaluation.ts");
  const f = sparseFixture();
  const snapshot = f.publish(emptyEconomicSnapshot(), f.sample(1, 1000, [f.fact("5h")])).snapshot;
  const mixed = { ...f.current, mode: "policy" as const, admission: [{ id: "hard", scopeRef: "selected", windowId: "5h", reserveRatio: 0.5, unknown: "ignore" as const }] };
  const result = evaluateReserves({ snapshot, policy: mixed, candidate: { model: "fixture/m", provider: "fixture" },
    requestedTier: "general", evaluatedTier: "general", hostCapabilities: { accountDispatch: false }, now: 1001 });
  assert.equal(result.wouldReject, false);
  assert.equal(result.results[0]?.reason, "missing_fact");
});

it("D451 invalid reconciliation cannot retire or alter the installed runtime snapshot", async () => {
  const { reconcileEconomicEvidence } = await import("../reconciliation.ts");
  const f = sparseFixture();
  const snapshot = f.publish(emptyEconomicSnapshot(), f.sample(1, 1000, [f.fact("5h")])).snapshot;
  const quarantine = new Map([["manual", 4]]);
  const rejected = reconcileEconomicEvidence(snapshot, f.current, { ...f.current, sources: [{ id: "bad", scopeRef: "missing", authority: "declared" }] }, quarantine);
  assert.equal(rejected.snapshot, snapshot);
  assert.equal(rejected.quarantinedSourceRevisions, quarantine);
  assert.ok(rejected.diagnostics.length > 0);
});


it("runtime source binding is copied, bounded, and cannot be rebound by a policy or copied handle", () => {
  const binding = { provider: "fixture", expectedWindowIds: ["daily", "monthly"] };
  const source = runtimeEconomicSource({ id: "runtime", scopeRef: "selected", authority: "declared" }, binding);
  binding.expectedWindowIds.push("foreign");
  assert.deepEqual(runtimeAllowanceBinding(source)?.expectedWindowIds, ["daily", "monthly"]);
  const current = { ...policy, sources: [source] };
  const report = { id: "daily", remaining: 0.2, resetsAt: 200_000 };
  const first = publishReportedAllowance(emptyEconomicSnapshot(), current, source, [report], 1000);
  assert.equal(first.accepted, true);
  const wrongScope = { ...current, scopes: { selected: { kind: "provider" as const, provider: "foreign" } } };
  for (const result of [
    publishReportedAllowance(first.snapshot, wrongScope, source, [report], 1001),
    publishReportedAllowance(first.snapshot, current, { ...source }, [report], 1001),
    publishReportedAllowance(first.snapshot, current, source, [{ ...report, id: "foreign" }], 1001),
  ]) {
    assert.equal(result.accepted, false);
    assert.equal(result.snapshot, first.snapshot);
  }
  assert.throws(() => runtimeEconomicSource(source, { provider: "fixture", expectedWindowIds: ["daily", "daily"] }), /Invalid runtime allowance binding/);
  assert.throws(() => runtimeEconomicSource(source, { provider: "fixture", expectedWindowIds: Array.from({ length: 17 }, (_, i) => String(i)) }), /Invalid runtime allowance binding/);
});

// D498 disposable qualification: targeted retirement at the existing publication owner.
it("D498 retires only the registered source and its ordering state", () => {
  const f = sparseFixture();
  const peer = runtimeEconomicSource({ id: "peer", scopeRef: "other", authority: "declared" }, { provider: "other" });
  const current: ReservePolicy = {
    ...f.current,
    scopes: { ...f.current.scopes, other: { kind: "provider", provider: "other" } },
    sources: [...f.current.sources, peer],
  };
  const manual = publishEconomicObservation(emptyEconomicSnapshot(), current, signal()).snapshot;
  const report = { id: "5h", remaining: 0.2, resetsAt: 200_000 };
  const first = publishReportedAllowance(manual, current, f.source, [report], 1000);
  assert.equal(first.accepted, true);
  const second = publishReportedAllowance(first.snapshot, current, peer, [report], 2000);
  assert.equal(second.accepted, true);
  const live = second.snapshot;
  assert.equal(retireRuntimeEconomicEvidence(live, { ...f.source }), live);
  assert.equal(retireRuntimeEconomicEvidence(live, current.sources[0]), live);
  const retired = retireRuntimeEconomicEvidence(live, f.source);
  retireRuntimeEconomicSource(f.source);
  assert.equal(retired.revision, live.revision + 1);
  assert.deepEqual(retired.signals, live.signals.filter((item) => item.sourceId !== "runtime"));
  assert.deepEqual(retired.watermarks, live.watermarks.filter((item) => item.sourceId !== "runtime"));
  assert.equal(selectWindowFact(retired, current, "selected", "5h", 2001), "missing_fact");
  assert.equal(typeof selectWindowFact(retired, current, "other", "5h", 2001), "object");
  assert.equal(publishReportedAllowance(retired, current, f.source, [report], 2001).accepted, false);
  const replacement = sparseFixture().source;
  const nextPolicy = { ...current, sources: [current.sources[0]!, replacement, peer] };
  const next = publishReportedAllowance(retired, nextPolicy, replacement, [{ ...report, resetsAt: 300_000 }], 2001);
  assert.equal(next.accepted, true);
  assert.equal(next.snapshot.signals.find((item) => item.sourceId === "runtime")?.revision, 1);
  assert.equal(retireRuntimeEconomicEvidence(next.snapshot, f.source), next.snapshot);
  assert.deepEqual(next.snapshot.signals.find((item) => item.sourceId === "peer"), live.signals.find((item) => item.sourceId === "peer"));
  assert.deepEqual(next.snapshot.watermarks.filter((item) => item.sourceId === "api"), manual.watermarks);
});

it("D498 retires registered ordering-only state without withdrawing authored evidence", () => {
  const f = sparseFixture();
  const manual = publishEconomicObservation(emptyEconomicSnapshot(), f.current, signal()).snapshot;
  const report = { id: "5h", remaining: 0.1, resetsAt: 200_000 };
  const first = publishReportedAllowance(manual, f.current, f.source, [report], 1000);
  assert.equal(first.accepted, true);
  // A snapshot may validly retain watermarks without a corresponding signal.
  const orderingOnly = { ...first.snapshot, signals: manual.signals };
  assert.equal(validateEconomicEvidenceSnapshot(orderingOnly, f.current, 1001).valid, true);
  assert.equal(retireRuntimeEconomicEvidence(orderingOnly, { ...f.source }), orderingOnly);
  const retired = retireRuntimeEconomicEvidence(orderingOnly, f.source);
  retireRuntimeEconomicSource(f.source);
  assert.deepEqual(retired.signals, manual.signals);
  assert.deepEqual(retired.watermarks, manual.watermarks);
  const replacement = sparseFixture().source;
  const current = { ...f.current, sources: [f.current.sources[0]!, replacement] };
  const renewed = publishReportedAllowance(retired, current, replacement, [{ ...report, resetsAt: 300_000 }], 1001);
  assert.equal(renewed.accepted, true);
  assert.equal(renewed.snapshot.signals.find(item => item.sourceId === "runtime")?.revision, 1);
});
