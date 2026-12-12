import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "../state.ts";
import { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_ENDPOINT, TYPE_SAFE_MODEL, type ClassifierBackend } from "../../../classifier-backends.ts";
import type { ClassifierConfig } from "../../../config.ts";
import type { EffectiveBackend } from "../../../classifier-detection.ts";
import { classifierReadiness, type ClassifierEnablement } from "../../../runtime-state.ts";
import { classifierStatusPanel, type ClassifierActivityFacts, type ClassifierBackendFacts, type ClassifierStatusFacts } from "../../../ui/classifier-status.ts";
import { debug } from "../../../debug.ts";
import { classifierHistoryEligible } from "../classifier-context.ts";
import { classifierConfigErrors } from "../../../config.ts";
import { resolveTypeSafeApiKey } from "../../../typesafe-classifier.ts";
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

export async function handleClassifierTest(
  ctx: ExtensionContext,
  state: BifrostState,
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
  const before = state.classifierMetricsStore.snapshot();
  clearBifrostWidgets(ctx);
  uiBusy(ctx, "Testing classifier backend...");
  const prompt = `Assess this small bounded request for tier selection. Verification nonce ${Date.now()}.`;
  let result;
  try {
    result = await state.classifyForSession(ctx, prompt, ctx.signal);
  } finally {
    uiDone(ctx);
    syncBifrostModeStatus(ctx, state);
  }
  const after = state.classifierMetricsStore.snapshot();
  const credential =
    effective.backend === CLASSIFIER_BACKEND_IDS.typesafe
      ? resolveTypeSafeApiKey().source
      : undefined;
  await uiResult(
    ctx,
    "Classifier test",
    buildClassifierTestReport({
      classifier,
      result,
      before,
      after,
      credential,
      effectiveBackend: effective,
    }),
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

function classifierActivityFact(state: BifrostState, backend: ClassifierBackend): Pick<ClassifierStatusFacts, "activity"> | Record<string, never> {
  const metrics = state.classifierMetricsStore.snapshot();
  if (backend === CLASSIFIER_BACKEND_IDS.prompt) return {};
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

function historyActive(state: BifrostState, ctx: ExtensionContext, runtime: ClassifierEnablement, errors: readonly string[]): boolean {
  if (errors.length > 0 || !classifierHistoryEligible(state, ctx, runtime.enabled)) return false;
  return state.config.classifier?.backend !== CLASSIFIER_BACKEND_IDS.typesafe || resolveTypeSafeApiKey().source !== "missing";
}

function nativeHistoryScope(state: BifrostState, ctx: ExtensionContext): string {
  const evidence = state.getClassifierContextEvidence?.(ctx)?.find(item => item.source === "classifier_context");
  const availability = evidence?.facts?.availability;
  if (availability === "eligible") return "Eligible (last observed native API; up to one settled exchange)";
  if (availability === "inactive") return "Configured on; inactive (" + evidence?.reason + ")";
  return "Configured on; unknown (" + (evidence?.reason ?? "native_api_not_observed") + ")";
}

function historyScope(state: BifrostState, ctx: ExtensionContext, runtime: ClassifierEnablement, errors: readonly string[]): string {
  if (state.config.classifier?.context?.enabled !== true) return "Off (prompt only)";
  if (!historyActive(state, ctx, runtime, errors)) return "Configured on; inactive";
  if (state.config.classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative) {
    return nativeHistoryScope(state, ctx);
  }
  return "On (up to one settled exchange on Auto user turns)";
}

export function classifierHistoryNotice(state: BifrostState, ctx: ExtensionContext): string {
  const runtime = classifierEnablementFor(state, ctx);
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const scope = historyScope(state, ctx, runtime, classifierConfigErrors(state.config, effective.backend, runtime.enabled));
  return `Classifier history: ${scope}.${effective.backend === CLASSIFIER_BACKEND_IDS.typesafe ? ` Recipient: ${TYPE_SAFE_ENDPOINT}.` : ""}`;
}

/** Stateful facts builder for /bifrost classifier status; panel rendering stays in ui/. */
function classifierStatusFacts(state: BifrostState, ctx: ExtensionContext): ClassifierStatusFacts {
  const classifier = state.config.classifier;
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const runtime = classifierEnablementFor(state, ctx);
  const errors = classifierConfigErrors(state.config, effective.backend, runtime.enabled);
  return {
    enablement: runtime,
    ...classifierConflictFact(runtime),
    configured: classifier?.enabled !== false,
    readiness: classifierReadiness(runtime, errors),
    backend: classifierBackendFacts(effective, classifier),
    history: historyScope(state, ctx, runtime, errors),
    contextEvidence: state.getClassifierContextEvidence?.(ctx),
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
