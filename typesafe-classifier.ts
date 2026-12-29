import { performance } from "node:perf_hooks";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { ReliabilityStore } from "./reliability-store.ts";
import { debug as bifrostDebug } from "./debug.ts";
import type { TypeSafeObservation, TypeSafeOutcome } from "./classifier-metrics.ts";
import { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_API_KEY_ENV, TYPE_SAFE_CREDENTIAL_KEY, TYPE_SAFE_ENDPOINT, TYPE_SAFE_MODEL, isTypeSafeModel, type TypeSafeModel, type ClassificationJudgment, type ClassifierRequest } from "./classifier-backends.ts";
import { abortableDelay, criterionText, CONTEXT_CLASSIFIER_INSTRUCTIONS, DIRECT_CLASSIFIER_INSTRUCTIONS, finite, sleep } from "./classifier-semantics.ts";
import type { ClassifierHistory } from "./modules/conversation-context/capture.ts";

/** Compatibility exports for the TypeSafe provider seam and benchmark. */
export const TYPESAFE_SYSTEMONE_URL = TYPE_SAFE_ENDPOINT;
export const TYPESAFE_MODEL: TypeSafeModel = TYPE_SAFE_MODEL;
export const DEFAULT_TYPESAFE_TIMEOUT_MS = 3_000;
export const DEFAULT_TYPESAFE_MAX_ATTEMPTS = 2;
const MAX_TYPESAFE_TIMEOUT_MS = 60_000;
const MAX_TYPESAFE_ATTEMPTS = 3;
/** Cap the materialized decode buffer; classification needs kilobytes, not megabytes. */
const MAX_RESPONSE_BODY_BYTES = 1_048_576;
export const TYPESAFE_MIN_CONFIDENCE = 0.8;

/** @deprecated Use `ClassifierRequest`. Kept for the benchmark and provider seam. */
export type TypeSafeInput = ClassifierRequest;

export interface TypeSafeJudgment extends ClassificationJudgment {
  readonly confidence: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly backend: typeof CLASSIFIER_BACKEND_IDS.typesafe;
  readonly model: TypeSafeModel;
}

export interface TypeSafeFetch {
  (input: string | URL, init?: RequestInit): Promise<Response>;
}

export interface TypeSafeOptions {
  readonly apiKey?: string;
  readonly fetchImpl?: TypeSafeFetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly signal?: AbortSignal;
  readonly reliability?: ReliabilityStore;
  readonly debug?: boolean;
  readonly minConfidence?: number;
  readonly model?: TypeSafeModel;
  readonly observe?: (observation: TypeSafeObservation) => void;
}

/** Content-free observations of the native transport, not routing authority. */
export interface NativeContextObservation {
  readonly model?: string;
  readonly api?: string;
  readonly contextQualified?: boolean;
  readonly stage: "discovery" | "admission" | "capture" | "native_call" | "pre_send" | "response" | "retry_wait";
  readonly guard: "not_observed" | "not_used" | "blocked" | "delegated";
  readonly delegatedSends: number;
  readonly history: "not_observed" | "prompt-only" | "included";
  readonly outcome?: TypeSafeOutcome;
}

/** Per-decision authority; the host supplies a lazy, bounded projection. */
export interface TypeSafeContext {
  readonly signal?: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly capture: () => ClassifierHistory | undefined;
  readonly observeNative?: (observation: NativeContextObservation) => void;
  readonly observeDirect?: (sends: number, history: boolean, outcome: TypeSafeOutcome) => void;
}

export function buildTypeSafeRequest(input: TypeSafeInput, history?: ClassifierHistory, model: TypeSafeModel = TYPESAFE_MODEL): Record<string, unknown> {
  const criteria: Record<string, string> = {};
  for (const tier of input.tiers) criteria[tier] = criterionText(input.criteria[tier] ?? tier);
  return {
    state: history ? { prompt: input.prompt, ...(history.exchanges && history.exchanges.length > 1
      ? { previous_exchanges: history.exchanges.map(exchange => ({ ...exchange })) }
      : { previous_exchange: { user: history.user, assistant: history.assistant } }) } : input.prompt,
    model,
    questions: {
      tier: {
        type: "choice",
        instructions: history ? CONTEXT_CLASSIFIER_INSTRUCTIONS : DIRECT_CLASSIFIER_INSTRUCTIONS,
        criteria,
      },
    },
  };
}

function strictRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const allowed = new Set([...required, ...optional]);
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key !== "string" || !allowed.has(key))) return undefined;
    for (const key of required) {
      const descriptor = descriptors[key];
      if (!descriptor || !("value" in descriptor)) return undefined;
    }
    for (const key of ownKeys) {
      const descriptor = descriptors[key as string];
      if (!descriptor || !("value" in descriptor)) return undefined;
    }
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Decode only provider data needed for routing. Invalid data is a classifier miss. */
export function decodeTypeSafeJudgment(
  payload: unknown,
  tiers: readonly string[],
  minConfidence = TYPESAFE_MIN_CONFIDENCE,
  model: TypeSafeModel | string = TYPESAFE_MODEL,
): TypeSafeJudgment | undefined {
  if (!isTypeSafeModel(model)) return undefined;
  const requestedModel = model;
  const body = strictRecord(payload, ["model", "answers"], ["usage"]);
  if (!body || body.model !== requestedModel) return undefined;
  const answers = strictRecord(body.answers, ["tier"]);
  if (!answers) return undefined;
  const value = strictRecord(answers.tier, ["type", "choice", "confidence", "probabilities"]);
  if (!value || value.type !== "choice" || typeof value.choice !== "string" || !tiers.includes(value.choice)) return undefined;
  if (!finite(value.confidence) || value.confidence < minConfidence || value.confidence > 1) return undefined;
  const raw = strictRecord(value.probabilities, tiers);
  if (!raw) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== tiers.length || tiers.some((tier) => !Object.prototype.hasOwnProperty.call(raw, tier)) || keys.some((key) => !tiers.includes(key))) return undefined;
  const probabilities: Record<string, number> = {};
  let sum = 0;
  for (const tier of tiers) {
    const probability = raw[tier];
    if (!finite(probability) || probability < 0 || probability > 1) return undefined;
    probabilities[tier] = probability;
    sum += probability;
  }
  if (Math.abs(sum - 1) > 0.001) return undefined;
  const max = Math.max(...tiers.map((tier) => probabilities[tier]));
  if (Math.abs(probabilities[value.choice] - max) > 1e-9) return undefined;
  return { tier: value.choice, confidence: value.confidence, probabilities, backend: CLASSIFIER_BACKEND_IDS.typesafe, model: requestedModel };
}

function retryable(status: number | undefined): boolean {
  return status === undefined || status === 429 || status === 529;
}

function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function cancelResponseBody(response: Response | undefined): Promise<void> {
  if (!response?.body || response.bodyUsed) return;
  try {
    await response.body.cancel();
  } catch {
    // Cleanup failure must not replace classifier outcome.
  }
}

/**
 * Decode a streamed response body under a byte budget and the caller's signal.
 *
 * Over-budget bodies and aborts both reject, and cleanup never outlives those
 * bounds: a reader whose cancellation stays pending is raced against the same
 * abort promise, so a custom fetch cannot hold the classifier call open.
 */
async function readResponseJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) return response.json();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let rejectAborted: (reason?: unknown) => void = () => {};
  const abort = () => rejectAborted(signal.reason ?? new DOMException("Aborted", "AbortError"));
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = reject;
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    while (true) {
      const result = await Promise.race([reader.read(), aborted]);
      if (result.done) break;
      // Bound the decode buffer before retaining the chunk: a hostile or stuck
      // provider endpoint must degrade to a classifier miss instead of growing
      // the RSS past the budget, even when one chunk is larger than it.
      if (total + result.value.byteLength > MAX_RESPONSE_BODY_BYTES) {
        throw new Error(`provider response exceeds the bounded decode budget (${MAX_RESPONSE_BODY_BYTES} bytes)`);
      }
      chunks.push(result.value);
      total += result.value.byteLength;
    }
  } catch (error) {
    try { await Promise.race([reader.cancel(), aborted]); } catch { /* cleanup only */ }
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export type TypeSafeCredentialSource = "auth-file" | "environment" | "missing";

function resolveCredentialKey(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const match = value.match(/^\$\{?([A-Z][A-Z0-9_]*)\}?$/);
  if (match) return process.env[match[1]];
  return value;
}

export function resolveTypeSafeApiKey(): { apiKey?: string; source: TypeSafeCredentialSource } {
  try {
    const credential = readStoredCredential(TYPE_SAFE_CREDENTIAL_KEY);
    if (credential && credential.type === "api_key") {
      const key = resolveCredentialKey(credential.key);
      if (key) return { apiKey: key, source: "auth-file" };
    }
  } catch {
    console.error("[bifrost] failed to read TypeSafe credential");
  }
  const apiKey = process.env[TYPE_SAFE_API_KEY_ENV];
  return apiKey ? { apiKey, source: "environment" } : { source: "missing" };
}



/** Strict diagnostic admission reclassifies pre-admission failures as denials. */
function strictOutcome(strict: boolean, outcome: TypeSafeOutcome): TypeSafeOutcome {
  return strict ? "context_denied" : outcome;
}

function strictAdmission(
  input: TypeSafeInput,
  context: TypeSafeContext | undefined,
  cancelled: () => boolean,
  traceDenied: () => void,
): { readonly outcome: TypeSafeOutcome | undefined; readonly history: ClassifierHistory | undefined } {
  if (input.purpose !== "diagnostic-context") return { outcome: undefined, history: undefined };
  let captured: ClassifierHistory | undefined;
  try { captured = context?.capture(); } catch { return { outcome: "context_denied", history: undefined }; }
  if (cancelled()) return { outcome: "aborted", history: captured };
  if (!context || !captured) {
    traceDenied();
    return { outcome: "context_denied", history: undefined };
  }
  return { outcome: undefined, history: captured };
}

function historyForAttempt(
  strict: boolean,
  admittedHistory: ClassifierHistory | undefined,
  context: TypeSafeContext | undefined,
): ClassifierHistory | undefined {
  return strict ? admittedHistory : context?.capture();
}

/** Thin System One adapter. Returns misses for all transport/decoder failures. */
export function createTypeSafeClassifier(options: TypeSafeOptions = {}) {
  const resolvedCredential = options.apiKey === undefined
    ? resolveTypeSafeApiKey()
    : { apiKey: options.apiKey, source: "supplied" as const };
  const apiKey = resolvedCredential.apiKey;
  const credentialSource = resolvedCredential.source;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? sleep;
  const timeoutMs = Math.min(MAX_TYPESAFE_TIMEOUT_MS, Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_TYPESAFE_TIMEOUT_MS)));
  const maxAttempts = Math.min(MAX_TYPESAFE_ATTEMPTS, Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_TYPESAFE_MAX_ATTEMPTS)));
  const resolvedModel: TypeSafeModel | undefined =
    options.model === undefined ? TYPE_SAFE_MODEL : isTypeSafeModel(options.model) ? options.model : undefined;
  const circuitKey = () => `classifier/${CLASSIFIER_BACKEND_IDS.typesafe}/${resolvedModel ?? "invalid"}`;
  let warnedMissingKey = false;

  return async function classify(
    input: TypeSafeInput,
    signal?: AbortSignal,
    onObservation?: (observation: TypeSafeObservation) => void,
    context?: TypeSafeContext,
  ): Promise<TypeSafeJudgment | undefined> {
    const activeSignal = signal ?? options.signal;
    const cancelled = () => activeSignal?.aborted || (context !== undefined && !context.isCurrent());
    const contextStale = () => context !== undefined && cancelled();
    const startedAt = performance.now();
    const traceId = `ts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const trace = (event: string, meta: Record<string, unknown> = {}) => {
      if (options.debug) bifrostDebug(CLASSIFIER_BACKEND_IDS.typesafe, event, {
        trace_id: traceId, model: resolvedModel, ...(input.requestId ? { parent_request_id: input.requestId } : {}), ...meta,
      });
    };
    trace("start", { tiers: input.tiers, prompt_length: input.prompt.length, timeout_ms: timeoutMs, max_attempts: maxAttempts });
    let attempts = 0;
    let observed = false;
    let trialClaimed = false;
    let delegatedSends = 0;
    let historyIncluded = false;
    const finish = (outcome: TypeSafeOutcome, judgment?: TypeSafeJudgment): TypeSafeJudgment | undefined => {
      if (outcome === "aborted" && trialClaimed) {
        options.reliability?.abandonTrial(circuitKey());
        trialClaimed = false;
      }
      trace("finish", {
        outcome,
        attempts,
        tier: judgment?.tier,
        confidence: judgment?.confidence,
        elapsed_ms: Math.round(performance.now() - startedAt),
      });
      if (!observed) {
        observed = true;
        const diagnostic = input.purpose === "diagnostic-prompt" || input.purpose === "diagnostic-context";
        const observation: TypeSafeObservation = Object.freeze({
          outcome,
          latencyMs: performance.now() - startedAt,
          attempts,
          model: resolvedModel,
          tier: judgment?.tier,
          confidence: judgment?.confidence,
          ...(diagnostic ? {
            requestId: input.requestId,
            traceId,
            credentialSource,
            credentialAcquisition: "bifrost" as const,
            delegatedSends,
            historyObservation: delegatedSends === 0 ? "not_observed" as const : historyIncluded ? "included" as const : "prompt-only" as const,
            ...(outcome === "low_confidence" && judgment ? { rejectedProbabilities: judgment.probabilities } : {}),
          } : {}),
        });
        try {
          options.observe?.(observation);
        } catch {
          console.error("[bifrost] TypeSafe observation failed");
        }
        try {
          context?.observeDirect?.(delegatedSends, historyIncluded, outcome);
        } catch {
          console.error("[bifrost] TypeSafe context observation failed");
        }
        try {
          onObservation?.(observation);
        } catch {
          // Per-call observers are advisory and must not change classification.
        }
      }
      return judgment;
    };
    const strict = input.purpose === "diagnostic-context";
    if (resolvedModel === undefined) {
      trace("invalid_model");
      return finish("invalid_model");
    }
    if (!apiKey) {
      trace("credential_missing");
      if (!warnedMissingKey) { warnedMissingKey = true; console.error(`[bifrost] TypeSafe classifier disabled: configure ~/.pi/agent/auth.json or ${TYPE_SAFE_API_KEY_ENV}`); }
      return finish(strictOutcome(strict, "missing_key"));
    }
    if (context && cancelled()) return finish("aborted");
    // Strict admission runs before claiming a trial; ordinary calls keep claim-before-capture ordering.
    const admitted = strictAdmission(input, context, cancelled, () => trace("context_denied"));
    if (admitted.outcome) return finish(admitted.outcome);
    const key = circuitKey();
    const now = Date.now();
    if (options.reliability) {
      const claim = options.reliability.tryClaimTrial(key, now);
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
    const deadline = performance.now() + timeoutMs;
    let body: string;
    try {
      if (contextStale()) return finish("aborted");
      const history = historyForAttempt(strict, admitted.history, context);
      historyIncluded = history !== undefined;
      const prepared = buildTypeSafeRequest(input, history, resolvedModel);
      body = JSON.stringify(prepared);
      bifrostDebug("classifier", "request_content", { backend: "typesafe", trace_id: traceId, request: prepared });
    } catch {
      // A host authority/capture failure is not a provider miss.
      return finish("aborted");
    }

    type AttemptResult =
      | { readonly kind: "finished"; readonly value: TypeSafeJudgment | undefined }
      | { readonly kind: "retry"; readonly failure: TypeSafeOutcome; readonly delay: number };
    const done = (outcome: TypeSafeOutcome, judgment?: TypeSafeJudgment): AttemptResult => {
      const value = finish(outcome, judgment);
      return { kind: "finished", value: outcome === "success" ? value : undefined };
    };

    async function runAttempt(attempt: number, remaining: number): Promise<AttemptResult> {
      const controller = new AbortController();
      const abort = () => controller.abort(new DOMException("Aborted", "AbortError"));
      activeSignal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), remaining);
      let response: Response | undefined;
      let phase: "fetch" | "body" = "fetch";
      try {
        if (contextStale()) return done("aborted");
        trace("request", { attempt, endpoint: TYPESAFE_SYSTEMONE_URL, history: historyIncluded ? "included" : "prompt-only" });
        delegatedSends += 1;
        response = await fetchImpl(TYPESAFE_SYSTEMONE_URL, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body,
          signal: controller.signal,
          redirect: "error",
        });
        if (contextStale()) return done("aborted");
        trace("response", { attempt, status: response.status, ok: response.ok });

        if (response.ok) {
          phase = "body";
          const payload = await readResponseJson(response, controller.signal);
          if (contextStale()) return done("aborted");
          const judgment = decodeTypeSafeJudgment(payload, input.tiers, 0, resolvedModel);
          trace("decoded", { attempt, tier: judgment?.tier, confidence: judgment?.confidence, valid: Boolean(judgment) });
          if (!judgment) {
            recordFailure("decoder");
            return done("invalid_response");
          }
          recordSuccess();
          if (judgment.confidence < (options.minConfidence ?? TYPESAFE_MIN_CONFIDENCE)) {
            trace("low_confidence", { confidence: judgment.confidence, min_confidence: options.minConfidence ?? TYPESAFE_MIN_CONFIDENCE });
            return done("low_confidence", judgment);
          }
          trace("success", { tier: judgment.tier, confidence: judgment.confidence, attempts });
          return done("success", judgment);
        }

        const status = response.status;
        trace("http_failure", { attempt, status, retryable: retryable(status) });
        if (status === 401 || status === 403) {
          recordFailure("auth");
          return done("auth");
        }
        if (!retryable(status)) {
          recordFailure("http");
          return done("http");
        }
        return { kind: "retry", failure: "rate_limited", delay: retryAfterMs(response) ?? 100 * (2 ** (attempt - 1)) };
      } catch {
        const callerAborted = Boolean(cancelled());
        const timedOut = controller.signal.aborted && !callerAborted;
        trace(phase === "fetch" ? "transport_error" : "decode_error", {
          attempt,
          category: callerAborted ? "aborted" : timedOut ? "timeout" : phase === "body" ? "invalid_response" : "network",
        });
        if (callerAborted) return done("aborted");
        if (timedOut) {
          recordFailure("timeout");
          return done("timeout");
        }
        if (phase === "body") {
          recordFailure("decoder");
          return done("invalid_response");
        }
        return { kind: "retry", failure: "network", delay: 0 };
      } finally {
        clearTimeout(timer);
        activeSignal?.removeEventListener("abort", abort);
        void cancelResponseBody(response);
      }
    }

    let failure: TypeSafeOutcome = "network";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (cancelled()) return finish("aborted");
      attempts = attempt;
      const remaining = deadline - performance.now();
      trace("attempt", { attempt, remaining_ms: Math.max(0, Math.round(remaining)) });
      if (remaining <= 0) { failure = "timeout"; break; }

      const result = await runAttempt(attempt, remaining);
      if (result.kind === "finished") return result.value;
      failure = result.failure;
      if (attempt === maxAttempts) break;
      trace("retry_wait", { attempt, delay_ms: result.delay });
      if (result.delay >= deadline - performance.now()) { failure = "timeout"; break; }
      if (!await abortableDelay(result.delay, sleepImpl, activeSignal)) return finish("aborted");
    }
    if (contextStale()) return finish("aborted");
    recordFailure(failure);
    trace("failure", { outcome: failure, attempts });
    return finish(failure);
  };
}
