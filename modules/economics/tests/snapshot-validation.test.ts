import assert from "node:assert/strict";
import { it } from "node:test";
import type { EconomicDiagnostic, EconomicSignal, EconomicSnapshot, ReservePolicy } from "../contracts.ts";
import { validateEconomicSnapshotShape } from "../snapshot-validation.ts";
import { validateEconomicPolicy } from "../policy-validation.ts";
import { validateEconomicSnapshot, emptyEconomicSnapshot, publishEconomicObservation } from "../../../economic-signals.ts";

const policy: ReservePolicy = {
  mode: "observe",
  scopes: { selected: { kind: "provider", provider: "fixture" } },
  sources: [{ id: "api", scopeRef: "selected", authority: "declared" }],
  admission: [],
};
const window = { id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.5 } as const;
const signal: EconomicSignal = { sourceId: "api", scopeRef: "selected", billing: "subscription", observedAt: 100, expiresAt: 500, revision: 1, windows: [window] };
const watermark = { sourceId: "api", scopeRef: "selected", windowId: "day", periodId: "p1", periodSequence: 1, revision: 1 } as const;
function snapshot(overrides: Partial<EconomicSnapshot> = {}): EconomicSnapshot {
  return { revision: 1, signals: [signal], watermarks: [watermark], ...overrides };
}
function diagnostic(code: string, repair = "Check the local economic source, scope, and admission policy.", detail: Partial<EconomicDiagnostic> = {}): EconomicDiagnostic {
  return { code, severity: "error", repair, ...detail };
}
const observationRepair = "Discard this observation and request a fresh, correctly ordered source snapshot.";
function codes(value: EconomicSnapshot, checkedPolicy = policy) {
  return validateEconomicSnapshotShape(value, checkedPolicy);
}

it("accepts multi-window snapshots without mutating inputs", () => {
  const second = { ...window, id: "week", period: { id: "w1", sequence: 2 } };
  const input = snapshot({ signals: [{ ...signal, windows: [window, second] }], watermarks: [watermark,
    { ...watermark, windowId: "week", periodId: "w1", periodSequence: 2 }] });
  const copy = structuredClone(input);
  assert.deepEqual(codes(input), []);
  assert.deepEqual(input, copy);
});

it("keeps snapshot, signal, window and watermark diagnostics in legacy order", () => {
  const input = snapshot({ revision: -1, signals: [null, { ...signal, sourceId: "missing", windows: [
    { ...window, unit: "bad", remaining: -1, currency: "USD" }, { ...window, id: "day", remaining: 2 },
  ] } as unknown as EconomicSignal] as unknown as EconomicSignal[], watermarks: [null, { ...watermark, sourceId: "missing", revision: -1 }, watermark, watermark] as unknown as EconomicSnapshot["watermarks"] });
  assert.deepEqual(codes(input), [
    diagnostic("snapshot.invalid_revision"), diagnostic("snapshot.invalid_signal"),
    diagnostic("observation.unknown_source", observationRepair, { sourceId: "missing", scopeRef: "selected" }),
    diagnostic("observation.invalid_unit", observationRepair, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
    diagnostic("observation.invalid_remaining", observationRepair, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
    diagnostic("observation.incompatible_currency", observationRepair, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
    diagnostic("observation.invalid_ratio", observationRepair, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
    diagnostic("observation.duplicate_window", observationRepair, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
    diagnostic("snapshot.invalid_watermark"),
    diagnostic("snapshot.invalid_watermark", undefined, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
    diagnostic("snapshot.duplicate_watermark", undefined, { sourceId: "api", scopeRef: "selected", windowId: "day" }),
    diagnostic("snapshot.watermark_missing", undefined, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
    diagnostic("snapshot.watermark_missing", undefined, { sourceId: "missing", scopeRef: "selected", windowId: "day" }),
  ]);
  const boundary = snapshot({ signals: [{ ...signal, revision: 4 }], watermarks: [{ ...watermark, revision: 4 }] });
  assert.deepEqual(codes(boundary), []);
  assert.deepEqual(codes({ ...boundary, signals: [null] } as unknown as EconomicSnapshot), [
    diagnostic("snapshot.invalid_signal"),
  ]);
});

it("preserves first-match watermark lookup and revision binding", () => {
  const staleFirst = { ...watermark, revision: 0 };
  const freshSecond = { ...watermark, revision: 3 };
  assert.deepEqual(codes(snapshot({ watermarks: [staleFirst, freshSecond] })), [
    diagnostic("snapshot.duplicate_watermark", undefined, { sourceId: "api", scopeRef: "selected", windowId: "day" }),
    diagnostic("snapshot.watermark_missing", undefined, { sourceId: "api", scopeRef: "selected", windowId: "day" }),
  ]);
  const advancedSignal = { ...signal, revision: 4 };
  const matching = { ...watermark, revision: 3 };
  assert.deepEqual(codes(snapshot({ signals: [advancedSignal], watermarks: [matching] })), [
    diagnostic("snapshot.watermark_missing", undefined, { sourceId: "api", scopeRef: "selected", windowId: "day" }),
  ]);
});

it("validates watermark collections and exact count limits", () => {
  const invalid = snapshot({ signals: [], watermarks: [
    { ...watermark, sourceId: "absent" }, { ...watermark, periodSequence: -1 },
  ] });
  assert.deepEqual(codes(invalid), [
    diagnostic("snapshot.invalid_watermark", undefined, { sourceId: "absent", scopeRef: "selected", windowId: "day" }),
    diagnostic("snapshot.invalid_watermark", undefined, { sourceId: "api", scopeRef: "selected", windowId: "day" }),
  ]);
  assert.deepEqual(codes(snapshot({ revision: Number.MAX_SAFE_INTEGER, signals: Array.from({ length: 257 }, () => signal), watermarks: [] })).slice(0, 2), [
    diagnostic("snapshot.signal_limit"), diagnostic("snapshot.duplicate_signal", undefined, { sourceId: "api", scopeRef: "selected" }),
  ]);
  assert.equal(codes(snapshot({ signals: [], watermarks: Array.from({ length: 4096 }, (_, i) => ({ ...watermark, windowId: String(i) })) })).length, 0);
  assert.deepEqual(codes(snapshot({ signals: [], watermarks: Array.from({ length: 4097 }, (_, i) => ({ ...watermark, windowId: String(i) })) }))[0], diagnostic("snapshot.watermark_limit"));
});

it("returns policy diagnostic before malformed snapshot shape", () => {
  const invalid = { ...policy, mode: "bad" } as unknown as ReservePolicy;
  assert.deepEqual(codes({ revision: -1, signals: [null], watermarks: [null] } as unknown as EconomicSnapshot, invalid), [
    diagnostic("snapshot.invalid_revision"), diagnostic("snapshot.invalid_signal"), diagnostic("snapshot.invalid_watermark"),
  ]);
  assert.deepEqual(codes(snapshot(), { ...policy, sources: [] }), [
    diagnostic("observation.unknown_source", observationRepair, { sourceId: "api", scopeRef: "selected" }),
    diagnostic("snapshot.invalid_watermark", undefined, { sourceId: "api", scopeRef: "selected", windowId: "day" }),
  ]);
  const invalidAdmission = validateEconomicPolicy({ mode: "policy", scopes: {}, sources: [], admission: [] });
  assert.deepEqual(invalidAdmission.diagnostics.map((item) => item.code), ["policy.empty_admission"]);
  const strict = validateEconomicSnapshot({ revision: -1, signals: [], watermarks: [] }, policy, -1);
  assert.deepEqual(strict.diagnostics.map((item) => item.code), ["snapshot.invalid_revision", "snapshot.invalid_clock"]);
  const empty = emptyEconomicSnapshot();
  const rejected = publishEconomicObservation(empty, policy, { ...signal, windows: [{ ...window, remaining: 2 }] });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.snapshot, empty);
  assert.deepEqual(rejected.diagnostics.map((item) => item.code), ["observation.invalid_ratio"]);
});
