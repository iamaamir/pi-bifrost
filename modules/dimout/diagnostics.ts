import { identifier, unavailable, type Evidence } from "../diagnostics/report.ts";
import type { EconomicDiagnostic, EconomicSnapshot, ReservePolicy } from "../economics/contracts.ts";
import type { DimoutPolicy } from "./configuration.ts";
import { assessDimoutRule } from "./projection.ts";
import { allowanceScopeReason } from "../economics/allowance-diagnostics.ts";

type Rule = DimoutPolicy["tiers"][string];

/** Shared observed facts; this does not grant routing authority. */
export function inspectDimoutRule(policy: ReservePolicy, snapshot: EconomicSnapshot, tier: string, rule: Rule, now: number, diagnostics: readonly EconomicDiagnostic[]) {
  const fact = assessDimoutRule({ policy, snapshot, now }, rule);
  const acquisitionReason = allowanceScopeReason(diagnostics, rule.scopeRef);
  return { tier, scopeRef: rule.scopeRef, state: fact.state, reason: fact.reason,
    ...(acquisitionReason ? { acquisitionReason } : {}), windowIds: fact.windowIds,
    triggeringWindowIds: fact.pressured.map(({ fact }) => fact.window.id), validUntil: fact.validUntil };
}

/** Legacy inspection keeps its existing wire shape and collection contract. */
export function inspectDimoutFields(dimout: DimoutPolicy | undefined, policy: ReservePolicy | undefined, snapshot: EconomicSnapshot | undefined, now: number, diagnostics: readonly EconomicDiagnostic[]) {
  if (!dimout) return {};
  const rules = dimout.enabled && policy && snapshot ? Object.entries(dimout.tiers).map(([tier, rule]) => {
    const { validUntil: _deadline, ...fields } = inspectDimoutRule(policy, snapshot, tier, rule, now, diagnostics);
    return fields;
  }) : undefined;
  return { dimout: { enabled: dimout.enabled, tierCount: Object.keys(dimout.tiers).length, mode: dimout.mode, modeSource: dimout.modeSource, ...(rules ? { rules } : {}) } };
}

function admittedEconomics(policy: ReservePolicy, snapshot: EconomicSnapshot, diagnostics: readonly EconomicDiagnostic[], scopeRef: string): boolean {
  return policy.sources.length <= 256 && snapshot.signals.length <= 256 && diagnostics.length <= 256 &&
    snapshot.signals.every(signal => signal.windows.length <= 32) && (policy.sourceOrder?.[scopeRef]?.length ?? 0) <= 256;
}

/** Exact-tier evidence; reject oversized inputs without changing assessment. */
export function dimoutEvidence(dimout: DimoutPolicy, policy: ReservePolicy, snapshot: EconomicSnapshot, tier: string, rule: Rule, now: number, diagnostics: readonly EconomicDiagnostic[]): Evidence {
  if (!admittedEconomics(policy, snapshot, diagnostics, rule.scopeRef)) return unavailable("economics", "input_limit");
  const fact = inspectDimoutRule(policy, snapshot, tier, rule, now, diagnostics);
  const acquisition = fact.acquisitionReason;
  return { source: "economics", status: fact.state === "pressure" || fact.state === "healthy" ? "available" : "partial",
    reason: fact.reason, facts: { state: fact.state, mode: dimout.mode, revision: snapshot.revision, validUntil: fact.validUntil,
      ...(acquisition && identifier(acquisition) ? { acquisition } : {}) } };
}
