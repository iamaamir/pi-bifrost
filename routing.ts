import { schemaVersionAtLeast } from "./schema-version.ts";
import { getCircuitState, type ReliabilityConfig, type ReliabilityState } from "./reliability.ts";
import { isGenerativeModel } from "./virtual-model.ts";
import { evaluateReserves, type EconomicSnapshot, type ReserveEvaluation, type ReservePolicy } from "./economic-signals.ts";
import { projectBillingPreference, type BillingPreferenceProjection } from "./economic-preferences.ts";
import type { DimoutPolicy } from "./modules/dimout/configuration.ts";
import { projectDimout, type DimoutIntent, type DimoutProjection } from "./modules/dimout/projection.ts";
import { affinityObservationEnabled, type AffinityMode, type PiAffinityModeSource } from "./modules/affinity/mode.ts";
import { observeAffinity, type AffinityAnchor } from "./modules/affinity/observation.ts";
import { decideAffinityRetention, type AffinityRouteObservation } from "./modules/affinity/retention.ts";
import { checkProviderScope, compileRoutingScope, type CompiledRoutingScope, type RoutingScope, type RoutingScopeOrigin } from "./routing-scope.ts";
import {
  modelContextSize as measureContextSize,
  modelCost as measureCost,
  modelInputCost as measureInputCost,
  modelOutputCost as measureOutputCost,
  selectModel as selectFromPool,
  type RoutingStrategy,
} from "./modules/strategies/selection.ts";

// The built-in selection contract lives in the strategies capability. The
// metric accessors and `selectModel` stay declared here over
// `RoutingModelBase`, so the published signatures compiled consumers import do
// not change with the capability's wider structural input; the generic keeps
// the caller's candidate type (and its extra fields) through inference.
// #355 keeps this type re-export: the packed consumer test imports it from
// `pi-bifrost/dist/router/routing.js` to pin the `selectModel` signature.
export type { RoutingStrategy };

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function defineOptionalValue(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function costPart(model: RoutingModelBase, key: "input" | "output"): number {
  const cost: unknown = model.cost;
  if (typeof cost !== "object" || cost === null) return 0;
  const value: unknown = Reflect.get(cost, key);
  return typeof value === "number" ? value : 0;
}

/**
 * Pick one candidate for the configured strategy. Thin host-typed delegate to
 * the capability's `selectModel`; the body is not duplicated here.
 */
export function selectModel<M extends RoutingModelBase>(
  candidates: M[],
  strategy: RoutingStrategy,
  random: () => number = Math.random,
): M | undefined {
  return selectFromPool(candidates, strategy, random);
}

/** Sum of input + output token costs per 1M tokens. Does not include cache read/write costs. */
export function modelCost(model: RoutingModelBase): number {
  return measureCost(model);
}

/** Input token cost only. */
export function modelInputCost(model: RoutingModelBase): number {
  return measureInputCost(model);
}

/** Output token cost only. */
export function modelOutputCost(model: RoutingModelBase): number {
  return measureOutputCost(model);
}

/** Context window size. */
export function modelContextSize(model: RoutingModelBase): number {
  return measureContextSize(model);
}

/**
 * Provider-neutral structural model used by the routing policy. Hosts adapt
 * their model objects to this shape; extra host fields are allowed and
 * preserved through generic inference for host callers.
 */
export interface RoutingModelBase {
  /** Host transport discriminator; hosts may use it to exclude special entries. */
  readonly api?: string;
  readonly type?: string;
  readonly provider: string;
  readonly id: string;
  readonly cost: { input: number; output: number };
  readonly contextWindow: number;
}

export interface RoutingModelRegistry<M extends RoutingModelBase = RoutingModelBase> {
  find(provider: string, modelId: string): M | undefined;
  getAvailable(): M[];
}

export interface RoutingHostContext<M extends RoutingModelBase = RoutingModelBase> {
  modelRegistry: RoutingModelRegistry<M>;
}

export function modelKey(model: RoutingModelBase | undefined): string {
  if (!model) return "none";
  return `${model.provider}/${model.id}`;
}

export function findOneModel<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  pattern: string,
): M | undefined {
  if (pattern.length === 0) return undefined;

  if (pattern.includes("/")) {
    const parts = pattern.split("/");
    const provider = parts[0];
    if (provider === undefined) return undefined;
    const id = parts.slice(1).join("/");
    const model = ctx.modelRegistry.find(provider, id);
    return isGenerativeModel(model) ? model : undefined;
  }

  const lower = pattern.toLowerCase();
  const available = ctx.modelRegistry.getAvailable();
  return available.find((m) => isGenerativeModel(m) && modelLowerMatches(m, lower));
}

/** Lowercased id/provider for a model, computed once per model object.
 * Invariant: id/provider are immutable per object identity — registry
 * refresh produces new objects (same assumption as cache.ts entry memo). */
interface ModelLowerMeta {
  readonly lowerId: string;
  readonly lowerProvider: string;
}

const modelLowerCache = new WeakMap<RoutingModelBase, ModelLowerMeta>();

function modelLowerMeta(m: RoutingModelBase): ModelLowerMeta {
  let meta = modelLowerCache.get(m);
  if (!meta) {
    meta = { lowerId: m.id.toLowerCase(), lowerProvider: m.provider.toLowerCase() };
    modelLowerCache.set(m, meta);
  }
  return meta;
}

function modelLowerMatches(m: RoutingModelBase, lower: string): boolean {
  const meta = modelLowerMeta(m);
  return meta.lowerId.includes(lower) || meta.lowerProvider.includes(lower);
}

export type CandidateDiscoveryExclusion = {
  readonly model: string;
  readonly reason: "virtual_model" | "classifier_model";
};

export type UnresolvedCandidatePattern = {
  readonly pattern: string;
  readonly reason: "model_unavailable" | "pattern_unavailable";
};

function findCandidatePool<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  pattern: string | string[] | undefined,
): {
  readonly candidates: M[];
  readonly exclusions: readonly CandidateDiscoveryExclusion[];
  readonly unresolved: readonly UnresolvedCandidatePattern[];
} {
  if (pattern === undefined || (typeof pattern === "string" && pattern.length === 0)) return { candidates: [], exclusions: [], unresolved: [] };

  const candidates: M[] = [];
  const exclusions: CandidateDiscoveryExclusion[] = [];
  const unresolved: UnresolvedCandidatePattern[] = [];
  const seen = new Set<string>();
  const seenExclusions = new Set<string>();
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  // Resolve once — avoid N getAvailable() calls for N substring patterns.
  const available = ctx.modelRegistry.getAvailable();
  const recordModel = (model: M): void => {
    const key = modelKey(model);
    if (isGenerativeModel(model)) {
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(model);
      }
      return;
    }
    if (!seenExclusions.has(key)) {
      seenExclusions.add(key);
      exclusions.push({ model: key, reason: model.type === "classifier" ? "classifier_model" : "virtual_model" });
    }
  };

  for (const p of patterns) {
    if (p.includes("/")) {
      const separator = p.indexOf("/");
      const model = ctx.modelRegistry.find(p.slice(0, separator), p.slice(separator + 1));
      if (model) recordModel(model);
      else unresolved.push({ pattern: p, reason: "model_unavailable" });
      continue;
    }
    const lower = p.toLowerCase();
    let matched = false;
    for (const model of available) {
      if (!modelLowerMatches(model, lower)) continue;
      matched = true;
      recordModel(model);
    }
    if (!matched) unresolved.push({ pattern: p, reason: "pattern_unavailable" });
  }

  return { candidates, exclusions, unresolved };
}

export function findCandidates<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  pattern: string | string[] | undefined,
): M[] {
  return findCandidatePool(ctx, pattern).candidates;
}

/**
 * Whether the keep-last-model path may still dispatch `lastPhysicalKey`.
 *
 * That path exists to reuse a model that was working and is still configured.
 * A model the sign-in check excluded is neither: re-sending to it spends the
 * request the exclusion was meant to prevent, so exclusion wins over "it was
 * last time's model". An absent last model means there is no path to allow.
 */
export function lastModelFallbackAllowed<M extends RoutingModelBase>(input: {
  lastPhysical: M | undefined;
  candidates: readonly M[];
  excludedBySignIn?: (candidate: M) => boolean | undefined;
}): boolean {
  if (input.lastPhysical === undefined) return false;
  if (input.excludedBySignIn?.(input.lastPhysical) === true) return false;
  const key = modelKey(input.lastPhysical);
  return input.candidates.some((candidate) => modelKey(candidate) === key);
}

export function resolveModel<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  pattern: string | string[] | undefined,
  strategy: RoutingStrategy,
): M | undefined {
  return selectModel(findCandidates(ctx, pattern), strategy);
}

export interface SkippedCandidate {
  key: string;
  reason: "open_circuit" | "trial_active" | "provider_not_allowed" | "sign_in_unavailable" | "request_attempted";
  openUntil?: number;
  /** Which hard provider restriction rejected this candidate. */
  scope?: RoutingScopeOrigin;
}

export interface HealthyModelResolution<M extends RoutingModelBase = RoutingModelBase> {
  selected: M | undefined;
  candidates: M[];
  healthyCandidates: M[];
  /** Strategy pool after advisory/opt-in billing preference; never an exclusion list. */
  selectionCandidates?: M[];
  billingPreference?: BillingPreferenceProjection;
  dimout?: DimoutProjection;
  skipped: SkippedCandidate[];
  discoveryExclusions: readonly CandidateDiscoveryExclusion[];
  unresolvedPatterns: readonly UnresolvedCandidatePattern[];
  economic?: readonly EconomicCandidateEvaluation[];
}

export interface EconomicCandidateEvaluation {
  readonly key: string;
  readonly evaluation: ReserveEvaluation;
}

export interface EconomicRouteContext {
  readonly snapshot: EconomicSnapshot;
  readonly policy: ReservePolicy;
  readonly requestedTier: string;
  readonly now: number;
  /** Direct model/utility requests retain host semantics and bypass soft preference. */
  readonly preferenceBypassed?: boolean | undefined;
  readonly dimout?: DimoutPolicy | undefined;
  readonly dimoutIntent?: DimoutIntent | undefined;
}

function billingPool<M extends RoutingModelBase>(
  healthyCandidates: M[],
  economic: (EconomicRouteContext & { readonly evaluatedTier: string }) | undefined,
): { candidates: M[]; billingPreference?: BillingPreferenceProjection } {
  if (economic?.policy.preference === undefined || economic.preferenceBypassed === true) {
    return { candidates: healthyCandidates };
  }
  const projection = projectBillingPreference({
    candidates: healthyCandidates.map((candidate) => ({ model: modelKey(candidate), provider: candidate.provider })),
    preferredClass: economic.policy.preference.billingClass,
    snapshot: economic.snapshot,
    policy: economic.policy,
    now: economic.now,
    hostCapabilities: { accountDispatch: false },
  });
  if (projection.mode !== "policy" || projection.preferredCount === 0) {
    return { candidates: healthyCandidates, billingPreference: projection };
  }
  const selectionKeys = new Set(projection.selectionModelKeys);
  return { candidates: healthyCandidates.filter((candidate) => selectionKeys.has(modelKey(candidate))), billingPreference: projection };
}

function selectFromHealthyPool<M extends RoutingModelBase>(
  healthyCandidates: M[],
  strategy: RoutingStrategy,
  random: () => number,
  economic: (EconomicRouteContext & { readonly evaluatedTier: string }) | undefined,
): Pick<HealthyModelResolution<M>, "selected" | "selectionCandidates" | "billingPreference" | "dimout"> {
  // Billing-only bypass belongs to billingPool: pressure-only policies still reach projection.
  const { candidates, billingPreference } = billingPool(healthyCandidates, economic);
  const dimout = economic?.dimout ? projectDimout({
    ...economic, dimout: economic.dimout,
    ...(economic.dimoutIntent === undefined ? {} : { intent: economic.dimoutIntent }),
    candidates: candidates.map((candidate) => ({ model: modelKey(candidate), provider: candidate.provider })),
  }) : undefined;
  const preferred = dimout?.status === "preferred";
  const subset = preferred ? pressureSubset(candidates, dimout.modelKeys) : undefined;
  const selectionCandidates = subset ?? candidates;
  const appliedDimout: DimoutProjection | undefined = preferred && !subset ? { status: "neutral", reason: "invalid_projection" } : dimout;
  return {
    selected: selectModel(selectionCandidates, strategy, random), selectionCandidates,
    ...(billingPreference ? { billingPreference } : {}), ...(appliedDimout ? { dimout: appliedDimout } : {}),
  };
}

function pressureSubset<M extends RoutingModelBase>(candidates: M[], permitted: readonly string[]): M[] | undefined {
  const allowed = new Set(permitted);
  if (!allowed.size || allowed.size !== permitted.length) return undefined;
  const filtered: M[] = [];
  for (const candidate of candidates) {
    const key = modelKey(candidate);
    if (!allowed.has(key)) continue;
    if (key !== permitted[filtered.length]) return undefined;
    filtered.push(candidate);
  }
  return filtered.length === permitted.length ? filtered : undefined;
}

export interface RoutedModelResolution<M extends RoutingModelBase = RoutingModelBase> {
  requestedTier: string;
  selectedTier?: string;
  fallbackTier?: string;
  selected: M | undefined;
  strategy: RoutingStrategy;
  skipped: SkippedCandidate[];
  fallbackReason?: "requested_tier_unhealthy" | "requested_tier_unavailable" | "requested_tier_excluded" | "requested_tier_provider_excluded" | "sign_in_unavailable" | "all_tiers_exhausted" | "request_candidates_exhausted";
  primary: HealthyModelResolution<M>;
  fallback?: HealthyModelResolution<M>;
  /** Ordered pools attempted when an explicit tierPolicies boundary is active. */
  attemptedTiers?: readonly RoutedTierAttempt<M>[];
  explicitBoundary?: boolean;
  affinityObservation?: AffinityRouteObservation;
}

export interface RoutedTierAttempt<M extends RoutingModelBase = RoutingModelBase> {
  tier: string;
  strategy: RoutingStrategy;
  pattern: string | string[] | undefined;
  resolution: HealthyModelResolution<M>;
}

export interface TierResolutionOptions {
  requestedTier: string;
  requestedPattern: string | string[] | undefined;
  requestedStrategy: RoutingStrategy;
  defaultTier?: string;
  defaultPattern?: string | string[] | undefined;
  defaultStrategy?: RoutingStrategy;
}

export interface AffinityRoutingContext {
  /** Caller-supplied origin; intrinsic route origins take precedence. */
  readonly targetOrigin?: string;
  readonly intrinsicOrigin?: string;
  readonly anchor?: AffinityAnchor;
  /** Pi adapter effective mode. Pure resolver callers continue to use config.affinity only. */
  readonly effectiveMode?: AffinityMode;
  readonly modeSource?: PiAffinityModeSource;
}

export interface TierResolutionConfig {
  schemaVersion?: number;
  tierPolicies?: Record<string, { fallbackTiers?: string[] }> | undefined;
  models?: Record<string, string | string[]> | undefined;
  default?: string;
  strategy?: RoutingStrategy;
  categoryStrategies?: Record<string, RoutingStrategy> | undefined;
  affinity?: { mode: AffinityMode; providerAdvisory?: boolean };
  /** Hard provider allowlists; absent preserves legacy behavior. */
  routingScope?: RoutingScope;
}

/** Hard provider scope applied to one pool evaluation. */
export interface RouteScopeContext {
  readonly scope: CompiledRoutingScope;
  /** Tier whose pool is being evaluated, which may be a fallback tier. */
  readonly evaluatedTier: string;
}

export interface ConfiguredTierResolution<M extends RoutingModelBase = RoutingModelBase> {
  options: TierResolutionOptions;
  resolution: RoutedModelResolution<M>;
}

/** Compose configured tier pools and strategies identically for preview and runtime routes. */
export function buildTierResolutionOptions(
  tier: string,
  config: {
    models?: Record<string, string | string[]> | undefined;
    categoryStrategies?: Record<string, RoutingStrategy> | undefined;
    strategy?: RoutingStrategy;
    default?: string;
  },
): TierResolutionOptions {
  const requestedStrategy = getStrategy(config.categoryStrategies, config.strategy, tier);
  const defaultTier = config.default;
  const hasDefaultTier = defaultTier !== undefined && defaultTier.length > 0;
  return {
    requestedTier: tier,
    requestedPattern: config.models?.[tier] ?? tier,
    requestedStrategy,
    ...(defaultTier !== undefined ? { defaultTier } : {}),
    ...(hasDefaultTier
      ? { defaultPattern: config.models?.[defaultTier] ?? defaultTier }
      : {}),
    defaultStrategy: hasDefaultTier
      ? getStrategy(config.categoryStrategies, config.strategy, defaultTier)
      : requestedStrategy,
  };
}

function resolveDefaultRoute<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  options: TierResolutionOptions,
  reliabilityState: ReliabilityState | undefined,
  reliabilityConfig: ReliabilityConfig | undefined,
  routeNow: number,
  economicContext: EconomicRouteContext | undefined,
  random: (() => number) | undefined,
  scope: CompiledRoutingScope | undefined,
  excludedBySignIn: ((candidate: M) => boolean) | undefined,
  excludedRequestModels: ReadonlySet<string> | undefined,
): RoutedModelResolution<M> {
  return resolveModelWithFallback(ctx, {
    ...options,
    ...(reliabilityState === undefined ? {} : { reliabilityState }),
    ...(reliabilityConfig === undefined ? {} : { reliabilityConfig }),
    now: routeNow,
    ...(economicContext === undefined ? {} : { economic: economicContext }),
    ...(random === undefined ? {} : { random }),
    ...(scope === undefined ? {} : { scope }),
    ...(excludedBySignIn === undefined ? {} : { excludedBySignIn }),
    ...(excludedRequestModels === undefined ? {} : { excludedRequestModels }),
  });
}

function affinityTargetPool<M extends RoutingModelBase>(resolution: RoutedModelResolution<M>): HealthyModelResolution<M> {
  const attemptedTarget = resolution.attemptedTiers?.find((attempt) => attempt.resolution.selected !== undefined)
    ?? resolution.attemptedTiers?.at(-1);
  return attemptedTarget?.resolution
    ?? (resolution.selected && resolution.selectedTier === resolution.requestedTier
      ? resolution.primary
      : resolution.fallback ?? resolution.primary);
}

function observeWithRetention<M extends RoutingModelBase>(
  resolution: RoutedModelResolution<M>,
  config: TierResolutionConfig,
  affinity: AffinityRoutingContext,
  affinityMode: AffinityMode,
  routeNow: number,
): void {
  const targetPool = affinityTargetPool(resolution);
  const targetOrigin = affinity.intrinsicOrigin ?? affinity.targetOrigin ?? "automatic";
  const selectionCandidates = targetPool.selectionCandidates ?? targetPool.healthyCandidates;
  const eligibleModelKeys = selectionCandidates.map(modelKey);
  const strategyWinner = resolution.selected ? modelKey(resolution.selected) : undefined;
  const hasStrategyWinner = hasText(strategyWinner);
  let observation: ReturnType<typeof observeAffinity>;
  try {
    observation = observeAffinity({
      targetOrigin,
      eligibleModelKeys,
      ...(hasStrategyWinner ? { baseStrategyWinner: strategyWinner } : {}),
      ...(affinity.anchor !== undefined ? { anchor: affinity.anchor } : {}),
      snapshotAsOf: routeNow,
      ...(config.affinity?.providerAdvisory === true ? { includeSameProviderAdvisory: true } : {}),
    });
  } catch {
    observation = Object.freeze({ version: 1, status: "not_applicable", snapshotAsOf: routeNow });
  }
  // Read the anchor only from validated observation facts. A rejected anchor
  // must not be inspected again after the observation's error boundary.
  const retentionAnchorModelKey = observation.status === "not_applicable" ? undefined : observation.anchor?.modelKey;
  const retention = decideAffinityRetention({
    mode: affinityMode,
    observation,
    ...(retentionAnchorModelKey !== undefined ? { anchorModelKey: retentionAnchorModelKey } : {}),
    eligibleModelKeys,
    ...(hasStrategyWinner ? { strategyWinner } : {}),
  });
  if (retention.retainedModelKey !== undefined) {
    const retainedModel = selectionCandidates.find((candidate) => modelKey(candidate) === retention.retainedModelKey);
    if (retainedModel) {
      resolution.selected = retainedModel;
      targetPool.selected = retainedModel;
    }
  }
  resolution.affinityObservation = Object.freeze({
    ...observation,
    mode: affinityMode,
    ...(affinity.modeSource !== undefined ? { modeSource: affinity.modeSource } : {}),
    selection: retention.selection,
    ...(hasStrategyWinner ? { strategyWinner } : {}),
    ...(resolution.selected ? { selectedModel: modelKey(resolution.selected) } : {}),
    ...(resolution.selectedTier !== undefined && resolution.selectedTier.length > 0 ? { selectedTier: resolution.selectedTier } : {}),
  });
}

/** Resolve a configured tier and return the exact options used for explanation. */
export function resolveConfiguredTier<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  tier: string,
  config: TierResolutionConfig,
  reliabilityState?: ReliabilityState,
  reliabilityConfig?: ReliabilityConfig,
  now?: number,
  economic?: Omit<EconomicRouteContext, "now" | "requestedTier">,
  random?: () => number,
  affinity?: AffinityRoutingContext,
  excludedBySignIn?: (candidate: M) => boolean,
  excludedRequestModels?: ReadonlySet<string>,
): ConfiguredTierResolution<M> {
  const options = buildTierResolutionOptions(tier, config);
  const routeNow = now ?? Date.now();
  const economicContext = economic ? { ...economic, requestedTier: tier, now: routeNow } : undefined;
  const scope = compileRoutingScope(config.routingScope);
  const policy = schemaVersionAtLeast(config.schemaVersion, 2) ? config.tierPolicies?.[tier] : undefined;
  const resolution = policy && Array.isArray(policy.fallbackTiers)
    ? resolveWithExplicitTierBoundary(ctx, options, policy.fallbackTiers, config, reliabilityState, reliabilityConfig, routeNow, economicContext, random, scope, excludedBySignIn, excludedRequestModels)
    : resolveDefaultRoute(ctx, options, reliabilityState, reliabilityConfig, routeNow, economicContext, random, scope, excludedBySignIn, excludedRequestModels);
  const affinityMode = config.affinity?.mode ?? affinity?.effectiveMode;
  if (affinityMode !== undefined && affinity !== undefined) {
    if (!affinityObservationEnabled(affinityMode)) {
      const modeSource = affinity.modeSource;
      if (modeSource === undefined) return { options, resolution };
      resolution.affinityObservation = Object.freeze({
        version: 1,
        status: "not_applicable",
        snapshotAsOf: routeNow,
        mode: affinityMode,
        modeSource,
        selection: "not_applicable",
      });
      return { options, resolution };
    }
    observeWithRetention(resolution, config, affinity, affinityMode, routeNow);
  }
  return { options, resolution };
}

function excludeAttemptedCandidates<M extends RoutingModelBase>(candidates: M[], excluded: ReadonlySet<string> | undefined, skipped: SkippedCandidate[]): M[] {
  if (excluded === undefined || excluded.size === 0) return candidates;
  return candidates.filter(candidate => {
    const key = modelKey(candidate);
    if (!excluded.has(key)) return true;
    skipped.push({ key, reason: "request_attempted" });
    return false;
  });
}

export function resolveHealthyModel<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  pattern: string | string[] | undefined,
  strategy: RoutingStrategy,
  reliabilityState: ReliabilityState | undefined,
  reliabilityConfig: ReliabilityConfig | undefined,
  now = Date.now(),
  economic?: EconomicRouteContext & { readonly evaluatedTier: string },
  random: () => number = Math.random,
  scope?: RouteScopeContext,
  excludedBySignIn?: (candidate: M) => boolean,
  excludedRequestModels?: ReadonlySet<string>,
): HealthyModelResolution<M> {
  const pool = findCandidatePool(ctx, pattern);
  const configuredCandidates = pool.candidates;
  // Hard provider scope runs first: an excluded provider never reaches
  // economic admission, reliability, affinity, or strategy selection.
  const scopeSkipped: SkippedCandidate[] = [];
  const requestCandidates = excludeAttemptedCandidates(configuredCandidates, excludedRequestModels, scopeSkipped);
  const permittedCandidates = scope
    ? requestCandidates.filter((candidate) => {
      const decision = checkProviderScope(scope.scope, candidate.provider, {
        tier: scope.evaluatedTier,
      });
      if (decision.allowed) return true;
      const skippedCandidate: SkippedCandidate = { key: modelKey(candidate), reason: "provider_not_allowed" };
      defineOptionalValue(skippedCandidate, "scope", decision.origin);
      scopeSkipped.push(skippedCandidate);
      return false;
    })
    : requestCandidates;
  // A provider whose stored sign-in cannot be resolved is excluded before
  // economic admission and reliability: the request could never leave the
  // host. The reason is its own, so a dead credential is never reported as a
  // circuit or a provider failure that did not happen.
  const signInSkipped: SkippedCandidate[] = [];
  const eligibleCandidates = excludedBySignIn
    ? permittedCandidates.filter((candidate) => {
      if (!excludedBySignIn(candidate)) return true;
      signInSkipped.push({ key: modelKey(candidate), reason: "sign_in_unavailable" });
      return false;
    })
    : permittedCandidates;
  const economicEvaluations = economic !== undefined && economic.policy.admission.length > 0
    ? eligibleCandidates.map((candidate): EconomicCandidateEvaluation => {
      const key = modelKey(candidate);
      return {
        key,
        evaluation: evaluateReserves({
          snapshot: economic.snapshot,
          policy: economic.policy,
          candidate: { model: key, provider: candidate.provider },
          requestedTier: economic.requestedTier,
          evaluatedTier: economic.evaluatedTier,
          hostCapabilities: { accountDispatch: false },
          now: economic.now,
        }),
      };
    })
    : undefined;
  const rejected = new Set(economicEvaluations
    ?.filter(({ evaluation }) => evaluation.mode === "policy" && evaluation.disposition === "rejected")
    .map(({ key }) => key) ?? []);
  const candidates = rejected.size > 0
    ? eligibleCandidates.filter((candidate) => !rejected.has(modelKey(candidate)))
    : eligibleCandidates;
  if (!reliabilityState || reliabilityConfig?.enabled === false) {
    const selection = selectFromHealthyPool(candidates, strategy, random, economic);
    return {
      ...selection,
      candidates: configuredCandidates,
      healthyCandidates: candidates,
      skipped: [...scopeSkipped, ...signInSkipped],
      discoveryExclusions: pool.exclusions,
      unresolvedPatterns: pool.unresolved,
      ...(economicEvaluations ? { economic: economicEvaluations } : {}),
    };
  }

  const healthyCandidates: M[] = [];
  const skipped: SkippedCandidate[] = [...scopeSkipped, ...signInSkipped];
  for (const candidate of candidates) {
    const circuit = getCircuitState(reliabilityState, modelKey(candidate), now, reliabilityConfig);
    if (circuit.open || circuit.trialActive) {
      const skippedCandidate: SkippedCandidate = {
        key: modelKey(candidate),
        reason: circuit.open ? "open_circuit" : "trial_active",
      };
      defineOptionalValue(skippedCandidate, "openUntil", circuit.openUntil);
      skipped.push(skippedCandidate);
      continue;
    }
    healthyCandidates.push(candidate);
  }

  const selection = selectFromHealthyPool(healthyCandidates, strategy, random, economic);
  return {
    ...selection,
    candidates: configuredCandidates,
    healthyCandidates,
    skipped,
    discoveryExclusions: pool.exclusions,
    unresolvedPatterns: pool.unresolved,
    ...(economicEvaluations ? { economic: economicEvaluations } : {}),
  };
}

/** Reliability exclusions only; provider scope and sign-in rejections are
 * reported separately and must not be counted as evidence of unreliability. */
function unreliableSkipped(pool: HealthyModelResolution): number {
  return pool.skipped.filter((candidate) => candidate.reason === "open_circuit" || candidate.reason === "trial_active").length;
}

function requestAttempted(pool: HealthyModelResolution): boolean {
  return pool.skipped.some(candidate => candidate.reason === "request_attempted");
}

function scopeRejected(pool: HealthyModelResolution): boolean {
  return pool.skipped.some((candidate) => candidate.reason === "provider_not_allowed");
}

/**
 * Every skipped candidate across the attempted pools was stopped by sign-in
 * eligibility. Such an exhaustion has no reliability evidence behind it, so
 * calling it unhealthy would send the user to the wrong place. Mixed skips
 * answer false on purpose: one dead credential among open circuits must keep
 * the reliability wording rather than claim sign-in alone ended the route.
 */
function signInOnlySkipped(...pools: readonly HealthyModelResolution[]): boolean {
  const skipped = pools.flatMap((pool) => pool.skipped);
  return skipped.length > 0 && skipped.every((candidate) => candidate.reason === "sign_in_unavailable");
}

/** Distinguish reliability, provider-scope, and reserve exclusions for one pool. */
function tierExclusionReason(
  pool: HealthyModelResolution,
  reserveExcludedPool: boolean,
): RoutedModelResolution["fallbackReason"] {
  // A reserve rejection is not in `skipped`, so a pool can look sign-in-only
  // while a candidate was also held back for budget. That is mixed evidence and
  // must keep the reserve wording instead of blaming credentials alone.
  if (signInOnlySkipped(pool) && !reserveExcludedPool) return "sign_in_unavailable";
  if (unreliableSkipped(pool) > 0) return "requested_tier_unhealthy";
  if (scopeRejected(pool)) return "requested_tier_provider_excluded";
  if (reserveExcludedPool) return "requested_tier_excluded";
  if (requestAttempted(pool)) return "request_candidates_exhausted";
  return undefined;
}

export function resolveModelWithFallback<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  options: {
    requestedTier: string;
    requestedPattern: string | string[] | undefined;
    requestedStrategy: RoutingStrategy;
    defaultTier?: string;
    defaultPattern?: string | string[] | undefined;
    defaultStrategy?: RoutingStrategy;
    reliabilityState?: ReliabilityState;
    reliabilityConfig?: ReliabilityConfig;
    now?: number;
    economic?: EconomicRouteContext;
    random?: () => number;
    scope?: CompiledRoutingScope;
    excludedBySignIn?: (candidate: M) => boolean;
    excludedRequestModels?: ReadonlySet<string>;
  },
): RoutedModelResolution<M> {
  const now = options.now ?? Date.now();
  const primary = resolveHealthyModel(
    ctx,
    options.requestedPattern,
    options.requestedStrategy,
    options.reliabilityState,
    options.reliabilityConfig,
    now,
    options.economic ? { ...options.economic, evaluatedTier: options.requestedTier } : undefined,
    options.random,
    options.scope
      ? { scope: options.scope, evaluatedTier: options.requestedTier }
      : undefined,
    options.excludedBySignIn,
    options.excludedRequestModels,
  );
  if (primary.selected) {
    return {
      requestedTier: options.requestedTier,
      selectedTier: options.requestedTier,
      selected: primary.selected,
      strategy: options.requestedStrategy,
      skipped: primary.skipped,
      primary,
    };
  }

  const unavailable = (pool: HealthyModelResolution<M>): boolean => pool.candidates.length === 0;
  const reserveExcluded = (pool: HealthyModelResolution<M>): boolean =>
    pool.economic?.some(({ evaluation }) => evaluation.mode === "policy" && evaluation.disposition === "rejected") === true;
  const requestedUnavailable = unavailable(primary);
  const requestedExcluded = reserveExcluded(primary);
  const requestedUnreliable = unreliableSkipped(primary);
  const requestedScopeRejected = scopeRejected(primary);
  const fallbackReason: RoutedModelResolution["fallbackReason"] = requestedUnavailable
    ? "requested_tier_unavailable"
    : tierExclusionReason(primary, requestedExcluded);

  // Compute final reason after evaluating fallback
  const resolveFinalReason = (fb: HealthyModelResolution<M>): RoutedModelResolution<M>["fallbackReason"] => {
    if (fb.selected) return fallbackReason;
    if (requestedUnavailable && primary.skipped.length === 0 && !requestedExcluded && unavailable(fb)) {
      return "requested_tier_unavailable";
    }
    // Only a route where every attempted pool was stopped by sign-in may claim
    // sign-in as the cause. A pool emptied by a circuit keeps the reliability
    // wording even when the other pool is empty for lack of credentials.
    if (signInOnlySkipped(primary, fb) && !requestedExcluded && !reserveExcluded(fb)) return "sign_in_unavailable";
    if (unreliableSkipped(fb) > 0 || requestedUnreliable > 0) return "all_tiers_exhausted";
    if (scopeRejected(fb) || requestedScopeRejected) return "requested_tier_provider_excluded";
    if (reserveExcluded(primary) || reserveExcluded(fb)) return "requested_tier_excluded";
    return fallbackReason ?? tierExclusionReason(fb, reserveExcluded(fb));
  };

  if (options.defaultTier === undefined || options.defaultTier.length === 0 || options.defaultTier === options.requestedTier) {
    const resolution: RoutedModelResolution<M> = {
      requestedTier: options.requestedTier,
      selected: undefined,
      strategy: options.requestedStrategy,
      skipped: primary.skipped,
      primary,
    };
    defineOptionalValue(resolution, "fallbackReason", fallbackReason);
    return resolution;
  }

  const fallback = resolveHealthyModel(
    ctx,
    options.defaultPattern,
    options.defaultStrategy ?? options.requestedStrategy,
    options.reliabilityState,
    options.reliabilityConfig,
    now,
    options.economic ? { ...options.economic, evaluatedTier: options.defaultTier } : undefined,
    options.random,
    options.scope
      ? { scope: options.scope, evaluatedTier: options.defaultTier }
      : undefined,
    options.excludedBySignIn,
    options.excludedRequestModels,
  );

  const resolution: RoutedModelResolution<M> = {
    requestedTier: options.requestedTier,
    ...(options.defaultTier ? { fallbackTier: options.defaultTier } : {}),
    selected: fallback.selected,
    strategy: fallback.selected
      ? (options.defaultStrategy ?? options.requestedStrategy)
      : options.requestedStrategy,
    skipped: [...primary.skipped, ...fallback.skipped],
    primary,
    fallback,
  };
  defineOptionalValue(resolution, "selectedTier", fallback.selected ? options.defaultTier : undefined);
  defineOptionalValue(resolution, "fallbackReason", resolveFinalReason(fallback));
  return resolution;
}

/** Summarize the attempted pools without changing their selection or order. */
function explicitBoundaryReason<M extends RoutingModelBase>(
  requestedTier: string,
  attempted: readonly RoutedTierAttempt<M>[],
  selected: RoutedTierAttempt<M> | undefined,
): RoutedModelResolution["fallbackReason"] {
  const pools = attempted.map(attempt => attempt.resolution);
  const primary = pools[0];
  if (primary === undefined) return undefined;
  const reserveExcluded = (pool: HealthyModelResolution<M>): boolean =>
    pool.economic?.some(({ evaluation }) => evaluation.mode === "policy" && evaluation.disposition === "rejected") === true;
  const primaryReason = tierExclusionReason(primary, reserveExcluded(primary));

  if (selected) {
    if (selected.tier === requestedTier) return undefined;
    return primary.candidates.length === 0 ? "requested_tier_unavailable" : primaryReason;
  }
  if (pools.length === 1 && primary.skipped.length > 0) return primaryReason ?? "requested_tier_unhealthy";
  if (pools.every(pool => pool.candidates.length === 0 && pool.skipped.length === 0)) return "requested_tier_unavailable";

  const anyReserveExcluded = pools.some(reserveExcluded);
  if (signInOnlySkipped(...pools) && !anyReserveExcluded) return "sign_in_unavailable";
  if (pools.some(pool => unreliableSkipped(pool) > 0)) return "all_tiers_exhausted";
  if (pools.some(scopeRejected)) return "requested_tier_provider_excluded";
  if (anyReserveExcluded) return "requested_tier_excluded";
  if (pools.some(requestAttempted)) return "request_candidates_exhausted";
  return undefined;
}

function resolveWithExplicitTierBoundary<M extends RoutingModelBase>(
  ctx: RoutingHostContext<M>,
  options: TierResolutionOptions,
  fallbackTiers: readonly string[],
  config: TierResolutionConfig,
  reliabilityState: ReliabilityState | undefined,
  reliabilityConfig: ReliabilityConfig | undefined,
  now = Date.now(),
  economic?: EconomicRouteContext,
  random?: () => number,
  scope?: CompiledRoutingScope,
  excludedBySignIn?: (candidate: M) => boolean,
  excludedRequestModels?: ReadonlySet<string>,
): RoutedModelResolution<M> {
  const tierOptions = [options.requestedTier, ...fallbackTiers].map((tier) => ({
    tier,
    pattern: config.models?.[tier] ?? tier,
    strategy: getStrategy(config.categoryStrategies, config.strategy, tier),
  }));
  const attemptedTiers: RoutedTierAttempt<M>[] = [];
  for (const { tier, pattern, strategy } of tierOptions) {
    const resolution = resolveHealthyModel(ctx, pattern, strategy, reliabilityState, reliabilityConfig, now,
      economic ? { ...economic, evaluatedTier: tier } : undefined, random,
      scope ? { scope, evaluatedTier: tier } : undefined, excludedBySignIn, excludedRequestModels);
    attemptedTiers.push({ tier, strategy, pattern, resolution });
    if (resolution.selected) break;
  }
  const selectedAttempt = attemptedTiers.find(({ resolution }) => resolution.selected !== undefined);
  const firstAttempt = attemptedTiers[0];
  if (firstAttempt === undefined) throw new Error("Tier boundary resolution requires at least one attempted tier.");
  const primary = firstAttempt.resolution;
  const fallbackReason = explicitBoundaryReason(options.requestedTier, attemptedTiers, selectedAttempt);
  const secondAttempt = attemptedTiers[1];
  const resolution: RoutedModelResolution<M> = {
    requestedTier: options.requestedTier,
    selected: selectedAttempt?.resolution.selected,
    strategy: selectedAttempt?.strategy ?? options.requestedStrategy,
    skipped: attemptedTiers.flatMap(({ resolution: attemptResolution }) => attemptResolution.skipped),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    primary,
    ...(secondAttempt !== undefined ? { fallback: secondAttempt.resolution } : {}),
    attemptedTiers,
    explicitBoundary: true,
  };
  defineOptionalValue(resolution, "selectedTier", selectedAttempt?.tier);
  return resolution;
}

export function getStrategy(
  categoryStrategies: Record<string, RoutingStrategy> | undefined,
  fallbackStrategy: RoutingStrategy | undefined,
  category: string,
): RoutingStrategy {
  return categoryStrategies?.[category] ?? fallbackStrategy ?? "first";
}

// ── Tier heuristics ───────────────────────────────────────────

/**
 * Cost thresholds for tier assignment during `/bifrost init`.
 * Models with cost above FRONTIER are suggested as frontier;
 * below QUICK as quick; everything in between as general. Anything
 * still uncategorized the user assigns manually. No name-based
 * guessing — naming conventions change; cost is the stable signal.
 */
const FRONTIER_COST_THRESHOLD = 5; // $/1M tokens (input + output)
const QUICK_COST_THRESHOLD = 1;

/** Assign a model to a tier based solely on token cost. */
export function guessTier(model: RoutingModelBase): "frontier" | "general" | "quick" | undefined {
  const cost = costPart(model, "input") + costPart(model, "output");
  if (cost > FRONTIER_COST_THRESHOLD) return "frontier";
  if (cost < QUICK_COST_THRESHOLD) return "quick";
  return "general";
}

export { classifyCompiled, type CompiledRule, type RouteRule } from "./modules/rules/compiled.ts";
