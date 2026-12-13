import { identifier, unavailable, type Evidence } from "../diagnostics/report.ts";
import type { EconomicDiagnostic, EconomicSnapshot, ReservePolicy } from "../economics/contracts.ts";
import type { DimoutPolicy } from "./configuration.ts";
import { assessDimoutRule } from "./projection.ts";
import { allowanceScopeReason } from "../economics/allowance-diagnostics.ts";

type Rule = DimoutPolicy["tiers"][string];
const MAX_DIAGNOSTIC_WINDOWS = 16;

/** Shared observed facts; this does not grant routing authority. */
function inspectDimoutRule(policy: ReservePolicy, snapshot: EconomicSnapshot, tier: string, rule: Rule, now: number, diagnostics: readonly EconomicDiagnostic[]) {
  const fact = assessDimoutRule({ policy, snapshot, now }, rule);
  const acquisitionReason = allowanceScopeReason(diagnostics, rule.scopeRef);
  return { tier, scopeRef: rule.scopeRef, state: fact.state, reason: fact.reason,
    ...(acquisitionReason !== undefined && acquisitionReason !== "" ? { acquisitionReason } : {}), windowIds: fact.windowIds,
    triggeringWindowIds: fact.pressured.map(({ fact }) => fact.window.id), windowFacts: fact.windowFacts, validUntil: fact.validUntil };
}

/** Inspection adds bounded, safe window facts without granting routing authority. */
export function inspectDimoutFields(dimout: DimoutPolicy | undefined, policy: ReservePolicy | undefined, snapshot: EconomicSnapshot | undefined, now: number, diagnostics: readonly EconomicDiagnostic[]) {
  if (!dimout) return {};
  const rules = dimout.enabled && policy && snapshot ? Object.entries(dimout.tiers).map(([tier, rule]) => {
    const { validUntil: _deadline, windowFacts, ...fields } = inspectDimoutRule(policy, snapshot, tier, rule, now, diagnostics);
    return { ...fields, threshold: rule.remainingRatioAtOrBelow,
      windowFacts: windowFacts.slice(0, MAX_DIAGNOSTIC_WINDOWS),
      ...(windowFacts.length > MAX_DIAGNOSTIC_WINDOWS ? { omittedWindowFacts: windowFacts.length - MAX_DIAGNOSTIC_WINDOWS } : {}) };
  }) : undefined;
  return { dimout: { enabled: dimout.enabled, tierCount: Object.keys(dimout.tiers).length, mode: dimout.mode, modeSource: dimout.modeSource, ...(rules ? { rules } : {}) } };
}

function admittedEconomics(policy: ReservePolicy, snapshot: EconomicSnapshot, diagnostics: readonly EconomicDiagnostic[], scopeRef: string): boolean {
  return policy.sources.length <= 256 && snapshot.signals.length <= 256 && diagnostics.length <= 256 &&
    snapshot.signals.every(signal => signal.windows.length <= 32) && (policy.sourceOrder?.[scopeRef]?.length ?? 0) <= 256;
}

interface ReserveEvidence {
  readonly sources: readonly { readonly freshness: string }[];
  readonly diagnostics: readonly { readonly code: string }[];
}

function sourceReason(source: { readonly freshness: string } | undefined): string | undefined {
  if (!source) return undefined;
  if (source.freshness === "missing") return "missing_fact";
  if (source.freshness === "expired") return "stale_fact";
  if (source.freshness === "future") return "invalid_fact";
  return source.freshness;
}

function reserveReason(reserve: ReserveEvidence): string {
  const source = reserve.sources.find(source => source.freshness === "current") ?? reserve.sources[0];
  return reserve.diagnostics[0]?.code ?? sourceReason(source) ?? "missing_fact";
}

/**
 * Status for the legacy economics section, owned by the Dimout projection.
 * @param reserve Reserve sources + diagnostics shown in the section when Dimout rules are unavailable.
 * @public
 */
export function economicsSectionEvidence(
  mode: string,
  dimout: { readonly enabled: boolean; readonly rules?: readonly { readonly state: string; readonly reason: string }[] } | undefined,
  reserve: ReserveEvidence = { sources: [], diagnostics: [] },
): Evidence {
  if (mode === "invalid") return unavailable("economics", "invalid_policy");
  if (mode === "off") return { source: "economics", status: "disabled", facts: { state: "disabled" } };
  const rules = dimout?.enabled === true ? dimout.rules ?? [] : [];
  const state = rules[0]?.state ?? "missing_fact";
  const status = rules.some(rule => rule.state === "pressure" || rule.state === "healthy") ? "available" : "partial";
  const reason = rules[0]?.reason ?? reserveReason(reserve);
  return { source: "economics", status,
    ...(identifier(reason) ? { reason } : { reason: "invalid_fact" }),
    facts: { state: identifier(state) ? state : "invalid_fact" } };
}

/** Exact-tier evidence; reject oversized inputs without changing assessment. */
export function dimoutEvidence(dimout: DimoutPolicy, policy: ReservePolicy, snapshot: EconomicSnapshot, tier: string, rule: Rule, now: number, diagnostics: readonly EconomicDiagnostic[]): Evidence[] {
  if (!admittedEconomics(policy, snapshot, diagnostics, rule.scopeRef)) return [unavailable("economics", "input_limit")];
  const fact = inspectDimoutRule(policy, snapshot, tier, rule, now, diagnostics);
  const acquisition = fact.acquisitionReason;
  const summary: Evidence = { source: "economics", status: fact.state === "pressure" || fact.state === "healthy" ? "available" : "partial",
    reason: fact.reason, facts: { state: fact.state, mode: dimout.mode, revision: snapshot.revision, validUntil: fact.validUntil,
      ...(acquisition !== undefined && acquisition !== "" && identifier(acquisition) ? { acquisition } : {}) } };
  const windows = fact.windowFacts.slice(0, MAX_DIAGNOSTIC_WINDOWS).map((window): Evidence => ({
    source: "economics_window",
    status: "available",
    reason: window.remainingRatio <= rule.remainingRatioAtOrBelow ? "pressure_reached" : "above_threshold",
    sourceObservedAt: window.observedAt,
    facts: { tier, window: window.windowId, remainingRatio: window.remainingRatio,
      threshold: rule.remainingRatioAtOrBelow, validUntil: window.validUntil,
      ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }) },
  }));
  const omitted = fact.windowFacts.length - windows.length;
  if (omitted === 0) return [summary, ...windows];
  return [summary, ...windows, { source: "economics_windows", status: "truncated",
    reason: "window_limit", facts: { omitted } }];
}
