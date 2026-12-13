import { classifyCompiled, type CompiledRule, type RouteRule } from "./modules/rules/compiled.ts";
import { type CandidateDiscoveryExclusion, type RoutingModelBase, type RoutedModelResolution, type RoutingStrategy, type SkippedCandidate, type TierResolutionOptions, type UnresolvedCandidatePattern, type EconomicCandidateEvaluation } from "./routing.ts";
import { debug, debugMeasure } from "./debug.ts";
import { CLASSIFIER_BACKEND_IDS, type ClassificationJudgment, type ClassifierOutput, type ClassifierBackend } from "./classifier-backends.ts";
import type { BillingPreferenceProjection } from "./economic-preferences.ts";
import type { AffinityRouteObservation } from "./modules/affinity/retention.ts";
import type { ClassifierCredentialSource, TypeSafeOutcome } from "./classifier-metrics.ts";
import { performance } from "node:perf_hooks";

// ── ADT result type ────────────────────────────────────────────

export type ClassificationSource = "cache" | "classifier" | "regex" | "inline";
export type ClassificationOutcome = "deadline" | "aborted";
export type ClassifierFallbackKind = "none" | "prompt" | "regex" | "default";

export interface DirectClassifierObservation {
  readonly backend: "typesafe" | "pi-native";
  readonly outcome: TypeSafeOutcome;
  /** The tier the backend proposed, which a rejected judgment still reports. */
  readonly tier?: string;
  readonly model?: string;
  readonly confidence?: number;
  readonly circuitOpenUntil?: number;
  /** Diagnostic-only projection; absent on ordinary routing calls. */
  readonly requestId?: string;
  readonly traceId?: string;
  readonly credentialSource?: ClassifierCredentialSource;
  readonly credentialAcquisition?: "bifrost" | "pi";
  readonly rejectedProbabilities?: Readonly<Record<string, number>>;
  readonly delegatedSends?: number;
  readonly attempts?: number;
  readonly historyObservation?: "not_observed" | "prompt-only" | "included";
}

export interface DirectClassifierAttempt {
  readonly kind: "direct-classifier-attempt";
  readonly judgment?: ClassificationJudgment;
  readonly observation?: DirectClassifierObservation;
}

export interface ClassifierAttemptSummary extends DirectClassifierObservation {
  readonly fallbackKind: ClassifierFallbackKind;
  readonly fallbackModel?: string;
}

export type DirectClassifierOutput = ClassificationJudgment | DirectClassifierAttempt | undefined;

const DIRECT_CLASSIFIER_OUTCOMES = new Set<TypeSafeOutcome>([
  "success", "missing_key", "missing_catalog", "unsupported", "circuit_open", "aborted", "timeout",
  "network", "auth", "rate_limited", "http", "invalid_response", "low_confidence", "context_denied",
]);

function safeModelId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

/** Diagnostic-only fields copied from an already-validated observation. */
function diagnosticObservationFields(value: DirectClassifierObservation): Partial<DirectClassifierObservation> {
  return {
    ...(safeModelId(value.requestId) ? { requestId: value.requestId } : {}),
    ...(safeModelId(value.traceId) ? { traceId: value.traceId } : {}),
    ...(value.credentialSource ? { credentialSource: value.credentialSource } : {}),
    ...(value.credentialAcquisition ? { credentialAcquisition: value.credentialAcquisition } : {}),
    ...(value.rejectedProbabilities ? { rejectedProbabilities: value.rejectedProbabilities } : {}),
    ...(typeof value.delegatedSends === "number" && Number.isSafeInteger(value.delegatedSends) && value.delegatedSends >= 0 ? { delegatedSends: value.delegatedSends } : {}),
    ...(typeof value.attempts === "number" && Number.isSafeInteger(value.attempts) && value.attempts >= 0 ? { attempts: value.attempts } : {}),
    ...(value.historyObservation ? { historyObservation: value.historyObservation } : {}),
  };
}

function safeDirectObservation(value: DirectClassifierObservation | undefined, diagnostic = false): DirectClassifierObservation | undefined {
  if (!value || (value.backend !== "typesafe" && value.backend !== "pi-native") || !DIRECT_CLASSIFIER_OUTCOMES.has(value.outcome)) return undefined;
  const model = safeModelId(value.model);
  const tier = safeModelId(value.tier);
  const confidence = typeof value.confidence === "number" && Number.isFinite(value.confidence)
    ? value.confidence
    : undefined;
  const circuitOpenUntil = Number.isSafeInteger(value.circuitOpenUntil) && (value.circuitOpenUntil ?? 0) > 0
    && (value.circuitOpenUntil ?? 0) <= 8_640_000_000_000_000 ? value.circuitOpenUntil : undefined;
  return {
    backend: value.backend,
    outcome: value.outcome,
    ...(tier ? { tier } : {}),
    ...(model ? { model } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(circuitOpenUntil ? { circuitOpenUntil } : {}),
    ...(diagnostic ? diagnosticObservationFields(value) : {}),
  };
}

export type ClassificationResult =
  | { readonly kind: "classified"; readonly tier: string; readonly source: ClassificationSource; readonly judgment?: ClassificationJudgment; readonly classificationOutcome?: ClassificationOutcome; readonly classifierAttempt?: ClassifierAttemptSummary; readonly diagnosticTermination?: DiagnosticTermination }
  | { readonly kind: "fallback"; readonly tier: string; readonly classificationOutcome?: ClassificationOutcome; readonly classifierAttempt?: ClassifierAttemptSummary; readonly diagnosticTermination?: DiagnosticTermination }
  | { readonly kind: "unclassified"; readonly classificationOutcome?: ClassificationOutcome; readonly classifierAttempt?: ClassifierAttemptSummary; readonly diagnosticTermination?: DiagnosticTermination };

/** Terminal diagnostic disposition. Present only for diagnostic-purpose calls. */
export type DiagnosticTermination = {
  readonly reason: "direct_stage_absent" | "context_denied" | "authority_revoked" | "no_attempt_regex" | "no_attempt_zero_tiers";
  /** Observed sends. 0 is asserted only for initial denial; revocation reports the observed count when known. */
  readonly sends?: number;
};

/** One discriminator for routing, prompt diagnostics and strict context diagnostics. */
export type ClassifyOptions<DirectContext = never> =
  | { readonly purpose?: "routing"; readonly offline?: boolean; readonly directContext?: DirectContext; readonly cacheEligible?: boolean; readonly requestId?: string }
  | { readonly purpose: "diagnostic-prompt"; readonly requestId: string; readonly cacheEligible: false; readonly directContext?: undefined; readonly offline?: boolean }
  | { readonly purpose: "diagnostic-context"; readonly requestId: string; readonly directContext: DirectContext; readonly cacheEligible: false; readonly offline?: boolean };

export type RouteDecisionExclusionCode = SkippedCandidate["reason"] | CandidateDiscoveryExclusion["reason"] | UnresolvedCandidatePattern["reason"] | "economic_reserve";
export type RouteDecisionEvidenceSource = "reliability_state" | "economic_snapshot" | "registry_snapshot" | "config_snapshot" | "sign_in_check" | "request_failure";

/** Where an exclusion was observed. A dead sign-in is not reliability state:
 * no request was made and no failure was recorded, so the trace says so. */
function evidenceSourceForExclusion(code: RouteDecisionExclusionCode): RouteDecisionEvidenceSource {
  if (code === "provider_not_allowed") return "config_snapshot";
  if (code === "sign_in_unavailable") return "sign_in_check";
  if (code === "request_attempted") return "request_failure";
  return "reliability_state";
}

export interface RouteDecisionExclusionEvidence {
  readonly code: RouteDecisionExclusionCode;
  readonly source: RouteDecisionEvidenceSource;
}

export interface RouteDecisionCandidate {
  readonly model: string;
  readonly status: "eligible" | "excluded";
  readonly exclusion?: RouteDecisionExclusionCode;
  readonly scope?: SkippedCandidate["scope"];
  readonly exclusionEvidence?: readonly RouteDecisionExclusionEvidence[];
  readonly reserve?: {
    readonly disposition: string;
    readonly wouldReject: boolean;
    readonly reasons: readonly string[];
  };
}

export interface RouteDecisionPool {
  readonly tier: string;
  readonly strategy: RoutingStrategy;
  readonly patterns: readonly string[];
  readonly candidates: readonly RouteDecisionCandidate[];
  readonly unresolvedPatterns?: readonly {
    readonly pattern: string;
    readonly exclusion: UnresolvedCandidatePattern["reason"];
    readonly exclusionEvidence: readonly RouteDecisionExclusionEvidence[];
  }[];
  readonly billingPreference?: {
    readonly mode: "observe" | "policy";
    readonly preferredClass: string;
    readonly eligibleCount: number;
    readonly preferredCount: number;
    readonly selectionCount: number;
    readonly candidates: BillingPreferenceProjection["traces"];
  };
}

/** Content-free summary shared by runtime observation and preview output. */
export interface RouteDecisionSummary {
  readonly version: 1;
  readonly kind: "route-decision";
  readonly outcome: "selected" | "unresolved" | "unclassified" | "usage" | "config_invalid";
  readonly error?: "usage" | "config_invalid";
  readonly classification: {
    readonly source: ClassificationSource | "fallback" | "unclassified";
    readonly tier?: string;
    readonly classifier?: {
      readonly backend: string;
      readonly model?: string;
      readonly confidence?: number;
    };
  };
  readonly requested?: RouteDecisionPool;
  readonly fallback?: RouteDecisionPool;
  readonly attempted?: readonly RouteDecisionPool[];
  readonly explicitBoundary?: boolean;
  readonly selectedTier?: string;
  readonly selected?: string;
  readonly selectedStrategy?: RoutingStrategy;
  readonly fallbackReason?: RoutedModelResolution["fallbackReason"];
  readonly classificationOutcome?: ClassificationOutcome;
  readonly classifierAttempt?: ClassifierAttemptSummary;
  readonly affinity?: AffinityRouteObservation;
  readonly dimout?: { readonly status: "neutral" | "would_prefer" | "preferred"; readonly reason: string; readonly alternativeCount?: number };
}

export interface RegistryClassifierRef<M extends { readonly id: string } = { readonly id: string }> {
  readonly kind: "registry";
  readonly model: M;
}

export interface EndpointClassifierRef {
  readonly kind: "endpoint";
  readonly id: string;
  readonly baseUrl: string;
}

/** Provider-neutral classifier target used only to label pipeline attempts. */
export type ClassifierModelRef<M extends { readonly id: string } = { readonly id: string }> =
  RegistryClassifierRef<M> | EndpointClassifierRef;

export interface ResolvedRouteDecisionInput<M extends RoutingModelBase = RoutingModelBase> {
  readonly resolution: RoutedModelResolution<M>;
  readonly options: TierResolutionOptions;
}

function summarizePool(
  tier: string,
  strategy: RoutingStrategy,
  pattern: string | readonly string[] | undefined,
  candidates: RoutedModelResolution["primary"]["candidates"],
  skipped: readonly SkippedCandidate[],
  discoveryExclusions: readonly CandidateDiscoveryExclusion[],
  unresolvedPatterns: readonly UnresolvedCandidatePattern[],
  economic?: readonly EconomicCandidateEvaluation[],
  billingPreference?: BillingPreferenceProjection,
): RouteDecisionPool {
  const exclusions = new Map(skipped.map((candidate) => [candidate.key, candidate.reason]));
  const scopes = new Map(skipped.flatMap((candidate) => candidate.scope === undefined
    ? [] : [[candidate.key, candidate.scope] as const]));
  const reserveEvaluations = new Map((economic ?? []).map(({ key, evaluation }) => [key, evaluation]));
  return {
    tier,
    strategy,
    patterns: pattern === undefined ? [] : Array.isArray(pattern) ? [...pattern] : [pattern],
    candidates: [
      ...candidates.map((candidate) => {
      const model = `${candidate.provider}/${candidate.id}`;
      const exclusion = exclusions.get(model);
      const scope = scopes.get(model);
      const reserve = reserveEvaluations.get(model);
      const hardExcluded = reserve?.mode === "policy" && reserve.disposition === "rejected";
      const exclusionEvidence = [
        ...(exclusion ? [{ code: exclusion, source: evidenceSourceForExclusion(exclusion) }] : []),
        ...(hardExcluded ? [{ code: "economic_reserve" as const, source: "economic_snapshot" as const }] : []),
      ];
      return {
        model,
        status: exclusionEvidence.length > 0 ? "excluded" as const : "eligible" as const,
        ...(exclusion ? { exclusion } : hardExcluded ? { exclusion: "economic_reserve" as const } : {}),
        ...(scope ? { scope } : {}),
        ...(exclusionEvidence.length > 0 ? { exclusionEvidence } : {}),
        ...(reserve ? {
          reserve: {
            disposition: reserve.disposition,
            wouldReject: reserve.wouldReject,
            reasons: reserve.results.map((result) => result.reason),
          },
        } : {}),
      };
    }),
      ...discoveryExclusions.map(({ model, reason }) => ({
        model,
        status: "excluded" as const,
        exclusion: reason,
        exclusionEvidence: [{ code: reason, source: "registry_snapshot" as const }],
      })),
    ],
    ...(unresolvedPatterns.length > 0 ? {
      unresolvedPatterns: unresolvedPatterns.map(({ pattern, reason }) => ({
        pattern,
        exclusion: reason,
        exclusionEvidence: [{ code: reason, source: "registry_snapshot" as const }],
      })),
    } : {}),
    ...(billingPreference ? {
      billingPreference: {
        mode: billingPreference.mode,
        preferredClass: billingPreference.preferredClass ?? "unknown",
        eligibleCount: billingPreference.eligibleCount,
        preferredCount: billingPreference.preferredCount,
        selectionCount: billingPreference.selectionCount,
        candidates: billingPreference.traces.map((trace) => ({
          model: trace.model,
          billingClass: trace.billingClass,
          sourceAliases: [...trace.sourceAliases],
          authorities: [...trace.authorities],
          freshness: trace.freshness,
          effect: trace.effect,
        })),
      },
    } : {}),
  };
}

/** Summarize the actual classification and resolver result without retaining prompt or model objects. */
function summarizeDimout(projection: RoutedModelResolution["primary"]["dimout"]): Pick<RouteDecisionSummary, "dimout"> {
  if (!projection) return {};
  const { status, reason } = projection;
  return { dimout: { status, reason, ...(status !== "neutral" ? { alternativeCount: projection.modelKeys.length } : {}) } };
}

export function buildRouteDecisionSummary<M extends RoutingModelBase>(
  classification: ClassificationResult,
  route?: ResolvedRouteDecisionInput<M>,
): RouteDecisionSummary {
  if (classification.kind === "unclassified") {
    return {
      version: 1,
      kind: "route-decision",
      outcome: "unclassified",
      classification: { source: "unclassified" },
      ...(classification.classificationOutcome ? { classificationOutcome: classification.classificationOutcome } : {}),
      ...(classification.classifierAttempt ? { classifierAttempt: classification.classifierAttempt } : {}),
    };
  }

  const resolution = route?.resolution;
  const options = route?.options;
  const judgment = classification.kind === "classified" ? classification.judgment : undefined;
  const summary: RouteDecisionSummary = {
    version: 1,
    kind: "route-decision",
    outcome: resolution?.selected ? "selected" : "unresolved",
    classification: {
      source: classification.kind === "classified" ? classification.source : "fallback",
      tier: classification.tier,
      ...(judgment ? {
        classifier: {
          backend: judgment.backend,
          ...(judgment.model !== undefined ? { model: judgment.model } : {}),
          ...(judgment.confidence !== undefined ? { confidence: judgment.confidence } : {}),
        },
      } : {}),
    },
    ...(classification.classificationOutcome ? { classificationOutcome: classification.classificationOutcome } : {}),
    ...(classification.classifierAttempt ? { classifierAttempt: classification.classifierAttempt } : {}),
    ...(resolution?.affinityObservation ? { affinity: resolution.affinityObservation } : {}),
    ...summarizeDimout(resolution?.primary.dimout),
    ...(resolution && options ? {
      requested: summarizePool(
        options.requestedTier,
        options.requestedStrategy,
        options.requestedPattern,
        resolution.primary.candidates,
        resolution.primary.skipped,
        resolution.primary.discoveryExclusions,
        resolution.primary.unresolvedPatterns,
        resolution.primary.economic,
        resolution.primary.billingPreference,
      ),
      ...(resolution.fallback ? {
        fallback: summarizePool(
          options.defaultTier ?? options.requestedTier,
          options.defaultStrategy ?? options.requestedStrategy,
          options.defaultPattern,
          resolution.fallback.candidates,
          resolution.fallback.skipped,
          resolution.fallback.discoveryExclusions,
          resolution.fallback.unresolvedPatterns,
          resolution.fallback.economic,
          resolution.fallback.billingPreference,
        ),
      } : {}),
      ...(resolution.selectedTier !== undefined ? { selectedTier: resolution.selectedTier } : {}),
      ...(resolution.selected ? { selected: `${resolution.selected.provider}/${resolution.selected.id}` } : {}),
      ...(resolution.selected ? { selectedStrategy: resolution.strategy } : {}),
      ...(resolution.fallbackReason !== undefined ? { fallbackReason: resolution.fallbackReason } : {}),
    } : {}),
  };
  if (resolution?.explicitBoundary && resolution.attemptedTiers) {
    const attempted = resolution.attemptedTiers.map((attempt) => summarizePool(
      attempt.tier,
      attempt.strategy,
      attempt.pattern,
      attempt.resolution.candidates,
      attempt.resolution.skipped,
      attempt.resolution.discoveryExclusions,
      attempt.resolution.unresolvedPatterns,
      attempt.resolution.economic,
      attempt.resolution.billingPreference,
    ));
    return {
      ...summary,
      explicitBoundary: true,
      ...(attempted[0] ? { requested: attempted[0] } : {}),
      ...(attempted[1] ? { fallback: attempted[1] } : {}),
      attempted,
    };
  }
  return summary;
}

// ── Pipeline dependencies ──────────────────────────────────────

/**
 * Dependencies injected into the pipeline. All are in-process.
 *
 * `cacheLookup` may internally mutate its backing store for LRU
 * tracking — this is an accepted impurity (see ADR candidate #4).
 */
export interface PipelineDeps<MClassifier extends { readonly id: string } = { readonly id: string }, DirectContext = never> {
  /** Disable process-global debug instrumentation for isolated resolve-only callers. */
  readonly instrumentation?: "none";
  /** Optional total network-classification budget. Absent preserves backend budgets. */
  readonly totalTimeoutMs?: number;
  /** Query cache. Returns tier or undefined. */
  readonly cacheLookup: (text: string) => string | undefined;
  /** Optional direct backend (typesafe or pi-native) attempted before the prompt classifier. */
  readonly classifyDirect?: (
    text: string,
    tiers: readonly string[],
    signal?: AbortSignal,
    context?: DirectContext,
    diagnostic?: { readonly purpose: "diagnostic-prompt" | "diagnostic-context"; readonly requestId: string },
  ) => Promise<DirectClassifierOutput>;
  /** Classifier targets in priority order. Empty array = skip LLM. */
  readonly classifierModels: readonly ClassifierModelRef<MClassifier>[];
  /** Invoke the LLM classifier for a single model. Returns tier or undefined. */
  readonly classifyWithLLM: (
    model: ClassifierModelRef<MClassifier>,
    text: string,
    tiers: readonly string[],
    signal?: AbortSignal,
  ) => Promise<ClassifierOutput | undefined>;
  /** Regex routing rules. First match wins. */
  readonly regexRules: readonly RouteRule[];
  /** Default tier when nothing matches. */
  readonly defaultTier: string | undefined;
  /** Known tier names, from config.models keys. */
  readonly tiers: readonly string[];
}

// ── Pipeline interface ─────────────────────────────────────────

export interface ClassificationPipeline<DirectContext = never> {
  readonly classify: (text: string, signal?: AbortSignal, options?: ClassifyOptions<DirectContext>) => Promise<ClassificationResult>;
  /** Cheap local check used to preserve explicit rule ownership before recovery routing. */
  readonly matchRule: (text: string) => string | undefined;
  /** Rules this pipeline classifies with, so other pre-dispatch steps cannot
   * read a different (fresher or staler) rule file than classification. */
  readonly rules: readonly RouteRule[];
  /** The rules that survived compilation. A pre-dispatch step that reads raw
   * rules would act on a pattern classification drops and can never match. */
  readonly compiledRules: readonly CompiledRule[];
}

function directCancelled(signal: AbortSignal | undefined, context: unknown, observation: DirectClassifierObservation | undefined): boolean {
  return signal?.aborted === true || (context !== undefined && observation?.outcome === "aborted");
}

type DiagnosticPurpose = "diagnostic-prompt" | "diagnostic-context";

function diagnosticPurposeOf(options: ClassifyOptions<unknown> | undefined): DiagnosticPurpose | undefined {
  if (options?.purpose === "diagnostic-prompt") return "diagnostic-prompt";
  if (options?.purpose === "diagnostic-context") return "diagnostic-context";
  return undefined;
}

function diagnosticArgOf(options: ClassifyOptions<unknown> | undefined): { readonly purpose: DiagnosticPurpose; readonly requestId: string } | undefined {
  if (options?.purpose !== "diagnostic-prompt" && options?.purpose !== "diagnostic-context") return undefined;
  return { purpose: options.purpose, requestId: options.requestId };
}

function strictDiagnosticResult(
  options: ClassifyOptions<unknown> | undefined,
  observation: DirectClassifierObservation | undefined,
  applyOutcome: (result: ClassificationResult) => ClassificationResult,
): ClassificationResult | undefined {
  if (diagnosticPurposeOf(options) !== "diagnostic-context" || !observation) return undefined;
  if (observation.outcome === "context_denied") {
    return {
      ...applyOutcome({ kind: "unclassified" }),
      diagnosticTermination: {
        reason: "context_denied",
        ...(observation.delegatedSends !== undefined ? { sends: observation.delegatedSends } : {}),
      },
    };
  }
  if (observation.outcome === "aborted") {
    return {
      kind: "unclassified",
      classificationOutcome: "aborted",
      classifierAttempt: { ...observation, fallbackKind: "none" },
      diagnosticTermination: {
        reason: "authority_revoked",
        ...(observation.delegatedSends !== undefined ? { sends: observation.delegatedSends } : {}),
      },
    };
  }
  return undefined;
}

/** A raced abort under strict context is a revocation, never a bare stop. */
function abortedDiagnosticResult(
  options: ClassifyOptions<unknown> | undefined,
  stop: (outcome: ClassificationOutcome) => ClassificationResult,
): ClassificationResult {
  return diagnosticPurposeOf(options) === "diagnostic-context"
    ? {
        kind: "unclassified",
        classificationOutcome: "aborted",
        diagnosticTermination: { reason: "authority_revoked" },
      }
    : stop("aborted");
}

/**
 * Scope-only revocation before a prompt-fallback send. The synthetic
 * authority has no signal, so each prompt send rechecks its predicate.
 */
function promptFallbackRevoked(
  options: ClassifyOptions<unknown> | undefined,
  observation: DirectClassifierObservation | undefined,
): ClassificationResult | undefined {
  if (diagnosticPurposeOf(options) !== "diagnostic-context") return undefined;
  const context = options?.directContext as { readonly isCurrent?: unknown } | undefined;
  if (typeof context?.isCurrent !== "function" || context.isCurrent()) return undefined;
  return {
    kind: "unclassified",
    classificationOutcome: "aborted",
    ...(observation ? { classifierAttempt: { ...observation, fallbackKind: "none" as const } } : {}),
    diagnosticTermination: {
      reason: "authority_revoked",
      ...(observation?.delegatedSends !== undefined ? { sends: observation.delegatedSends } : {}),
    },
  };
}

function normalizeJudgment(output: ClassifierOutput, backend: ClassifierBackend): ClassificationJudgment {
  return typeof output === "string"
    ? { tier: output, backend }
    : output;
}

// ── Factory ────────────────────────────────────────────────────

export function createPipelineFromCompiledRules<MClassifier extends { readonly id: string }, DirectContext = never>(
  deps: PipelineDeps<MClassifier, DirectContext>,
  regexRules: readonly CompiledRule[],
): ClassificationPipeline<DirectContext> {
  const {
    cacheLookup,
    classifyDirect,
    classifierModels,
    classifyWithLLM,
    regexRules: rawRegexRules,
    defaultTier,
    tiers,
  } = deps;
  const totalTimeoutMs = deps.totalTimeoutMs;
  const totalTimeoutValid = totalTimeoutMs === undefined
    || (Number.isSafeInteger(totalTimeoutMs) && totalTimeoutMs >= 1 && totalTimeoutMs <= 60_000);
  const disableExternalForInvalidTimeout = !totalTimeoutValid;
  const emitDebug = (
    module: string,
    event: string,
    meta?: Record<string, unknown>,
  ): void => {
    if (deps.instrumentation !== "none") debug(module, event, meta);
  };
  const measureDebug = (module: string, event: string) => {
    if (deps.instrumentation === "none") return (_meta?: Record<string, unknown>) => {};
    return debugMeasure(module, event);
  };

  function lookupEligibleCache(text: string, eligible: boolean | undefined): string | undefined {
    return eligible === false ? undefined : cacheLookup(text);
  }

  function earlyResult(text: string, options: ClassifyOptions<DirectContext> | undefined): ClassificationResult | undefined {
    const diagnostic = diagnosticPurposeOf(options);
    const endPre = measureDebug("pipeline", "regex_pre");
    const pre = classifyCompiled(text, regexRules);
    endPre({ match: !!pre, tier: pre });
    if (pre && pre.includes("/") && !tiers.includes(pre)) {
      if (diagnostic) return { kind: "unclassified", diagnosticTermination: { reason: "no_attempt_regex", sends: 0 } };
      emitDebug("pipeline", "result", { source: "regex", tier: pre, direct: true });
      return { kind: "classified", tier: pre, source: "regex" };
    }
    if (tiers.length === 0) {
      return diagnostic
        ? { kind: "unclassified", diagnosticTermination: { reason: "no_attempt_zero_tiers", sends: 0 } }
        : { kind: "unclassified" };
    }
    const endCache = measureDebug("pipeline", "cache");
    const cached = lookupEligibleCache(text, options?.cacheEligible);
    endCache({ hit: !!cached, bypassed: options?.cacheEligible === false });
    if (cached && tiers.includes(cached)) {
      emitDebug("pipeline", "result", { source: "cache", tier: cached });
      return { kind: "classified", tier: cached, source: "cache" };
    }
    if (diagnostic === "diagnostic-context" && (!classifyDirect || options?.offline || disableExternalForInvalidTimeout)) {
      return { kind: "unclassified", diagnosticTermination: { reason: "direct_stage_absent", sends: 0 } };
    }
    return undefined;
  }

  async function classify(text: string, signal?: AbortSignal, options?: ClassifyOptions<DirectContext>): Promise<ClassificationResult> {
    const startedAt = performance.now();
    const deadlineAt = totalTimeoutValid && totalTimeoutMs !== undefined ? startedAt + totalTimeoutMs : undefined;
    let runController: AbortController | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let removeCallerAbort: (() => void) | undefined;
    let classificationOutcome: ClassificationOutcome | undefined;
    let directObservation: DirectClassifierObservation | undefined;
    const markOutcome = (outcome: ClassificationOutcome): void => {
      if (classificationOutcome === outcome) return;
      classificationOutcome = outcome;
      emitDebug("pipeline", outcome === "deadline" ? "classifier.deadline" : "classifier.aborted", {
        elapsed_ms: Math.round(performance.now() - startedAt),
      });
    };
    const stop = (outcome: ClassificationOutcome): ClassificationResult => {
      markOutcome(outcome);
      return { kind: "unclassified", classificationOutcome: outcome };
    };
    const ensureSignal = (): AbortSignal | undefined => {
      if (runController) return runController.signal;
      if (!signal && deadlineAt === undefined) return undefined;
      runController = new AbortController();
      if (signal) {
        const abortCaller = () => runController?.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
        if (signal.aborted) abortCaller();
        else {
          signal.addEventListener("abort", abortCaller, { once: true });
          removeCallerAbort = () => signal.removeEventListener("abort", abortCaller);
        }
      }
      if (deadlineAt !== undefined) {
        const remaining = Math.max(0, deadlineAt - performance.now());
        deadlineTimer = setTimeout(() => {
          markOutcome("deadline");
          runController?.abort(new DOMException("Classifier deadline exceeded", "TimeoutError"));
        }, remaining);
      }
      return runController.signal;
    };
    const invokeExternal = async <T>(
      operation: (attemptSignal?: AbortSignal) => Promise<T>,
    ): Promise<{ readonly status: "completed"; readonly value: T } | { readonly status: ClassificationOutcome }> => {
      if (signal?.aborted) return { status: "aborted" };
      if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
        markOutcome("deadline");
        return { status: "deadline" };
      }
      const attemptSignal = ensureSignal();
      if (attemptSignal?.aborted) return { status: signal?.aborted ? "aborted" : "deadline" };
      const result = Promise.resolve().then(() => {
        if (attemptSignal?.aborted || signal?.aborted) return undefined as T;
        return operation(attemptSignal);
      });
      if (!attemptSignal) return { status: "completed", value: await result };
      const raced = await new Promise<
        | { readonly status: "completed"; readonly value: T }
        | { readonly status: "rejected"; readonly error: unknown }
        | { readonly status: "aborted" }
      >((resolve) => {
        let settled = false;
        const finish = (value: { readonly status: "completed"; readonly value: T } | { readonly status: "rejected"; readonly error: unknown } | { readonly status: "aborted" }) => {
          if (settled) return;
          settled = true;
          attemptSignal.removeEventListener("abort", abort);
          resolve(value);
        };
        const abort = () => finish({ status: "aborted" });
        attemptSignal.addEventListener("abort", abort, { once: true });
        result.then(
          (value) => finish({ status: "completed", value }),
          (error) => finish({ status: "rejected", error }),
        );
        if (attemptSignal.aborted) abort();
      });
      if (signal?.aborted) return { status: "aborted" };
      if (classificationOutcome === "deadline" || (deadlineAt !== undefined && performance.now() >= deadlineAt)) {
        markOutcome("deadline");
        return { status: "deadline" };
      }
      if (raced.status === "aborted") return { status: "aborted" };
      if (raced.status === "rejected") throw raced.error;
      return raced;
    };
    const withOutcome = <T extends ClassificationResult>(result: T, fallbackKind?: ClassifierFallbackKind, fallbackModel?: string): T => {
      const classifierAttempt = directObservation && directObservation.outcome !== "aborted"
        ? { ...directObservation, fallbackKind: fallbackKind ?? "none", ...(safeModelId(fallbackModel) ? { fallbackModel: safeModelId(fallbackModel) } : {}) }
        : undefined;
      return {
        ...result,
        ...(classificationOutcome ? { classificationOutcome } : {}),
        ...(classifierAttempt ? { classifierAttempt } : {}),
      } as T;
    };

    try {
      if (signal?.aborted) return stop("aborted");
    // Stages 1-2 (direct-model pre-check, zero tiers, cache) plus strict
    // diagnostic admission share one early exit in the factory helper.
    const early = earlyResult(text, options);
    if (early) return early;

    // Stage 3: optional direct classifier (typesafe or pi-native), then prompt fallback.
    if (!options?.offline && classifyDirect && classificationOutcome !== "deadline" && !disableExternalForInvalidTimeout) {
      const endDirect = measureDebug("pipeline", "direct.attempt");
      let directMeasured = false;
      const finishDirect = (meta?: Record<string, unknown>): void => {
        if (directMeasured) return;
        directMeasured = true;
        endDirect(meta);
      };
      try {
        const diagnostic = diagnosticArgOf(options);
        const attempt = await invokeExternal((attemptSignal) => classifyDirect(text, tiers, attemptSignal, options?.directContext, diagnostic));
        if (attempt.status !== "completed") finishDirect({ outcome: attempt.status });
        if (attempt.status === "aborted") return abortedDiagnosticResult(options, stop);
        if (attempt.status === "deadline") markOutcome("deadline");
        const directOutput = attempt.status === "completed" ? attempt.value : undefined;
        const directAttempt = directOutput && "kind" in directOutput && directOutput.kind === "direct-classifier-attempt"
          ? directOutput
          : undefined;
        const judgment = directAttempt?.judgment ?? (directOutput && !directAttempt ? directOutput as ClassificationJudgment : undefined);
        directObservation = safeDirectObservation(directAttempt?.observation, diagnostic !== undefined);
        const tier = judgment?.tier;
        if (attempt.status === "completed") {
          finishDirect({ tier, backend: judgment?.backend, confidence: judgment?.confidence });
        }
        if (judgment && tiers.includes(judgment.tier)) {
          emitDebug("pipeline", "result", { source: "classifier", tier, backend: judgment.backend, model: judgment.model, confidence: judgment.confidence });
          return withOutcome({ kind: "classified", tier: judgment.tier, source: "classifier", judgment }, "none");
        }
        const strictResult = strictDiagnosticResult(options, directObservation, (r) => withOutcome(r, "none"));
        if (strictResult) return strictResult;
      } catch {
        finishDirect({ outcome: signal?.aborted ? "aborted" : "error" });
        emitDebug("pipeline", "direct.error", { aborted: signal?.aborted ?? false });
      }
      if (directCancelled(signal, options?.directContext, directObservation)) return stop("aborted");
    }

    // Existing prompt classifier — try each model in priority order.
    for (const model of options?.offline || disableExternalForInvalidTimeout ? [] : classifierModels) {
      const revoked = promptFallbackRevoked(options as ClassifyOptions<unknown>, directObservation);
      if (revoked) return revoked;
      if (classificationOutcome === "deadline") break;
      const endLLM = measureDebug("pipeline", "classifier.attempt");
      let llmMeasured = false;
      const finishLLM = (meta?: Record<string, unknown>): void => {
        if (llmMeasured) return;
        llmMeasured = true;
        endLLM(meta);
      };
      try {
        const attempt = await invokeExternal((attemptSignal) => classifyWithLLM(model, text, tiers, attemptSignal));
        if (attempt.status !== "completed") finishLLM({ outcome: attempt.status });
        if (attempt.status === "aborted") return stop("aborted");
        if (attempt.status === "deadline") {
          markOutcome("deadline");
          break;
        }
        if (attempt.status !== "completed") continue;
        const output = attempt.value;
        const modelId = model.kind === "registry" ? model.model.id : model.id;
        const judgment = output === undefined ? undefined : normalizeJudgment(output, CLASSIFIER_BACKEND_IDS.prompt);
        const tier = judgment?.tier;
        finishLLM({ model: modelId, tier, backend: judgment?.backend, confidence: judgment?.confidence });
        if (judgment && tiers.includes(judgment.tier)) {
          emitDebug("pipeline", "result", { source: "classifier", tier, backend: judgment.backend, model: judgment.model ?? modelId, confidence: judgment.confidence });
          return withOutcome({ kind: "classified", tier: judgment.tier, source: "classifier", judgment: { ...judgment, model: judgment.model ?? modelId } }, "prompt", judgment.model ?? modelId);
        }
      } catch {
        finishLLM({ outcome: signal?.aborted ? "aborted" : "error" });
        emitDebug("pipeline", "classifier.error", { category: "classifier_failure" });
        console.error("[bifrost] classifier model failed");
      }
      if (signal?.aborted) return stop("aborted");
    }

    if (signal?.aborted) return stop("aborted");

    // Stage 4: regex rules
    const endRegex = measureDebug("pipeline", "regex");
    const regex = classifyCompiled(text, regexRules);
    endRegex({ match: !!regex, tier: regex });
    if (regex) {
      if (tiers.includes(regex)) {
        // Tier name match — route through strategy.
        emitDebug("pipeline", "result", { source: "regex", tier: regex });
        return withOutcome({ kind: "classified", tier: regex, source: "regex" }, "regex");
      }
      if (regex.includes("/")) {
        // Direct model reference (e.g. "opencode-go/glm-5.1" in rule).
        emitDebug("pipeline", "result", { source: "regex", tier: regex, direct: true });
        return withOutcome({ kind: "classified", tier: regex, source: "regex" }, "regex");
      }
    }

    // Stage 4: default fallback
    emitDebug("pipeline", "result", { source: "fallback", tier: defaultTier });
    if (defaultTier) {
      return withOutcome({ kind: "fallback", tier: defaultTier }, "default");
    }

    return withOutcome({ kind: "unclassified" }, "none");
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      removeCallerAbort?.();
    }
  }

  return { classify, matchRule: (text) => classifyCompiled(text, regexRules), rules: rawRegexRules, compiledRules: regexRules };
}
