import type { EconomicInspectEvidence } from "../../diagnostics.ts";
import type { EconomicDiagnostic, EconomicSnapshot, ReservePolicy } from "../economics/contracts.ts";
import type { DimoutPolicy } from "../dimout/configuration.ts";
import { assessDimoutRule } from "../dimout/projection.ts";
import { allowanceScopeReason } from "../../runtime-allowance-composition.ts";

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
export function inspectDimoutFields(dimout: DimoutPolicy | undefined, policy: ReservePolicy | undefined, snapshot: EconomicSnapshot | undefined, now: number, diagnostics: readonly EconomicDiagnostic[]): Pick<EconomicInspectEvidence, "dimout"> {
  if (!dimout) return {};
  const rules = dimout.enabled && policy && snapshot ? Object.entries(dimout.tiers).map(([tier, rule]) => {
    const { validUntil: _deadline, ...fields } = inspectDimoutRule(policy, snapshot, tier, rule, now, diagnostics);
    return fields;
  }) : undefined;
  return { dimout: { enabled: dimout.enabled, tierCount: Object.keys(dimout.tiers).length, mode: dimout.mode, modeSource: dimout.modeSource, ...(rules ? { rules } : {}) } };
}
