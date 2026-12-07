import { publishReportedAllowance, retireRuntimeEconomicEvidence, type ReportedAllowanceWindow } from "./modules/economics/publication.ts";
import { matchScope, type DispatchScope } from "./modules/economics/scope.ts";
import type { DimoutPolicy } from "./modules/dimout/configuration.ts";
import { runtimeEconomicSource, isRuntimeEconomicSource, runtimeAllowanceBinding, retireRuntimeEconomicSource } from "./modules/economics/immutability.ts";
import type { PublishObservationResult, EconomicSnapshot, EconomicSource, ReservePolicy, RuntimeAllowanceBinding, EconomicDiagnostic } from "./modules/economics/contracts.ts";
import { validateEconomicEvidencePolicy } from "./modules/economics/policy-validation.ts";

/** Runtime sources have no authored names or consumer authority. */
export function registerDimoutRuntimeSources(policy: ReservePolicy | undefined, dimout: DimoutPolicy | undefined, binding: RuntimeAllowanceBinding): ReservePolicy | undefined {
  if (!policy || !dimout?.enabled) return policy;
  if (!validateEconomicEvidencePolicy(policy).valid || hasOtherEconomicConsumers(policy)) return policy;
  return extendRuntimeSources(policy, dimout, binding);
}

function extendRuntimeSources(policy: ReservePolicy, dimout: DimoutPolicy, binding: RuntimeAllowanceBinding): ReservePolicy {
  const sources = [...policy.sources];
  for (const scopeRef of allowanceScopes(dimout)) {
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

function matchesRetirement(source: EconomicSource, provider: string | undefined): boolean {
  const binding = runtimeAllowanceBinding(source);
  return binding !== undefined && (provider === undefined || binding.provider === provider);
}

function retireEvidence(snapshot: EconomicSnapshot | undefined, sources: readonly EconomicSource[], provider: string | undefined): EconomicSnapshot | undefined {
  if (!snapshot) return undefined;
  const prior = provider === undefined ? retireRuntimeEconomicEvidence(snapshot) : snapshot;
  return sources.reduce((next, source) => retireRuntimeEconomicEvidence(next, source), prior);
}

/** Revoke the current runtime sources and their ordering state, preserving authored facts. */
export function retireDimoutRuntimeSources(policy: ReservePolicy | undefined, snapshot: EconomicSnapshot | undefined, provider?: string) {
  const retired = policy?.sources.filter((source) => matchesRetirement(source, provider)) ?? [];
  const next = retireEvidence(snapshot, retired, provider);
  const current = policy && retired.length ? Object.freeze({ ...policy,
    sources: policy.sources.filter((source) => !retired.includes(source)) }) : policy;
  for (const source of retired) retireRuntimeEconomicSource(source);
  return { policy: current, snapshot: next };
}

function hasOtherEconomicConsumers(policy: ReservePolicy): boolean {
  return !!(policy.admission.length || policy.preference || Object.keys(policy.tierOverrides ?? {}).length);
}

function isProviderScope(policy: ReservePolicy, scopeRef: string, provider: string): boolean {
  const scope = policy.scopes[scopeRef];
  return scope?.kind === "provider" && scope.provider === provider;
}

function hasRuntimeSource(sources: readonly EconomicSource[], scopeRef: string): boolean {
  return sources.some((source) => source.scopeRef === scopeRef && isRuntimeEconomicSource(source));
}

function registrationBlocker(policy: ReservePolicy, sources: readonly EconomicSource[], scopeRef: string): string | undefined {
  if (hasOtherEconomicConsumers(policy)) return "allowance.scope_mixed_consumers";
  if (Object.hasOwn(policy.sourceOrder ?? {}, scopeRef)) return "allowance.scope_explicit_source_order";
  if (sources.length >= 16 && !hasRuntimeSource(sources, scopeRef)) return "allowance.scope_source_capacity";
  return undefined;
}

/** Explain known configuration limits, not whether a future response contains allowance data. */
export function runtimeAllowanceScopeBlocker(policy: ReservePolicy, scopeRef: string, supportsProvider: (provider: string) => boolean): string | undefined {
  const scope = policy.scopes[scopeRef];
  if (scope?.kind !== "provider" || !supportsProvider(scope.provider)) return "allowance.scope_unsupported";
  return registrationBlocker(policy, policy.sources, scopeRef);
}

function canRegisterRuntimeSource(policy: ReservePolicy, sources: readonly EconomicSource[], scopeRef: string, provider: string): boolean {
  return isProviderScope(policy, scopeRef, provider) && !registrationBlocker(policy, sources, scopeRef)
    && !hasRuntimeSource(sources, scopeRef);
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

function allowanceScopes(dimout: DimoutPolicy | undefined): string[] {
  return [...new Set(Object.values(dimout?.tiers ?? {}).map((rule) => rule.scopeRef))];
}

function allowanceWarning(code: string, scopeRef?: string): EconomicDiagnostic {
  return { code, severity: "warning", repair: "Check the supported allowance binding and foreground turn, or use valid manual allowance facts.", ...(scopeRef === undefined ? {} : { scopeRef }) };
}

/** Current configuration limits. Preserve the latest attempted acquisition diagnostic for each affected scope. */
export function describeAllowanceScopes(policy: ReservePolicy, dimout: DimoutPolicy, diagnostics: readonly EconomicDiagnostic[], supportsProvider?: (provider: string) => boolean): readonly EconomicDiagnostic[] {
  const existing = diagnostics.filter((item) => !item.code.startsWith("allowance.scope_"));
  const blockers = allowanceScopes(dimout).flatMap((scopeRef) => {
    const code = supportsProvider ? runtimeAllowanceScopeBlocker(policy, scopeRef, supportsProvider) : "allowance.scope_observer_fault";
    return code ? [allowanceWarning(code, scopeRef)] : [];
  });
  return [...existing, ...blockers];
}

/** A terminal attempt may explain a scope but never establishes a quota fact. No separate diagnostic store. */
export function recordAllowanceAttempt(policy: ReservePolicy | undefined, dimout: DimoutPolicy | undefined, diagnostics: readonly EconomicDiagnostic[], code: string | undefined, provider?: string): readonly EconomicDiagnostic[] {
  const scopes: (string | undefined)[] = provider === undefined ? [undefined] : allowanceScopes(dimout).filter((scopeRef) => {
    const scope = policy?.scopes[scopeRef];
    return scope?.kind === "provider" && scope.provider === provider;
  });
  if (!scopes.length) return diagnostics;
  const retained = diagnostics.filter((item) => !item.code.startsWith("allowance.") ||
    (item.scopeRef !== undefined && !scopes.includes(item.scopeRef)));
  return code ? [...scopes.map((scopeRef) => allowanceWarning(code, scopeRef)), ...retained] : retained;
}

/** Configuration blockers take precedence over the last attempt for that scope. */
export function allowanceScopeReason(diagnostics: readonly EconomicDiagnostic[], scopeRef: string): string | undefined {
  return diagnostics.find((item) => item.scopeRef === scopeRef && item.code.startsWith("allowance.scope_"))?.code
    ?? diagnostics.find((item) => item.scopeRef === scopeRef && item.code.startsWith("allowance."))?.code;
}
