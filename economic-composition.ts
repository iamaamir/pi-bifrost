import { publishSparseEconomicEvidence } from "./modules/economics/publication.ts";
import { matchScope, type DispatchScope } from "./modules/economics/scope.ts";
import { inspectDimoutConfig, type DimoutConfig, type DimoutPolicy } from "./modules/dimout/configuration.ts";
import { runtimeEconomicSource, isRuntimeEconomicSource } from "./modules/economics/immutability.ts";
import type { AllowanceWindow, PublishObservationResult, EconomicConfig, EconomicDiagnostic, EconomicSnapshot, EconomicSource, ReservePolicy } from "./modules/economics/contracts.ts";
import { normalizeEconomicPolicy } from "./modules/economics/normalize.ts";
import { inspectEconomicPolicyStructure, validateEconomicEvidencePolicy, validateEconomicPolicy } from "./modules/economics/policy-validation.ts";
import { reconcileEconomicEvidence, reconcileEconomicSnapshot, type EconomicSnapshotReconciliation } from "./modules/economics/reconciliation.ts";

export type ComposedEconomicConfig = EconomicConfig & { readonly dimout?: DimoutConfig };
export type ComposedEconomicPolicy = ReservePolicy & { readonly dimout?: DimoutConfig };

export function inspectEconomicComposition(
  policy: ComposedEconomicPolicy,
  tiers?: Readonly<Record<string, unknown>>,
): { diagnostics: readonly EconomicDiagnostic[]; dimout?: DimoutPolicy; invalidDimout?: true; invalidDimoutField?: string } {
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
): EconomicSnapshotReconciliation & { readonly dimout?: DimoutPolicy } {
  if (next?.dimout === undefined) return reconcileEconomicSnapshot(previous, previousPolicy, next, quarantine);
  const inspection = inspectEconomicComposition(next, tiers);
  if (inspection.invalidDimout || inspection.diagnostics.length) throw new Error("Invalid composed economic policy.");
  const policy = normalizeEconomicPolicy(next)!;
  const facts = reconcileEconomicEvidence(previous, previousPolicy, { ...policy, observations: next.observations }, quarantine);
  return { ...facts, policy, historyPolicy: policy, dimout: inspection.dimout };
}

/** Runtime sources have no authored names or consumer authority. */
export function registerDimoutRuntimeSources(policy: ReservePolicy | undefined, dimout: DimoutPolicy | undefined): ReservePolicy | undefined {
  if (!policy || !dimout?.enabled) return policy;
  if (!validateEconomicEvidencePolicy(policy).valid || hasOtherEconomicConsumers(policy)) return policy;
  return extendRuntimeSources(policy, dimout);
}

function extendRuntimeSources(policy: ReservePolicy, dimout: DimoutPolicy): ReservePolicy {
  const sources = [...policy.sources];
  for (const scopeRef of new Set(Object.values(dimout.tiers).map((rule) => rule.scopeRef))) {
    if (!canRegisterRuntimeSource(policy, sources, scopeRef)) continue;
    const id = unusedRuntimeSourceId(sources);
    sources.push(runtimeEconomicSource({ id, scopeRef, authority: "declared" }));
  }
  return sources.length === policy.sources.length ? policy : Object.freeze({ ...policy, sources: Object.freeze(sources) });
}

/** Trusted normalized facts only; aliases commit together against the latest snapshot, without await. */
export function publishDimoutRuntimeEvidence(
  snapshot: EconomicSnapshot, policy: ReservePolicy, dispatch: DispatchScope,
  windows: readonly AllowanceWindow[], observedAt: number, revision: number,
): PublishObservationResult {
  let next = snapshot;
  if (hasOtherEconomicConsumers(policy)) {
    return { accepted: false, code: "observation_invalid", snapshot, diagnostics: [] };
  }
  const sources = policy.sources.filter((source) => runtimeSourceMatchesDispatch(policy, source, dispatch));
  for (const source of sources) {
    const result = publishSparseEconomicEvidence(next, policy, {
      sourceId: source.id, scopeRef: source.scopeRef, billing: "unknown", observedAt,
      expiresAt: observedAt + 120_000, revision, windows,
    });
    if (!result.accepted) return { ...result, snapshot };
    next = result.snapshot;
  }
  const accepted = next !== snapshot;
  return { accepted, code: accepted ? "observation_accepted" : "observation_invalid", snapshot: next, diagnostics: [] };
}

function hasOtherEconomicConsumers(policy: ReservePolicy): boolean {
  return !!(policy.admission.length || policy.preference || Object.keys(policy.tierOverrides ?? {}).length);
}

function isCodexProviderScope(policy: ReservePolicy, scopeRef: string): boolean {
  const scope = policy.scopes[scopeRef];
  return scope?.kind === "provider" && scope.provider === "openai-codex";
}

function canRegisterRuntimeSource(policy: ReservePolicy, sources: readonly EconomicSource[], scopeRef: string): boolean {
  if (!isCodexProviderScope(policy, scopeRef) || Object.hasOwn(policy.sourceOrder ?? {}, scopeRef) || sources.length >= 16) return false;
  return !sources.some((source) => source.scopeRef === scopeRef && isRuntimeEconomicSource(source));
}

function unusedRuntimeSourceId(sources: readonly EconomicSource[]): string {
  let id = "bifrost-runtime";
  for (let suffix = 1; sources.some((source) => source.id === id); suffix++) id = `bifrost-runtime-${suffix}`;
  return id;
}

function runtimeSourceMatchesDispatch(policy: ReservePolicy, source: EconomicSource, dispatch: DispatchScope): boolean {
  if (!isRuntimeEconomicSource(source) || !isCodexProviderScope(policy, source.scopeRef)) return false;
  return matchScope(policy.scopes[source.scopeRef]!, dispatch, { accountDispatch: false }) === true;
}
