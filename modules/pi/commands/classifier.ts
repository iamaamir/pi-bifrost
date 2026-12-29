import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { BifrostState } from "../state.ts";
import type { ClassificationResult, ClassifyOptions } from "../../../classification-pipeline.ts";
import type { TypeSafeContext } from "../../../typesafe-classifier.ts";
import type { ClassifierHistory } from "../../conversation-context/capture.ts";
import { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_ENDPOINT, TYPE_SAFE_MODEL, type ClassifierBackend } from "../../../classifier-backends.ts";
import type { ClassifierConfig } from "../../../config.ts";
import type { EffectiveBackend } from "../../../classifier-detection.ts";
import { classifierReadiness, type ClassifierEnablement } from "../../../runtime-state.ts";
import { classifierStatusPanel, historySummary, type ClassifierActivityFacts, type ClassifierBackendFacts, type ClassifierStatusFacts } from "../../../ui/classifier-status.ts";
import { debug } from "../../../debug.ts";
import { classifierConfigErrors } from "../../../config.ts";
import { DEFAULT_TYPESAFE_MAX_ATTEMPTS, DEFAULT_TYPESAFE_TIMEOUT_MS, resolveTypeSafeApiKey } from "../../../typesafe-classifier.ts";
import { DEFAULT_PI_NATIVE_MAX_ATTEMPTS, DEFAULT_PI_NATIVE_TIMEOUT_MS } from "../../../classifier-pi-native.ts";
import { buildClassifierTestReport } from "../../../ui/classifier-test-report.ts";
import {
  classifierConflictNote,
  classifierEnablementFor,
  clearBifrostWidgets,
  log,
  syncBifrostModeStatus,
  uiBusy,
  uiDone,
  uiResult,
  uiSummary,
} from "./host-ops.ts";

// Pi adapter for the /bifrost classifier surface. handleClassifierTest is a
// self-contained host handler: enablement, config gate, credential
// resolution, classification and UI effects. The pure report builder lives in
// ui/classifier-test-report.ts (re-exported from commands.ts for
// compatibility); classifier status facts are built here and rendered by
// ui/classifier-status.ts. The choose flow stays with the init/bootstrap
// persistence owner until #235.

/** Fixed, non-sensitive synthetic exchange. Never sourced from a real session. */
const SYNTHETIC_HISTORY: ClassifierHistory = Object.freeze({
  user: "Synthetic prior request for classifier transport verification.",
  assistant: "Synthetic prior answer: verify the classifier transport only.",
});

type DiagnosticAuthority = {
  readonly admitted: boolean;
  readonly reason?: string;
  readonly isCurrent: () => boolean;
  readonly publishCurrent: () => boolean;
};

function testCurrent(
  ctx: ExtensionContext,
  state: BifrostState,
  config: BifrostState["config"],
  predicate?: () => boolean,
): boolean {
  if (ctx.signal?.aborted) return false;
  if (state.config !== config) return false;
  return predicate ? predicate() : true;
}

function publicationAllowed(
  ctx: ExtensionContext,
  state: BifrostState,
  config: BifrostState["config"],
  authority: DiagnosticAuthority | undefined,
  mode: "prompt" | "context",
  denied: boolean,
): boolean {
  if (ctx.signal?.aborted) return false;
  if (state.config !== config) return false;
  if (authority?.publishCurrent) return authority.publishCurrent();
  return mode === "prompt" || denied;
}

function diagnosticAuthorityFor(
  ctx: ExtensionContext,
  state: BifrostState,
  mode: "prompt" | "context",
): DiagnosticAuthority | undefined {
  return state.getClassifierDiagnosticAuthority?.(ctx, mode === "context");
}

function contextTestDenied(mode: "prompt" | "context", authority: DiagnosticAuthority | undefined): boolean {
  return mode === "context" && authority?.admitted !== true;
}

function testPrompt(mode: "prompt" | "context", requestId: string): string {
  return mode === "context"
    ? `Assess this synthetic follow-up for tier selection. Verification nonce ${requestId}.`
    : `Assess this small bounded request for tier selection. Verification nonce ${requestId}.`;
}

function syntheticContext(
  ctx: ExtensionContext,
  state: BifrostState,
  config: BifrostState["config"],
  authority: DiagnosticAuthority | undefined,
): TypeSafeContext {
  return Object.freeze({
    isCurrent: () => testCurrent(ctx, state, config, () => authority?.isCurrent() === true),
    capture: () => SYNTHETIC_HISTORY,
  });
}

function testOptions(
  mode: "prompt" | "context",
  requestId: string,
  ctx: ExtensionContext,
  state: BifrostState,
  config: BifrostState["config"],
  authority: DiagnosticAuthority | undefined,
): ClassifyOptions<TypeSafeContext> {
  return mode === "context"
    ? {
        purpose: "diagnostic-context", requestId, cacheEligible: false,
        directContext: syntheticContext(ctx, state, config, authority),
      }
    : { purpose: "diagnostic-prompt", requestId, cacheEligible: false };
}

async function executeClassifierTest(
  ctx: ExtensionContext,
  state: BifrostState,
  prompt: string,
  options: ClassifyOptions<TypeSafeContext>,
  denied: boolean,
): Promise<ClassificationResult> {
  if (denied) return { kind: "unclassified", diagnosticTermination: { reason: "context_denied", sends: 0 } };
  return state.classifyForSession(ctx, prompt, ctx.signal, options);
}

function contextReasonOf(denied: boolean, authority: DiagnosticAuthority | undefined): string | undefined {
  return denied ? authority?.reason ?? "authority_unavailable" : undefined;
}

function configuredTiers(config: BifrostState["config"]): readonly string[] {
  return Object.keys(config.models ?? {});
}

export async function handleClassifierTest(
  ctx: ExtensionContext,
  state: BifrostState,
  mode: "prompt" | "context" = "prompt",
): Promise<void> {
  const classifier = state.config.classifier;
  const enablement = classifierEnablementFor(state, ctx);
  if (enablement.runtimeStateIssue) {
    log(
      ctx,
      "Classifier is paused because runtime state is invalid. Repair .pi/bifrost-state.json: it must be a JSON object, and enabled and classifierEnabled must be booleans if present. Then run /bifrost reload.",
      "error",
    );
    return;
  }
  if (!enablement.enabled) {
    log(ctx, "Classifier is disabled; run /bifrost classifier on first", "warning");
    return;
  }
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const errors = classifierConfigErrors(state.config, effective.backend, true);
  if (errors.length > 0) {
    log(ctx, `Classifier test blocked by configuration errors: ${errors.join(" ")}`, "error");
    return;
  }
  const configSnapshot = state.config;
  const authority = diagnosticAuthorityFor(ctx, state, mode);
  const denied = contextTestDenied(mode, authority);
  const publishCurrent = (): boolean => publicationAllowed(ctx, state, configSnapshot, authority, mode, denied);
  const requestId = randomUUID();
  const prompt = testPrompt(mode, requestId);
  const options = testOptions(mode, requestId, ctx, state, configSnapshot, authority);
  clearBifrostWidgets(ctx);
  uiBusy(ctx, "Testing classifier backend...");
  let result: ClassificationResult;
  const startedAt = performance.now();
  try {
    result = await executeClassifierTest(ctx, state, prompt, options, denied);
  } finally {
    uiDone(ctx);
    syncBifrostModeStatus(ctx, state);
  }
  await uiResult(
    ctx,
    "Classifier test",
    buildClassifierTestReport({
      classifier,
      result,
      effectiveBackend: effective,
      mode,
      requestId,
      contextReason: contextReasonOf(denied, authority),
      elapsedMs: performance.now() - startedAt,
      tiers: configuredTiers(configSnapshot),
      budgets: testBudgets(classifier, effective.backend, mode),
    }),
    publishCurrent,
  );
}

function classifierModelId(classifier: ClassifierConfig | undefined): string {
  const rawModel = classifier?.model;
  return Array.isArray(rawModel) ? rawModel.join(", ") : (rawModel ?? "none");
}

function classifierFallback(
  configured: ClassifierConfig["fallback"],
  backend: ClassifierBackend,
  modelId: string,
): "prompt" | "regex" {
  if (configured !== undefined && configured !== null) return configured;
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) return "prompt";
  if (modelId === "none") return "regex";
  return "prompt";
}

function maxAttemptsFor(backend: ClassifierBackend, classifier: ClassifierConfig | undefined): number | undefined {
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) return classifier?.typesafe?.maxAttempts ?? DEFAULT_TYPESAFE_MAX_ATTEMPTS;
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) return classifier?.piNative?.maxAttempts ?? DEFAULT_PI_NATIVE_MAX_ATTEMPTS;
  return undefined;
}

function timeoutBudgetFor(backend: ClassifierBackend, classifier: ClassifierConfig | undefined): number | undefined {
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) return classifier?.typesafe?.timeoutMs ?? DEFAULT_TYPESAFE_TIMEOUT_MS;
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) return classifier?.piNative?.timeoutMs ?? DEFAULT_PI_NATIVE_TIMEOUT_MS;
  return undefined;
}

function testBudgets(classifier: ClassifierConfig | undefined, backend: ClassifierBackend, mode: "prompt" | "context") {
  return {
    totalTimeoutMs: classifier?.totalTimeoutMs,
    timeoutMs: timeoutBudgetFor(backend, classifier),
    maxAttempts: maxAttemptsFor(backend, classifier),
    fallback: mode === "context" ? "disabled" : classifierFallbackFacts(classifier, backend, classifierModelId(classifier)).fallback,
  };
}

function classifierFallbackFacts(
  classifier: ClassifierConfig | undefined,
  backend: ClassifierBackend,
  modelId: string,
): { fallback: "prompt" | "regex"; fallbackModel: string | undefined; minConfidence: number } {
  const fallback = classifierFallback(classifier?.fallback, backend, modelId);
  return {
    fallback,
    fallbackModel: fallback === "regex" ? undefined : modelId,
    minConfidence: classifier?.minConfidence ?? 0.8,
  };
}

function typeSafeBackendDetails(
  classifier: ClassifierConfig | undefined,
  fallbackFacts: ReturnType<typeof classifierFallbackFacts>,
): Omit<ClassifierBackendFacts, "name" | "auto" | "reason"> {
  return {
    model: classifier?.typesafe?.model ?? TYPE_SAFE_MODEL,
    endpoint: TYPE_SAFE_ENDPOINT,
    minConfidence: fallbackFacts.minConfidence,
    credential: resolveTypeSafeApiKey().source,
    fallback: fallbackFacts.fallback,
    fallbackModel: fallbackFacts.fallbackModel,
  };
}

function piNativeBackendDetails(
  classifier: ClassifierConfig | undefined,
  fallbackFacts: ReturnType<typeof classifierFallbackFacts>,
): Omit<ClassifierBackendFacts, "name" | "auto" | "reason"> {
  return {
    model: classifier?.piNative?.model ?? "auto-pick",
    minConfidence: fallbackFacts.minConfidence,
    fallback: fallbackFacts.fallback,
    fallbackModel: fallbackFacts.fallbackModel,
  };
}

function promptBackendDetails(
  classifier: ClassifierConfig | undefined,
  modelId: string,
): Omit<ClassifierBackendFacts, "name" | "auto" | "reason"> {
  return {
    model: modelId,
    endpoint: classifier?.endpoint ?? "registry",
    method: classifier?.method ?? "auto",
  };
}

function classifierBackendFacts(
  effective: EffectiveBackend,
  classifier: ClassifierConfig | undefined,
): ClassifierBackendFacts {
  const base = { name: effective.backend, auto: effective.auto, reason: effective.reason };
  const modelId = classifierModelId(classifier);
  if (effective.backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    return { ...base, ...typeSafeBackendDetails(classifier, classifierFallbackFacts(classifier, effective.backend, modelId)) };
  }
  if (effective.backend === CLASSIFIER_BACKEND_IDS.piNative) {
    return { ...base, ...piNativeBackendDetails(classifier, classifierFallbackFacts(classifier, effective.backend, modelId)) };
  }
  return { ...base, ...promptBackendDetails(classifier, modelId) };
}

function classifierConflictFact(runtime: ClassifierEnablement): Pick<ClassifierStatusFacts, "conflictNote"> | Record<string, never> {
  if (!runtime.legacyConflict) return {};
  return { conflictNote: classifierConflictNote(runtime.legacyConflict, runtime.source) };
}

function classifierErrorsFact(errors: readonly string[]): Pick<ClassifierStatusFacts, "errors"> | Record<string, never> {
  return errors.length ? { errors } : {};
}

function configuredModelFor(state: BifrostState, backend: ClassifierBackend): string | undefined {
  const classifier = state.config.classifier;
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) return classifier?.typesafe?.model ?? TYPE_SAFE_MODEL;
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) return classifier?.piNative?.model;
  return undefined;
}

export function classifierActivityFact(state: BifrostState, backend: ClassifierBackend): Pick<ClassifierStatusFacts, "activity"> | Record<string, never> {
  const metrics = state.classifierMetricsStore.snapshot();
  if (backend === CLASSIFIER_BACKEND_IDS.prompt) return {};
  const configuredModel = configuredModelFor(state, backend);
  // Persisted aggregates belong to a specific model. Do not present them under
  // a different configured model after a switch, reload or restart.
  if (configuredModel !== undefined && metrics.model !== undefined && metrics.model !== configuredModel) return {};
  const activity: ClassifierActivityFacts = {
    observations: metrics.total,
    outcomes: metrics.outcomes,
    ...(metrics.totalAttempts > 0
      ? {
          averageLatencyMs: Math.round(metrics.totalLatencyMs / metrics.totalAttempts),
          attempts: metrics.totalAttempts,
        }
      : {}),
  };
  return { activity };
}

export function classifierHistoryNotice(state: BifrostState, ctx: ExtensionContext): string {
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const scope = historySummary(state.getClassifierContextEvidence?.(ctx).find(item => item.source === "classifier_context"));
  return `Classifier history: ${scope}.${effective.backend === CLASSIFIER_BACKEND_IDS.typesafe ? ` Recipient: ${TYPE_SAFE_ENDPOINT}.` : ""}`;
}

/** Stateful facts builder for /bifrost classifier status; panel rendering stays in ui/. */
function classifierStatusFacts(state: BifrostState, ctx: ExtensionContext): ClassifierStatusFacts {
  const classifier = state.config.classifier;
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const runtime = classifierEnablementFor(state, ctx);
  const errors = classifierConfigErrors(state.config, effective.backend, runtime.enabled);
  const contextEvidence = state.getClassifierContextEvidence?.(ctx);
  return {
    enablement: runtime,
    ...classifierConflictFact(runtime),
    configured: classifier?.enabled !== false,
    readiness: classifierReadiness(runtime, errors),
    backend: classifierBackendFacts(effective, classifier),
    contextEvidence,
    ...classifierErrorsFact(errors),
    ...classifierActivityFact(state, effective.backend),
  };
}

export function handleClassifierOn(ctx: ExtensionContext, state: BifrostState): void {
  if (state.classifierRuntimeStateIssue) {
    log(
      ctx,
      "Classifier remains disabled because runtime state is invalid. Repair .pi/bifrost-state.json: it must be a JSON object, and enabled and classifierEnabled must be booleans if present. Then run /bifrost reload.",
      "error",
    );
    return;
  }
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const errors = classifierConfigErrors(state.config, effective.backend, true);
  if (errors.length > 0) {
    log(
      ctx,
      `Classifier remains disabled because its configuration is invalid: ${errors.join(" ")}`,
      "error",
    );
    return;
  }
  state.setClassifierSessionOverride(ctx.sessionManager, true);
  syncBifrostModeStatus(ctx, state);
  debug("command", "classifier_toggle", { enabled: true, persistence: "session" });
  log(
    ctx,
    `Classifier enabled for this Pi session. Backend ${effective.backend}. ${classifierHistoryNotice(state, ctx)} Configuration was not changed.`,
  );
}

export function handleClassifierOff(ctx: ExtensionContext, state: BifrostState): void {
  state.setClassifierSessionOverride(ctx.sessionManager, false);
  syncBifrostModeStatus(ctx, state);
  debug("command", "classifier_toggle", { enabled: false, persistence: "session" });
  log(ctx, "Classifier disabled for this Pi session; configuration was not changed.");
}

function hasLegacyConflict(enablement: ClassifierEnablement): boolean {
  return enablement.source === "legacy-conflict" && Boolean(enablement.legacyConflict);
}

function classifierEnabledWord(enablement: ClassifierEnablement): string {
  return enablement.enabled ? "enabled" : "disabled";
}

function classifierInheritNotice(enablement: ClassifierEnablement): { message: string; level?: "warning" | "error" } {
  if (hasLegacyConflict(enablement)) {
    return {
      message: `Classifier session override cleared; ${classifierConflictNote(enablement.legacyConflict!, enablement.source)}.`,
      level: "warning",
    };
  }
  if (enablement.runtimeStateIssue) {
    return {
      message:
        "Classifier remains disabled because runtime state is invalid. Repair .pi/bifrost-state.json: it must be a JSON object, and enabled and classifierEnabled must be booleans if present. Then run /bifrost reload.",
      level: "error",
    };
  }
  return {
    message: `Classifier now follows configuration for this session (${classifierEnabledWord(enablement)}).`,
  };
}

export function handleClassifierInherit(ctx: ExtensionContext, state: BifrostState): void {
  state.setClassifierSessionOverride(ctx.sessionManager, undefined);
  const enablement = classifierEnablementFor(state, ctx);
  syncBifrostModeStatus(ctx, state);
  const notice = classifierInheritNotice(enablement);
  log(ctx, `${notice.message} ${classifierHistoryNotice(state, ctx)}`, notice.level);
}

export function handleClassifierStatus(ctx: ExtensionContext, state: BifrostState): void {
  uiSummary(ctx, classifierStatusPanel(classifierStatusFacts(state, ctx)));
}
