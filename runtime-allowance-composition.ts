import { publishReportedAllowance, type ReportedAllowanceWindow } from "./modules/economics/publication.ts";
import { matchScope, type DispatchScope } from "./modules/economics/scope.ts";
import type { DimoutPolicy } from "./modules/dimout/configuration.ts";
import { runtimeEconomicSource, isRuntimeEconomicSource, runtimeAllowanceBinding } from "./modules/economics/immutability.ts";
import type { PublishObservationResult, EconomicSnapshot, EconomicSource, ReservePolicy, RuntimeAllowanceBinding } from "./modules/economics/contracts.ts";
import { validateEconomicEvidencePolicy } from "./modules/economics/policy-validation.ts";

/** Runtime sources have no authored names or consumer authority. */
export function registerDimoutRuntimeSources(policy: ReservePolicy | undefined, dimout: DimoutPolicy | undefined, binding: RuntimeAllowanceBinding): ReservePolicy | undefined {
  if (!policy || !dimout?.enabled) return policy;
  if (!validateEconomicEvidencePolicy(policy).valid || hasOtherEconomicConsumers(policy)) return policy;
  return extendRuntimeSources(policy, dimout, binding);
}

function extendRuntimeSources(policy: ReservePolicy, dimout: DimoutPolicy, binding: RuntimeAllowanceBinding): ReservePolicy {
  const sources = [...policy.sources];
  for (const scopeRef of new Set(Object.values(dimout.tiers).map((rule) => rule.scopeRef))) {
    if (!canRegisterRuntimeSource(policy, sources, scopeRef, binding.provider)) continue;
    const id = unusedRuntimeSourceId(sources);
    sources.push(runtimeEconomicSource({ id, scopeRef, authority: "declared" }, binding));
  }
  return sources.length === policy.sources.length ? policy : Object.freeze({ ...policy, sources: Object.freeze(sources) });
}

/** Trusted reported facts only; Economics derives each alias's continuity at atomic commit. */
export function publishDimoutRuntimeEvidence(
  snapshot: EconomicSnapshot, policy: ReservePolicy, dispatch: DispatchScope,
  windows: readonly ReportedAllowanceWindow[], observedAt: number,
): PublishObservationResult {
  let next = snapshot;
  if (hasOtherEconomicConsumers(policy)) {
    return { accepted: false, code: "observation_invalid", snapshot, diagnostics: [] };
  }
  const sources = policy.sources.filter((source) => runtimeSourceMatchesDispatch(policy, source, dispatch));
  for (const source of sources) {
    const result = publishReportedAllowance(next, policy, source, windows, observedAt);
    if (!result.accepted) return { ...result, snapshot };
    next = result.snapshot;
  }
  const accepted = next !== snapshot;
  return { accepted, code: accepted ? "observation_accepted" : "observation_invalid", snapshot: next, diagnostics: [] };
}

function hasOtherEconomicConsumers(policy: ReservePolicy): boolean {
  return !!(policy.admission.length || policy.preference || Object.keys(policy.tierOverrides ?? {}).length);
}

function isProviderScope(policy: ReservePolicy, scopeRef: string, provider: string): boolean {
  const scope = policy.scopes[scopeRef];
  return scope?.kind === "provider" && scope.provider === provider;
}

function canRegisterRuntimeSource(policy: ReservePolicy, sources: readonly EconomicSource[], scopeRef: string, provider: string): boolean {
  if (!isProviderScope(policy, scopeRef, provider) || Object.hasOwn(policy.sourceOrder ?? {}, scopeRef) || sources.length >= 16) return false;
  return !sources.some((source) => source.scopeRef === scopeRef && isRuntimeEconomicSource(source));
}

function unusedRuntimeSourceId(sources: readonly EconomicSource[]): string {
  let id = "bifrost-runtime";
  for (let suffix = 1; sources.some((source) => source.id === id); suffix++) id = `bifrost-runtime-${suffix}`;
  return id;
}

function runtimeSourceMatchesDispatch(policy: ReservePolicy, source: EconomicSource, dispatch: DispatchScope): boolean {
  const binding = runtimeAllowanceBinding(source);
  if (!binding || binding.provider !== dispatch.provider || !isProviderScope(policy, source.scopeRef, binding.provider)) return false;
  return matchScope(policy.scopes[source.scopeRef]!, dispatch, { accountDispatch: false }) === true;
}
