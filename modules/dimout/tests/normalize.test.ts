import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EconomicConfig } from "../contracts.ts";
import { normalizeEconomicPolicy } from "../normalize.ts";
import type { EconomicScope } from "../scope.ts";

function config(overrides: Partial<EconomicConfig> = {}): EconomicConfig {
  return {
    mode: "policy",
    scopes: { selected: { kind: "model", model: "fixture/a" } },
    sources: [{ id: "manual", scopeRef: "selected", authority: "declared" }],
    sourceOrder: { selected: ["manual", "secondary"] },
    admission: [{ id: "daily", scopeRef: "selected", windowId: "day", reserveRatio: 0.2, unknown: "block" }],
    preference: { billingClass: "subscription" },
    tierOverrides: { quick: { daily: { reserveRatio: 0.5, unknown: "ignore" } } },
    observations: [{
      sourceId: "manual", scopeRef: "selected", billing: "metered",
      observedAt: 100, expiresAt: 2_000, revision: 1, windows: [],
    }],
    ...overrides,
  };
}

describe("normalizeEconomicPolicy", () => {
  it("returns undefined for an absent policy", () => {
    assert.equal(normalizeEconomicPolicy(undefined), undefined);
  });

  it("drops config-only observations and omits absent optional sections", () => {
    const normalized = normalizeEconomicPolicy(config());
    assert.ok(normalized);
    assert.equal(Object.hasOwn(normalized, "observations"), false);

    const minimal = normalizeEconomicPolicy({ mode: "observe", scopes: {}, sources: [], admission: [] });
    assert.ok(minimal);
    assert.equal(Object.hasOwn(minimal, "preference"), false);
    assert.equal(Object.hasOwn(minimal, "sourceOrder"), false);
    assert.equal(Object.hasOwn(minimal, "tierOverrides"), false);
  });

  it("copies scopes, sources, source order, rules and tier overrides away from caller data", () => {
    const scopes: Record<string, EconomicScope> = { selected: { kind: "model", model: "fixture/a" } };
    const sourceOrder = ["manual", "secondary"];
    const rules = { quick: { daily: { reserveRatio: 0.5 } } };
    const input = config({ scopes, sourceOrder: { selected: sourceOrder }, tierOverrides: rules });
    const normalized = normalizeEconomicPolicy(input);
    assert.ok(normalized);

    assert.notEqual(normalized.scopes.selected, input.scopes.selected);
    assert.notEqual(normalized.sources[0], input.sources[0]);
    assert.notEqual(normalized.admission[0], input.admission[0]);
    assert.notEqual(normalized.sourceOrder?.selected, input.sourceOrder?.selected);
    assert.notEqual(normalized.tierOverrides?.quick?.daily, input.tierOverrides?.quick?.daily);
    assert.equal(Object.isFrozen(input.scopes.selected), false, "normalization must not freeze caller-owned scopes");
    assert.equal(Object.isFrozen(input.sourceOrder?.selected), false);
    assert.equal(Object.isFrozen(input.tierOverrides?.quick?.daily), false);

    scopes.selected = { kind: "model", model: "fixture/b" };
    sourceOrder.push("third");
    rules.quick.daily.reserveRatio = 0.9;

    assert.deepEqual(normalized.scopes.selected, { kind: "model", model: "fixture/a" });
    assert.deepEqual(normalized.sourceOrder?.selected, ["manual", "secondary"]);
    assert.equal(normalized.tierOverrides?.quick?.daily?.reserveRatio, 0.5);
  });

  it("freezes the normalized policy deeply without freezing caller-owned config", () => {
    const input = config();
    const normalized = normalizeEconomicPolicy(input);
    assert.ok(normalized);

    assert.equal(Object.isFrozen(normalized), true);
    assert.equal(Object.isFrozen(normalized.scopes), true);
    assert.equal(Object.isFrozen(normalized.scopes.selected), true);
    assert.equal(Object.isFrozen(normalized.sources), true);
    assert.equal(Object.isFrozen(normalized.sources[0]), true);
    assert.equal(Object.isFrozen(normalized.sourceOrder?.selected), true);
    assert.equal(Object.isFrozen(normalized.tierOverrides?.quick?.daily), true);

    assert.equal(Object.isFrozen(input), false);
    assert.equal(Object.isFrozen(input.scopes), false);
    assert.equal(Object.isFrozen(input.observations?.[0]), false);
  });
});
