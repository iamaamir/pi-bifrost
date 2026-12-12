import { inspectDimoutConfig, type DimoutConfig, type DimoutPolicy } from "./modules/dimout/configuration.ts";
import type { EconomicConfig, EconomicDiagnostic, EconomicSnapshot, ReservePolicy } from "./modules/economics/contracts.ts";
import { normalizeEconomicPolicy } from "./modules/economics/normalize.ts";
import { inspectEconomicPolicyStructure, validateEconomicPolicy } from "./modules/economics/policy-validation.ts";
import { reconcileEconomicEvidence, reconcileEconomicSnapshot, type EconomicSnapshotReconciliation } from "./modules/economics/reconciliation.ts";

export type ComposedEconomicConfig = EconomicConfig & { readonly dimout?: DimoutConfig };
export type ComposedEconomicPolicy = ReservePolicy & { readonly dimout?: DimoutConfig };

export function inspectEconomicComposition(
  policy: ComposedEconomicPolicy,
  tiers?: Readonly<Record<string, unknown>>,
): { diagnostics: readonly EconomicDiagnostic[]; dimout?: DimoutPolicy; invalidDimout?: true; invalidDimoutField?: string | undefined } {
  if (policy.dimout === undefined) return validateEconomicPolicy(policy);
  const dimout = inspectDimoutConfig(policy.dimout, policy, tiers);
  const { beforePurpose, missingPurpose, afterPurpose } = inspectEconomicPolicyStructure(policy);
  const diagnostics = [...beforePurpose, ...(missingPurpose && !(dimout.valid && dimout.hasRules) ? [missingPurpose] : []), ...afterPurpose];
  return dimout.valid ? { diagnostics, dimout: dimout.policy } : { diagnostics, invalidDimout: true, invalidDimoutField: dimout.field };
}

export function reconcileComposedEconomics(
  previous: EconomicSnapshot | undefined,
  previousPolicy: ReservePolicy | undefined,
  next: ComposedEconomicConfig | undefined,
  tiers: Readonly<Record<string, unknown>>,
  quarantine?: ReadonlyMap<string, number>,
): EconomicSnapshotReconciliation & { readonly dimout?: DimoutPolicy | undefined } {
  if (next?.dimout === undefined) return reconcileEconomicSnapshot(previous, previousPolicy, next, quarantine);
  const inspection = inspectEconomicComposition(next, tiers);
  if (inspection.invalidDimout || inspection.diagnostics.length) throw new Error("Invalid composed economic policy.");
  const policy = normalizeEconomicPolicy(next);
  const facts = reconcileEconomicEvidence(previous, previousPolicy, { ...policy, ...(next.observations === undefined ? {} : { observations: next.observations }) }, quarantine);
  return { ...facts, policy, historyPolicy: policy, dimout: inspection.dimout };
}
