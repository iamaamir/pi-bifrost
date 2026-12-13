import assert from "node:assert/strict";
import { it } from "node:test";
import type { AllowanceWindow, EconomicSignal, EvaluateReservesInput, ReservePolicy } from "../contracts.ts";
import { evaluateReserves } from "../reserve-evaluation.ts";
import { projectBillingPreference } from "../billing-preference.ts";

function policy(overrides: Partial<ReservePolicy> = {}): ReservePolicy {
  return {
    mode: "policy",
    scopes: { selected: { kind: "provider", provider: "fixture" } },
    sources: [{ id: "api", scopeRef: "selected", authority: "authoritative" }],
    admission: [{ id: "daily-reserve", scopeRef: "selected", windowId: "daily", reserveRatio: 0.2, unknown: "block" }],
    ...overrides,
  };
}

function window(overrides: Partial<AllowanceWindow> = {}): AllowanceWindow {
  return {
    id: "daily",
    period: { id: "2026-10-07", sequence: 7 },
    unit: "requests",
    remaining: 60,
    limit: 100,
    resetsAt: 10_000,
    ...overrides,
  };
}

function signal(overrides: Partial<EconomicSignal> = {}): EconomicSignal {
  return {
    sourceId: "api",
    scopeRef: "selected",
    billing: "subscription",
    observedAt: 100,
    expiresAt: 5_000,
    revision: 1,
    windows: [window()],
    ...overrides,
  };
}

function evaluate(p = policy(), signals = [signal()], input: Partial<EvaluateReservesInput> = {}) {
  return evaluateReserves({
    policy: p, snapshot: { revision: 1, signals, watermarks: signals.flatMap((fact) => fact.windows.map((allowance) => ({
      sourceId: fact.sourceId, scopeRef: fact.scopeRef, windowId: allowance.id, periodId: allowance.period.id, periodSequence: allowance.period.sequence, revision: fact.revision,
    }))) },
    candidate: { model: "fixture/model", provider: "fixture" },
    requestedTier: "restricted", evaluatedTier: "restricted", hostCapabilities: { accountDispatch: false }, now: 200,
    ...input,
  });
}

it("rejects equality after converting requests to a ratio", () => {
  assert.deepEqual(evaluate(policy(), [signal({ windows: [window({ remaining: 20 })] })]), {
    mode: "policy", disposition: "rejected", wouldReject: true,
    results: [{ ruleId: "daily-reserve", scopeRef: "selected", windowId: "daily", status: "reject", reason: "reserve_reached",
      unknownHandling: "block", sourceId: "api", periodId: "2026-10-07", remainingRatio: 0.2 }],
  });
});

it("does not fall back when configured source order has no fresh fact", () => {
  const p = policy({
    sources: [{ id: "api", scopeRef: "selected", authority: "authoritative" }, { id: "listed", scopeRef: "selected", authority: "declared" }],
    sourceOrder: { selected: ["listed"] },
  });
  assert.equal(evaluate(p).results[0]?.reason, "missing_fact");
  assert.equal(evaluate(p, [signal(), signal({ sourceId: "listed" })]).results[0]?.sourceId, "listed");
});

it("distinguishes malformed outer context from invalid facts in observe mode", () => {
  const p = policy({ mode: "observe", admission: [{ ...policy().admission[0]!, unknown: "ignore" }] });
  const malformed = evaluate(p, [], { requestedTier: "" });
  const invalidFacts = evaluate(p, [], { now: -1 });
  assert.equal(malformed.disposition, "observed");
  assert.equal(malformed.wouldReject, true);
  assert.equal(invalidFacts.wouldReject, false);
  assert.equal(invalidFacts.results[0]?.reason, "context.invalid");
});

function withMalformedSnapshot<T extends object>(input: T): T {
  const copy = Object.assign({}, input);
  Object.defineProperty(copy, "snapshot", { value: "not-a-snapshot" });
  return copy;
}

it("treats a non-object snapshot as malformed outer context, not invalid facts", () => {
  const p = policy({ mode: "observe", admission: [{ id: "daily-reserve", scopeRef: "selected", windowId: "daily", reserveRatio: 0.2, unknown: "ignore" }] });
  const result = evaluateReserves(withMalformedSnapshot({
    policy: p, snapshot: { revision: 1, signals: [], watermarks: [] },
    candidate: { model: "fixture/model", provider: "fixture" },
    requestedTier: "restricted", evaluatedTier: "restricted", hostCapabilities: { accountDispatch: false }, now: 200,
  }));
  assert.deepEqual(result, {
    mode: "observe", disposition: "observed", wouldReject: true,
    results: [{ ruleId: "daily-reserve", scopeRef: "selected", windowId: "daily", status: "unknown", reason: "context.invalid", unknownHandling: "ignore" }],
  });
});

it("projects invalid_context traces for a non-object snapshot even without a preference", () => {
  const result = projectBillingPreference(withMalformedSnapshot({
    candidates: [{ model: "fixture/model", provider: "fixture" }],
    snapshot: { revision: 1, signals: [], watermarks: [] },
    policy: policy(), now: 200,
  }));
  assert.deepEqual(result.selectionModelKeys, ["fixture/model"]);
  assert.deepEqual(result.traces[0], {
    model: "fixture/model", billingClass: "unknown", sourceAliases: [], authorities: [], freshness: "invalid_context", effect: "neutral",
  });
});

it("treats an exact reset timestamp as stale", () => {
  assert.equal(evaluate(policy(), [signal({ windows: [window({ resetsAt: 200 })] })]).results[0]?.reason, "stale_fact");
});
