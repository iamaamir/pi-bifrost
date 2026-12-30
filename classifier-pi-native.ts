import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import type { AuthOperationOptions, ClassifierApi, ClassifierContext, ClassifierModel, ClassifierResult, ModelsClassifierOptions } from "@earendil-works/pi-ai";
import type { ReliabilityStore } from "./reliability-store.ts";
import { debug as bifrostDebug } from "./debug.ts";
import type { TypeSafeObservation, TypeSafeOutcome } from "./classifier-metrics.ts";
import { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_API_KEY_ENV, type ClassificationJudgment, type ClassifierRequest } from "./classifier-backends.ts";
import { abortableDelay, criterionText, CONTEXT_CLASSIFIER_INSTRUCTIONS, DIRECT_CLASSIFIER_INSTRUCTIONS, finite, sleep } from "./classifier-semantics.ts";
import type { ClassifierHistory } from "./modules/conversation-context/capture.ts";
import type { NativeContextObservation, TypeSafeContext } from "./typesafe-classifier.ts";
import { TYPESAFE_MIN_CONFIDENCE } from "./typesafe-classifier.ts";

/**
 * Pi-native classifier transport (ADR 0020). Wraps Pi's own classify() in
 * Bifrost deadline, retry, minConfidence, reliability, and metrics policy.
 * Context-enabled qualified native requests disable Pi transport retries so the
 * existing Bifrost attempt cap remains the only retry policy.
 */
export const DEFAULT_PI_NATIVE_TIMEOUT_MS = 3_000;
export const DEFAULT_PI_NATIVE_MAX_ATTEMPTS = 2;
const MAX_PI_NATIVE_TIMEOUT_MS = 60_000;
const MAX_PI_NATIVE_ATTEMPTS = 3;

export interface PiNativeJudgment extends ClassificationJudgment {
  readonly confidence: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly backend: typeof CLASSIFIER_BACKEND_IDS.piNative;
  readonly model: string;
}

/** Registry surface the transport needs. `ctx.modelRegistry` satisfies it. */
export interface PiClassifierRegistry {
  getModelOfType(type: "classifier", provider: string, modelId: string): ClassifierModel<ClassifierApi> | undefined;
  getAvailableOfType(type: "classifier", provider?: string, options?: AuthOperationOptions): Promise<readonly ClassifierModel<ClassifierApi>[]>;
  classify(model: ClassifierModel<ClassifierApi>, context: ClassifierContext, options?: ModelsClassifierOptions): Promise<ClassifierResult>;
  getRegisteredNativeProvider?(provider: string): unknown;
  getRegisteredProviderConfig?(provider: string): { classifiers?: object } | undefined;
  getProvider?(provider: string): { classify?: unknown } | undefined;
}

/** Feature-detect host classification support. Structural only — no host-name checks. */
export function piClassificationSupported(registry: unknown): boolean {
  const candidate = registry as Partial<PiClassifierRegistry> | undefined;
  return typeof candidate?.classify === "function" && typeof candidate?.getAvailableOfType === "function";
}

export interface PiNativeOptions {
  readonly registry: PiClassifierRegistry;
  /** classifier.piNative.model in provider/id form. Absent resolves from Pi's catalog. */
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly minConfidence?: number;
  readonly reliability?: ReliabilityStore;
  readonly onProviderSelected?: (model: { provider: string; id: string }) => boolean | Promise<boolean>;
  readonly debug?: boolean;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  /** True when no TypeSafe credential resolves. Selects the empty-catalog error text. */
  readonly credentialMissing?: () => boolean;
  readonly observe?: (observation: TypeSafeObservation) => void;
  readonly onProviderError?: (model: { provider: string; id: string }, errorMessage?: string) => void | Promise<void>;
}

type ResolvedClassifierModel = { readonly model: ClassifierModel<ClassifierApi>; readonly id: string };
type ModelResolution = ResolvedClassifierModel | "missing_credential" | "missing_catalog";

function catalogError(cause: "missing_credential" | "missing_catalog"): string {
  return cause === "missing_credential"
    ? `no TypeSafe credential; run /login or set ${TYPE_SAFE_API_KEY_ENV}`
    : "no available classifier model in Pi's catalog; check provider credentials and the enabledModels filter in settings.json";
}

async function resolveClassifierModel(options: PiNativeOptions, signal: AbortSignal): Promise<ModelResolution> {
  const cause = (): "missing_credential" | "missing_catalog" => (options.credentialMissing?.() ? "missing_credential" : "missing_catalog");
  const configured = options.model;
  if (configured) {
    const slash = configured.indexOf("/");
    const model = slash > 0 && slash < configured.length - 1
      ? options.registry.getModelOfType("classifier", configured.slice(0, slash), configured.slice(slash + 1))
      : undefined;
    return model ? { model, id: configured } : cause();
  }
  const [first] = await options.registry.getAvailableOfType("classifier", undefined, { signal });
  return first ? { model: first, id: `${first.provider}/${first.id}` } : cause();
}

function abortableResult<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error) => { signal.removeEventListener("abort", abort); reject(error); },
    );
    // Always attach rejection handling, even if the registry aborted synchronously.
    if (signal.aborted) abort();
  });
}

function buildContext(request: ClassifierRequest, history?: ClassifierHistory): ClassifierContext {
  const criteria: Record<string, string> = {};
  for (const tier of request.tiers) criteria[tier] = criterionText(request.criteria[tier] ?? tier);
  return {
    state: history ? { prompt: request.prompt, ...(history.exchanges && history.exchanges.length > 1
      ? { previous_exchanges: history.exchanges.map(exchange => ({ ...exchange })) }
      : { previous_exchange: { user: history.user, assistant: history.assistant } }) } : { prompt: request.prompt },
    questions: {
      tier: {
        type: "choice",
        instructions: history ? CONTEXT_CLASSIFIER_INSTRUCTIONS : DIRECT_CLASSIFIER_INSTRUCTIONS,
        criteria,
      },
    },
  };
}

/** Pi 1.9 composes extension classifiers over built-in implementations.
 * Native provider objects hide their implementation maps; do not infer capability from their API names.
 */
export function nativeContextApiSupported(api: string | undefined): boolean {
  return api === "typesafe-system-one" || api === "cloudflare-workers-ai-system-one"
    || api === "openai-decisions" || api === "pi-decision";
}

/** Strict diagnostic admission reclassifies pre-admission failures as denials. */
function strictOutcome(strict: boolean, outcome: TypeSafeOutcome): TypeSafeOutcome {
  return strict ? "context_denied" : outcome;
}

function qualifiedNativeContext(registry: PiClassifierRegistry, model: ClassifierModel<ClassifierApi>): boolean {
  if (!nativeContextApiSupported(model.api)) return false;
  if (!registry.getRegisteredNativeProvider || !registry.getRegisteredProviderConfig) return false;
  if (registry.getRegisteredNativeProvider(model.provider)) return false;
  // Without an extension classifier map, Pi dispatches through its built-in API map.
  // A missing API implementation fails inside Pi without delegating a request.
  if (registry.getRegisteredProviderConfig(model.provider)?.classifiers) return false;
  return typeof registry.getProvider?.(model.provider)?.classify === "function";
}

/** Log the prepared registry input, not host-owned HTTP credentials or body. */
function logNativeInput(resolved: ResolvedClassifierModel, context: ClassifierContext, traceId: string): void {
  bifrostDebug("classifier", "request_content", {
    backend: "pi-native", model: resolved.id, native_api: resolved.model.api,
    trace_id: traceId, stage: "registry_input", request: context,
  });
}

/**
 * Pi exposes only errorMessage, not structured HTTP status or headers.
 * Recognize transient errors conservatively; unknown errors stop, not retry.
 */
const NON_RETRYABLE_QUOTA = /insufficient[_ ]quota|out of budget|quota exceeded|billing|monthly usage limit|available balance|GoUsageLimitError|FreeUsageLimitError|subscription_sharing_usage_limit_exceeded/i;
const AUTH_ERROR = /\b(?:401|403)\b|unauthorized|forbidden|invalid[_ -]?(?:api[_ -]?)?key|authentication|login required/i;
const RATE_LIMIT = /\b(?:429|529)\b|rate.?limit/i;
const TERMINAL_HTTP = /\b4\d\d\b|bad request|invalid[_ -]?request|validation failed/i;
const TRANSIENT_ERROR = /\b(?:408|500|502|503|504)\b|timeout|timed out|temporar|overload|network|connection|socket|fetch failed|econnreset|econnrefused|enotfound/i;

function errorPolicy(message: string | undefined, thrown: boolean, decisionsStatus?: number): { outcome: TypeSafeOutcome; retry: boolean; quota?: boolean } {
  // Pi Decisions deliberately stops on a gateway 504, not on generic timeouts.
  if (decisionsStatus === 504) return { outcome: "network", retry: false };
  if (NON_RETRYABLE_QUOTA.test(message ?? "")) return { outcome: RATE_LIMIT.test(message ?? "") ? "rate_limited" : "http", retry: false, quota: true };
  if (AUTH_ERROR.test(message ?? "")) return { outcome: "auth", retry: false };
  if (RATE_LIMIT.test(message ?? "")) return { outcome: "rate_limited", retry: true };
  if (TERMINAL_HTTP.test(message ?? "") && !/\b408\b/.test(message ?? "")) return { outcome: "http", retry: false };
  if (TRANSIENT_ERROR.test(message ?? "") || thrown) return { outcome: "network", retry: true };
  return { outcome: "http", retry: false };
}

/** Decode only provider data needed for routing. Invalid data is a classifier miss. */
export function decodePiNativeJudgment(result: ClassifierResult, tiers: readonly string[], minConfidence = 0, resolvedId?: string): PiNativeJudgment | undefined {
  const answer = result.answers?.tier;
  if (!answer || answer.type !== "choice") return undefined;
  if (typeof answer.choice !== "string" || !tiers.includes(answer.choice)) return undefined;
  if (!finite(answer.confidence) || answer.confidence < minConfidence || answer.confidence > 1) return undefined;
  const raw = answer.probabilities;
  if (!raw || typeof raw !== "object") return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== tiers.length || tiers.some((tier) => !Object.prototype.hasOwnProperty.call(raw, tier)) || keys.some((key) => !tiers.includes(key))) return undefined;
  const probabilities: Record<string, number> = {};
  const values: number[] = [];
  let sum = 0;
  for (const tier of tiers) {
    const probability = raw[tier];
    if (!finite(probability) || probability < 0 || probability > 1) return undefined;
    probabilities[tier] = probability;
    values.push(probability);
    sum += probability;
  }
  if (Math.abs(sum - 1) > 0.001) return undefined;
  const max = Math.max(...values);
  const chosenProbability = probabilities[answer.choice];
  if (chosenProbability === undefined || Math.abs(chosenProbability - max) > 1e-9) return undefined;
  return {
    tier: answer.choice,
    confidence: answer.confidence,
    probabilities,
    backend: CLASSIFIER_BACKEND_IDS.piNative,
    model: resolvedId ?? `${result.provider}/${result.model}`,
  };
}

function combineSignals(first?: AbortSignal, second?: AbortSignal): AbortSignal | undefined {
  return first && second ? AbortSignal.any([first, second]) : first ?? second;
}

export function createPiNativeClassifier(options: PiNativeOptions) {
  const timeoutMs = Math.min(MAX_PI_NATIVE_TIMEOUT_MS, Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_PI_NATIVE_TIMEOUT_MS)));
  const maxAttempts = Math.min(MAX_PI_NATIVE_ATTEMPTS, Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_PI_NATIVE_MAX_ATTEMPTS)));
  const sleepImpl = options.sleepImpl ?? sleep;
  let warnedMissingModel = false;

  return async function classifyWithPi(
    request: ClassifierRequest,
    signal?: AbortSignal,
    onObservation?: (observation: TypeSafeObservation) => void,
    directContext?: TypeSafeContext,
  ): Promise<PiNativeJudgment | undefined> {
    const startedAt = performance.now();
    const deadline = startedAt + timeoutMs;
    const controller = new AbortController();
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      controller.abort(new DOMException("Aborted", "AbortError"));
    };
    const callerSignal = combineSignals(signal, directContext?.signal);

    function isCancelled(): boolean {
      if (cancelled) return true;
      try {
        if (callerSignal?.aborted || directContext?.isCurrent() === false) cancel();
      } catch {
        console.error("[bifrost] pi-native context authority read failed");
        cancel();
      }
      return cancelled;
    }

    function qualifyContext(model: ClassifierModel<ClassifierApi>): boolean {
      // Preserve D04 logging and capability reads when history is off.
      if (directContext === undefined && model.api !== "typesafe-system-one") return false;
      try {
        return qualifiedNativeContext(options.registry, model);
      } catch {
        console.error("[bifrost] pi-native adapter capability read failed");
        cancel();
        return false;
      }
    }

    function deadlineExpired(): boolean {
      return performance.now() >= deadline || controller.signal.aborted;
    }

    function captureHistory(context: TypeSafeContext | undefined): ClassifierHistory | undefined {
      if (isCancelled()) return undefined;
      try {
        return context?.capture();
      } catch {
        console.error("[bifrost] pi-native context capture failed");
        cancel();
        return undefined;
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const traceId = randomUUID();
    const trace = (event: string, meta: Record<string, unknown> = {}) => {
      if (options.debug) bifrostDebug(CLASSIFIER_BACKEND_IDS.piNative, event, { trace_id: traceId, model: options.model, ...(request.requestId ? { parent_request_id: request.requestId } : {}), ...meta });
    };
    let stage: NativeContextObservation["stage"] = "discovery";
    let guard: NativeContextObservation["guard"] = "not_observed";
    let delegatedSends = 0;
    let sentHistory: NativeContextObservation["history"] = "not_observed";
    let api: string | undefined;
    let contextQualified: boolean | undefined;
    const strict = request.purpose === "diagnostic-context";
    let admittedHistory: ClassifierHistory | undefined;
    let attemptResponseStatus: number | undefined;
    let attemptActive = false;
    function contextualRequestOptions(history: ClassifierHistory | undefined, attempt: number, model: ClassifierModel<ClassifierApi>): ModelsClassifierOptions {
      // Pi owns the URL, payload and credentials. Check authority immediately
      // before sending, and leave retries to Bifrost.
      const guardedFetch: typeof globalThis.fetch = async (input, init) => {
        if (!attemptActive || attempt !== attempts) throw new DOMException("Stale native attempt", "AbortError");
        stage = "pre_send";
        guard = "blocked";
        isCancelled();
        if (strict && !qualifyContext(model)) {
          contextQualified = false;
          cancel();
        }
        if (performance.now() >= deadline) controller.abort(new DOMException("Timed out", "TimeoutError"));
        controller.signal.throwIfAborted();
        init?.signal?.throwIfAborted();
        sentHistory = history ? "included" : "prompt-only";
        trace("request", { attempt, history: sentHistory });
        guard = "delegated";
        delegatedSends += 1;
        stage = "response";
        const response = await globalThis.fetch(input, { ...init, redirect: "error" });
        // A settled, superseded or revoked attempt cannot update current evidence.
        if (attemptActive && attempt === attempts && !isCancelled() && !deadlineExpired()) {
          if (api === "openai-decisions") attemptResponseStatus = response.status;
          trace("http_response", { attempt, status: response.status, ok: response.ok });
        }
        return response;
      };
      return { signal: controller.signal, maxRetries: 0, fetch: guardedFetch };
    }

    trace("start", { tiers: request.tiers, prompt_length: request.prompt.length, timeout_ms: timeoutMs, max_attempts: maxAttempts });
    let attempts = 0;
    let observed = false;
    let trialClaimed = false;
    let key = "";
    let resolvedModelId: string | undefined;
    function abandonOwnedTrial(): void {
      if (!trialClaimed) return;
      trialClaimed = false;
      options.reliability?.abandonTrial(key);
    }

    const finish = (outcome: TypeSafeOutcome, judgment?: PiNativeJudgment): PiNativeJudgment | undefined => {
      if (outcome === "aborted") abandonOwnedTrial();
      trace("finish", {
        outcome,
        attempts,
        model: judgment?.model ?? resolvedModelId,
        tier: judgment?.tier,
        confidence: judgment?.confidence,
        native_api: api, context_qualified: contextQualified, stage, guard, delegated_sends: delegatedSends, history: sentHistory,
        elapsed_ms: Math.round(performance.now() - startedAt),
      });
      if (!observed) {
        observed = true;
        const diagnostic = request.purpose === "diagnostic-prompt" || request.purpose === "diagnostic-context";
        const observation: TypeSafeObservation = Object.freeze({
          outcome,
          latencyMs: performance.now() - startedAt,
          attempts,
          model: judgment?.model ?? resolvedModelId,
          tier: judgment?.tier,
          confidence: judgment?.confidence,
          ...(diagnostic ? {
            requestId: request.requestId,
            traceId,
            // Pi owns native authentication; Bifrost has no correlated acquisition fact.
            credentialSource: "unknown" as const,
            credentialAcquisition: "pi" as const,
            // Contextual calls always attest their count (0 before any send);
            // unguarded prompt-only calls omit it rather than manufacture 0.
            ...(request.purpose === "diagnostic-context" || sentHistory !== "not_observed" ? { delegatedSends } : {}),
            historyObservation: sentHistory,
            ...(outcome === "low_confidence" && judgment ? { rejectedProbabilities: judgment.probabilities } : {}),
          } : {}),
        });
        try {
          options.observe?.(observation);
        } catch {
          console.error("[bifrost] pi-native observation failed");
        }
        try {
          directContext?.observeNative?.({ model: resolvedModelId, api, contextQualified, stage, guard, delegatedSends, history: sentHistory, outcome });
        } catch {
          console.error("[bifrost] pi-native context observation failed");
        }
        try {
          onObservation?.(observation);
        } catch {
          // Per-call observers are advisory and must not change classification.
        }
      }
      return judgment;
    };

    try {
      callerSignal?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), timeoutMs);
      if (!piClassificationSupported(options.registry)) return finish(strictOutcome(strict, "unsupported"));
      if (isCancelled()) return finish("aborted");
      let resolved: ModelResolution;
      try {
        resolved = await abortableResult(resolveClassifierModel(options, controller.signal), controller.signal);
      } catch {
        if (isCancelled()) return finish("aborted");
        if (deadlineExpired()) return finish("timeout");
        trace("discovery_error", { outcome: "network" });
        return finish(strictOutcome(strict, "network"));
      }
      if (isCancelled()) return finish("aborted");
      if (deadlineExpired()) return finish("timeout");
      if (typeof resolved === "string") {
        if (!warnedMissingModel) {
          warnedMissingModel = true;
          console.error(`[bifrost] pi-native classifier disabled: ${catalogError(resolved)}`);
        }
        trace("model_missing", { cause: resolved });
        return finish(strictOutcome(strict, resolved === "missing_credential" ? "missing_key" : "missing_catalog"));
      }
      resolvedModelId = resolved.id;
      api = resolved.model.api;
      stage = "admission";
      const providerAvailable = async (): Promise<boolean> => {
        try {
          return !options.onProviderSelected || await abortableResult(
            Promise.resolve().then(() => options.onProviderSelected!(resolved.model)), controller.signal,
          );
        } catch {
          return false;
        }
      };
      const available = await providerAvailable();
      if (isCancelled()) return finish("aborted");
      if (deadlineExpired()) return finish("timeout");
      // Admission (provider availability, plus strict diagnostic admission
      // before claiming) is one nested decision; the parent flow stays linear.
      const admissionOutcome = (): TypeSafeOutcome | undefined => {
        // Strict denial precedes provider-availability fallback eligibility.
        if (strict) {
          contextQualified = qualifyContext(resolved.model);
          if (!contextQualified) {
            trace("context_denied");
            return "context_denied";
          }
          stage = "capture";
          admittedHistory = captureHistory(directContext);
          if (isCancelled()) return "aborted";
          if (!admittedHistory) {
            trace("context_denied");
            return "context_denied";
          }
        }
        if (!available) {
          trace("provider_circuit_open", { provider: resolved.model.provider });
          return "circuit_open";
        }
        return undefined;
      };
      const admission = admissionOutcome();
      if (admission) return finish(admission);
      key = `classifier/${CLASSIFIER_BACKEND_IDS.piNative}/${resolved.id}`;
      if (options.reliability) {
        const claim = options.reliability.tryClaimTrial(key);
        if (!claim.allowed) {
          trace("circuit_open");
          return finish("circuit_open");
        }
        trialClaimed = claim.claimed;
      }

      const recordFailure = (reason: string) => {
        options.reliability?.recordFailure(key, "classifier", reason);
        trialClaimed = false;
      };
      const recordSuccess = () => {
        options.reliability?.recordSuccess(key, "classifier");
        trialClaimed = false;
      };

      // Strict diagnostic calls reuse their admission qualification; a later
      // flip is handled as revocation by the per-attempt requalification below.
      const qualifiedForCall = (): boolean => {
        if (!strict) contextQualified = qualifyContext(resolved.model);
        return contextQualified === true;
      };
      contextQualified = qualifiedForCall();
      const contextual = contextQualified ? directContext : undefined;
      if (!contextual) guard = "not_used";
      stage = "capture";
      const historyForCall = (): ClassifierHistory | undefined => (strict ? admittedHistory : captureHistory(contextual));
      const history = historyForCall();
      if (isCancelled()) return finish("aborted");

      const context = buildContext(request, history);
      if (contextQualified) logNativeInput(resolved, context, traceId);
      const optionsForAttempt = contextual
        ? (attempt: number) => contextualRequestOptions(history, attempt, resolved.model)
        : () => ({ signal: controller.signal });

      function acceptJudgment(result: ClassifierResult, modelId: string, attempt: number): PiNativeJudgment | undefined {
        const judgment = decodePiNativeJudgment(result, request.tiers, 0, modelId);
        trace("decoded", { attempt, tier: judgment?.tier, confidence: judgment?.confidence, valid: Boolean(judgment) });
        if (!judgment) {
          recordFailure("decoder");
          return finish("invalid_response");
        }
        recordSuccess();
        if (judgment.confidence < (options.minConfidence ?? TYPESAFE_MIN_CONFIDENCE)) {
          trace("low_confidence", { confidence: judgment.confidence, min_confidence: options.minConfidence ?? TYPESAFE_MIN_CONFIDENCE });
          finish("low_confidence", judgment);
          return undefined;
        }
        trace("success", { tier: judgment.tier, confidence: judgment.confidence, attempts, model: judgment.model });
        return finish("success", judgment);
      }

      async function retryAdmission(attempt: number, model: ClassifierModel<ClassifierApi>): Promise<TypeSafeOutcome | undefined> {
        if (await providerAvailable()) return undefined;
        if (isCancelled()) return "aborted";
        if (deadlineExpired()) {
          recordFailure("timeout");
          return "timeout";
        }
        abandonOwnedTrial();
        trace("provider_circuit_open", { provider: model.provider, attempt });
        return "circuit_open";
      }

      async function waitForRetry(attempt: number): Promise<TypeSafeOutcome | undefined> {
        const delay = Math.min(1_000 * 2 ** (attempt - 1), 30_000);
        if (delay >= deadline - performance.now()) {
          recordFailure("timeout");
          return "timeout";
        }
        stage = "retry_wait";
        trace("retry_wait", { attempt, delay_ms: delay });
        if (await abortableDelay(delay, sleepImpl, controller.signal)) return undefined;
        if (isCancelled()) return "aborted";
        recordFailure("timeout");
        return "timeout";
      }

      let failure: TypeSafeOutcome = "network";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (isCancelled()) return finish("aborted");
        if (attempt > 1) {
          const rejection = await retryAdmission(attempt, resolved.model);
          if (rejection) return finish(rejection);
        }
        if (isCancelled()) return finish("aborted");
        attempts = attempt;
        attemptResponseStatus = undefined;
        const remaining = deadline - performance.now();
        trace("attempt", { attempt, model: resolved.id, remaining_ms: Math.max(0, Math.round(remaining)) });
        if (remaining <= 0) { failure = "timeout"; break; }

        // Pi captures its provider synchronously before awaiting request-time auth.
        if (contextual && !qualifyContext(resolved.model)) {
          contextQualified = false;
          cancel();
          return finish("aborted");
        }
        const requestOptions = optionsForAttempt(attempt);
        attemptActive = true;
        stage = "native_call";
        let result: ClassifierResult | undefined;
        try {
          result = await abortableResult(options.registry.classify(resolved.model, context, requestOptions), controller.signal);
        } catch {
          // The common post-await guard handles cancellation and timeout.
          result = undefined;
        } finally {
          attemptActive = false;
        }
        if (isCancelled()) return finish("aborted");
        if (deadlineExpired()) {
          recordFailure("timeout");
          return finish("timeout");
        }

        if (result?.stopReason === "aborted") {
          trace("aborted", { attempt });
          return finish("aborted");
        }
        if (result?.stopReason === "stop") return acceptJudgment(result, resolved.id, attempt);

        const policy = errorPolicy(result?.errorMessage, !result, attemptResponseStatus);
        failure = policy.outcome;
        try {
          await abortableResult(
            Promise.resolve().then(() => {
              if (!isCancelled() && !deadlineExpired()) return options.onProviderError?.(resolved.model, result?.errorMessage);
            }),
            controller.signal,
          );
        } catch {
          // Provider pause recording is advisory; the common guard handles cancellation.
        }
        if (isCancelled()) return finish("aborted");
        if (deadlineExpired()) {
          recordFailure("timeout");
          return finish("timeout");
        }
        trace("error", { attempt, stop_reason: result?.stopReason, outcome: failure, retryable: policy.retry });
        if (!policy.retry) {
          if (failure === "auth") {
            // New credentials can make the next attempt succeed; do not poison a circuit.
            abandonOwnedTrial();
          } else {
            recordFailure(policy.quota ? "quota" : failure);
          }
          return finish(failure);
        }
        if (attempt < maxAttempts) {
          const stop = await waitForRetry(attempt);
          if (stop) return finish(stop);
        }
      }
      if (isCancelled()) return finish("aborted");
      recordFailure(failure);
      return finish(failure);
    } catch {
      // An unexpected local defect must not grant contextual fallback authority.
      console.error("[bifrost] pi-native execution failed");
      cancel();
      return finish("aborted");
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", cancel);
      abandonOwnedTrial();
    }
  };
}
