import assert from "node:assert/strict";
import { it } from "node:test";
import type { EconomicDiagnostic, ReservePolicy } from "../contracts.ts";
import { validateEconomicPolicy } from "../policy-validation.ts";

const scope = { kind: "provider", provider: "fixture" } as const;
const source = { id: "api", scopeRef: "selected", authority: "declared" } as const;
const rule = { id: "daily", scopeRef: "selected", windowId: "day", reserveRatio: 0.2, unknown: "block" } as const;
const policy = {
  mode: "policy",
  scopes: { selected: scope, other: scope },
  sources: [source],
  admission: [rule],
  sourceOrder: { selected: ["api"] },
  tierOverrides: { quick: { daily: { reserveRatio: 1, unknown: "ignore" } } },
} satisfies ReservePolicy;

function diagnostic(code: string, detail: Partial<EconomicDiagnostic> = {}): EconomicDiagnostic {
  return { code, severity: "error", repair: "Check the local economic source, scope, and admission policy.", ...detail };
}

function expectPolicy(input: unknown, diagnostics: EconomicDiagnostic[], accountDispatch?: boolean) {
  const capabilities = accountDispatch === undefined ? undefined : { accountDispatch };
  const result = validateEconomicPolicy(input as ReservePolicy, capabilities);
  assert.deepEqual(result, { valid: diagnostics.length === 0, diagnostics });
}

it("accepts a full policy and short-circuits on invalid mode", () => {
  expectPolicy(policy, []);
  expectPolicy({ ...policy, mode: "invalid", scopes: null }, [diagnostic("policy.invalid_mode")]);
});

it("preserves exact diagnostic order and strips unsafe detail", () => {
  expectPolicy({
    ...policy,
    scopes: { ...policy.scopes, "private alias": null },
    sources: [null, source, source, { ...source, id: "private source", scopeRef: "missing" }],
    admission: [null, rule, rule, { ...rule, id: "invalid", unknown: "other" }],
    preference: { billingClass: "unknown" },
    sourceOrder: { other: ["api"], selected: ["api", "api"], absent: [] },
    tierOverrides: { "": null, quick: { daily: { reserveRatio: 2 }, missing: null } },
  }, [
    diagnostic("scope.invalid"),
    diagnostic("policy.invalid_source"),
    diagnostic("policy.invalid_source", { sourceId: "api", scopeRef: "selected" }),
    diagnostic("policy.invalid_source", { scopeRef: "missing" }),
    diagnostic("policy.invalid_rule"),
    diagnostic("policy.invalid_rule", { scopeRef: "selected", ruleId: "daily" }),
    diagnostic("policy.invalid_rule", { scopeRef: "selected", ruleId: "invalid" }),
    diagnostic("policy.invalid_preference"),
    diagnostic("policy.invalid_source_order", { sourceId: "api", scopeRef: "other" }),
    diagnostic("policy.invalid_source_order", { sourceId: "api", scopeRef: "selected" }),
    diagnostic("policy.invalid_source_order", { scopeRef: "absent" }),
    diagnostic("policy.invalid_tier_override"),
    diagnostic("policy.invalid_tier_override"),
    diagnostic("policy.invalid_tier_override", { ruleId: "daily" }),
    diagnostic("policy.invalid_tier_override", { ruleId: "missing" }),
  ]);
});

it("accepts own prototype-collision aliases but rejects inherited bindings", () => {
  expectPolicy({
    ...policy,
    scopes: { ["__proto__"]: scope },
    sources: [{ ...source, id: "constructor", scopeRef: "__proto__" }],
    admission: [{ ...rule, id: "__proto__", scopeRef: "__proto__" }],
    sourceOrder: { ["__proto__"]: ["constructor"] },
    tierOverrides: { quick: { ["__proto__"]: { reserveRatio: 0 } } },
  }, []);
  expectPolicy({
    ...policy,
    sources: [{ ...source, scopeRef: "constructor" }],
    admission: [{ ...rule, scopeRef: "__proto__" }],
    sourceOrder: undefined,
    tierOverrides: undefined,
  }, [
    diagnostic("policy.invalid_source", { sourceId: "api", scopeRef: "constructor" }),
    diagnostic("policy.invalid_rule", { scopeRef: "__proto__", ruleId: "daily" }),
  ]);
});

it("keeps policy purpose separate from malformed admission containers", () => {
  const empty = { mode: "policy", scopes: {}, sources: [], admission: [] };
  expectPolicy(empty, [diagnostic("policy.empty_admission")]);
  expectPolicy({ ...empty, preference: { billingClass: "subscription" } }, []);
  expectPolicy({ ...empty, admission: { length: 1 }, preference: {} }, [
    diagnostic("policy.rule_limit"), diagnostic("policy.invalid_preference"),
  ]);
  expectPolicy({ ...empty, scopes: [], sources: null, admission: null, sourceOrder: [], tierOverrides: null }, [
    diagnostic("policy.invalid_scopes"), diagnostic("policy.source_limit"), diagnostic("policy.rule_limit"),
    diagnostic("policy.empty_admission"), diagnostic("policy.invalid_source_order"), diagnostic("policy.invalid_tier_override"),
  ]);
});

it("reports collection limits without skipping later validations", () => {
  expectPolicy({
    ...policy,
    scopes: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`scope${i}`, scope])),
    sources: Array.from({ length: 17 }, (_, i) => ({ ...source, id: `source${i}`, scopeRef: "scope0" })),
    admission: Array.from({ length: 129 }, (_, i) => ({ ...rule, id: `rule${i}`, scopeRef: "scope0" })),
    sourceOrder: { scope0: Array.from({ length: 17 }, (_, i) => `source${i}`) },
    tierOverrides: { quick: { rule128: { reserveRatio: 0 }, missing: {} } },
  }, [
    diagnostic("policy.scope_limit"),
    diagnostic("policy.source_limit"),
    diagnostic("policy.rule_limit"),
    diagnostic("policy.invalid_source_order", { scopeRef: "scope0" }),
    diagnostic("policy.invalid_tier_override", { ruleId: "missing" }),
  ]);
});

it("rejects unknown override values and additional keys", () => {
  const invalid = diagnostic("policy.invalid_tier_override", { ruleId: "daily" });
  expectPolicy({ ...policy, tierOverrides: {
    first: { daily: { unknown: "other" } },
    second: { daily: { extra: true } },
    third: { daily: [] },
  } }, [invalid, invalid, invalid]);
});

it("requires explicit account dispatch capability", () => {
  const account = { ...policy, scopes: { ...policy.scopes,
    selected: { kind: "account", provider: "fixture", accountRef: "account", epoch: "one" },
  } };
  const unsupported = [diagnostic("policy.unsupported_account_scope", { scopeRef: "selected" })];
  expectPolicy(account, unsupported);
  expectPolicy(account, unsupported, false);
  expectPolicy(account, [], true);
});
