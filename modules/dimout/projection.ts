import { allowanceRatio, selectWindowFact } from "../economics/allowance-window-selection.ts";
import { AUTHORITY_RANK } from "../economics/authority.ts";
import type { EconomicSnapshot, ReservePolicy } from "../economics/contracts.ts";
import { matchScope, type DispatchScope, type EconomicScope } from "../economics/scope.ts";
import type { DimoutPolicy } from "./configuration.ts";

export type DimoutIntent = "automatic_classified_tier" | "bypass";

type NeutralReason = "disabled" | "unconfigured_tier" | "bypassed_origin" | "fallback_tier" | "missing_fact"
  | "stale_fact" | "conflicting_fact" | "invalid_fact" | "unsupported_fact" | "insufficient_authority"
  | "above_threshold" | "no_pressured_candidate" | "no_eligible_alternative" | "invalid_projection";

export type DimoutProjection =
  | { readonly status: "neutral"; readonly reason: NeutralReason }
  | { readonly status: "would_prefer" | "preferred"; readonly reason: "pressure_reached"; readonly modelKeys: readonly string[] };

type PressureInput = {
  readonly dimout: DimoutPolicy;
  readonly intent?: DimoutIntent;
  readonly policy: ReservePolicy;
  readonly snapshot: EconomicSnapshot;
  readonly requestedTier: string;
  readonly evaluatedTier: string;
  readonly now: number;
  readonly candidates: readonly DispatchScope[];
};

type Rule = DimoutPolicy["tiers"][string];
const host = { accountDispatch: false };

function neutral(reason: NeutralReason): DimoutProjection {
  return { status: "neutral", reason };
}

function neutralFactReason(reason: string): NeutralReason {
  if (reason === "missing_fact" || reason === "stale_fact") return reason;
  return reason === "period_conflict" || reason === "source_conflict" ? "conflicting_fact" : "invalid_fact";
}

function pressureFailure(input: PressureInput, rule: Rule): NeutralReason | undefined {
  const fact = selectWindowFact(input.snapshot, input.policy, rule.scopeRef, rule.windowId, input.now);
  if (typeof fact === "string") return neutralFactReason(fact);
  if (AUTHORITY_RANK[fact.authority] < AUTHORITY_RANK[rule.minimumAuthority]) return "insufficient_authority";
  if (rule.maxAgeMs !== undefined && input.now - fact.oldestObservedAt > rule.maxAgeMs) return "stale_fact";
  const ratio = allowanceRatio(fact.window);
  if (ratio === undefined || !Number.isFinite(ratio)) return "invalid_fact";
  return ratio > rule.remainingRatioAtOrBelow ? "above_threshold" : undefined;
}

function scanPool(candidates: readonly DispatchScope[], alternatives: readonly string[], scope: EconomicScope) {
  const allowed = new Set(alternatives);
  const modelKeys: string[] = [];
  let pressured = false;
  for (const candidate of candidates) {
    const match = matchScope(scope, candidate, host);
    if (match === true) pressured = true;
    if (match === false && allowed.delete(candidate.model)) modelKeys.push(candidate.model);
  }
  return { pressured, modelKeys };
}

export function projectDimout(input: PressureInput): DimoutProjection {
  if (!input.dimout.enabled) return neutral("disabled");
  if (input.intent !== "automatic_classified_tier") return neutral("bypassed_origin");
  if (input.evaluatedTier !== input.requestedTier) return neutral("fallback_tier");
  const rule = input.dimout.tiers[input.requestedTier];
  if (!rule) return neutral("unconfigured_tier");
  const scope = input.policy.scopes[rule.scopeRef];
  if (!scope || scope.kind === "account") return neutral("unsupported_fact");
  return projectSupportedScope(input, rule, scope);
}

function projectSupportedScope(input: PressureInput, rule: Rule, scope: EconomicScope): DimoutProjection {
  const { pressured, modelKeys } = scanPool(input.candidates, rule.alternatives, scope);
  if (!pressured) return neutral("no_pressured_candidate");
  const failure = pressureFailure(input, rule);
  if (failure) return neutral(failure);
  if (!modelKeys.length) return neutral("no_eligible_alternative");
  return { status: input.policy.mode === "policy" ? "preferred" : "would_prefer", reason: "pressure_reached", modelKeys };
}
