import { isRuntimeEconomicSignal } from "./immutability.ts";
import { allowanceRatio, selectWindowFact } from "./allowance-window-selection.ts";
import { validateEconomicPolicy } from "./policy-validation.ts";
import { validateEconomicSnapshotShape } from "./snapshot-validation.ts";
import { MAX_ID, boundedId, canonicalModelId, safeDiagnosticId, safeEpoch, validScope, objectFields, arrayItems } from "./validation-primitives.ts";
import {
  type EvaluateReservesInput,
  type ReserveEvaluation,
  type ReservePolicy,
  type ReserveRule,
  type ReserveRuleReason,
  type ReserveRuleResult,
  type UnknownHandling,
} from "./contracts.ts";
import { matchScope, type DispatchScope } from "./scope.ts";

export function hasHardEconomicAdmission(policy: ReservePolicy | undefined): boolean {
  return policy?.mode === "policy" && Array.isArray(policy.admission) && policy.admission.length > 0;
}

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function safeResultId(value: unknown): string {
  return safeDiagnosticId(value) ? value : "invalid";
}

function validDispatchScope(value: unknown): value is DispatchScope {
  const candidate = objectFields(value);
  if (!candidate || Array.isArray(value)) return false;
  const { model, provider, accountBinding } = candidate;
  if (!canonicalModelId(model) || !boundedId(provider, MAX_ID)
    || model.slice(0, model.indexOf("/")) !== provider) return false;
  if (accountBinding === undefined) return true;
  return validAccountBinding(accountBinding);
}

function validAccountBinding(value: unknown): boolean {
  const binding = objectFields(value);
  return binding !== undefined && !Array.isArray(value)
    && boundedId(binding["accountRef"]) && boundedId(binding["epoch"]);
}

function invalidRuleResults(
  policy: unknown,
  reason: (rule: Record<string, unknown>) => ReserveRuleReason,
): ReserveRuleResult[] {
  return arrayItems(objectFields(policy)?.["admission"]).map(objectFields).filter((rule): rule is Record<string, unknown> => rule !== undefined).map((rule): ReserveRuleResult => ({
    ruleId: safeResultId(rule["id"]),
    scopeRef: safeResultId(rule["scopeRef"]),
    windowId: safeResultId(rule["windowId"]),
    status: "unknown",
    reason: reason(rule),
    unknownHandling: rule["unknown"] === "ignore" ? "ignore" : "block",
  }));
}

function invalidEvaluation(mode: ReservePolicy["mode"], policy?: unknown): ReserveEvaluation {
  const results = invalidRuleResults(policy, () => "context.invalid");
  return { mode, disposition: mode === "observe" ? "observed" : "rejected", wouldReject: true, results };
}

function applyTierOverride(rule: ReserveRule, tier: string, policy: ReservePolicy): ReserveRule {
  const tierOverrides = ownValue(policy.tierOverrides, tier);
  const override = ownValue(tierOverrides, rule.id);
  return override ? { ...rule, ...override } : rule;
}

function effectiveRules(input: EvaluateReservesInput): ReserveRule[] {
  const matched = input.policy.admission.filter((rule) => {
    const scope = ownValue(input.policy.scopes, rule.scopeRef);
    const match = scope && matchScope(scope, input.candidate, input.hostCapabilities);
    return match === true || match === "unsupported";
  });
  return matched.map((base) => {
    const requested = applyTierOverride(base, input.requestedTier, input.policy);
    const evaluated = applyTierOverride(base, input.evaluatedTier, input.policy);
    const reserveRatio = Math.max(requested.reserveRatio, evaluated.reserveRatio);
    const unknown: UnknownHandling = requested.unknown === "block" || evaluated.unknown === "block" ? "block" : "ignore";
    return { ...base, reserveRatio, unknown };
  });
}

function evaluateRule(
  rule: ReserveRule,
  input: EvaluateReservesInput,
): ReserveRuleResult {
  const scope = ownValue(input.policy.scopes, rule.scopeRef);
  if (!scope) return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: "invalid_fact", unknownHandling: rule.unknown };
  const matched = matchScope(scope, input.candidate, input.hostCapabilities);
  if (matched === "unsupported") return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: "unsupported_scope", unknownHandling: rule.unknown };
  if (!matched) return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "pass", reason: "above_reserve", unknownHandling: rule.unknown };
  const selected = selectWindowFact({ ...input.snapshot, signals: input.snapshot.signals.filter((signal) => !isRuntimeEconomicSignal(signal)) },
    input.policy, rule.scopeRef, rule.windowId, input.now);
  if (typeof selected === "string") {
    return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: selected, unknownHandling: rule.unknown };
  }
  const { signal, window } = selected;
  const remainingRatio = allowanceRatio(window);
  if (remainingRatio === undefined || !Number.isFinite(remainingRatio)) {
    return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: "invalid_fact", unknownHandling: rule.unknown, sourceId: signal.sourceId, periodId: window.period.id };
  }
  const status = remainingRatio <= rule.reserveRatio ? "reject" : "pass";
  return {
    ruleId: rule.id,
    scopeRef: rule.scopeRef,
    windowId: rule.windowId,
    status,
    reason: status === "reject" ? "reserve_reached" : "above_reserve",
    unknownHandling: rule.unknown,
    sourceId: signal.sourceId,
    periodId: window.period.id,
    remainingRatio,
  };
}

/** Pure reserve evaluation; observation mode never changes route admission. */
export function evaluateReserves(input: EvaluateReservesInput): ReserveEvaluation {
  if (!hasReserveInputs(input)) {
    const policy = objectFields(input)?.["policy"];
    const mode = objectFields(policy)?.["mode"] === "observe" ? "observe" : "policy";
    return invalidEvaluation(mode, policy);
  }
  const mode = input.policy.mode === "observe" ? "observe" : "policy";
  if (!validReserveContext(input)) return invalidEvaluation(mode, input.policy);
  // An account scope can be a valid declared policy while this host cannot
  // dispatch it. Preserve that as an explicit per-rule unknown result below.
  const policyValidation = validateEconomicPolicy(input.policy, { accountDispatch: true });
  const snapshotValidation = validateEconomicSnapshotShape(input.snapshot, input.policy);
  if (policyValidation.diagnostics.length > 0 || snapshotValidation.length > 0 || !safeEpoch(input.now)) {
    return invalidFactsEvaluation(input.policy);
  }
  return aggregateResults(input.policy.mode, effectiveRules(input).map((rule) => evaluateRule(rule, input)));
}

function aggregateResults(mode: ReservePolicy["mode"], results: ReserveRuleResult[]): ReserveEvaluation {
  const rejected = results.some((result) => result.status === "reject" || (result.status === "unknown" && result.unknownHandling === "block"));
  const ignoredUnknown = results.some((result) => result.status === "unknown" && result.unknownHandling === "ignore");
  const disposition: ReserveEvaluation["disposition"] = mode === "observe"
    ? "observed"
    : results.length === 0 ? "no_rules"
      : rejected ? "rejected"
        : ignoredUnknown ? "unknown_ignored" : "admitted";
  return {
    mode,
    disposition,
    wouldReject: rejected,
    results,
  };
}

function invalidFactsEvaluation(policy: ReservePolicy): ReserveEvaluation {
  const failed = invalidRuleResults(policy, (rule) => invalidScopeReference(policy.scopes, rule["scopeRef"])
    ? "scope.invalid" : "context.invalid");
  const wouldReject = policy.mode === "policy" || failed.some((rule) => rule.unknownHandling === "block");
  return {
    mode: policy.mode,
    disposition: policy.mode === "observe" ? "observed" : wouldReject ? "rejected" : "unknown_ignored",
    wouldReject,
    results: failed,
  };
}

function invalidScopeReference(value: unknown, ref: unknown): boolean {
  const scopes = objectFields(value);
  return scopes !== undefined && !Array.isArray(value) && typeof ref === "string"
    && Object.hasOwn(scopes, ref) && !validScope(scopes[ref]);
}

function hasReserveInputs(value: unknown): boolean {
  const input = objectFields(value);
  return input !== undefined && objectFields(input["policy"]) !== undefined && objectFields(input["snapshot"]) !== undefined;
}

function validReserveContext(input: EvaluateReservesInput): boolean {
  return validDispatchScope(input.candidate)
    && typeof objectFields(input.hostCapabilities)?.["accountDispatch"] === "boolean"
    && boundedId(input.requestedTier) && boundedId(input.evaluatedTier);
}
