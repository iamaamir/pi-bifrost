import assert from "node:assert/strict";
import { it } from "node:test";
import { projectBillingPreference } from "../billing-preference.ts";
import { emptyEconomicSnapshot, publishEconomicObservation } from "../publication.ts";
import type { EconomicSignal, ReservePolicy } from "../contracts.ts";
import type { DispatchScope } from "../scope.ts";

const now = 1_000;

function policy(overrides: Partial<ReservePolicy> = {}): ReservePolicy {
  return {
    mode: "policy",
    scopes: { selected: { kind: "provider", provider: "same-provider" } },
    sources: [{ id: "live", scopeRef: "selected", authority: "authoritative" }],
    admission: [{ id: "existing-reserve", scopeRef: "selected", windowId: "monthly", reserveRatio: 0.1, unknown: "block" }],
    ...overrides,
  };
}

function signal(overrides: Partial<EconomicSignal> = {}): EconomicSignal {
  return {
    sourceId: "live",
    scopeRef: "selected",
    billing: "subscription",
    observedAt: 900,
    expiresAt: 2_000,
    revision: 1,
    windows: [],
    ...overrides,
  };
}

function snapshot(p: ReservePolicy, ...observations: EconomicSignal[]) {
  let value = emptyEconomicSnapshot();
  for (const observation of observations) {
    const result = publishEconomicObservation(value, p, observation);
    assert.equal(result.accepted, true);
    value = result.snapshot;
  }
  return value;
}

function candidate(model: string, provider = "same-provider"): DispatchScope {
  return { model, provider };
}

it("keeps an all-unknown explicit source order neutral without authority fallback", () => {
  const p = policy({
    sources: [{ id: "live", scopeRef: "selected", authority: "authoritative" }, { id: "listed", scopeRef: "selected", authority: "declared" }],
    sourceOrder: { selected: ["listed"] },
  });
  const result = projectBillingPreference({
    candidates: [candidate("same-provider/b"), candidate("same-provider/a")], preferredClass: "subscription",
    snapshot: snapshot(p, signal(), signal({ sourceId: "listed", billing: "unknown" })), policy: p, now,
  });
  assert.deepEqual(result.selectionModelKeys, ["same-provider/b", "same-provider/a"]);
  assert.deepEqual(result.preferredModelKeys, []);
  assert.deepEqual(result.traces[0], { model: "same-provider/b", billingClass: "unknown", sourceAliases: [], authorities: [], freshness: "fresh", effect: "baseline" });
});

it("keeps stale trace metadata without selecting its billing class", () => {
  const p = policy();
  const result = projectBillingPreference({ candidates: [candidate("same-provider/a")], preferredClass: "subscription",
    snapshot: snapshot(p, signal({ expiresAt: now })), policy: p, now });
  assert.deepEqual(result.preferredModelKeys, []);
  assert.deepEqual(result.traces[0], { model: "same-provider/a", billingClass: "unknown", sourceAliases: ["live"], authorities: ["authoritative"], freshness: "stale", effect: "baseline" });
  for (const part of [result, result.traces, result.traces[0], result.traces[0]?.sourceAliases, result.traces[0]?.authorities]) assert.equal(Object.isFrozen(part), true);
});

it("keeps observe selection unchanged with a nonempty preferred subset", () => {
  const p = policy({ mode: "observe" });
  const result = projectBillingPreference({ candidates: [candidate("other/first", "other"), candidate("same-provider/a")], preferredClass: "subscription",
    snapshot: snapshot(p, signal()), policy: p, now });
  assert.deepEqual(result.preferredModelKeys, ["same-provider/a"]);
  assert.deepEqual(result.selectionModelKeys, ["other/first", "same-provider/a"]);
  assert.deepEqual(result.traces.map((trace) => trace.effect), ["neutral", "would_prefer"]);
});
