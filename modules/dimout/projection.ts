import { allowanceRatio, allowanceWindowInventory, selectWindowFact, windowEvidenceDeadline } from "../economics/allowance-window-selection.ts";
import { effectiveWindowStamp } from "../economics/immutability.ts";
import { AUTHORITY_RANK } from "../economics/authority.ts";
import type { EconomicSnapshot, ReservePolicy } from "../economics/contracts.ts";
import { matchScope, type DispatchScope, type EconomicHostCapabilities, type EconomicScope } from "../economics/scope.ts";
import type { DimoutPolicy } from "./configuration.ts";

export type DimoutIntent = "automatic_classified_tier" | "bypass";

type NeutralReason = "disabled" | "unconfigured_tier" | "bypassed_origin" | "fallback_tier" | "missing_fact"
  | "stale_fact" | "conflicting_fact" | "invalid_fact" | "unsupported_fact" | "insufficient_authority"
  | "above_threshold" | "no_pressured_candidate" | "no_eligible_alternative" | "invalid_projection";

/** Internal evidence from this exact evaluation; public decision summaries
 * intentionally do not expose it. Deadline is exclusive and conservative.
 */
export interface DimoutObservationEvidence {
  readonly evaluatedAt: number;
  readonly scopeRef: string;
  readonly windowId: string;
  readonly periodId: string;
  readonly periodSequence: number;
  readonly sourceId: string;
  readonly revision: number;
  readonly authority: Rule["minimumAuthority"];
  readonly observedAt: number;
  readonly oldestObservedAt: number;
  readonly ratio: number;
  readonly threshold: number;
  readonly validUntil: number;
  readonly triggeringWindowIds?: readonly string[];
}

export type DimoutProjection =
  | { readonly status: "neutral"; readonly reason: NeutralReason }
  | { readonly status: "would_prefer" | "preferred"; readonly reason: "pressure_reached"; readonly modelKeys: readonly string[]; readonly evidence?: DimoutObservationEvidence };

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
const host: EconomicHostCapabilities = { accountDispatch: false };

function neutral(reason: NeutralReason): DimoutProjection {
  return { status: "neutral", reason };
}

function neutralFactReason(reason: string): NeutralReason {
  if (reason === "missing_fact" || reason === "stale_fact") return reason;
  return reason === "period_conflict" || reason === "source_conflict" ? "conflicting_fact" : "invalid_fact";
}

type PressureFact = { fact: Exclude<ReturnType<typeof selectWindowFact>, string>; ratio: number; validUntil: number };

export interface DimoutFactAssessment {
  readonly state: "pressure" | "healthy" | "incomplete" | "inactive";
  readonly reason: NeutralReason | "pressure_reached";
  readonly pressured: readonly PressureFact[];
  readonly available: number;
  readonly windowIds: readonly string[];
  readonly windowFacts: readonly {
    readonly windowId: string;
    readonly remainingRatio: number;
    readonly observedAt: number;
    readonly validUntil: number;
    readonly resetsAt?: number;
  }[];
  readonly validUntil: number;
}

/** Rule facts, independent of route permission, pool membership and alternatives. */
export function assessDimoutRule(input: Pick<PressureInput, "policy" | "snapshot" | "now">, rule: Rule): DimoutFactAssessment {
  const scope = input.policy.scopes[rule.scopeRef];
  if (rule.windowId !== undefined) {
    return assessWindows(input, rule, scope, [rule.windowId], true);
  }
  const inventory = allowanceWindowInventory(input.snapshot, input.policy, rule.scopeRef);
  return assessWindows(input, rule, scope, inventory.windowIds, inventory.known);
}

function assessmentState(pressure: number, available: number, incomplete: boolean): DimoutFactAssessment["state"] {
  if (pressure) return "pressure";
  if (!available) return "inactive";
  return incomplete ? "incomplete" : "healthy";
}

function assessWindows(input: Pick<PressureInput, "policy" | "snapshot" | "now">, rule: Rule, scope: EconomicScope | undefined, windowIds: readonly string[], known: boolean): DimoutFactAssessment {
  const { facts, firstReason } = assessedWindowFacts(input, rule, scope, windowIds);
  const available = facts.length;
  const pressured = facts.filter((result) => result.ratio <= rule.remainingRatioAtOrBelow);
  const validUntil = Math.min(8.64e15, ...facts.map((result) => result.validUntil));
  const incomplete = firstReason !== undefined || (rule.windowId === undefined && !known);
  const state = assessmentState(pressured.length, available, incomplete);
  const windowFacts = facts.map(({ fact, ratio, validUntil }) => ({
    windowId: fact.window.id,
    remainingRatio: ratio,
    observedAt: effectiveWindowStamp(fact.signal, fact.window).observedAt,
    validUntil,
    ...(fact.window.resetsAt === undefined ? {} : { resetsAt: fact.window.resetsAt }),
  }));
  return { state, reason: assessmentReason(pressured.length, firstReason, state),
    pressured, available, windowIds, windowFacts, validUntil: available ? validUntil : input.now };
}

function assessedWindowFacts(input: Pick<PressureInput, "policy" | "snapshot" | "now">, rule: Rule, scope: EconomicScope | undefined, windowIds: readonly string[]) {
  const facts: PressureFact[] = [];
  let firstReason: NeutralReason | undefined;
  for (const windowId of windowIds) {
    const result = assessWindow(input, rule, scope, windowId);
    if (typeof result === "string") {
      if (firstReason === undefined) firstReason = result;
    } else {
      facts.push(result);
    }
  }
  return { facts, firstReason };
}


function assessmentReason(pressuredCount: number, firstReason: NeutralReason | undefined, state: DimoutFactAssessment["state"]): NeutralReason | "pressure_reached" {
  if (pressuredCount > 0) return "pressure_reached";
  if (firstReason !== undefined) return firstReason;
  return state === "healthy" ? "above_threshold" : "missing_fact";
}

function factRejection(fact: PressureFact["fact"], rule: Rule, now: number): NeutralReason | undefined {
  if (AUTHORITY_RANK[fact.authority] < AUTHORITY_RANK[rule.minimumAuthority]) return "insufficient_authority";
  if (rule.maxAgeMs !== undefined && now - fact.oldestObservedAt > rule.maxAgeMs) return "stale_fact";
  return undefined;
}

function assessWindow(input: Pick<PressureInput, "policy" | "snapshot" | "now">, rule: Rule, scope: EconomicScope | undefined, windowId: string): PressureFact | NeutralReason {
  if (!scope || scope.kind === "account") return "unsupported_fact";
  const fact = selectWindowFact(input.snapshot, input.policy, rule.scopeRef, windowId, input.now);
  if (typeof fact === "string") return neutralFactReason(fact);
  const rejection = factRejection(fact, rule, input.now);
  if (rejection) return rejection;
  const ratio = allowanceRatio(fact.window);
  if (ratio === undefined || !Number.isFinite(ratio)) return "invalid_fact";
  return { fact, ratio, validUntil: Math.min(windowEvidenceDeadline(input.snapshot, rule.scopeRef, windowId, input.now),
    fact.oldestObservedAt + (rule.maxAgeMs ?? 8.64e15) + 1) };
}

/** Scope membership permits a preference only; hard eligibility stays with the resolver. */
export function allowsAlternativeScope(match: ReturnType<typeof matchScope>, allowSameScope?: boolean): boolean {
  return match === false || (match === true && allowSameScope === true);
}

function scanPool(candidates: readonly DispatchScope[], rule: Rule, scope: EconomicScope) {
  const allowed = new Set(rule.alternatives);
  const modelKeys: string[] = [];
  let pressured = false;
  for (const candidate of candidates) {
    const match = matchScope(scope, candidate, host);
    if (match === true) pressured = true;
    if (!allowsAlternativeScope(match, rule.allowSameScope)) continue;
    if (allowed.delete(candidate.model)) modelKeys.push(candidate.model);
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
  const { pressured, modelKeys } = scanPool(input.candidates, rule, scope);
  if (!pressured) return neutral("no_pressured_candidate");
  const assessment = assessDimoutRule(input, rule);
  if (assessment.reason !== "pressure_reached") return neutral(assessment.reason);
  if (!modelKeys.length) return neutral("no_eligible_alternative");
  if (input.policy.mode === "policy" && input.dimout.mode === "policy") return { status: "preferred", reason: "pressure_reached", modelKeys };
  const pressure = assessment.pressured[0];
  // reason "pressure_reached" guarantees a non-empty pressured list; guard only narrows the indexed access.
  if (!pressure) return neutral("invalid_projection");
  const evidence = observationEvidence(input, rule, pressure);
  return { status: "would_prefer", reason: "pressure_reached", modelKeys, evidence: rule.windowId === undefined
    ? { ...evidence, triggeringWindowIds: assessment.pressured.map(({ fact }) => fact.window.id), validUntil: assessment.validUntil } : evidence };
}

function observationEvidence(input: PressureInput, rule: Rule, pressure: PressureFact): DimoutObservationEvidence {
  const { fact, ratio } = pressure;
  const stamp = effectiveWindowStamp(fact.signal, fact.window);
  return {
    evaluatedAt: input.now, scopeRef: rule.scopeRef, windowId: fact.window.id,
    periodId: fact.window.period.id, periodSequence: fact.window.period.sequence,
    sourceId: fact.signal.sourceId, revision: stamp.revision, authority: fact.authority,
    observedAt: stamp.observedAt, oldestObservedAt: fact.oldestObservedAt, ratio, threshold: rule.remainingRatioAtOrBelow,
    validUntil: pressure.validUntil,
  };
}
