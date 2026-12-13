import { inspectDimoutFields } from "./modules/dimout/diagnostics.ts";
import { createDiagnosticsTool } from "./modules/pi/tools/diagnostics-tool.ts";
import { registerBifrostNotices } from "./ui/notice.ts";
import { createDimoutObservations } from "./runtime-dimout-observation.ts";
import { createActiveAllowanceAcquisition, type ActiveAllowanceBinding, type ActiveAllowanceResult } from "./modules/allowance-acquisition/pi/acquisition.ts";
import { configuredModelIds, usageProviders } from "./modules/allowance-acquisition/pi/providers.ts";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent, AgentBeforeSettleEvent, SessionMessageEntry, ModelRouteRequest, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { classifyWithLLM as invokeClassifier } from "./classifier.ts";
import { classifierCacheEnabled, classifierCacheKey, boundedClassifierPrompt, directStagePlan } from "./classifier-semantics.ts";
import { ClassifierMetricsStore, classifierMetricsEnabled } from "./classifier-metrics.ts";
import {
  buildRouteDecisionSummary,
  createPipeline,
  type ClassifierModelRef,
  type PipelineDeps,
  type ClassificationPipeline,
  type DirectClassifierAttempt,
  type DirectClassifierObservation,
  type ClassificationResult,
} from "./classification-host.ts";
import type { ClassificationJudgment } from "./classifier-backends.ts";
import type { TypeSafeObservation } from "./classifier-metrics.ts";
import {
  cachePath,
  lookupCache,
  touchCacheEntry,
  loadCache,
  saveCache,
  updateCache,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_THRESHOLD,
  DEFAULT_TTL_HOURS,
  type CacheEntry,
} from "./cache.ts";
import {
  configHasNoPools,
  BUNDLED_PUBLIC_INIT_DEFAULTS,
  DEFAULT_CLASSIFIER_CRITERIA,
  validateConfig,
  hasExplicitTierPolicy,
  hasExplicitTierPolicies,
  hasClassifierConfigErrors,
  classifierConfigErrors,
  mergeConfig,
  validateTierPolicyConfig,
  validateEconomicConfig,
  type BifrostConfig,
} from "./config.ts";
import { loadConfigForReload, loadRulePolicy } from "./config-load.ts";
import {
  resolveConfiguredTier,
  findCandidates,
  lastModelFallbackAllowed,
  modelKey,
  type ConfiguredTierResolution,
  type RoutedModelResolution,
  type SkippedCandidate,
  type AffinityRoutingContext,
} from "./routing.ts";
import { checkProviderScope, compileRoutingScope } from "./routing-scope.ts";
import { reconcileComposedEconomics } from "./economic-composition.ts";
import { registerDimoutRuntimeSources, publishDimoutRuntimeEvidence, describeAllowanceScopes, recordAllowanceAttempt, allowanceScopeReason, retireDimoutRuntimeSources, runtimeAllowanceScopeBlocker } from "./runtime-allowance-composition.ts";
import { emptyEconomicSnapshot, evaluateReserves, hasHardEconomicAdmission } from "./economic-signals.ts";
import { effectiveWindowStamp, isRuntimeEconomicSignal, isRuntimeEconomicSource, runtimeAllowanceBinding } from "./modules/economics/immutability.ts";
import { ReliabilityStore } from "./reliability-store.ts";
import type { ReliabilityV2Store } from "./reliability-v2-store.ts";
import { getCircuitState, hasActiveAllowanceCooldown, nativeFailoverEnabled } from "./reliability.ts";
import { projectReliabilityV2ForRouting } from "./reliability-v2-routing.ts";
import { projectProviderCooldownsForRouting, type ProviderTrialClaim } from "./provider-cooldowns.ts";
import { hasExplicit429StatusText, normalizeFailureObservation, providerPauseIntent, runtimeAllowanceEvidence, type ProviderPauseIntent } from "./failure-observations.ts";
import { createRuntimeAffinityStore, type RuntimeAffinitySuccessProof, type RuntimeAffinityStore } from "./runtime-affinity.ts";
import { affinityObservationEnabled, affinityRetentionEnabled, resolvePiAffinityMode } from "./modules/affinity/mode.ts";
import type { AffinityAnchor } from "./modules/affinity/observation.ts";
import {
  AutoDispatchReceiptBook,
  createReliabilityV2Store,
  createProviderCooldownStore,
  reliabilityV2Config,
  serializeReceiptOperation,
  V2_LEASE_TTL_MS,
  V2_RENEW_INTERVAL_MS,
  V2_MAX_DISPATCH_LIFETIME_MS,
  type AutoDispatchReceipt,
} from "./runtime-reliability-v2.ts";
import { loadRuntimeState, resolveClassifierEnablement, runtimeStatePath, saveRuntimeState, isPassiveModelSelection, createSelfSelectTracker } from "./runtime-state.ts";
import { createCommandRouter, getBifrostCommandCompletions, reloadBifrostConfig, runBifrostCommand, log, uiBusy, uiDone, syncBifrostModeStatus, clearBifrostWidgets, type BifrostState } from "./commands.ts";
import { configAgentConfigDigest, createBifrostConfigTool, resolveProviderAuth, summarizeEconomicConfig } from "./config-agent.ts";
import { reportText } from "./config-agent-report.ts";
import { renderConfigAgentResult } from "./config-agent-renderer.ts";
import { setupDebug, debug, debugMeasure, isDebugEnabled, withDebugRequest, flushDebug } from "./debug.ts";
import { parseInlineOverride } from "./inline-override.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER, isBifrostAuto, isVirtualModel } from "./virtual-model.ts";
import { createDispatchOwnership, RuntimeReliabilityTracker, allowancePauseNotice, ProviderAdmissionBlocked, providerAdmissionNotice, providerBlockState } from "./runtime-reliability.ts";
import { VirtualOverride } from "./virtual-override.ts";
import { createVirtualRoute, noModelError, poolProblem } from "./virtual-routing.ts";
import { provesNativeRetryLineage, type RetryLineageFact } from "./failover.ts";
import { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_API_KEY_ENV } from "./classifier-backends.ts";
import { createTypeSafeClassifier, resolveTypeSafeApiKey, type TypeSafeContext } from "./typesafe-classifier.ts";
import { createPiClassifierContext, observedClassifierSessionId } from "./modules/pi/classifier-context.ts";
import { createPiNativeClassifier, piClassificationSupported } from "./classifier-pi-native.ts";
import { collectDetectionFacts, createDetectionEngine, createDetectionNoticeGate, effectiveBackendOf, piNativeCredentialMissing, selectEffectiveBackend, type EffectiveBackend } from "./classifier-detection.ts";
import {
  REGISTRY_REFRESH_TTL_MS,
  setBifrostStatus,
  setBifrostWorkingMessage,
  shouldRefreshRegistry,
} from "./ux-status.ts";
import { projectProviderRefreshEvidence, waitForRegistryRefresh } from "./registry-refresh.ts";
import { buildBootstrapPools, canBootstrapModels, hasBlockingRuntimePreferences, hasExplicitExtensionRoutingFile, hasUserBootstrapFiles, serializeBootstrapConfig } from "./auto-setup.ts";
import { buildInitOwnershipReceipt } from "./reconciliation-command.ts";
import { applyReconciliationTransaction } from "./reconciliation-store.ts";
import { probeOptionsFromConfig, readRecentCompleteProbeReportCacheHit, runProbe } from "./probe.ts";

type IdentityObject = object;


interface DebugCorrelationState {
  readonly id: string;
  readonly turns: WeakMap<object, string>;
}

let debugRunCorrelationId: string | undefined;
let debugSessionCorrelations: WeakMap<object, DebugCorrelationState> | undefined;
const classifierNoticeStates = new WeakMap<object, Map<string, { readonly binding: string; readonly stateKey: string }>>();
const MAX_LOGGABLE_CIRCUIT_EPOCH = 8_640_000_000_000_000;

function signalAborted(signal: AbortSignal | undefined | null): boolean {
  return signal?.aborted === true;
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function isEmptyCollection(value: { readonly size: number } | undefined): boolean {
  return value === undefined || value.size === 0;
}

function hasNumber(value: number | undefined): boolean {
  return value !== undefined && value !== 0;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defineOptionalValue(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function errorCode(error: unknown): string | undefined {
  if (!isRecordValue(error)) return undefined;
  const code: unknown = error["code"];
  return typeof code === "string" ? code : undefined;
}

function sessionHeaderId(sessionManager: unknown): string | undefined {
  if (typeof sessionManager !== "object" || sessionManager === null) return undefined;
  const getHeader: unknown = Reflect.get(sessionManager, "getHeader");
  if (typeof getHeader !== "function") return undefined;
  try {
    const header: unknown = Reflect.apply(getHeader, sessionManager, []);
    if (typeof header !== "object" || header === null) return undefined;
    const id: unknown = Reflect.get(header, "id");
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

// An absent observer keeps the base optional-host contract (`?.()` → no pending).
// An implemented observer that throws or returns a non-boolean has not confirmed
// an empty queue, so it must block (fail closed) rather than clear recovery authority.
function hasPendingMessages(ctx: ExtensionContext): boolean {
  const fn: unknown = Reflect.get(ctx, "hasPendingMessages");
  if (typeof fn !== "function") return false;
  try {
    const result: unknown = Reflect.apply(fn, ctx, []);
    return result !== false;
  } catch {
    return true;
  }
}

function bifrostInactive(state: BifrostState): boolean {
  return !state.enabled || state.pinned;
}

function ownDataField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function classifierOutcomeLabel(outcome: TypeSafeObservation["outcome"]): string {
  switch (outcome) {
    case "timeout": return "timed out";
    case "network": return "could not connect";
    case "auth": return "was rejected by authentication";
    case "rate_limited": return "was rate limited";
    case "http": return "returned an HTTP error";
    case "invalid_response": return "returned an invalid response";
    case "low_confidence": return "did not meet its confidence threshold";
    case "missing_key": return "has no configured credential";
    case "missing_catalog": return "has no available classifier model";
    case "unsupported": return "is unsupported in this environment";
    case "circuit_open": return "is temporarily disabled by its circuit breaker";
    case "aborted": return "was cancelled";
    case "success": return "completed successfully";
  }
}

function classifierAttemptSummary(
  attempt: ClassificationResult["classifierAttempt"],
): string | undefined {
  if (!attempt) return undefined;

  const backend = attempt.backend === "typesafe" ? "TypeSafe" : "Pi-native";
  const outcome = attempt.outcome === "success"
    ? "returned no usable tier"
    : attempt.outcome.replaceAll("_", " ");
  return `${backend} ${outcome}`;
}

function autoRouteClassificationLabel(
  result: ClassificationResult,
  configuredFallback: "prompt" | "regex" | undefined,
): string {
  if (result.kind === "unclassified") {
    return "fallback: no tier selected";
  }

  const attempt = result.classifierAttempt;
  const cause = classifierAttemptSummary(attempt);
  const prefix = hasText(cause) ? `fallback: ${cause} → ` : "fallback: ";
  const regexPrefix = configuredFallback === "prompt"
    ? `${prefix}prompt fallback did not select a tier → `
    : prefix;

  if (result.kind === "classified") {
    if (attempt?.fallbackKind === "regex") {
      return `${regexPrefix}regex matched`;
    }

    if (attempt?.fallbackKind === "prompt") {
      const model = attempt.fallbackModel;
      return `${prefix}prompt classifier${hasText(model) ? ` (${model})` : ""}`;
    }

    return result.source;
  }

  if (attempt?.fallbackKind === "default") {
    return `${regexPrefix}regex no match → default ${result.tier}`;
  }

  return `${prefix}default ${result.tier}`;
}

function hasRecentCompleteFailedProbeReport(path: string, catalog: readonly Model<Api>[]): boolean {
  const report = readRecentCompleteProbeReportCacheHit(path, catalog);
  return report !== undefined && report.results.every((result) => result.status === "error" || result.status === "timeout");
}

function classifierFallbackLabel(result: ClassificationResult): string {
  const attempt = result.classifierAttempt;
  switch (attempt?.fallbackKind) {
    case "prompt": return `the prompt classifier${hasText(attempt.fallbackModel) ? ` (${attempt.fallbackModel})` : ""}`;
    case "regex": return "regex routing";
    case "default": return "the configured default tier";
    case "none":
    case undefined:
      return "no configured tier matched";
    default: return "no configured tier matched";
  }
}

function reportClassifierAttempt(
  ctx: ExtensionContext,
  result: ClassificationResult,
  turn?: IdentityObject,
  requestCorrelationId?: string,
): void {
  try {
    const attempt = result.classifierAttempt;
    if (!attempt) {
      if (result.kind === "classified" && result.source === "classifier" && result.judgment?.backend === "prompt") {
        const recovered = classifierNoticeStates.get(ctx.sessionManager)?.delete("pipeline") ?? false;
        if (recovered) {
          debugLifecycle("classifier", "budget_recovered", ctx.sessionManager, turn, {
            request_correlation_id: requestCorrelationId ?? null,
            backend: "prompt",
          });
        }
      }
      if (result.classificationOutcome !== "deadline") return;
      let states = classifierNoticeStates.get(ctx.sessionManager);
      if (!states) {
        states = new Map();
        classifierNoticeStates.set(ctx.sessionManager, states);
      }
      debugLifecycle("classifier", "budget_expired", ctx.sessionManager, turn, {
        request_correlation_id: requestCorrelationId ?? null,
        fallback: result.kind === "unclassified" ? "none" : result.kind === "fallback" ? "default" : result.source === "regex" ? "regex" : "none",
      });
      if (states.get("pipeline")?.stateKey === "deadline") return;
      states.set("pipeline", { binding: "pipeline", stateKey: "deadline" });
      const routeMessage = result.kind === "unclassified"
        ? "No tier was selected; select a tier/model or adjust routing rules."
        : `Using ${result.kind === "fallback" ? "the configured default tier" : "local routing"}. Routing is still active.`;
      log(ctx, `Bifrost classifier time budget expired. ${routeMessage}`, "warning");
      return;
    }
    const meta = {
      request_correlation_id: requestCorrelationId ?? null,
      backend: attempt.backend,
      outcome: attempt.outcome,
      ...(hasText(attempt.model) ? { model: attempt.model } : {}),
      fallback: attempt.fallbackKind,
      ...(hasText(attempt.fallbackModel) ? { fallback_model: attempt.fallbackModel } : {}),
      ...(hasNumber(attempt.circuitOpenUntil) ? { circuit_open_until: attempt.circuitOpenUntil } : {}),
      ...(result.classificationOutcome === "deadline" ? { classification_outcome: "deadline" } : {}),
    };
    debugLifecycle("classifier", "attempt_outcome", ctx.sessionManager, turn, meta);
    if (result.classificationOutcome === "deadline") {
      debugLifecycle("classifier", "budget_expired", ctx.sessionManager, turn, {
        ...meta,
        budget_scope: "total_classifier",
      });
    }

    let states = classifierNoticeStates.get(ctx.sessionManager);
    if (!states) {
      states = new Map();
      classifierNoticeStates.set(ctx.sessionManager, states);
    }
    const binding = `${attempt.backend}:${attempt.model ?? "unknown"}`;
    if (attempt.outcome === "success") {
      const recoveredBackend = states.delete(attempt.backend);
      const recoveredPipeline = states.delete("pipeline");
      const recovered = recoveredBackend || recoveredPipeline;
      if (recovered) {
        debugLifecycle("classifier", "recovered", ctx.sessionManager, turn, {
          request_correlation_id: requestCorrelationId ?? null,
          backend: attempt.backend,
          ...(hasText(attempt.model) ? { model: attempt.model } : {}),
        });
        log(ctx, `Bifrost: ${attempt.backend} classifier recovered${hasText(attempt.model) ? ` (${attempt.model})` : ""}.`);
      }
      return;
    }

    if (attempt.outcome === "aborted") return;
    const openUntil = attempt.circuitOpenUntil;
    const validOpenUntil = Number.isSafeInteger(openUntil) && (openUntil ?? 0) <= MAX_LOGGABLE_CIRCUIT_EPOCH && (openUntil ?? 0) > Date.now();
    const stateKey = validOpenUntil
      ? `open:${openUntil}`
      : `outcome:${attempt.outcome}`;
    const noticeStateKey = `${stateKey}${result.classificationOutcome === "deadline" ? ":deadline" : ""}`;
    const previous = states.get(attempt.backend);
    if (previous?.binding === binding && previous.stateKey === noticeStateKey) return;
    states.set(attempt.backend, { binding, stateKey: noticeStateKey });

    const circuitMessage = validOpenUntil && openUntil !== undefined
      ? ` Its model-only circuit is open until ${new Date(openUntil).toISOString()}.`
      : "";
    debugLifecycle("classifier", "degraded", ctx.sessionManager, turn, meta);
    const routeMessage = attempt.fallbackKind === "none"
      ? `No tier was selected; ${classifierFallbackLabel(result)}. Select a tier/model or adjust routing rules.`
      : `Using ${classifierFallbackLabel(result)}. Routing is still active.`;
    const budgetMessage = result.classificationOutcome === "deadline" ? " The total classifier time budget expired." : "";
    log(ctx, `Bifrost: ${attempt.backend} classifier ${classifierOutcomeLabel(attempt.outcome)}${hasText(attempt.model) ? ` (${attempt.model})` : ""}. ${routeMessage}${budgetMessage}${circuitMessage}`, "warning");
  } catch {
    // Warning and telemetry failures must never affect a route or input action.
  }
}

function debugCorrelation(session?: IdentityObject, turn?: IdentityObject): Record<string, string> | undefined {
  if (!isDebugEnabled()) return undefined;
  debugRunCorrelationId ??= randomUUID();
  const correlation: Record<string, string> = { run_correlation_id: debugRunCorrelationId };
  if (!session) return correlation;
  debugSessionCorrelations ??= new WeakMap();
  let sessionState = debugSessionCorrelations.get(session);
  if (!sessionState) {
    sessionState = { id: randomUUID(), turns: new WeakMap() };
    debugSessionCorrelations.set(session, sessionState);
  }
  correlation["session_correlation_id"] = sessionState.id;
  if (turn) {
    let turnId = sessionState.turns.get(turn);
    if (turnId === undefined || turnId.length === 0) {
      turnId = randomUUID();
      sessionState.turns.set(turn, turnId);
    }
    correlation["turn_correlation_id"] = turnId;
  }
  return correlation;
}

function debugLifecycle(
  module: string,
  event: string,
  session: IdentityObject | undefined,
  turn: IdentityObject | undefined,
  meta: Record<string, unknown>,
): void {
  try {
    const correlation = debugCorrelation(session, turn);
    if (!correlation) return;
    debug(module, event, { ...correlation, ...meta });
  } catch { /* optional observability must not change routing */ }
}

// ── Pipeline builder (composition root) ────────────────────────

function lastDispatchedPhysical(ctx: ExtensionContext): Model<Api> | undefined {
  for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    // Defense in depth: assistant messages record physical dispatches only
    // (a virtual model never reaches a provider), but never trust identity
    // bookkeeping when choosing a model to activate.
    if (isVirtualModel(entry.message)) continue;
    const model = ctx.modelRegistry.find(entry.message.provider, entry.message.model);
    if (model && !isVirtualModel(model)) return model;
  }
  return undefined;
}

function readEditorText(ctx: ExtensionContext): string | undefined {
  if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;
  try {
    return ctx.ui.getEditorText();
  } catch {
    return undefined;
  }
}

function restoreRejectedPrompt(
  ctx: ExtensionContext,
  originalText: string,
  editorTextAtInput: string | undefined,
): void {
  if (ctx.mode !== "tui" || !ctx.hasUI) return;
  try {
    const current = ctx.ui.getEditorText();
    if (current === "" || current === editorTextAtInput) ctx.ui.setEditorText(originalText);
  } catch {
    // Failing to restore the text must never let the rejected turn continue.
  }
}

function strictInputHandled(
  ctx: ExtensionContext,
  state: Pick<BifrostState, "enabled" | "pinned" | "config" | "economicPolicyValid" | "getClassifierEnablementForSession">,
  originalText: string,
  editorTextAtInput: string | undefined,
  message: string,
) {
  restoreRejectedPrompt(ctx, originalText, editorTextAtInput);
  try { log(ctx, message, "error"); } catch { /* preserve handled result */ }
  try { uiDone(ctx); } catch { /* best effort */ }
  try { setBifrostWorkingMessage(ctx, undefined); } catch { /* best effort */ }
  try { syncBifrostModeStatus(ctx, state); } catch { /* best effort */ }
  return { action: "handled" as const };
}

function resolveClassifierModels(
  ctx: ExtensionContext,
  config: BifrostConfig,
): ClassifierModelRef<Model<Api>>[] {
  const pattern = config.classifier?.model;
  if (pattern === undefined || (typeof pattern === "string" && pattern.length === 0)) return [];
  return findCandidates(ctx, pattern)
    .slice(0, 3)
    .map((model) => ({ kind: "registry" as const, model }));
}

function endpointClassifier(id: string, endpoint: string): ClassifierModelRef<Model<Api>> {
  return { kind: "endpoint", id, baseUrl: endpoint };
}

interface ReserveExclusionSummary {
  readonly count: number;
  readonly reasonCodes: readonly string[];
  readonly tiers: readonly string[];
}

const SAFE_RESERVE_REASON_CODES = new Set([
  "above_reserve", "reserve_reached", "missing_fact", "stale_fact", "invalid_fact",
  "source_conflict", "period_conflict", "unsupported_scope", "scope.invalid", "context.invalid",
]);

function reserveExclusionSummary(resolution: RoutedModelResolution): ReserveExclusionSummary {
  const pools = resolution.attemptedTiers?.map((attempt) => ({ tier: attempt.tier, resolution: attempt.resolution }))
    ?? [
      { tier: resolution.requestedTier, resolution: resolution.primary },
      ...(resolution.fallback ? [{ tier: resolution.fallbackTier ?? resolution.requestedTier, resolution: resolution.fallback }] : []),
    ];
  const candidates = new Map<string, Set<string>>();
  const tiers = new Set<string>();
  for (const { tier, resolution: pool } of pools) {
    for (const { key, evaluation } of pool.economic ?? []) {
      if (evaluation.mode !== "policy" || evaluation.disposition !== "rejected") continue;
      tiers.add(tier);
      const reasons = candidates.get(key) ?? new Set<string>();
      for (const result of evaluation.results) {
        if ((result.status === "reject" || (result.status === "unknown" && result.unknownHandling === "block"))
          && SAFE_RESERVE_REASON_CODES.has(result.reason)) reasons.add(result.reason);
      }
      candidates.set(key, reasons);
    }
  }
  const reasonCodes = [...new Set([...candidates.values()].flatMap((reasons) => [...reasons]))].sort();
  return { count: candidates.size, reasonCodes, tiers: [...tiers].sort() };
}

/** Dimout detail for the route notice; empty unless policy selected from alternatives. */
function dimoutRouteDetail(resolution: RoutedModelResolution): string {
  const dimout = resolution.primary.dimout;
  if (dimout?.status !== "preferred") return "";
  return "Dimout: usage pressure; selected alternative";
}

function routingPolicyInvalid(state: Pick<BifrostState, "tierPolicyValid" | "economicPolicyValid" | "reliabilityV2ConfigValid" | "affinityConfigValid">): boolean {
  return state.tierPolicyValid === false || state.economicPolicyValid === false || state.reliabilityV2ConfigValid === false || state.affinityConfigValid === false;
}

function hasHardProviderScope(config: BifrostConfig): boolean {
  const scope = config.routingScope;
  return scope?.providers !== undefined || Object.values(scope?.tiers ?? {}).some((entry) => entry.providers !== undefined);
}

function registryProviders(ctx: ExtensionContext): string[] {
  try {
    const registered = ctx.modelRegistry.getRegisteredProviderIds();
    if (Array.isArray(registered)) return [...new Set(registered.filter((id): id is string => typeof id === "string" && id.length > 0))];
  } catch { /* fall back to the current catalog snapshot */ }
  try {
    return [...new Set(ctx.modelRegistry.getAll().map((model) => model.provider).filter((id) => typeof id === "string" && id.length > 0))];
  } catch { return []; }
}

function updateRegistryInventoryEvidence(
  state: BifrostState,
  ctx: ExtensionContext,
  result?: Parameters<typeof projectProviderRefreshEvidence>[0],
): void {
  const evidence: Record<string, { status: "complete" | "partial" | "stale"; refreshedAt: number }> = {};
  Object.setPrototypeOf(evidence, null);
  Object.assign(evidence, state.registryInventoryEvidence ?? {});
  const providers = registryProviders(ctx);
  const refreshedAt = Date.now();
  for (const provider of providers) {
    const value = result
      ? projectProviderRefreshEvidence(result, provider, providers, refreshedAt)
      : { status: "stale" as const, refreshedAt };
    Object.defineProperty(evidence, provider, { value, enumerable: true, configurable: true, writable: true });
  }
  state.registryInventoryEvidence = Object.freeze(evidence);
}

function activeClassifierCacheKey(config: BifrostConfig, detectionEngine: ReturnType<typeof createDetectionEngine>): string {
  const effective = effectiveBackendOf(config, detectionEngine);
  return classifierCacheKey(config, Object.keys(config.models ?? {}), {
    typesafeCredentialAvailable: resolveTypeSafeApiKey().source !== "missing",
    effectiveBackend: effective.backend,
  });
}

function boundedClassifierId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

function directClassifierAttempt(
  backend: DirectClassifierObservation["backend"],
  observation: TypeSafeObservation | undefined,
  judgment?: ClassificationJudgment,
  reliabilityStore?: ReliabilityStore,
  config?: BifrostConfig,
): DirectClassifierAttempt {
  const model = boundedClassifierId(observation?.model);
  const tier = boundedClassifierId(observation?.tier);
  const confidence = typeof observation?.confidence === "number" && Number.isFinite(observation.confidence)
    ? observation.confidence
    : undefined;
  const circuitKey = model !== undefined && model.length > 0 ? `classifier/${backend}/${model}` : undefined;
  const circuit = circuitKey !== undefined && circuitKey.length > 0 && reliabilityStore !== undefined && config?.reliability?.enabled !== false
    ? getCircuitState(reliabilityStore.getState(), circuitKey, Date.now(), config?.reliability)
    : undefined;
  const circuitOpenUntil = circuit !== undefined && circuit.open === true && Number.isSafeInteger(circuit.openUntil)
    && (circuit.openUntil ?? 0) <= MAX_LOGGABLE_CIRCUIT_EPOCH && (circuit.openUntil ?? 0) > Date.now()
    ? circuit.openUntil
    : undefined;
  return {
    kind: "direct-classifier-attempt",
    ...(judgment ? { judgment } : {}),
    ...(observation ? {
      observation: {
        backend,
        outcome: observation.outcome,
        ...(tier !== undefined && tier.length > 0 ? { tier } : {}),
        ...(model !== undefined && model.length > 0 ? { model } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(circuitOpenUntil !== undefined ? { circuitOpenUntil } : {}),
      },
    } : {}),
  };
}

function buildPipeline(
  ctx: ExtensionContext,
  config: BifrostConfig,
  cacheEntries: CacheEntry[],
  classifierEnabled: boolean,
  reliabilityStore: ReliabilityStore,
  classifierMetricsStore: ClassifierMetricsStore,
  cacheSemanticKey: string,
  effective: EffectiveBackend,
  isGenerationCircuitUnavailable: (model: string) => boolean,
  isProviderClassifierUnavailable: (model: Pick<Model<Api>, "provider" | "id">) => boolean,
  recordProviderClassifierFailure: (model: Pick<Model<Api>, "provider" | "id">, status?: number, retryAfter?: string, errorText?: string, allowTextInference?: boolean) => Promise<void>,
): ClassificationPipeline<TypeSafeContext> {
  const tiers = Object.keys(config.models ?? {});
  const rulePolicy = loadRulePolicy(process.cwd(), config);
  const cacheCfg = config.cache;
  const cacheEnabled = classifierEnabled && classifierCacheEnabled(config, effective.backend);
  const threshold = cacheCfg?.threshold ?? DEFAULT_THRESHOLD;
  const cacheMaxAgeMs = (cacheCfg?.ttlHours ?? DEFAULT_TTL_HOURS) * 60 * 60 * 1000;

  // Resolve classifier models once at pipeline construction.
  // If classifier is disabled, pass empty array — pipeline skips LLM stage.
  let classifierModels: ClassifierModelRef<Model<Api>>[] = [];
  let classifyDirect: ((text: string, tiers: readonly string[], signal?: AbortSignal, context?: TypeSafeContext) => Promise<DirectClassifierAttempt>) | undefined;
  const directConfigOk = !hasClassifierConfigErrors(config, effective.backend, classifierEnabled);
  const plan = directStagePlan({
    backend: effective.backend,
    auto: effective.auto,
    classifierEnabled,
    tierCount: tiers.length,
    directConfigOk,
    fallback: config.classifier?.fallback,
  });
  if (plan.directDegraded) {
    for (const message of classifierConfigErrors(config, effective.backend, classifierEnabled)) {
      console.error(`[bifrost/config] error: ${message}`);
    }
    console.error(`[bifrost/config] auto backend ${effective.backend} is unusable; ${plan.usePromptFallback ? "using prompt classifier fallback" : "regex/default fallback only"}. Fix the errors above or pin classifier.backend.`);
  }
  if (plan.useDirect && effective.backend === CLASSIFIER_BACKEND_IDS.typesafe && config.classifier !== undefined) {
    const classifierConfig = config.classifier;
    const classify = createTypeSafeClassifier({
      ...(classifierConfig.typesafe?.timeoutMs === undefined ? {} : { timeoutMs: classifierConfig.typesafe.timeoutMs }),
      ...(classifierConfig.typesafe?.maxAttempts === undefined ? {} : { maxAttempts: classifierConfig.typesafe.maxAttempts }),
      debug: config.debug?.enabled === true && classifierConfig.typesafe?.debug === true,
      ...(classifierConfig.minConfidence === undefined ? {} : { minConfidence: classifierConfig.minConfidence }),
      reliability: reliabilityStore,
      observe: (observation) => classifierMetricsStore.record(observation),
    });
    classifyDirect = async (text, availableTiers, signal, context) => {
      let observation: TypeSafeObservation | undefined;
      const judgment = await classify(
        { prompt: boundedClassifierPrompt(text), tiers: availableTiers, criteria: classifierConfig.criteria ?? DEFAULT_CLASSIFIER_CRITERIA },
        signal,
        (value) => { observation = value; },
        context,
      );
      return directClassifierAttempt("typesafe", observation, judgment, reliabilityStore, config);
    };
  }
  if (plan.useDirect && effective.backend === CLASSIFIER_BACKEND_IDS.piNative) {
    const classify = createPiNativeClassifier({
      registry: ctx.modelRegistry,
      ...(config.classifier?.piNative?.model === undefined ? {} : { model: config.classifier.piNative.model }),
      ...(config.classifier?.piNative?.timeoutMs === undefined ? {} : { timeoutMs: config.classifier.piNative.timeoutMs }),
      ...(config.classifier?.piNative?.maxAttempts === undefined ? {} : { maxAttempts: config.classifier.piNative.maxAttempts }),
      debug: config.debug?.enabled === true,
      ...(config.classifier?.minConfidence === undefined ? {} : { minConfidence: config.classifier.minConfidence }),
      reliability: reliabilityStore,
      onProviderSelected: (providerModel) => !isProviderClassifierUnavailable(providerModel),
      onProviderError: async (providerModel, errorText) => {
        await recordProviderClassifierFailure(providerModel, undefined, undefined, errorText);
      },
      credentialMissing: () => config.classifier?.piNative?.model?.startsWith("typesafe/") === true && piNativeCredentialMissing(
        (providerId) => ctx.modelRegistry.getProviderAuthStatus(providerId),
        resolveTypeSafeApiKey().source !== "missing",
      ),
      observe: (observation) => classifierMetricsStore.record(observation),
    });
    classifyDirect = async (text, availableTiers, signal, context) => {
      let observation: TypeSafeObservation | undefined;
      const judgment = await classify(
        { prompt: boundedClassifierPrompt(text), tiers: availableTiers, criteria: config.classifier?.criteria ?? DEFAULT_CLASSIFIER_CRITERIA },
        signal,
        (value) => { observation = value; },
        context,
      );
      return directClassifierAttempt("pi-native", observation, judgment, reliabilityStore, config);
    };
  }
  const usePromptClassifier = plan.usePromptFallback;
  if (usePromptClassifier) {
    const classifierEndpoint = config.classifier?.endpoint;
    if (classifierEndpoint !== undefined && classifierEndpoint.length > 0) {
      const rawModel = config.classifier?.model;
      const modelIds = Array.isArray(rawModel) ? rawModel : [rawModel ?? "classifier"];
      classifierModels = modelIds.map((modelId) => endpointClassifier(modelId, classifierEndpoint));
    } else {
      classifierModels = resolveClassifierModels(ctx, config);
    }
  }

  const pipelineDeps: PipelineDeps<Model<Api>, TypeSafeContext> = {
    ...(classifyDirect === undefined ? {} : { classifyDirect }),
    ...(config.classifier?.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: config.classifier.totalTimeoutMs }),
    cacheLookup: (text) => {
      if (!cacheEnabled) return undefined;
      const entry = lookupCache(cacheEntries, text, threshold, cacheSemanticKey, cacheMaxAgeMs);
      if (entry) {
        touchCacheEntry(entry);
        return entry.category;
      }
      return undefined;
    },
    classifierModels,
    classifyWithLLM: async (model: ClassifierModelRef<Model<Api>>, text, tiers, signal) => {
      if (model.kind === "registry") {
        const key = modelKey(model.model);
        if (isProviderClassifierUnavailable(model.model)) {
          debug("classifier", "provider_cooldown_skip", { provider: model.model.provider, scope: "provider" });
          return undefined;
        }
        if (config.reliability?.enabled !== false
          && config.reliability?.cooldownOnAllowanceExhausted !== false
          && config.reliability?.stateVersion !== 2
          && hasActiveAllowanceCooldown(reliabilityStore.getState(), key, Date.now())) {
          debug("classifier", "allowance_cooldown_skip", { model: key, scope: "model-only" });
          return undefined;
        }
        if (config.reliability?.enabled !== false
          && config.reliability?.stateVersion === 2
          && isGenerationCircuitUnavailable(key)) {
          debug("classifier", "generation_circuit_unavailable_skip", { model: key, scope: "model-only" });
          return undefined;
        }
      }
      const tier = await invokeClassifier(ctx, model, tiers, boundedClassifierPrompt(text), {
        ...(config.classifier?.systemPrompt === undefined ? {} : { systemPrompt: config.classifier.systemPrompt }),
        ...(config.classifier?.maxTokens === undefined ? {} : { maxTokens: config.classifier.maxTokens }),
        ...(config.classifier?.temperature === undefined ? {} : { temperature: config.classifier.temperature }),
        ...(config.classifier?.method === undefined ? {} : { method: config.classifier.method }),
        onProviderHttpResponse: async (providerModel, _statusHint, _retryAfter, errorText) => {
          if (signalAborted(signal) || signalAborted(ctx.signal)) return;
          await recordProviderClassifierFailure(providerModel, undefined, undefined, errorText, true);
        },
      }, signal);
      if (tier === undefined || tier.length === 0) return undefined;
      return {
        tier,
        backend: CLASSIFIER_BACKEND_IDS.prompt,
        model: model.kind === "registry" ? `${model.model.provider}/${model.model.id}` : model.id,
      };
    },
    regexRules: rulePolicy.rules,
    defaultTier: config.default,
    tiers,
  };
  return createPipeline(pipelineDeps, message => console.error(`[bifrost] ${rulePolicy.source}: ${message}`));
}

function classifierRetryAt(value: string, now: number): number | undefined {
  const text = value.trim();
  const seconds = /^(?:0|[1-9]\d{0,8})$/.test(text) ? Number(text) : undefined;
  const parsed = seconds === undefined ? Date.parse(text) : now + seconds * 1000;
  return Number.isSafeInteger(parsed) && parsed > now && parsed - now <= 24 * 60 * 60 * 1000
    ? parsed : undefined;
}


export default function bifrostExtension(pi: ExtensionAPI) {
  registerBifrostNotices(pi);
  const extensionDir = fileURLToPath(new URL(".", import.meta.url));

  // Setup debug logging first — so startup errors are captured.
  const bootLoad = loadConfigForReload(process.cwd(), extensionDir);
  const bootConfig = bootLoad.config;
  setupDebug(bootConfig.debug ?? { enabled: false }, process.cwd());
  if (bootConfig.debug?.enabled === true) {
    debugLifecycle("bifrost", "startup", undefined, undefined, {
      extensionDir,
      processId: process.pid,
      runtimeVersion: process.version,
      routingMode: bootConfig.reliability?.stateVersion === 2 && bootConfig.reliability.enabled !== false ? "reliability_v2" : "reliability_v1",
      enabled: bootConfig.enabled === false ? false : true,
    });
  }

  const config = bootConfig;
  const detectionEngine = createDetectionEngine();

  // Validate config on startup. Errors are logged; the extension
  // continues with best-effort routing for warnings.
  const configIssues = [
    ...validateConfig(config),
    ...bootLoad.diagnostics.map(({ message }) => ({ severity: "error" as const, code: "config.source_invalid", message })),
  ];
  if (config.classifier?.backend === CLASSIFIER_BACKEND_IDS.typesafe && resolveTypeSafeApiKey().source === "missing") {
    console.warn(`[bifrost/config] warning: TypeSafe classifier unavailable; configure typesafe in ~/.pi/agent/auth.json or set ${TYPE_SAFE_API_KEY_ENV}`);
  }
  for (const issue of configIssues) {
    const tag = issue.severity === "error" ? "error" : "warning";
    console.error(`[bifrost/config] ${tag}: ${issue.message}`);
  }
  // Schema findings that the domain validators own are reported but do not
  // block routing; the domain validator decides whether the surrounding
  // policy fails closed or degrades safely.
  for (const warning of bootLoad.warnings) {
    console.error(`[bifrost/config] warning: ${warning.message}`);
  }
  const cacheTtlMs = (config.cache?.ttlHours ?? DEFAULT_TTL_HOURS) * 60 * 60 * 1000;
  const cacheEntries = loadCache(cachePath(process.cwd(), config.cache?.path), cacheTtlMs);
  const reliabilityStore = new ReliabilityStore({ cwd: process.cwd(), ...(config.reliability === undefined ? {} : { config: config.reliability }) });
  const providerCooldownStore = config.reliability?.enabled === false
    || configIssues.some((issue) => issue.severity === "error" && issue.code !== undefined && issue.code.startsWith("config.reliability_"))
    ? undefined : createProviderCooldownStore(process.cwd(), config.reliability);
  let providerCooldownWriteFailed = false;
  const classifierMetricsStore = new ClassifierMetricsStore({
    cwd: process.cwd(),
    enabled: classifierMetricsEnabled(config, effectiveBackendOf(config, detectionEngine).backend),
  });
  const runtimeStateFile = runtimeStatePath(process.cwd());
  const runtimeState = loadRuntimeState(runtimeStateFile, {
    enabled: config.enabled ?? true,
    pinned: false,
    classifierEnabled: config.classifier?.enabled ?? true,
    classifierSource: "configuration",
});
  // Programmatic activation keys, scoped per session: two sessions selecting
  // the same model concurrently must never swallow each other's event (#17).
  const selfSelect = createSelfSelectTracker();
  const selfSetModelChangeBySession = new WeakMap<object, {
    entryId: string;
    parentId?: string;
    modelKey: string;
    thinkingEntryId?: string;
    thinkingLevel?: string;
  }>();
  // One extension runtime can host several sessions: scope mutable routing
  // state per session so concurrent sessions cannot consume each other's
  // prompt handoffs or reliability outcomes.
  const overridesBySession = new WeakMap<object, VirtualOverride>();
  const dimoutInputs = new WeakMap<object, { prompt: string; precedingUserId?: string | undefined; generation: number; branchEpoch: number; manualGeneration: number } | null>();
  const trackersBySession = new WeakMap<object, RuntimeReliabilityTracker>();
  const allowanceRetryBySession = new WeakMap<object, AllowanceRetryToken>();
  const allowanceRetryAttemptBySession = new WeakMap<object, AllowanceRetryToken>();
  const allowanceRetryCancelledBySession = new WeakMap<object, AllowanceRetryToken>();
  const allowanceRetryStopReasonBySession = new WeakMap<object, string>();
  const pendingAllowanceFailureBySession = new WeakMap<object, PendingAllowanceFailure>();
  const pendingInferredRateBySession = new WeakMap<object, { provider: string; entryId: string; configGeneration: number }>();
  const allowanceActivityBySession = new WeakMap<object, { firstUser?: object; multipleUsers: boolean }>();
  const providerClaimsBySession = new WeakMap<object, Map<string, ProviderTrialClaim>>();
  const providerTrialTimersBySession = new WeakMap<object, Map<string, ReturnType<typeof setInterval>>>();
  const providerTrialSessionRefs = new Set<WeakRef<object>>();
  const providerTrialSessionRefBySession = new WeakMap<object, WeakRef<object>>();
  const autoRouteProofsBySession = new WeakMap<object, AutoRouteProof[]>();

  interface AutoBootstrapRecord {
    promise: Promise<boolean>;
    readonly originalConfig: BifrostConfig;
    config: BifrostConfig;
    configGeneration: number;
    autoClassifierModel?: string;
    readonly session: object;
    readonly projectRoot: string;
    lifecycle: number;
    readonly controller: AbortController;
    cancelled: boolean;
    configPersisted: boolean;
    progress?: { done: number; total: number; passed: number };
    readonly verified: Set<string>;
  }
  const autoBootstrapBySession = new WeakMap<object, AutoBootstrapRecord>();
  const autoBootstrapRecords = new Set<AutoBootstrapRecord>();
  const pendingBootstrapConfigBySession = new WeakMap<object, { record: AutoBootstrapRecord; config: BifrostConfig }>();
  const autoBootstrapLifecycleBySession = new WeakMap<object, number>();
  function advanceAutoBootstrapLifecycle(session: IdentityObject, preserveEligibleBootstrap = false, ctx?: ExtensionContext): void {
    const record = preserveEligibleBootstrap ? autoBootstrapBySession.get(session) : undefined;
    const previousLifecycle = autoBootstrapLifecycleBySession.get(session) ?? 0;
    const nextLifecycle = previousLifecycle + 1;
    autoBootstrapLifecycleBySession.set(session, nextLifecycle);
    if (!record) return;
    if (record.lifecycle === previousLifecycle && !record.cancelled && !record.configPersisted
      && state.bootstrapModelsInMemory === true && state.config === record.config
      && (state.configGeneration ?? 0) === record.configGeneration
      && resolve(process.cwd()) === record.projectRoot && !record.controller.signal.aborted
      && bootstrapContextStillEligible()) {
      record.lifecycle = nextLifecycle;
      debugLifecycle("bifrost", "auto_bootstrap.lifecycle_transfer", session, undefined, { reason: "user_selected_auto" });
      return;
    }
    cancelAutoBootstrap(session, ctx);
  }
  const allowanceRetrySessions = new Set<WeakRef<object>>();
  const allowanceRetrySessionRefs = new WeakMap<object, WeakRef<object>>();
  const v2Receipts = new AutoDispatchReceiptBook();
  const ALLOWANCE_RETRY_TTL_MS = 5 * 60_000;
  interface PendingAffinityProof {
    readonly userEntryId: string;
    readonly userMessage: WeakRef<object>;
    readonly modelKey: string;
    readonly dispatchId: string;
    outcome?: "success" | "failure" | "unknown" | undefined;
    assistantEntryId?: string | undefined;
    successObservedAt?: number | undefined;
  }
  const usesRuntimeAffinity = (value: BifrostConfig): boolean =>
    affinityObservationEnabled(value.affinity?.mode);
  let affinityStore: RuntimeAffinityStore | undefined = usesRuntimeAffinity(config) ? createRuntimeAffinityStore() : undefined;
  let pendingAffinityBySession = new WeakMap<object, Map<string, PendingAffinityProof>>();
  function pendingAffinity(session: IdentityObject, create = false): Map<string, PendingAffinityProof> | undefined {
    let pending = pendingAffinityBySession.get(session);
    if (!pending && create) {
      pending = new Map();
      pendingAffinityBySession.set(session, pending);
    }
    return pending;
  }
  function affinityAnchor(ctx: ExtensionContext): AffinityAnchor | undefined {
    const anchor = affinityStore?.read(ctx.sessionManager, ctx.sessionManager.getBranch());
    return anchor ? { modelKey: anchor.modelKey, provider: anchor.provider, lastSuccessfulDispatchAt: anchor.observedAt } : undefined;
  }
  function affinityProofStillJoined(
    userEntryId: string,
    userMessage: IdentityObject,
    assistantEntryId: string,
    key: string,
    branch: readonly unknown[],
  ): boolean {
    const entries = branch;
    const userIndexes = entries.flatMap((entry, index) => ownDataField(entry, "type") === "message" && ownDataField(entry, "id") === userEntryId && ownDataField(entry, "message") === userMessage ? [index] : []);
    const assistantIndexes = entries.flatMap((entry, index) => {
      const message: unknown = ownDataField(entry, "message");
      const provider: unknown = ownDataField(message, "provider");
      const model: unknown = ownDataField(message, "model");
      return ownDataField(entry, "type") === "message" && ownDataField(entry, "id") === assistantEntryId
        && ownDataField(message, "role") === "assistant" && typeof provider === "string" && typeof model === "string"
        && `${provider}/${model}` === key ? [index] : [];
    });
    const userIndex = userIndexes[0];
    const assistantIndex = assistantIndexes[0];
    if (userIndexes.length !== 1 || assistantIndexes.length !== 1 || userIndex === undefined || assistantIndex === undefined || assistantIndex <= userIndex) return false;
    for (let index = assistantIndex - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry === undefined) continue;
      if (ownDataField(entry, "type") === "message" && ownDataField(ownDataField(entry, "message"), "role") === "user") {
        return ownDataField(entry, "id") === userEntryId && ownDataField(entry, "message") === userMessage;
      }
    }
    return false;
  }
  function promoteAffinityProof(
    session: IdentityObject,
    proof: Omit<RuntimeAffinitySuccessProof, "dispatchUnambiguous" | "physicalDispatch" | "outcome"> & { userEntryId: string; userMessage: IdentityObject },
    branch: readonly unknown[],
  ): boolean {
    if (!affinityStore || !affinityProofStillJoined(proof.userEntryId, proof.userMessage, proof.branchEntryId, proof.modelKey, branch)) return false;
    return affinityStore.promote(session, {
      outcome: "success",
      modelKey: proof.modelKey,
      branchEntryId: proof.branchEntryId,
      dispatchId: proof.dispatchId,
      dispatchUnambiguous: true,
      physicalDispatch: true,
      observedAt: proof.observedAt,
    }, branch);
  }
  function promotePendingAffinity(ctx: ExtensionContext, pending: PendingAffinityProof): boolean {
    const userMessage = pending.userMessage.deref();
    if (userMessage === undefined || pending.outcome !== "success" || pending.assistantEntryId === undefined || pending.assistantEntryId.length === 0 || pending.successObservedAt === undefined) return false;
    return promoteAffinityProof(ctx.sessionManager, {
      userEntryId: pending.userEntryId,
      userMessage,
      modelKey: pending.modelKey,
      dispatchId: pending.dispatchId,
      branchEntryId: pending.assistantEntryId,
      observedAt: pending.successObservedAt,
    }, ctx.sessionManager.getBranch());
  }
  function finalizePriorAffinityProofs(ctx: ExtensionContext, currentUserEntryId: string): void {
    const pending = pendingAffinity(ctx.sessionManager);
    if (!pending) return;
    for (const [entryId, proof] of pending) {
      if (entryId === currentUserEntryId) continue;
      promotePendingAffinity(ctx, proof);
      pending.delete(entryId);
    }
  }
  function promoteV2ReceiptAffinity(ctx: ExtensionContext, receipt: AutoDispatchReceipt): void {
    const userMessage = receipt.userMessage.deref();
    if (!receipt.affinityEligible || userMessage === undefined || receipt.assistantEntryId === undefined || receipt.assistantEntryId.length === 0 || receipt.successObservedAt === undefined) return;
    promoteAffinityProof(ctx.sessionManager, {
      userEntryId: receipt.userEntryId,
      userMessage,
      modelKey: receipt.modelKey,
      dispatchId: receipt.dispatchId,
      branchEntryId: receipt.assistantEntryId,
      observedAt: receipt.successObservedAt,
    }, ctx.sessionManager.getBranch());
  }
  function overrideFor(ctx: ExtensionContext): VirtualOverride {
    const key = ctx.sessionManager;
    let value = overridesBySession.get(key);
    if (!value) {
      value = new VirtualOverride();
      overridesBySession.set(key, value);
    }
    return value;
  }
  function trackerFor(ctx: ExtensionContext): RuntimeReliabilityTracker {
    const key = ctx.sessionManager;
    let value = trackersBySession.get(key);
    if (!value) {
      value = new RuntimeReliabilityTracker();
      trackersBySession.set(key, value);
    }
    return value;
  }
  interface ClassifierSessionRuntime {
    readonly sessionId?: string;
    override?: boolean;
    generation: number;
    controller: AbortController;
    pipeline?: ClassificationPipeline<TypeSafeContext>;
    pipelineConfigGeneration?: number;
    pipelineEnabled?: boolean;
    pipelineBackend?: string;
  }
  const classifierSessions = new Map<ExtensionContext["sessionManager"], ClassifierSessionRuntime>();
  const shouldNotifyDetection = createDetectionNoticeGate();

  function classifierSessionFor(manager: ExtensionContext["sessionManager"]): ClassifierSessionRuntime {
    const sessionId = observedClassifierSessionId(manager);
    let session = classifierSessions.get(manager);
    if (!session || session.sessionId !== sessionId) {
      session?.controller.abort(new Error("Classifier session changed"));
      session = { ...(sessionId === undefined ? {} : { sessionId }), generation: 0, controller: new AbortController() };
      classifierSessions.set(manager, session);
    }
    return session;
  }

  function classifierSessionIsCurrent(manager: ExtensionContext["sessionManager"], session: ClassifierSessionRuntime, generation: number): boolean {
    return classifierSessionFor(manager) === session && session.generation === generation && !session.controller.signal.aborted;
  }

  function classifierEnablementFor(ctx: ExtensionContext, targetConfig: BifrostConfig = state.config) {
    return resolveClassifierEnablement(
      targetConfig.classifier?.enabled !== false,
      state.legacyClassifierEnabled,
      classifierSessionFor(ctx.sessionManager).override,
      state.classifierRuntimeStateIssue,
    );
  }

  function classifierSignalFor(ctx: ExtensionContext, signal?: AbortSignal): AbortSignal {
    const sessionSignal = classifierSessionFor(ctx.sessionManager).controller.signal;
    return signal ? AbortSignal.any([sessionSignal, signal]) : sessionSignal;
  }

  function effectiveClassifierFor(ctx: ExtensionContext, targetConfig: BifrostConfig): EffectiveBackend {
    const detected = detectionEngine.detect(() => collectDetectionFacts({
      readStoredCredential,
      getProviderAuthStatus: (providerId) => ctx.modelRegistry.getProviderAuthStatus(providerId),
      env: process.env,
      nativeSupported: piClassificationSupported(ctx.modelRegistry),
    }));
    const effective = selectEffectiveBackend(targetConfig.classifier?.backend, detected);
    if (effective.auto) state.classifierDetection = { backend: effective.backend, reason: effective.reason };
    return effective;
  }

  function getPipeline(ctx: ExtensionContext): ClassificationPipeline<TypeSafeContext> {
    const effective = effectiveClassifierFor(ctx, state.config);
    const session = classifierSessionFor(ctx.sessionManager);
    const enablement = classifierEnablementFor(ctx);
    if (effective.auto) {
      if (shouldNotifyDetection(ctx.sessionManager)) {
        debug("classifier", "backend.detected", { backend: effective.backend, reason: effective.reason });
        console.warn(`Bifrost: classifier backend auto: ${effective.backend} (${effective.reason}). Run /bifrost classifier to change.`);
      }
    }
    const cachedPipeline = session.pipeline;
    if (cachedPipeline === undefined || session.pipelineConfigGeneration !== state.configGeneration
      || session.pipelineEnabled !== enablement.enabled || session.pipelineBackend !== effective.backend) {
      classifierMetricsStore.setEnabled(classifierMetricsEnabled(state.config, effective.backend));
      const pipelineConfig = state.config;
      const pipelineGeneration = state.configGeneration;
      const pipelineSignal = session.controller.signal;
      const pipelineSessionId = sessionHeaderId(ctx.sessionManager);
      const builtPipeline = buildPipeline(
        ctx,
        state.config,
        state.cacheEntries,
        enablement.enabled,
        reliabilityStore,
        classifierMetricsStore,
        activeClassifierCacheKey(state.config, detectionEngine),
        effective,
        (model) => {
          if (!reliabilityV2Enabled()) return false;
          if (!state.reliabilityV2Store) return true;
          const now = Date.now();
          try {
            const reliability = projectReliabilityV2ForRouting(
              state.reliabilityV2Store.readSnapshot(),
              reliabilityV2Config(state.config.reliability),
              now,
            );
            const circuit = getCircuitState(reliability, model, now, state.config.reliability);
            const provider = model.slice(0, model.indexOf("/"));
            const providerView = providerCooldownsEnabled() && provider.length > 0
              ? state.providerCooldownStore?.read(provider,
                state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model", now)
              : undefined;
            return circuit.open || circuit.trialActive || providerView?.openUntil !== undefined
              || providerView?.trialActive === true || providerView?.recoveryPending === true;
          } catch {
            return true;
          }
        },
        (model) => {
          if (!providerCooldownsEnabled()) return false;
          if (providerCooldownWriteFailed || !state.providerCooldownStore) return true;
          try {
            const view = state.providerCooldownStore.read(
              model.provider,
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model",
            );
            return view.openUntil !== undefined || view.trialActive || view.recoveryPending;
          } catch { return true; }
        },
        async (model, status, retryAfter, errorText, allowTextInference) => {
          if (pipelineSignal.aborted || signalAborted(ctx.signal) || state.config !== pipelineConfig
            || state.configGeneration !== pipelineGeneration || pipelineSessionId === undefined
            || sessionHeaderId(ctx.sessionManager) !== pipelineSessionId) return;
          try { await recordClassifierProviderFailure(model, status, retryAfter, errorText, allowTextInference); }
          catch {
            providerCooldownWriteFailed = true;
            throw new Error("Provider cooldown could not be saved; routing is blocked.");
          }
        },
      );
      session.pipeline = builtPipeline;
      if (state.configGeneration === undefined) delete session.pipelineConfigGeneration;
      else session.pipelineConfigGeneration = state.configGeneration;
      session.pipelineEnabled = enablement.enabled;
      session.pipelineBackend = effective.backend;
      return builtPipeline;
    }
    return cachedPipeline;
  }

  async function classifyForSession(
    ctx: ExtensionContext,
    text: string,
    signal?: AbortSignal,
    options?: { readonly offline?: boolean; readonly directContext?: TypeSafeContext; readonly cacheEligible?: boolean },
  ): Promise<ClassificationResult> {
    const session = classifierSessionFor(ctx.sessionManager);
    const generation = session.generation;
    const sessionSignal = classifierSignalFor(ctx, signal);
    const contextSignal = options?.directContext?.signal;
    const observeResult = options?.cacheEligible !== undefined ? conversationContext.resultObserver(ctx) : undefined;
    const result = await getPipeline(ctx).classify(text, contextSignal ? AbortSignal.any([sessionSignal, contextSignal]) : sessionSignal, options);
    const current: ClassificationResult = classifierSessionIsCurrent(ctx.sessionManager, session, generation)
      ? result : { kind: "unclassified", classificationOutcome: "aborted" };
    observeResult?.(current);
    return current;
  }

  function discardClassifierPipeline(manager: ExtensionContext["sessionManager"]): void {
    const session = classifierSessions.get(manager);
    if (!session) return;
    delete session.pipeline;
    delete session.pipelineConfigGeneration;
    delete session.pipelineEnabled;
    delete session.pipelineBackend;
  }

  function discardAllClassifierPipelines(): void {
    for (const manager of classifierSessions.keys()) discardClassifierPipeline(manager);
  }

  function invalidatePipeline(manager?: ExtensionContext["sessionManager"]): void {
    debug("bifrost", "pipeline.invalidate", { scope: manager ? "session" : "all" });
    const sessions = manager ? [classifierSessions.get(manager)].filter((value): value is ClassifierSessionRuntime => value !== undefined) : [...classifierSessions.values()];
    for (const session of sessions) {
      session.generation += 1;
      session.controller.abort(new Error("Classifier state changed"));
      session.controller = new AbortController();
      delete session.pipeline;
      delete session.pipelineConfigGeneration;
      delete session.pipelineEnabled;
      delete session.pipelineBackend;
    }
  }

  // Mutable state shared with command handlers.
  const economicPolicyValid = validateEconomicConfig(config).every((issue) => issue.severity !== "error");
  const initialEconomic = economicPolicyValid
    ? reconcileComposedEconomics(undefined, undefined, config.economics, config.models ?? {})
    : { snapshot: emptyEconomicSnapshot(), diagnostics: [], policy: undefined, historyPolicy: undefined, dimout: undefined, quarantinedSourceRevisions: new Map() };
  const state: BifrostState = {
    config,
    tierPolicyValid: bootLoad.diagnostics.length === 0 && validateTierPolicyConfig(config).every((issue) => issue.severity !== "error"),
    affinityConfigValid: validateConfig(config).every((issue) => issue.severity !== "error" || issue.code === undefined || !issue.code.startsWith("config.affinity_")),
    reliabilityV2ConfigValid: validateConfig(config).every((issue) => issue.code === undefined || !issue.code.startsWith("config.reliability_")),
    reliabilityV2Store: config.reliability?.stateVersion === 2 && config.reliability.enabled !== false
      && validateConfig(config).every((issue) => issue.code === undefined || !issue.code.startsWith("config.reliability_"))
      ? createReliabilityV2Store(process.cwd(), config.reliability)
      : undefined,
    configGeneration: 0,
    economicSnapshot: initialEconomic.snapshot,
    economicPolicy: initialEconomic.policy,
    economicHistoryPolicy: initialEconomic.historyPolicy,
    dimoutPolicy: initialEconomic.dimout,
    economicPolicyValid,
    economicDiagnostics: initialEconomic.diagnostics,
    economicQuarantinedSourceRevisions: initialEconomic.quarantinedSourceRevisions,
    enabled: runtimeState.enabled,
    legacyClassifierEnabled: runtimeState.legacyClassifierEnabled,
    classifierRuntimeStateIssue: runtimeState.runtimeStateIssue,
    getClassifierEnablementForSession: (manager, targetConfig = state.config) => resolveClassifierEnablement(
      targetConfig.classifier?.enabled !== false,
      state.legacyClassifierEnabled,
      classifierSessionFor(manager).override,
      state.classifierRuntimeStateIssue,
    ),
    setClassifierSessionOverride: (manager, enabled) => {
      conversationContext.invalidate(manager, "classifier_override");
      const classifierSession = classifierSessionFor(manager);
      if (enabled === undefined) delete classifierSession.override;
      else classifierSession.override = enabled;
      invalidatePipeline(manager);
    },
    classifyForSession,
    getClassifierContextEvidence: (ctx) => {
      const session = classifierSessions.get(ctx.sessionManager);
      const sessionId = observedClassifierSessionId(ctx.sessionManager);
      if (!session || sessionId === undefined || sessionId.length === 0 || session.sessionId !== sessionId || session.controller.signal.aborted) {
        return [{ source: "classifier_context", status: "unknown", reason: "session_not_observed" }];
      }
      return conversationContext.evidence(ctx);
    },
    pinned: runtimeState.pinned,
    cacheEntries,
    reliabilityStore,
    providerCooldownStore,
    classifierMetricsStore,
    extensionDir,
    getAffinityAnchor: affinityAnchor,
    isBootstrapSelectionActive: (ctx) => bootstrapVerifiedSelectionConfig(ctx) !== undefined,
    // Read-only: a command view never triggers a credential resolution.
    getSignInExclusions: cachedSignInExclusions,
    effectiveClassifierBackend: (targetConfig, ctx) => ctx
      ? effectiveClassifierFor(ctx, targetConfig)
      : effectiveBackendOf(targetConfig, detectionEngine),
    getPipeline,
    invalidatePipeline,
    saveModeState: () => saveRuntimeState(runtimeStateFile,
      state.enabled === (state.config.enabled ?? true) ? {} : { enabled: state.enabled }),
    forceRegistryRefresh: false,
  };

  const dimoutObservations = createDimoutObservations();
  const allowanceAcquisition = createActiveAllowanceAcquisition(usageProviders);
  let allowanceSession: ExtensionContext["sessionManager"] | undefined;
  let allowanceEpoch = 0;
  const supportsUsageProvider = (provider: string) => usageProviders.some((item) => item.provider === provider);
  function allowanceBindings(ctx: ExtensionContext): ActiveAllowanceBinding[] {
    if (state.dimoutPolicy?.enabled !== true || state.economicPolicy === undefined || state.economicPolicyValid !== true) return [];
    const pools = new Map<string, string[][]>();
    for (const [tier, rule] of Object.entries(state.dimoutPolicy.tiers)) {
      const scope = state.economicPolicy.scopes[rule.scopeRef];
      const models = state.config.models?.[tier];
      if (scope?.kind !== "provider" || models === undefined) {
        debug("allowance", "scope_skipped", { tier, scopeRef: rule.scopeRef,
          reason: scope?.kind !== "provider" ? "provider_scope_unavailable" : "tier_models_unavailable" });
        continue;
      }
      const blocker = runtimeAllowanceScopeBlocker(state.economicPolicy, rule.scopeRef, supportsUsageProvider);
      if (blocker !== undefined) {
        debug("allowance", "scope_blocked", { tier, scopeRef: rule.scopeRef, reason: blocker });
        continue;
      }
      const list = pools.get(scope.provider) ?? [];
      const expanded = findCandidates(ctx, models).map(modelKey);
      // Keep an exact configured model the registry no longer has, so resolution reports
      // it as unsupported and retires stale facts instead of silently omitting the provider.
      const missing = (Array.isArray(models) ? models : [models])
        .filter((item) => typeof item === "string" && item.includes("/") && !expanded.includes(item));
      list.push(expanded.concat(missing));
      pools.set(scope.provider, list);
    }
    return usageProviders.flatMap((provider) => {
      const modelIds = configuredModelIds(provider.provider, pools.get(provider.provider) ?? []);
      return modelIds.length ? [{ provider, modelIds }] : [];
    });
  }
  function hasFreshAllowance(binding: ActiveAllowanceBinding): boolean {
    if (!state.economicPolicy || !state.economicSnapshot || !state.dimoutPolicy) return false;
    const now = Date.now();
    for (const rule of Object.values(state.dimoutPolicy.tiers)) {
      const scope = state.economicPolicy.scopes[rule.scopeRef];
      if (scope?.kind !== "provider" || scope.provider !== binding.provider.provider) continue;
      const sources = state.economicPolicy.sources.filter((source) => source.scopeRef === rule.scopeRef
        && isRuntimeEconomicSource(source) && runtimeAllowanceBinding(source)?.provider === binding.provider.provider);
      if (!sources.length) return false;
      const sourceIds = new Set(sources.map((source) => source.id));
      const expected = hasText(rule.windowId) ? [rule.windowId] : binding.provider.windowIds;
      for (const windowId of expected) {
        const fresh = state.economicSnapshot.signals.some((signal) => {
          if (!sourceIds.has(signal.sourceId) || signal.scopeRef !== rule.scopeRef || !isRuntimeEconomicSignal(signal)) return false;
          const window = signal.windows.find((item) => item.id === windowId);
          if (!window) return false;
          const stamp = effectiveWindowStamp(signal, window);
          return stamp.observedAt <= now && now - stamp.observedAt <= (rule.maxAgeMs ?? Infinity)
            && stamp.expiresAt > now && (window.resetsAt === undefined || window.resetsAt > now);
        });
        if (!fresh) return false;
      }
    }
    return true;
  }
  function commitAllowance(ctx: ExtensionContext, result: ActiveAllowanceResult): void {
    debug("allowance", "acquisition_result", { provider: result.provider, kind: result.kind,
      windowIds: result.windows?.map((window) => window.id), observedAt: result.observedAt, retryAfterMs: result.retryAfterMs });
    try {
      if (result.kind === "denied" || result.kind === "unsupported") {
        retireAllowanceFacts(result.provider);
        allowanceDiagnostic(result.kind === "unsupported" ? "allowance.unsupported_binding" : "allowance.authentication_denied", result.provider);
      } else if (result.kind !== "ok" || result.windows === undefined || result.windows.length === 0 || result.observedAt === undefined) {
        allowanceDiagnostic(result.kind === "invalid" ? "allowance.metadata_unavailable" : "allowance.refresh_unavailable", result.provider);
      } else if (state.economicSnapshot && state.economicPolicy && state.dimoutPolicy) {
        const binding = usageProviders.find((item) => item.provider === result.provider);
        if (!binding) return;
        const policy = registerDimoutRuntimeSources(state.economicPolicy, state.dimoutPolicy,
          { provider: binding.provider, expectedWindowIds: binding.windowIds });
        if (!policy) return;
        const publication = publishDimoutRuntimeEvidence(state.economicSnapshot, policy,
          { provider: result.provider, model: `${result.provider}/usage` }, result.windows, result.observedAt);
        debug("allowance", "publication_result", { provider: result.provider, accepted: publication.accepted,
          code: publication.code, diagnosticCodes: publication.diagnostics.map((item) => item.code) });
        if (publication.accepted) {
          state.economicPolicy = policy;
          state.economicSnapshot = publication.snapshot;
          allowanceDiagnostic(undefined, result.provider);
        } else allowanceDiagnostic("allowance.publication_unavailable", result.provider);
      }
      assessAllowanceRules(ctx);
    } catch { allowanceDiagnostic("allowance.acquisition_unavailable", result.provider); }
  }
  function startAllowanceAcquisition(ctx: ExtensionContext, force = false): void {
    if (process.env["PI_SUBAGENT_CHILD"] === "1") {
      debug("allowance", "acquisition_skipped", { reason: "child_agent", force });
      return;
    }
    if (!state.enabled || state.config.enabled === false) {
      debug("allowance", "acquisition_skipped", { reason: "routing_disabled", force });
      return;
    }
    if (state.pinned) {
      debug("allowance", "acquisition_skipped", { reason: "pinned", force });
      return;
    }
    if (state.dimoutPolicy?.enabled !== true) {
      debug("allowance", "acquisition_skipped", { reason: "dimout_disabled", force });
      return;
    }
    debug("allowance", "acquisition_check", { force, generation: state.configGeneration ?? 0 });
    const config = state.config;
    const generation = state.configGeneration ?? 0;
    const epoch = allowanceEpoch;
    let sessionId: string;
    debug("allowance", "session_binding_check", { bound: allowanceSession === ctx.sessionManager, force });
    try {
      if (allowanceSession !== ctx.sessionManager) return;
      sessionId = ctx.sessionManager.getSessionId();
    } catch {
      debug("allowance", "acquisition_skipped", { reason: "session_id_unavailable", force });
      return;
    }
    const bindings = allowanceBindings(ctx);
    debug("allowance", "bindings_resolved", { providers: bindings.map((binding) => ({
      provider: binding.provider.provider, modelIds: binding.modelIds,
    })) });
    for (const binding of bindings) {
      const fresh = hasFreshAllowance(binding);
      debug("allowance", "provider_evaluated", { provider: binding.provider.provider,
        modelIds: binding.modelIds, fresh, force });
      if (!force && fresh) continue;
      allowanceAcquisition.demand(ctx, binding, () => {
        try {
          return state.config === config && (state.configGeneration ?? 0) === generation
            && allowanceEpoch === epoch && allowanceSession === ctx.sessionManager
            && ctx.sessionManager.getSessionId() === sessionId && !signalAborted(ctx.signal)
            && process.env["PI_SUBAGENT_CHILD"] !== "1" && state.enabled && state.config.enabled !== false
            && !state.pinned && state.dimoutPolicy?.enabled === true;
        } catch { return false; }
      }, (result) => commitAllowance(ctx, result));
    }
  }
  function retireAllowanceFacts(provider?: string): void {
    const retired = retireDimoutRuntimeSources(state.economicPolicy, state.economicSnapshot, provider);
    state.economicPolicy = retired.policy;
    state.economicSnapshot = retired.snapshot;
    state.economicDiagnostics = provider === undefined
      ? state.economicDiagnostics?.filter((item) => !item.code.startsWith("allowance."))
      : recordAllowanceAttempt(state.economicPolicy, state.dimoutPolicy, state.economicDiagnostics ?? [], undefined, provider);
  }
  function retireAllowanceBinding(provider?: string): void {
    if (provider === undefined) allowanceEpoch++;
    allowanceAcquisition.retire(provider);
    retireAllowanceFacts(provider);
  }
  state.getAllowanceDiagnostics = () => {
    const diagnostics = state.economicDiagnostics ?? [];
    if (state.economicPolicy === undefined || state.dimoutPolicy?.enabled !== true) return diagnostics;
    return describeAllowanceScopes(state.economicPolicy, state.dimoutPolicy, diagnostics, supportsUsageProvider);
  };
  function assessAllowanceRules(ctx: ExtensionContext): void {
    try {
      const diagnostics = state.getAllowanceDiagnostics?.() ?? [];
      state.economicDiagnostics = diagnostics;
      dimoutObservations.assess(ctx, state.configGeneration ?? 0, state.economicPolicy, state.economicSnapshot, state.dimoutPolicy,
        (scopeRef) => allowanceScopeReason(diagnostics, scopeRef));
    } catch { /* Optional acquisition diagnostics cannot interrupt routing. */ }
  }
  function allowanceDiagnostic(code: string | undefined, provider?: string): void {
    state.economicDiagnostics = recordAllowanceAttempt(state.economicPolicy, state.dimoutPolicy, state.economicDiagnostics ?? [], code, provider);
  }

  pi.on("turn_start", (_event, ctx) => {
    debug("allowance", "turn_start", { dimoutEnabled: state.dimoutPolicy?.enabled === true,
      routingEnabled: state.enabled && state.config.enabled !== false, pinned: state.pinned,
      childAgent: process.env["PI_SUBAGENT_CHILD"] === "1" });
    if (state.dimoutPolicy?.enabled !== true || !state.enabled || state.pinned) return;
    startAllowanceAcquisition(ctx);
    assessAllowanceRules(ctx);
  });

  state.onConfigInstalled = (nextConfig, previousConfig, validatedReload = false, ctx) => {
    retireAllowanceBinding();
    dimoutObservations.resetAll();
    for (const record of autoBootstrapRecords) cancelAutoBootstrap(record.session, record.session === ctx?.sessionManager ? ctx : undefined);
    if (ctx && ctx.mode === "tui" && ctx.hasUI) ctx.ui.setWidget("bifrost-probe", []);
    cleanupAllProviderTrials().catch(() => { /* fire-and-forget cleanup; failures surface at the next admission */ });
    state.bootstrapModelsInMemory = false;
    const previousReliability = previousConfig.reliability;
    const nextReliability = nextConfig.reliability;
    const keepActiveV2Store = previousReliability?.stateVersion === 2 && previousReliability.enabled !== false
      && nextReliability?.stateVersion === 2 && nextReliability.enabled !== false
      && (previousReliability.failureThreshold ?? 3) === (nextReliability.failureThreshold ?? 3)
      && (previousReliability.windowMinutes ?? 5) === (nextReliability.windowMinutes ?? 5)
      && (previousReliability.cooldownMinutes ?? 60) === (nextReliability.cooldownMinutes ?? 60)
      && (previousReliability.cooldownOnAllowanceExhausted ?? true) === (nextReliability.cooldownOnAllowanceExhausted ?? true)
      && (previousReliability.allowanceCooldownScope ?? "provider") === (nextReliability.allowanceCooldownScope ?? "provider")
      && (previousReliability.retryOnAllowanceExhausted ?? false) === (nextReliability.retryOnAllowanceExhausted ?? false)
      && (previousReliability.observations?.enabled ?? false) === (nextReliability.observations?.enabled ?? false);
    state.configGeneration = (state.configGeneration ?? 0) + 1;
    for (const reference of allowanceRetrySessions) {
      const session = reference.deref();
      if (session) clearAllowanceRetry(session, "config_changed");
      else allowanceRetrySessions.delete(reference);
    }
    debugLifecycle("config", "installed", undefined, undefined, {
      generation: state.configGeneration,
      reliabilityMode: nextConfig.reliability?.stateVersion === 2 && nextConfig.reliability.enabled !== false ? "reliability_v2" : "reliability_v1",
      routingEnabled: nextConfig.enabled === false ? false : true,
    });
    state.affinityConfigValid = validateConfig(nextConfig).every((issue) => issue.severity !== "error" || issue.code === undefined || !issue.code.startsWith("config.affinity_"));
    state.reliabilityV2ConfigValid = validateConfig(nextConfig).every((issue) => issue.code === undefined || !issue.code.startsWith("config.reliability_"));
    state.providerCooldownStore = nextConfig.reliability?.enabled === false || !state.reliabilityV2ConfigValid
      ? undefined : createProviderCooldownStore(process.cwd(), nextConfig.reliability);
    if (validatedReload) {
      try {
        state.providerCooldownStore?.store.readSnapshot();
        providerCooldownWriteFailed = false;
      } catch {
        providerCooldownWriteFailed = true;
      }
    }
    state.reliabilityV2Store = keepActiveV2Store && state.reliabilityV2ConfigValid
      ? state.reliabilityV2Store
      : nextConfig.reliability?.stateVersion === 2 && nextConfig.reliability.enabled !== false && state.reliabilityV2ConfigValid
        ? createReliabilityV2Store(process.cwd(), nextConfig.reliability)
        : undefined;
    // Existing receipts retain their originating store and config generation;
    // a later route/settlement abandons those exact leases without touching a
    // newer runtime's state.
    if (!keepActiveV2Store || !state.reliabilityV2ConfigValid) {
      for (const session of v2Receipts.knownSessions()) cleanupV2Receipts(session).catch(() => { /* fire-and-forget cleanup */ });
    }
    affinityStore = usesRuntimeAffinity(nextConfig) ? createRuntimeAffinityStore() : undefined;
    pendingAffinityBySession = new WeakMap();
    if (ctx) startAllowanceAcquisition(ctx, true);
  };

  state.onManualControl = (session, action) => {
    conversationContext.invalidate(session, "manual_control");
    retireAllowanceBinding();
    dimoutObservations.hideAll();
    cancelAutoBootstrap(session);
    clearAllowanceRetry(session, "manual_control");
    debugLifecycle("bifrost", "manual_control", session, undefined, {
      action: action ?? "model_select",
      category: "routing_ownership_reset",
    });
    v2Receipts.advanceManual(session);
    cleanupV2Receipts(session, "cancelled").catch(() => { /* fire-and-forget cleanup */ });
    affinityStore?.reset(session);
    pendingAffinityBySession.delete(session);
  };

  state.onInitStarted = (session) => {
    pendingBootstrapConfigBySession.delete(session);
    const record = autoBootstrapBySession.get(session);
    if (record !== undefined && hasText(record.autoClassifierModel) && state.config === record.config
      && state.config.classifier?.model === record.autoClassifierModel) {
      const classifier = { ...state.config.classifier };
      if (record.originalConfig.classifier?.model === undefined) delete classifier.model;
      else classifier.model = record.originalConfig.classifier.model;
      state.config = { ...state.config, classifier };
    }
    cancelAutoBootstrap(session);
    return record?.originalConfig;
  };

  function cancelAutoBootstrap(session: IdentityObject, ctx?: ExtensionContext): void {
    const pending = autoBootstrapBySession.get(session);
    if (pending) {
      pending.cancelled = true;
      pending.controller.abort();
      autoBootstrapRecords.delete(pending);
    }
    autoBootstrapBySession.delete(session);
    if (ctx?.sessionManager === session) clearBifrostWidgets(ctx);
  }

  function installPendingBootstrapConfig(session: IdentityObject): void {
    const pending = pendingBootstrapConfigBySession.get(session);
    if (!pending) return;
    pendingBootstrapConfigBySession.delete(session);
    const { record, config } = pending;
    if ((!record.configPersisted && (record.cancelled || autoBootstrapBySession.get(session) !== record
      || (autoBootstrapLifecycleBySession.get(session) ?? 0) !== record.lifecycle))
      || state.config !== record.config
      || (state.configGeneration ?? 0) !== record.configGeneration
      || resolve(process.cwd()) !== record.projectRoot) return;
    state.config = config;
    state.invalidatePipeline();
    state.bootstrapModelsInMemory = false;
    if (!configHasNoPools(config)) autoBootstrapBySession.delete(session);
    autoBootstrapRecords.delete(record);
  }

  function bootstrapContextStillEligible(): boolean {
    const userFiles = hasUserBootstrapFiles(process.cwd(), getAgentDir(), CONFIG_DIR_NAME, join(extensionDir, "bifrost.json"));
    const runtimePreferencesChanged = hasBlockingRuntimePreferences(runtimeStateFile);
    const emptyFirstUseConfig = configHasNoPools(state.config);
    return state.enabled && !state.pinned
      && state.tierPolicyValid !== false
      // Empty code defaults are the input to first-use pool generation; the
      // completed provisional config is validated after pools are installed.
      && (emptyFirstUseConfig || !validateConfig(state.config).some((issue) => issue.severity === "error"))
      && canBootstrapModels({
        ...userFiles,
        runtimePreferences: runtimePreferencesChanged,
        extensionRoutingOverride: hasExplicitExtensionRoutingFile(join(extensionDir, "bifrost.json")),
    });
  }

  function autoBootstrapOwnsCurrentUi(record: AutoBootstrapRecord): boolean {
    return autoBootstrapBySession.get(record.session) === record
      && (autoBootstrapLifecycleBySession.get(record.session) ?? 0) === record.lifecycle
      && state.config === record.config
      && (state.configGeneration ?? 0) === record.configGeneration
      && resolve(process.cwd()) === record.projectRoot;
  }

  function autoBootstrapCanUpdateProgress(record: AutoBootstrapRecord): boolean {
    return autoBootstrapOwnsCurrentUi(record) && !record.cancelled && !record.controller.signal.aborted
      && state.bootstrapModelsInMemory === true && bootstrapContextStillEligible();
  }

  function bootstrapVerifiedSelectionConfig(ctx: ExtensionContext): BifrostConfig | undefined {
    const record = autoBootstrapBySession.get(ctx.sessionManager);
    if (!record || !autoBootstrapCanUpdateProgress(record) || record.verified.size === 0) return undefined;
    const models = Object.fromEntries(Object.entries(state.config.models ?? {}).map(([tier, pool]) => [
      tier, Array.isArray(pool) ? pool.filter((key) => record.verified.has(key)) : [],
    ]));
    const defaultPool: string[] | undefined = models[state.config.default ?? ""];
    const defaultTier = defaultPool !== undefined && defaultPool.length > 0
      ? state.config.default
      : Object.keys(models).find((tier) => {
        const pool: string[] | undefined = models[tier];
        return pool !== undefined && pool.length > 0;
      });
    return defaultTier !== undefined && defaultTier.length > 0 ? { ...state.config, default: defaultTier, models } : undefined;
  }

  function renderAutoBootstrapProgress(ctx: ExtensionContext, record: AutoBootstrapRecord): void {
    if (!record.progress || !autoBootstrapCanUpdateProgress(record)) return;
    if (ctx.mode === "tui" && ctx.hasUI) {
      const { done, total, passed } = record.progress;
      ctx.ui.setWidget("bifrost-probe", [`Checking models: ${done}/${total}`, `  passed: ${passed}`]);
    }
  }

  function clearAutoBootstrapProgress(ctx: ExtensionContext, record: AutoBootstrapRecord): void {
    if (!autoBootstrapOwnsCurrentUi(record)) return;
    if (ctx.mode === "tui" && ctx.hasUI) ctx.ui.setWidget("bifrost-probe", []);
  }

  function bootstrapStillEligible(): boolean {
    return configHasNoPools(state.config) && bootstrapContextStillEligible();
  }

  function persistAutoBootstrap(
    ctx: ExtensionContext,
    session: IdentityObject,
    record: AutoBootstrapRecord,
    nextConfig: BifrostConfig,
    generatedModels: Record<string, string[]>,
  ): void {
    const generation = record.configGeneration;
    const ownsPersistence = (): boolean => !record.cancelled
      && autoBootstrapBySession.get(session) === record
      && (autoBootstrapLifecycleBySession.get(session) ?? 0) === record.lifecycle
      && resolve(process.cwd()) === record.projectRoot
      && state.config === record.config
      && (state.configGeneration ?? 0) === generation
      && state.bootstrapModelsInMemory === true
      && !record.controller.signal.aborted;
    const stillOwned = (): boolean => ownsPersistence() && bootstrapContextStillEligible();
    const warn = (): void => {
      if (!record.cancelled) log(ctx, "Bifrost could not safely save the detected pools to project config; routing continues with in-memory pools.", "warning");
    };

    if (!stillOwned()) {
      if (ownsPersistence()) warn();
      return;
    }
    const projectDirectory = record.projectRoot;
    const piDirectory = join(projectDirectory, CONFIG_DIR_NAME);
    const configPath = join(piDirectory, "bifrost.json");
    const ownershipPath = join(piDirectory, "bifrost-reconcile-ownership.json");
    const journalPath = join(piDirectory, "bifrost-reconcile.journal");
    try {
      try { mkdirSync(piDirectory, 0o700); }
      catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
      const piStats = lstatSync(piDirectory);
      if (!piStats.isDirectory() || piStats.isSymbolicLink()
        || realpathSync(piDirectory) !== join(realpathSync(projectDirectory), CONFIG_DIR_NAME)) {
        warn();
        return;
      }
      if (!stillOwned()) {
        if (ownsPersistence()) warn();
        return;
      }

      let expectedConfigDigest: string | null = null;
      try {
        const configStats = lstatSync(configPath);
        if (!configStats.isFile() || configStats.isSymbolicLink() || configStats.size > 65_536) {
          warn();
          return;
        }
        const existingBytes = readFileSync(configPath);
        const existing = JSON.parse(existingBytes.toString("utf8")) as unknown;
        if (existing === null || typeof existing !== "object" || Array.isArray(existing) || Object.keys(existing).length !== 0) {
          warn();
          return;
        }
        expectedConfigDigest = createHash("sha256").update(existingBytes).digest("hex");
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          warn();
          return;
        }
      }
      for (const path of [ownershipPath, journalPath]) {
        try { lstatSync(path); warn(); return; }
        catch (error) { if (errorCode(error) !== "ENOENT") { warn(); return; } }
      }
      const ownership = buildInitOwnershipReceipt(generatedModels, record.originalConfig.models ?? {});
      if (!ownership) return;
      if (!stillOwned()) {
        if (ownsPersistence()) warn();
        return;
      }
      const ownershipBytes = Buffer.from(JSON.stringify(ownership, null, 2) + "\n", "utf8");
      const savedConfig = serializeBootstrapConfig(
        mergeConfig(BUNDLED_PUBLIC_INIT_DEFAULTS, nextConfig),
        nextConfig.default ?? "general",
        generatedModels,
      );
      const configBytes = Buffer.from(JSON.stringify(savedConfig, null, 2) + "\n", "utf8");
      applyReconciliationTransaction({
        configPath,
        ownershipPath,
        journalPath,
        expectedConfigDigest,
        expectedOwnershipDigest: null,
        nextConfigBytes: configBytes,
        nextOwnershipBytes: ownershipBytes,
      });
      if (ownsPersistence()) {
        record.configPersisted = true;
        const pendingConfig: BifrostConfig = {
          ...nextConfig,
          models: generatedModels,
          rules: savedConfig.rules ?? [],
        };
        defineOptionalValue(pendingConfig, "categoryStrategies", savedConfig.categoryStrategies);
        pendingBootstrapConfigBySession.set(session, { record, config: pendingConfig });
        log(ctx, `Bifrost saved the detected starter pools to project config at ${configPath}.`);
      }
    } catch {
      warn();
    }
  }

  function startAutoBootstrap(ctx: ExtensionContext): AutoBootstrapRecord | undefined {
    const session = ctx.sessionManager;
    const existing = autoBootstrapBySession.get(session);
    if (existing && !existing.cancelled) return existing;
    if (!bootstrapStillEligible()) return undefined;
    const config = state.config;
    const configGeneration = state.configGeneration ?? 0;
    const record: AutoBootstrapRecord = {
      originalConfig: config,
      config,
      configGeneration,
      session,
      projectRoot: resolve(process.cwd()),
      lifecycle: autoBootstrapLifecycleBySession.get(session) ?? 0,
      controller: new AbortController(),
      cancelled: false,
      configPersisted: false,
      verified: new Set(),
      promise: Promise.resolve(false),
    };
    const stillOwned = (): boolean => !record.cancelled
      && (autoBootstrapLifecycleBySession.get(session) ?? 0) === record.lifecycle
      && state.config === record.config
      && (state.configGeneration ?? 0) === record.configGeneration
      && bootstrapContextStillEligible();
    record.promise = Promise.resolve().then(() => {
      if (!stillOwned()) return false;
      let available: readonly Model<Api>[];
      try { available = ctx.modelRegistry.getAvailable(); }
      catch { available = []; }
      const catalogModels = available.filter((model) => !isVirtualModel(model));
      const pools = buildBootstrapPools(catalogModels);
      if (!pools) {
        log(ctx, "Bifrost: Pi has no available chat models. Sign in to a provider or refresh Pi's catalog; /bifrost init can refresh the model list.", "warning");
        return false;
      }
      if (hasRecentCompleteFailedProbeReport(join(record.projectRoot, CONFIG_DIR_NAME, "bifrost-probe.json"), catalogModels)) {
        log(ctx, "The recent health report found no usable models; automatic probing is paused. Check provider access, then run /bifrost init -f to retry.", "warning");
        return false;
      }
      if (!stillOwned()) return false;
      const effective = state.effectiveClassifierBackend(state.config, ctx);
      const classifier = state.config.classifier;
      const classifierModel = state.enabled && classifierEnablementFor(ctx).enabled
        && effective.backend === CLASSIFIER_BACKEND_IDS.prompt && classifier?.model === undefined
        ? [...catalogModels]
          .sort((a, b) => modelKey(a).localeCompare(modelKey(b)))
          .find((model) => {
            const key = modelKey(model);
            const circuit = getCircuitState(state.reliabilityStore.getState(), key, Date.now(), state.config.reliability);
            let providerUnavailable = false;
            if (providerCooldownsEnabled()) {
              try {
                const provider = state.providerCooldownStore?.read(
                  model.provider,
                  state.config.reliability?.cooldownOnAllowanceExhausted !== false
                    && state.config.reliability?.allowanceCooldownScope !== "model",
                );
                providerUnavailable = providerCooldownWriteFailed || !provider
                  || provider.openUntil !== undefined || provider.trialActive || provider.recoveryPending;
              } catch { providerUnavailable = true; }
            }
            return !providerUnavailable && !circuit.open
              && !hasActiveAllowanceCooldown(state.reliabilityStore.getState(), key, Date.now());
          })
        : undefined;
      if (classifierModel) record.autoClassifierModel = modelKey(classifierModel);
      const nextConfig: BifrostConfig = {
        ...state.config,
        default: pools.default,
        models: {
          ...Object.fromEntries(Object.keys(state.config.categoryStrategies ?? {}).map((tier) => [tier, []])),
          ...pools.models,
        },
        ...(classifierModel ? { classifier: { ...classifier, model: modelKey(classifierModel), method: classifier?.method ?? "auto" } } : {}),
      };
      if (validateConfig(nextConfig).some((issue) => issue.severity === "error") || !stillOwned()) return false;
      state.config = nextConfig;
      record.config = nextConfig;
      record.configGeneration = state.configGeneration ?? 0;
      state.invalidatePipeline();
      state.bootstrapModelsInMemory = true;
      log(ctx, `Bifrost loaded ${Object.values(pools.models).reduce((count, pool) => count + pool.length, 0)} provisional chat model(s) into in-memory pools; checking model access in the background.`);
      record.progress = { done: 0, total: catalogModels.length, passed: 0 };
      renderAutoBootstrapProgress(ctx, record);
      const configAfterInstall = state.config;
      const generationAfterInstall = state.configGeneration ?? 0;
      const pendingDeniedProviders = new Map<string, number>();
      const providerPauseWrites: Promise<void>[] = [];
      let persistenceWarningShown = false;
      let lastStatusUpdate = 0;
      const statusUpdateInterval = 200;
      const warnBootstrapSaveBlocked = (): void => {
        if (persistenceWarningShown || record.cancelled) return;
        persistenceWarningShown = true;
        log(ctx, "Bifrost could not safely save the detected pools to project config; routing continues with in-memory pools.", "warning");
      };
      const recordOwnsConfig = (): boolean => !record.cancelled
        && (autoBootstrapLifecycleBySession.get(session) ?? 0) === record.lifecycle
        && state.config === configAfterInstall
        && (state.configGeneration ?? 0) === generationAfterInstall
        && resolve(process.cwd()) === record.projectRoot
        && !record.controller.signal.aborted;
      const readProbeEligibilitySnapshot = (models: readonly Model<Api>[]) => {
        try {
          const now = Date.now();
          const reliability = state.reliabilityV2Store
            ? projectReliabilityV2ForRouting(state.reliabilityV2Store.readSnapshot(), reliabilityV2Config(state.config.reliability), now)
            : state.reliabilityStore.getState();
          const providerChecks = providerCooldownsEnabled();
          const cooldownStore = state.providerCooldownStore;
          if (providerChecks && (providerCooldownWriteFailed || cooldownStore === undefined)) return undefined;
          const providers = providerChecks && cooldownStore !== undefined
            ? cooldownStore.readMany(models.map((model) => model.provider),
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model", now)
            : undefined;
          return { now, reliability, providers };
        } catch { return undefined; }
      };
      const canProbe = (model: Model<Api>, snapshot?: NonNullable<ReturnType<typeof readProbeEligibilitySnapshot>>): boolean => {
        if (!recordOwnsConfig()) {
          record.controller.abort();
          return false;
        }
        if (!bootstrapContextStillEligible()) {
          warnBootstrapSaveBlocked();
          record.controller.abort();
          return false;
        }
        if (state.config !== configAfterInstall
          || (state.configGeneration ?? 0) !== generationAfterInstall) {
          record.controller.abort();
          return false;
        }
        try {
          if (pendingDeniedProviders.has(model.provider)) return false;
          const now = snapshot?.now ?? Date.now();
          const reliability = snapshot?.reliability ?? (state.reliabilityV2Store
            ? projectReliabilityV2ForRouting(state.reliabilityV2Store.readSnapshot(), reliabilityV2Config(state.config.reliability), now)
            : state.reliabilityStore.getState());
          const circuit = getCircuitState(reliability, modelKey(model), now, state.config.reliability);
          if (circuit.open || circuit.trialActive || hasActiveAllowanceCooldown(reliability, modelKey(model), now)) return false;
          if (providerCooldownsEnabled()) {
            if (providerCooldownWriteFailed || !state.providerCooldownStore) return false;
            const provider = snapshot ? snapshot.providers?.get(model.provider) : state.providerCooldownStore.read(
              model.provider,
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model",
              now,
            );
            if (!provider || provider.openUntil !== undefined || provider.trialActive || provider.recoveryPending) return false;
          }
          return true;
        } catch { return false; }
      };
      const initialEligibility = readProbeEligibilitySnapshot(catalogModels);
      const probeModels = initialEligibility ? catalogModels.filter((model) => canProbe(model, initialEligibility)) : [];
      if (probeModels.length === 0) {
        autoBootstrapRecords.delete(record);
        clearAutoBootstrapProgress(ctx, record);
        log(ctx, "No catalog models are currently eligible for background checks; existing provider and model pauses remain in force.", "warning");
        return true;
      }
      void runProbe(ctx, {
        ...probeOptionsFromConfig(state.config.probe),
        models: catalogModels,
        concurrency: state.config.probe?.concurrency ?? 3,
        shouldProbe: canProbe,
        signal: record.controller.signal,
        onProgress: (_done, _total, result) => {
          if (!autoBootstrapCanUpdateProgress(record)) return;
          if (result.status === "ok") record.verified.add(`${result.provider}/${result.model}`);
          const progress = record.progress;
          if (progress === undefined) return;
          record.progress = { ...progress, done: _done, passed: progress.passed + (result.status === "ok" ? 1 : 0) };
          const now = Date.now();
          if (now - lastStatusUpdate > statusUpdateInterval || _done === _total) {
            renderAutoBootstrapProgress(ctx, record);
            lastStatusUpdate = now;
          }
          if (result.status !== "error" || !stillOwned()) return;
          const model = catalogModels.find((candidate) => candidate.provider === result.provider && candidate.id === result.model);
          if (!model) return;
          const observedAt = Date.now();
          const observation = normalizeFailureObservation({
            outcomeId: randomUUID(),
            modelKey: modelKey(model),
            source: "probe",
            errorText: result.error,
            observedAt,
          }, { now: observedAt });
          const intent = pauseIntentFor(modelKey(model), "probe", observation, "legacy-terminal",
            hasExplicit429StatusText(result.error ?? ""), observedAt);
          if (!intent || !recordOwnsConfig()) return;
          const provider = model.provider;
          pendingDeniedProviders.set(provider, (pendingDeniedProviders.get(provider) ?? 0) + 1);
          providerPauseWrites.push(applyProviderPause(provider, intent, observedAt).then((openUntil) => {
            try {
              if (intent.kind === "rate" && autoBootstrapCanUpdateProgress(record)) {
                log(ctx, `Bifrost paused provider ${provider} for 5 seconds: rate limit inferred from probe error text (until ${new Date(openUntil).toISOString()}).`, "warning");
              }
            } catch { /* an optional notification cannot invalidate a saved cooldown */ }
          }).catch(() => {
            providerCooldownWriteFailed = true;
          }).finally(() => {
            const remaining = (pendingDeniedProviders.get(provider) ?? 1) - 1;
            if (remaining > 0) pendingDeniedProviders.set(provider, remaining);
            else pendingDeniedProviders.delete(provider);
          }));
        },
      }).then(async ({ results, cancelled }) => {
        await Promise.all(providerPauseWrites);
        if (autoBootstrapOwnsCurrentUi(record)) clearAutoBootstrapProgress(ctx, record);
        if (cancelled || state.config !== configAfterInstall
          || (state.configGeneration ?? 0) !== generationAfterInstall) {
          return;
        }
        if (!stillOwned()) {
          if (recordOwnsConfig()) warnBootstrapSaveBlocked();
          return;
        }
        let currentCatalogModels: readonly Model<Api>[];
        try { currentCatalogModels = ctx.modelRegistry.getAvailable().filter((model) => !isVirtualModel(model)); }
        catch {
          log(ctx, "Bifrost could not confirm the current model catalog after background checks; no starter config was saved.", "warning");
          autoBootstrapRecords.delete(record);
          return;
        }
        const currentModels = new Map(currentCatalogModels.map((model) => [modelKey(model), model]));
        const finalEligibility = readProbeEligibilitySnapshot(currentCatalogModels);
        const verified = new Set<string>();
        if (finalEligibility !== undefined) {
          for (const result of results) {
            if (result.status !== "ok") continue;
            const verifiedKey = `${result.provider}/${result.model}`;
            const verifiedModel = currentModels.get(verifiedKey);
            if (verifiedModel === undefined || !canProbe(verifiedModel, finalEligibility)) continue;
            verified.add(verifiedKey);
          }
        }
        const verifiedModels = Object.fromEntries(Object.keys(nextConfig.models ?? {}).map((tier) => [
          tier,
          (pools.models[tier] ?? []).filter((key) => verified.has(key)),
        ]));
        if (!Object.values(verifiedModels).some((pool) => pool.length > 0)) {
          pendingBootstrapConfigBySession.set(session, { record, config });
          autoBootstrapRecords.delete(record);
          log(ctx, "No catalog models passed the background health check; starter config was not saved. Check provider access, then run /bifrost init when ready.", "warning");
          return;
        }
        const defaultPool: string[] | undefined = verifiedModels[pools.default];
        const defaultTier = defaultPool !== undefined && defaultPool.length > 0
          ? pools.default
          : Object.keys(verifiedModels).find((tier) => {
            const pool: string[] | undefined = verifiedModels[tier];
            return pool !== undefined && pool.length > 0;
          });
        if (defaultTier === undefined) return;
        const verifiedConfig: BifrostConfig = { ...nextConfig, default: defaultTier, models: verifiedModels };
        const autoClassifier = classifierModel !== undefined && !verified.has(modelKey(classifierModel))
          && config.classifier?.model === undefined;
        if (autoClassifier) {
          const { model: _model, ...classifierWithoutModel } = verifiedConfig.classifier ?? {};
          verifiedConfig.classifier = classifierWithoutModel;
        }
        if (validateConfig(verifiedConfig).some((issue) => issue.severity === "error")) return;
        state.config = configAfterInstall;
        persistAutoBootstrap(ctx, session, record, verifiedConfig, verifiedModels);
        autoBootstrapRecords.delete(record);
      }).catch(() => {
        if (autoBootstrapOwnsCurrentUi(record)) {
          clearAutoBootstrapProgress(ctx, record);
          if (autoBootstrapCanUpdateProgress(record)) {
            log(ctx, "Bifrost could not finish its background health check; provisional pools remain available and no config was saved.", "warning");
          }
        }
        autoBootstrapRecords.delete(record);
      });
      return true;
    }).catch(() => false).then((ready) => {
      if (!ready) {
        autoBootstrapRecords.delete(record);
        if (autoBootstrapBySession.get(session) === record) autoBootstrapBySession.delete(session);
      }
      return ready;
    });
    autoBootstrapBySession.set(session, record);
    autoBootstrapRecords.add(record);
    return record;
  }

  async function joinAutoBootstrap(ctx: ExtensionContext): Promise<boolean> {
    if (signalAborted(ctx.signal)) return false;
    const record = startAutoBootstrap(ctx);
    if (!record) return false;
    setBifrostWorkingMessage(ctx, "Bifrost preparing model pools...");
    try { return await record.promise; }
    finally { setBifrostWorkingMessage(ctx, undefined); }
  }

  interface AutoUserBoundary {
    readonly sessionId: string;
    readonly entryId: string;
    readonly message: object;
    readonly branchEpoch: number;
    readonly manualGeneration: number;
    readonly configGeneration: number;
  }

  interface AutoRouteProof extends Omit<AutoUserBoundary, "message"> {
    readonly userMessage: WeakRef<object>;
    readonly modelKey: string;
    readonly requestedTier: string;
    readonly selectedTier: string;
    readonly explicitTier: boolean;
    readonly nativeFailoverOrigin?: "automatic" | "explicit_tier" | undefined;
    readonly attemptedModels?: readonly string[] | undefined;
    readonly signInExclusions?: ReadonlySet<string> | undefined;
  }

  interface PendingAllowanceFailure extends Omit<AutoUserBoundary, "message"> {
    readonly userMessage: WeakRef<object>;
    readonly assistantEntryId: string;
    readonly assistantMessage: WeakRef<object>;
    readonly failedModelKey: string;
    readonly requestedTier: string;
    readonly selectedTier: string;
    readonly explicitTier: boolean;
    readonly observation: NonNullable<ReturnType<typeof normalizeFailureObservation>>;
    readonly receipt?: AutoDispatchReceipt | undefined;
  }

  interface AllowanceRetryToken extends Omit<AutoUserBoundary, "message"> {
    readonly userMessage: WeakRef<object>;
    readonly failedModelKey: string;
    readonly failureCategory: "allowance_exhausted" | "billing_denied";
    readonly assistantEntryId: string;
    readonly approvedAssistantEntryIds: readonly string[];
    readonly requestedTier: string;
    readonly explicitTier: boolean;
    readonly candidateKey: string;
    readonly selectedTier: string;
    readonly randomValue: number;
    readonly expiresAt: number;
  }

  function findAutoUserBoundary(ctx: ExtensionContext, request: ModelRouteRequest): AutoUserBoundary | undefined {
    const branch = ctx.sessionManager.getBranch();
    const latestBranchUser = branch.filter((entry): entry is SessionMessageEntry =>
      entry.type === "message" && entry.message.role === "user").at(-1);
    const sessionId = sessionHeaderId(ctx.sessionManager);
    if (latestBranchUser === undefined || sessionId === undefined || sessionId.length === 0 || !request.messages.some((message) => message === latestBranchUser.message)) return undefined;
    const matches = branch.filter((entry) => entry.type === "message" && entry.message === latestBranchUser.message);
    if (matches.length !== 1) return undefined;
    const owner = v2Receipts.forSession(ctx.sessionManager);
    return {
      sessionId,
      entryId: latestBranchUser.id,
      message: latestBranchUser.message,
      branchEpoch: owner.branchEpoch,
      manualGeneration: owner.manualGeneration,
      configGeneration: state.configGeneration ?? 0,
    };
  }

  const conversationContext = createPiClassifierContext({
    getState: () => state,
    getEpochs: (manager) => v2Receipts.forSession(manager),
    classifierEnabled: (ctx) => classifierEnablementFor(ctx).enabled,
    typeSafeCredentialAvailable: () => resolveTypeSafeApiKey().source !== "missing",
    classifierGeneration: (manager) => classifierSessionFor(manager).generation,
    lastProof: (manager) => autoRouteProofsBySession.get(manager)?.at(-1),
    trace: (manager, turn, event, reason, requestId) => debugLifecycle("classifier-context", event, manager, turn, { reason, request_correlation_id: requestId ?? null }),
  });

  function debugRequestTurn(ctx: ExtensionContext, request: ModelRouteRequest): object | undefined {
    if (!isDebugEnabled()) return undefined;
    try {
      const branch = ctx.sessionManager.getBranch();
      const latestUser = branch.filter((entry): entry is SessionMessageEntry =>
        entry.type === "message" && entry.message.role === "user").at(-1);
      if (!latestUser || !request.messages.some((message) => message === latestUser.message)) return undefined;
      const matches = branch.filter((entry) => entry.type === "message" && entry.message === latestUser.message);
      return matches.length === 1 ? latestUser.message : undefined;
    } catch { return undefined; }
  }

  function autoBoundarySessionManualBranchActive(ctx: ExtensionContext, boundary: AutoUserBoundary): boolean {
    if (ctx.sessionManager.getHeader()?.id !== boundary.sessionId) return false;
    const owner = v2Receipts.forSession(ctx.sessionManager);
    if (owner.branchEpoch !== boundary.branchEpoch || owner.manualGeneration !== boundary.manualGeneration || !state.enabled || state.pinned) return false;
    const branch = ctx.sessionManager.getBranch();
    const matches = branch.filter((entry) =>
      entry.type === "message" && entry.id === boundary.entryId && entry.message === boundary.message);
    const latestUser = branch.filter((entry): entry is SessionMessageEntry =>
      entry.type === "message" && entry.message.role === "user").at(-1);
    return matches.length === 1 && latestUser?.id === boundary.entryId && latestUser.message === boundary.message;
  }

  function autoBoundaryStillActive(ctx: ExtensionContext, boundary: AutoUserBoundary): boolean {
    return autoBoundarySessionManualBranchActive(ctx, boundary)
      && (state.configGeneration ?? 0) === boundary.configGeneration;
  }

  function turnUserBoundary(ctx: ExtensionContext, event: TurnEndEvent): { entryId: string; message: object } | undefined {
    const branch = ctx.sessionManager.getBranch();
    const assistantIndexes = branch.flatMap((entry, index) =>
      entry.type === "message" && entry.id === event.messageEntryId && entry.message === event.message
        ? [index] : []);
    const assistantIndex = assistantIndexes[0];
    if (assistantIndexes.length !== 1 || assistantIndex === undefined || event.message.role !== "assistant") return undefined;
    for (let index = assistantIndex - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (entry === undefined) continue;
      if (entry.type === "message" && entry.message.role === "user") return { entryId: entry.id, message: entry.message };
    }
    return undefined;
  }

  function hasActiveAllowanceRetryAttempt(
    ctx: ExtensionContext,
    boundary: { entryId: string; message: object },
    failedModelKey: string,
  ): boolean {
    const attempt = allowanceRetryAttemptBySession.get(ctx.sessionManager);
    return attempt !== undefined && attempt.userMessage.deref() === boundary.message && attempt.entryId === boundary.entryId
      && attempt.candidateKey === failedModelKey && attempt.candidateKey !== attempt.failedModelKey
      && attempt.expiresAt > Date.now() && !signalAborted(ctx.signal) && hasPendingMessages(ctx) === false
      && autoBoundaryStillActive(ctx, {
        sessionId: attempt.sessionId,
        entryId: attempt.entryId,
        message: boundary.message,
        branchEpoch: attempt.branchEpoch,
        manualGeneration: attempt.manualGeneration,
        configGeneration: attempt.configGeneration,
      });
  }

  function allowanceFailureStopReason(
    ctx: ExtensionContext,
    event: TurnEndEvent,
    boundary: { entryId: string; message: object },
    failedModelKey: string,
    failureCategory: NonNullable<ReturnType<typeof normalizeFailureObservation>>["category"],
  ): string {
    const content: unknown = ownDataField(event.message, "content");
    if ((Array.isArray(content) && content.length > 0)
      || event.toolResults.length > 0 || event.toolResultEntryIds.length > 0) {
      return "Automatic retry stopped because this turn produced output or used tools.";
    }
    if (hasActiveAllowanceRetryAttempt(ctx, boundary, failedModelKey)) {
      const failureLabel = failureCategory === "billing_denied" ? "a billing denial"
        : failureCategory === "allowance_exhausted" ? "a usage limit" : "another failure";
      return `The alternate also returned ${failureLabel}. Automatic retry limit reached.`;
    }
    return "Automatic retry stopped because this turn had other activity.";
  }

  function isSideEffectFreeAllowanceFailure(
    ctx: ExtensionContext,
    assistantMessage: IdentityObject,
    assistantEntryId: string,
    boundary: { entryId: string; message: object },
    failedModelKey: string,
    toolResults: readonly unknown[] = [],
    toolResultEntryIds: readonly unknown[] = [],
    approvedAssistantEntryIds?: readonly string[],
    requireCurrentOmitted = false,
  ): string[] | undefined {
    // Consumed steering is no longer pending and can appear as the latest user.
    const activity = allowanceActivityBySession.get(ctx.sessionManager);
    if (!activity || activity.multipleUsers || activity.firstUser !== boundary.message) return undefined;
    const failedMessage = assistantMessage as { role?: unknown; stopReason?: unknown; content?: unknown };
    if (failedMessage.role !== "assistant" || failedMessage.stopReason !== "error") return undefined;
    if (!Array.isArray(failedMessage.content) || failedMessage.content.length !== 0) return undefined;
    if (toolResults.length > 0 || toolResultEntryIds.length > 0) return undefined;
    // Pi computes canContinue before this event's context edits are applied. An empty
    // failed response is therefore marked non-continuable until we omit it below.
    if (signalAborted(ctx.signal) || hasPendingMessages(ctx)) return undefined;
    const branch = ctx.sessionManager.getBranch();
    const userIndexes = branch.flatMap((entry, index) => entry.type === "message"
      && entry.id === boundary.entryId && entry.message === boundary.message ? [index] : []);
    const assistantIndexes = branch.flatMap((entry, index) => entry.type === "message"
      && entry.id === assistantEntryId && entry.message === assistantMessage ? [index] : []);
    let latestAssistantIndex = -1;
    branch.forEach((entry, index) => {
      if (entry.type === "message" && entry.message.role === "assistant") latestAssistantIndex = index;
    });
    const userIndex = userIndexes[0];
    const assistantIndex = assistantIndexes[0];
    if (userIndexes.length !== 1 || assistantIndexes.length !== 1 || userIndex === undefined || assistantIndex === undefined || latestAssistantIndex !== assistantIndex) return undefined;
    const allowedRetryEntries = new Set<string>();
    const omittedRetryEntries = new Set<string>();
    // Pi applies the final context edit after its assistant entry. Inspect the
    // complete suffix so a later tool/result/custom entry cannot hide there.
    for (let index = userIndex + 1; index < branch.length; index += 1) {
      const entry = branch[index];
      if (entry === undefined) continue;
      if (entry.type === "message" && entry.message.role === "assistant") {
        const message = entry.message as { provider?: unknown; model?: unknown; stopReason?: unknown; content?: unknown };
        if (`${String(message.provider)}/${String(message.model)}` !== failedModelKey
          || message.stopReason !== "error" || !Array.isArray(message.content) || message.content.length !== 0) return undefined;
        allowedRetryEntries.add(entry.id);
        continue;
      }
      if (entry.type === "context_edit" && entry.replacement === null
        && allowedRetryEntries.has(entry.targetId) && !omittedRetryEntries.has(entry.targetId)) {
        omittedRetryEntries.add(entry.targetId);
        continue;
      }
      return undefined;
    }
    if (!allowedRetryEntries.has(assistantEntryId)
      || [...allowedRetryEntries].some((id) => id !== assistantEntryId && !omittedRetryEntries.has(id))
      || (requireCurrentOmitted && !omittedRetryEntries.has(assistantEntryId))) return undefined;
    const approved = [...allowedRetryEntries];
    if (approvedAssistantEntryIds && (approved.length !== approvedAssistantEntryIds.length
      || approved.some((id, index) => id !== approvedAssistantEntryIds[index]))) return undefined;
    return approved;
  }

  function uniqueV1RouteProof(
    ctx: ExtensionContext,
    boundary: { entryId: string; message: object },
    model: string,
  ): AutoRouteProof | undefined {
    const matches = (autoRouteProofsBySession.get(ctx.sessionManager) ?? []).filter((proof) =>
      proof.modelKey === model && proof.entryId === boundary.entryId && proof.userMessage.deref() === boundary.message
      && autoBoundaryStillActive(ctx, { ...proof, message: boundary.message }));
    return matches.length === 1 ? matches[0] : undefined;
  }

  async function retryAllowanceFailure(
    ctx: ExtensionContext,
    pending: PendingAllowanceFailure,
    event: AgentBeforeSettleEvent,
  ): Promise<{ entries: TurnEndEvent["entries"]; continue: true } | undefined> {
    const boundaryMessage = pending.userMessage.deref();
    const assistantMessage = pending.assistantMessage.deref();
    if (!boundaryMessage || !assistantMessage) return undefined;
    const boundary = { entryId: pending.entryId, message: boundaryMessage };
    const { failedModelKey, requestedTier, observation, receipt } = pending;
    const reliability = state.config.reliability;
    if (!runtimeAllowanceEvidence(observation, {
      modelKey: failedModelKey, ...(receipt?.outcomeId === undefined ? {} : { outcomeId: receipt.outcomeId }),
      attribution: signalAborted(ctx.signal) ? "unconfirmed" : "legacy-terminal", now: Date.now(),
    })) return undefined;
    if (observation.category !== "allowance_exhausted" && observation.category !== "billing_denied") return undefined;
    const failureCategory = observation.category;
    const approvedAssistantEntryIds = isSideEffectFreeAllowanceFailure(ctx, assistantMessage, pending.assistantEntryId, boundary, failedModelKey);
    if (reliability?.retryOnAllowanceExhausted !== true) {
      setAllowanceRetryStopReason(ctx, allowanceRetryOffNotice());
      return undefined;
    }
    if (reliability.enabled === false || reliability.cooldownOnAllowanceExhausted === false) {
      setAllowanceRetryStopReason(ctx, "Terminal allowance retry requires reliability and allowance cooldowns to be enabled.");
      return undefined;
    }
    if (!approvedAssistantEntryIds) {
      setAllowanceRetryStopReason(ctx, "The turn changed before retry; no request was sent.");
      return undefined;
    }
    if (!isBifrostAuto(ctx.model) || !state.enabled || state.pinned) {
      setAllowanceRetryStopReason(ctx, "Automatic retry stopped because Auto is no longer active.");
      return undefined;
    }
    if (event.context.pendingMessages.length > 0) {
      setAllowanceRetryStopReason(ctx, "Automatic retry stopped because this turn has queued work.");
      return undefined;
    }
    const nativeProof = uniqueV1RouteProof(ctx, boundary, failedModelKey);
    if ((nativeProof?.attemptedModels?.length ?? 0) > 1) {
      setAllowanceRetryStopReason(ctx, "Native failover already changed the model; no extra terminal retry was sent.");
      return undefined;
    }
    const previousAttempt = allowanceRetryAttemptBySession.get(ctx.sessionManager);
    if (previousAttempt?.entryId === boundary.entryId && previousAttempt.userMessage.deref() === boundary.message) {
      const failureLabel = failureCategory === "billing_denied" ? "a billing denial" : "a usage limit";
      setAllowanceRetryStopReason(ctx, `The alternate also returned ${failureLabel}. Automatic retry limit reached.`);
      return undefined;
    }
    const routeProof: AutoRouteProof | undefined = receipt ? undefined : uniqueV1RouteProof(ctx, boundary, failedModelKey);
    const proof = receipt
      ? receipt.retryEligible && receipt.userEntryId === boundary.entryId && receipt.userMessage.deref() === boundary.message
        && receipt.configGeneration === (state.configGeneration ?? 0) ? receipt : undefined
      : routeProof;
    if (!proof) {
      setAllowanceRetryStopReason(ctx, "The original route could not be verified; no retry was sent.");
      return undefined;
    }
    const explicitTier = receipt?.explicitTier ?? pending.explicitTier;
    const initialSelectedTier = receipt?.tier ?? pending.selectedTier;
    if (explicitTier && initialSelectedTier !== requestedTier) {
      setAllowanceRetryStopReason(ctx, "The requested tier selected another tier before this failure; no retry was sent.");
      return undefined;
    }
    let ownerBoundary: AutoUserBoundary;
    if (receipt) {
      ownerBoundary = {
        sessionId: receipt.sessionId,
        entryId: receipt.userEntryId,
        message: boundary.message,
        branchEpoch: receipt.branchEpoch,
        manualGeneration: receipt.manualGeneration,
        configGeneration: receipt.configGeneration,
      };
    } else if (routeProof !== undefined) {
      ownerBoundary = {
        sessionId: routeProof.sessionId,
        entryId: routeProof.entryId,
        message: boundary.message,
        branchEpoch: routeProof.branchEpoch,
        manualGeneration: routeProof.manualGeneration,
        configGeneration: routeProof.configGeneration,
      };
    } else {
      setAllowanceRetryStopReason(ctx, "The original route could not be verified; no retry was sent.");
      return undefined;
    }
    if (!autoBoundaryStillActive(ctx, ownerBoundary)) {
      setAllowanceRetryStopReason(ctx, "The turn changed before retry; no request was sent.");
      return undefined;
    }

    const userContent: unknown = ownDataField(boundary.message, "content");
    const prompt = typeof userContent === "string"
      ? userContent
      : Array.isArray(userContent)
        ? userContent.flatMap((block: unknown) => {
          const blockText: unknown = ownDataField(block, "text");
          return ownDataField(block, "type") === "text" && typeof blockText === "string" ? [blockText] : [];
        }).join("\n")
        : "";
    const ruleMatch = getPipeline(ctx).matchRule(prompt);
    if (!explicitTier && ruleMatch !== undefined && ruleMatch.includes("/")) {
      setAllowanceRetryStopReason(ctx, "Your explicit model route was preserved.");
      return undefined;
    }

    if (receipt) {
      if (!await settleV2Receipt(ctx, receipt, "failure", "none")) return undefined;
    } else {
      const saved = state.reliabilityStore.recordFailure(
        failedModelKey,
        "agent_settled",
        observation.category === "billing_denied" ? "billing_denied" : "allowance_exhausted",
        undefined,
        observation,
        state.config.reliability?.allowanceCooldownScope === "model" ? observation : undefined,
      );
      if (!saved) {
        setAllowanceRetryStopReason(ctx, "Its cooldown could not be confirmed as saved, so no retry was sent.");
        debugLifecycle("reliability", "allowance_retry_unavailable", ctx.sessionManager, boundary.message, {
          model: failedModelKey,
          tier: requestedTier,
          reason: "cooldown_persistence_unconfirmed",
        });
        return undefined;
      }
      trackerFor(ctx).release(failedModelKey);
    }

    // V2 settlement is asynchronous. A user action, config reload, branch change,
    // or abort that happened while it settled must win over the prepared retry.
    if (signalAborted(ctx.signal) || hasPendingMessages(ctx) || event.context.pendingMessages.length > 0
      || !autoBoundaryStillActive(ctx, ownerBoundary)
      || state.config.reliability?.retryOnAllowanceExhausted !== true
      || !isSideEffectFreeAllowanceFailure(ctx, assistantMessage, pending.assistantEntryId, boundary,
        failedModelKey, [], [], approvedAssistantEntryIds)) {
      setAllowanceRetryStopReason(ctx, "The turn changed while saving its cooldown; no request was sent.");
      return undefined;
    }

    const randomValue = Math.random();
    const alternative = resolveAllowanceAlternative(ctx, requestedTier, failedModelKey, randomValue, explicitTier);
    if (!alternative) {
      const failureLabel = failureCategory === "billing_denied" ? "billing was denied for" : "usage limit reached for";
      log(ctx, `Bifrost: ${failureLabel} ${failedModelKey}. No eligible configured alternative is available for ${requestedTier}; no retry was sent. Run /bifrost inspect before resubmitting.`, "warning");
      debugLifecycle("reliability", "allowance_retry_unavailable", ctx.sessionManager, boundary.message, {
        model: failedModelKey,
        tier: requestedTier,
        reason: "no_configured_alternative",
      });
      return undefined;
    }
    const token: AllowanceRetryToken = {
      sessionId: ownerBoundary.sessionId,
      entryId: boundary.entryId,
      userMessage: new WeakRef(boundary.message),
      branchEpoch: ownerBoundary.branchEpoch,
      manualGeneration: ownerBoundary.manualGeneration,
      configGeneration: ownerBoundary.configGeneration,
      failedModelKey,
      failureCategory,
      assistantEntryId: pending.assistantEntryId,
      approvedAssistantEntryIds,
      requestedTier,
      explicitTier,
      candidateKey: modelKey(alternative.model),
      selectedTier: alternative.selectedTier,
      randomValue,
      expiresAt: Date.now() + ALLOWANCE_RETRY_TTL_MS,
    };
    allowanceRetryBySession.set(ctx.sessionManager, token);
    const priorReference = allowanceRetrySessionRefs.get(ctx.sessionManager);
    if (priorReference) allowanceRetrySessions.delete(priorReference);
    const sessionReference = new WeakRef(ctx.sessionManager);
    allowanceRetrySessionRefs.set(ctx.sessionManager, sessionReference);
    allowanceRetrySessions.add(sessionReference);
    autoRouteProofsBySession.delete(ctx.sessionManager);
    debugLifecycle("reliability", "allowance_retry_prepared", ctx.sessionManager, boundary.message, {
      model: token.candidateKey,
      tier: token.selectedTier,
      reason: "zero_effect_initial_generation",
    });
    return {
      entries: [{ type: "context_edit", targetId: pending.assistantEntryId, replacement: null }],
      continue: true,
    };
  }

  async function settleV2Receipt(
    ctx: ExtensionContext,
    receipt: AutoDispatchReceipt,
    kind: "success" | "failure" | "cancelled",
    allowanceNotice: "terminal" | "native" | "none" = "terminal",
    requireFreshSettlement = false,
  ): Promise<boolean> {
    receipt.finalizing = true;
    const failureObservation = receipt.failureObservation;
    const budgetLimitFailure = currentReceiptAllowance(ctx, receipt);
    const hasBudgetLimitFailure = budgetLimitFailure !== undefined;
    let settlementConfirmed = false;
    let releaseConfirmed = false;
    const settlementConfirmedNow = (): boolean => settlementConfirmed;
    const releaseConfirmedNow = (): boolean => releaseConfirmed;
    try {
      await serializeReceiptOperation(receipt, async () => {
        if (receipt.finalized) { releaseConfirmed = true; return; }
        if (receipt.providerTrialClaim) {
          try {
            await finishProviderDispatch(
              ctx,
              receipt.modelKey,
              kind === "failure" ? budgetLimitFailure : undefined,
              kind === "success",
              receipt.providerTrialClaim,
            );
            receipt.providerTrialClaim = undefined;
          } catch {
            setAllowanceRetryStopReason(ctx, "Provider cooldown could not be saved; no automatic retry was sent.");
            throw new Error("provider trial settlement was not confirmed");
          }
        }
        if (kind === "cancelled") {
          const result = await receipt.store.abandon({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId, leaseReferences: receipt.leases });
          debugLifecycle("reliability", "receipt_abandoned", ctx.sessionManager, receipt.userMessage.deref(), {
            model: receipt.modelKey,
            status: result.status === "abandoned" || result.status === "duplicate" ? "confirmed" : "rejected",
            category: result.status === "abandoned" || result.status === "duplicate" ? "receipt_released" : "receipt_release_unconfirmed",
          });
          releaseConfirmed = result.status === "abandoned" || result.status === "duplicate";
          if (!releaseConfirmed) {
            try { log(ctx, `Bifrost reliability v2 could not confirm receipt release (${result.status}); inspect local reliability state.`, "warning"); } catch { /* best effort */ }
          }
          return;
        }
        const policyAllowanceEvidence = state.config.reliability?.cooldownOnAllowanceExhausted !== false
          && state.config.reliability?.allowanceCooldownScope === "model"
          ? budgetLimitFailure : undefined;
        const recordedObservation = receipt.observationsEnabled ? failureObservation : undefined;
        const result = await receipt.store.settle({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId,
          settlement: kind === "success" ? { kind: "success" } : {
            kind: "failure",
            ...(recordedObservation ? { observation: recordedObservation } : {}),
            ...(policyAllowanceEvidence ? { allowanceExhaustion: policyAllowanceEvidence } : {}),
          } });
        releaseConfirmed = result.status === "settled" || result.status === "duplicate";
        settlementConfirmed = result.status === "settled" || (!requireFreshSettlement && result.status === "duplicate");
        debugLifecycle("reliability", "receipt_settled", ctx.sessionManager, receipt.userMessage.deref(), {
          model: receipt.modelKey,
          outcome: kind,
          status: settlementConfirmed ? "confirmed" : "rejected",
          category: kind === "failure" && budgetLimitFailure
            ? budgetLimitFailure.category : settlementConfirmed ? "receipt_settled" : "receipt_settlement_unconfirmed",
          ...(budgetLimitFailure ? {
            evidence: budgetLimitFailure.categoryEvidence,
            scope: state.config.reliability?.allowanceCooldownScope === "model" ? "model-only" : "provider",
          } : {}),
        });
        if (result.status !== "settled" && result.status !== "duplicate") {
          try { log(ctx, `Bifrost reliability v2 could not confirm receipt settlement (${result.status}); inspect local reliability state.`, "warning"); } catch { /* best effort */ }
        }
      });
      if (allowanceNotice !== "none" && kind === "failure" && settlementConfirmedNow() && hasBudgetLimitFailure) {
        const enabled = state.config.reliability?.enabled !== false;
        const cooldownEnabled = state.config.reliability?.cooldownOnAllowanceExhausted !== false;
        let openUntil: number | undefined;
        const providerScoped = state.config.reliability?.allowanceCooldownScope !== "model";
        try {
          openUntil = providerScoped
            ? state.providerCooldownStore?.read(receipt.modelKey.slice(0, receipt.modelKey.indexOf("/")), true).openUntil
            : receipt.store.readSnapshot().scopes[`model:${receipt.modelKey.length}:${receipt.modelKey}`]?.openUntil;
        } catch { /* warning remains best-effort */ }
        if (enabled && cooldownEnabled) {
          const notice = allowancePauseNotice(receipt.modelKey, providerScoped, openUntil, Date.now());
          try {
            const retryEnabled = state.config.reliability?.retryOnAllowanceExhausted === true;
            // Native settlement reports the pause without claiming the retry has ended.
            const action = allowanceNotice === "native" ? "" : takeAllowanceRetryStopReason(ctx)
              ?? (retryEnabled ? "No terminal allowance retry was available. Review the failed turn. Run /bifrost inspect to check model availability." : allowanceRetryOffNotice());
            log(ctx, `${notice}${action ? ` ${action}` : ""}`, "warning");
          } catch { /* best effort */ }
        } else if (!cooldownEnabled) {
          try { log(ctx, `Bifrost: ${receipt.modelKey} returned a billing or usage limit. Terminal allowance retry requires reliability and allowance cooldowns to be enabled.`, "warning"); } catch { /* best effort */ }
        }
      }
      if (kind === "success" && settlementConfirmedNow()) promoteV2ReceiptAffinity(ctx, receipt);
    } catch {
      debugLifecycle("reliability", kind === "cancelled" ? "receipt_abandoned" : "receipt_settled", ctx.sessionManager, receipt.userMessage.deref(), {
        model: receipt.modelKey,
        outcome: kind,
        status: "rejected",
        category: "receipt_store_error",
      });
      try { log(ctx, "Bifrost reliability v2 could not confirm receipt settlement; inspect local reliability state.", "warning"); } catch { /* no throw from receipt cleanup */ }
    } finally {
      // Keep an unconfirmed native settlement owned for terminal cleanup. It
      // cannot renew or authorize another dispatch while finalizing.
      if (releaseConfirmedNow() || !requireFreshSettlement) v2Receipts.remove(ctx.sessionManager, receipt);
      else {
        if (receipt.timer) clearInterval(receipt.timer);
        receipt.timer = undefined;
      }
    }
    return settlementConfirmedNow();
  }

  function stopProviderTrialHeartbeat(session: IdentityObject, model: string): void {
    const timers = providerTrialTimersBySession.get(session);
    const timer = timers?.get(model);
    if (timer) clearInterval(timer);
    timers?.delete(model);
  }

  function startProviderTrialHeartbeat(ctx: ExtensionContext, model: string, claim: ProviderTrialClaim): void {
    let timers = providerTrialTimersBySession.get(ctx.sessionManager);
    if (!timers) {
      timers = new Map();
      providerTrialTimersBySession.set(ctx.sessionManager, timers);
    }
    stopProviderTrialHeartbeat(ctx.sessionManager, model);
    const timer = setInterval(() => {
      const stillOwned = providerClaimsBySession.get(ctx.sessionManager)?.get(model) === claim;
      if (!stillOwned || claim.finalizing === true || claim.finalized === true || claim.renewalFailed === true) return;
      void claim.ownerStore.renewTrial(claim).catch(() => {
        if (claim.finalizing === true || claim.finalized === true) return;
        claim.renewalFailed = true;
        providerCooldownWriteFailed = true;
        stopProviderTrialHeartbeat(ctx.sessionManager, model);
        try { ctx.abort(); } catch { /* abort is best-effort after a failed lease renewal */ }
        try { log(ctx, "Bifrost provider recovery trial could not renew its lease; the active turn was stopped.", "warning"); } catch { /* best effort */ }
      });
    }, V2_RENEW_INTERVAL_MS);
    timer.unref();
    timers.set(model, timer);
  }

  async function cleanupProviderTrials(session: IdentityObject): Promise<void> {
    const claims = providerClaimsBySession.get(session);
    const sessionReference = providerTrialSessionRefBySession.get(session);
    for (const [model, claim] of claims ?? []) {
      if (providerClaimsBySession.get(session) === claims && claims?.get(model) === claim) {
        stopProviderTrialHeartbeat(session, model);
      }
      try { await claim.ownerStore.releaseTrial(claim); }
      catch { providerCooldownWriteFailed = true; }
      if (claims?.get(model) === claim) claims.delete(model);
    }
    if (claims && !claims.size && providerClaimsBySession.get(session) === claims) {
      providerClaimsBySession.delete(session);
      if (providerTrialSessionRefBySession.get(session) === sessionReference) {
        if (sessionReference) providerTrialSessionRefs.delete(sessionReference);
        providerTrialSessionRefBySession.delete(session);
      }
    }
  }

  async function cleanupAllProviderTrials(): Promise<void> {
    // Snapshot: this cleanup awaits per session, and claimProviderDispatch can
    // register a new session (over a fresh trial) while it is suspended. A
    // live iterator would visit that new ref and release its trial under the
    // old cleanup's authority; the snapshot bounds cleanup to refs at entry.
    for (const reference of Array.from(providerTrialSessionRefs)) {
      const session = reference.deref();
      if (session) await cleanupProviderTrials(session);
      else providerTrialSessionRefs.delete(reference);
    }
  }

  async function cleanupV2Receipts(session: IdentityObject, kind: "cancelled" = "cancelled"): Promise<void> {
    const owner = v2Receipts.forSession(session);
    // Snapshot, same rationale as cleanupAllProviderTrials: new receipts can
    // be registered for this session while a release is awaited.
    for (const receipt of Array.from(owner.receipts.values())) {
      receipt.finalizing = true;
      try {
        await serializeReceiptOperation(receipt, async () => {
          if (!receipt.finalized) {
            if (receipt.providerTrialClaim) {
              stopProviderTrialHeartbeat(session, receipt.modelKey);
              try { await receipt.providerTrialClaim.ownerStore.releaseTrial(receipt.providerTrialClaim); }
              catch { providerCooldownWriteFailed = true; }
              const pending = providerClaimsBySession.get(session);
              if (pending?.get(receipt.modelKey) === receipt.providerTrialClaim) pending.delete(receipt.modelKey);
              receipt.providerTrialClaim = undefined;
            }
            const result = await receipt.store.abandon({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId, leaseReferences: receipt.leases });
            debugLifecycle("reliability", "receipt_abandoned", session, receipt.userMessage.deref(), {
              model: receipt.modelKey,
              status: result.status === "abandoned" || result.status === "duplicate" ? "confirmed" : "rejected",
              category: result.status === "abandoned" || result.status === "duplicate" ? "receipt_released" : "receipt_release_unconfirmed",
            });
            if (result.status !== "abandoned" && result.status !== "duplicate") {
              console.warn(`[bifrost] reliability v2 could not confirm receipt release (${result.status}); inspect local reliability state.`);
            }
          }
        });
      } catch {
        debugLifecycle("reliability", "receipt_abandoned", session, receipt.userMessage.deref(), {
          model: receipt.modelKey,
          status: "rejected",
          category: "receipt_store_error",
        });
        /* lifecycle cleanup is best effort and never escapes Pi's hook */
      }
      v2Receipts.remove(session, receipt);
    }
    await cleanupProviderTrials(session);
    void kind;
  }

  async function renewV2Receipt(ctx: ExtensionContext, receipt: AutoDispatchReceipt): Promise<void> {
    if (receipt.leases.length === 0) return;
    try {
      const result = await serializeReceiptOperation(receipt, async () => {
        if (receipt.finalized || receipt.finalizing) return undefined;
        return receipt.store.renew({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId,
          leaseReferences: receipt.leases, ttlMs: V2_LEASE_TTL_MS });
      });
      if (!result) return;
      if (result.status !== "renewed" || result.leases === undefined) {
        receipt.renewalFailed = true;
        debugLifecycle("reliability", "lease_renewal_failed", ctx.sessionManager, receipt.userMessage.deref(), {
          model: receipt.modelKey,
          category: "lease_renewal_unconfirmed",
        });
        try { log(ctx, "Bifrost reliability v2 lease renewal failed; this Auto turn will stop before another provider request.", "error"); } catch { /* best effort */ }
        return;
      }
      receipt.leases = result.leases;
    } catch {
      receipt.renewalFailed = true;
      debugLifecycle("reliability", "lease_renewal_failed", ctx.sessionManager, receipt.userMessage.deref(), {
        model: receipt.modelKey,
        category: "lease_renewal_error",
      });
      try { log(ctx, "Bifrost reliability v2 lease renewal failed; this Auto turn will stop before another provider request.", "error"); } catch { /* best effort */ }
    }
  }

  function continuationReceiptActive(ctx: ExtensionContext, boundary: AutoUserBoundary, receipt: AutoDispatchReceipt): boolean {
    const owner = v2Receipts.forSession(ctx.sessionManager);
    return !receipt.finalizing && !receipt.finalized && !receipt.renewalFailed
      && !signalAborted(ctx.signal) && receipt.store === state.reliabilityV2Store
      && receipt.configGeneration === (state.configGeneration ?? 0)
      && receipt.branchEpoch === owner.branchEpoch && receipt.manualGeneration === owner.manualGeneration
      && owner.receipts.get(boundary.entryId) === receipt
      && receipt.userMessage.deref() === boundary.message
      && receipt.sessionId === boundary.sessionId && autoBoundaryStillActive(ctx, boundary)
      && Date.now() < receipt.proofUntil;
  }

  function startV2Heartbeat(ctx: ExtensionContext, receipt: AutoDispatchReceipt): void {
    if (receipt.leases.length === 0 || receipt.timer) return;
    receipt.timer = setInterval(() => { void renewV2Receipt(ctx, receipt).catch(() => { receipt.renewalFailed = true; }); }, V2_RENEW_INTERVAL_MS);
    receipt.timer.unref();
  }

  function reliabilityV2Enabled(config: BifrostConfig = state.config): boolean {
    return config.reliability?.stateVersion === 2 && config.reliability.enabled !== false;
  }

  function providerCooldownsEnabled(): boolean {
    return state.enabled && state.config.reliability?.enabled !== false && state.providerCooldownStore !== undefined;
  }

  function requireProviderCooldownStore(): NonNullable<BifrostState["providerCooldownStore"]> {
    const store = state.providerCooldownStore;
    if (store === undefined) throw new Error("Bifrost provider cooldown state is unavailable; the turn was not sent.");
    return store;
  }

  function currentReceiptAllowance(ctx: ExtensionContext, receipt: AutoDispatchReceipt): ReturnType<typeof runtimeAllowanceEvidence> {
    const owner = v2Receipts.forSession(ctx.sessionManager);
    const current = !signalAborted(ctx.signal) && state.enabled && state.config.reliability?.enabled !== false
      && receipt.sessionId === sessionHeaderId(ctx.sessionManager)
      && receipt.branchEpoch === owner.branchEpoch && receipt.manualGeneration === owner.manualGeneration
      && receipt.configGeneration === (state.configGeneration ?? 0) && receipt.store === state.reliabilityV2Store;
    return runtimeAllowanceEvidence(receipt.allowanceEvidence, {
      modelKey: receipt.modelKey, outcomeId: receipt.outcomeId,
      attribution: current ? "legacy-terminal" : "unconfirmed", now: Date.now(),
    });
  }

  function pauseIntentFor(
    model: string,
    source: "runtime" | "probe",
    observation: ReturnType<typeof normalizeFailureObservation>,
    attribution: "provider-response" | "legacy-terminal" | "unconfirmed",
    inferredRate: boolean,
    now: number,
  ): ProviderPauseIntent | undefined {
    return providerPauseIntent(observation, {
      modelKey: model, source, attribution, inferredRate, now,
      enabled: providerCooldownsEnabled(),
      allowanceEnabled: state.config.reliability?.cooldownOnAllowanceExhausted !== false,
      allowanceScope: state.config.reliability?.allowanceCooldownScope ?? "provider",
    });
  }

  async function applyProviderPause(provider: string, intent: ProviderPauseIntent, now: number): Promise<number> {
    const store = state.providerCooldownStore;
    if (!store || !providerCooldownsEnabled()) throw new Error("Provider cooldown state is unavailable.");
    return intent.kind === "usage" ? store.pauseUsage(provider, now)
      : store.pauseRate(provider, intent.observation.retryAt, now);
  }

  async function persistInferredRatePause(ctx: ExtensionContext, provider: string): Promise<boolean> {
    try {
      // Text inference authorizes only the existing short rate pause.
      const store = state.providerCooldownStore;
      if (store === undefined) throw new Error("Bifrost provider cooldown state is unavailable.");
      await store.pauseRate(provider);
    } catch {
      providerCooldownWriteFailed = true;
      try { log(ctx, "Bifrost could not save the inferred provider cooldown; routing is blocked.", "warning"); } catch { /* best effort */ }
      return false;
    }
    try { log(ctx, `Bifrost paused provider ${provider} for 5 seconds: rate limit inferred from error text.`, "warning"); } catch { /* best effort */ }
    return true;
  }

  async function confirmNativeInferredRate(ctx: ExtensionContext, request: ModelRouteRequest): Promise<boolean> {
    const pending = pendingInferredRateBySession.get(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    if (!pending || !request.failed || !providerCooldownsEnabled()
      || pending.configGeneration !== (state.configGeneration ?? 0)
      || pending.provider !== request.failed.model.provider) return true;
    const failedMessage = request.failed.message;
    const matched = ctx.sessionManager.getBranch().some(entry =>
      entry.type === "message" && entry.id === pending.entryId && entry.message === failedMessage);
    return !matched || persistInferredRatePause(ctx, pending.provider);
  }

  async function recordClassifierProviderFailure(
    model: Pick<Model<Api>, "provider" | "id">,
    httpStatus?: number,
    retryAfter?: string,
    errorText?: string,
    allowTextInference = false,
  ): Promise<ReturnType<typeof normalizeFailureObservation>> {
    if (!providerCooldownsEnabled()) return undefined;
    const observedAt = Date.now();
    const retryAt = typeof retryAfter === "string" ? classifierRetryAt(retryAfter, observedAt) : undefined;
    const observation = normalizeFailureObservation({
      outcomeId: randomUUID(),
      modelKey: `${model.provider}/${model.id}`,
      source: "runtime",
      ...(errorText === undefined ? {} : { errorText }),
      ...(httpStatus === undefined ? {} : { structured: { httpStatus, ...(retryAt === undefined ? {} : { retryAt }) } }),
      observedAt,
    }, { now: observedAt });
    const intent = pauseIntentFor(`${model.provider}/${model.id}`, "runtime", observation,
      httpStatus === undefined ? "legacy-terminal" : "provider-response",
      allowTextInference && hasExplicit429StatusText(errorText ?? ""), observedAt);
    if (!intent) return undefined;
    await applyProviderPause(model.provider, intent, observedAt);
    return observation;
  }

  async function claimProviderDispatch(ctx: ExtensionContext, model: Pick<Model<Api>, "provider" | "id">): Promise<ProviderTrialClaim | undefined> {
    if (!providerCooldownsEnabled()) return undefined;
    if (providerCooldownWriteFailed) throw new Error("Bifrost provider cooldown state could not be saved; routing is blocked.");
    const session = ctx.sessionManager;
    const config = state.config;
    const configGeneration = state.configGeneration ?? 0;
    const lifecycle = autoBootstrapLifecycleBySession.get(session) ?? 0;
    const sessionId = sessionHeaderId(session);
    const branch = session.getBranch();
    const branchLength = branch.length;
    const branchHeadId = branch.at(-1)?.id;
    const manualGeneration = v2Receipts.forSession(session).manualGeneration;
    const allowPinnedModel = state.pinned && ctx.model === model;
    const signal = ctx.signal;
    const stillOwned = (): boolean => !signalAborted(signal)
      && providerCooldownsEnabled()
      && state.config === config
      && (state.configGeneration ?? 0) === configGeneration
      && (autoBootstrapLifecycleBySession.get(session) ?? 0) === lifecycle
      && sessionHeaderId(session) === sessionId
      && session.getBranch().length === branchLength
      && session.getBranch().at(-1)?.id === branchHeadId
      && v2Receipts.forSession(session).manualGeneration === manualGeneration
      && (!state.pinned || allowPinnedModel);
    const key = `${model.provider}/${model.id}`;
    const pending = providerClaimsBySession.get(ctx.sessionManager)?.get(key);
    if (pending?.renewalFailed === true) throw new Error("Bifrost provider recovery-trial renewal failed; routing is blocked.");
    const store = state.providerCooldownStore;
    if (!store) throw new Error("Bifrost provider cooldown state is unavailable; the turn was not sent.");
    const includeUsagePause = state.config.reliability?.cooldownOnAllowanceExhausted !== false
      && state.config.reliability?.allowanceCooldownScope !== "model";
    const currentProvider = store.read(model.provider, includeUsagePause);
    if (currentProvider.openUntil !== undefined) throw new ProviderAdmissionBlocked(`Bifrost: provider ${model.provider} is paused; no request was sent.`);
    if (pending) return pending;
    const claim = await store.claimTrial(model.provider, includeUsagePause);
    if (!claim.allowed) throw new ProviderAdmissionBlocked(`Bifrost: provider ${model.provider} recovery admission was denied; no request was sent.`);
    if (!stillOwned()) {
      if (claim.claim) {
        try { await claim.claim.ownerStore.releaseTrial(claim.claim); }
        catch { providerCooldownWriteFailed = true; }
      }
      throw new ProviderAdmissionBlocked("Bifrost provider admission became stale; the request was not sent.");
    }
    if (claim.claim) {
      let pending = providerClaimsBySession.get(ctx.sessionManager);
      if (!pending) {
        pending = new Map();
        providerClaimsBySession.set(ctx.sessionManager, pending);
      }
      pending.set(key, claim.claim);
      let reference = providerTrialSessionRefBySession.get(ctx.sessionManager);
      if (!reference) {
        reference = new WeakRef(ctx.sessionManager);
        providerTrialSessionRefBySession.set(ctx.sessionManager, reference);
        providerTrialSessionRefs.add(reference);
      }
      startProviderTrialHeartbeat(ctx, key, claim.claim);
    }
    return claim.claim;
  }

  async function finishProviderDispatch(
    ctx: ExtensionContext,
    model: string,
    observation: ReturnType<typeof normalizeFailureObservation> | undefined,
    succeeded: boolean,
    claim = providerClaimsBySession.get(ctx.sessionManager)?.get(model),
  ): Promise<void> {
    const provider = model.slice(0, model.indexOf("/"));
    const store = state.providerCooldownStore;
    if (provider.length === 0 || (!store && !claim)) return;
    const session = ctx.sessionManager;
    const pendingClaims = providerClaimsBySession.get(session);
    const sessionReference = providerTrialSessionRefBySession.get(session);
    if (claim && pendingClaims?.get(model) === claim) stopProviderTrialHeartbeat(session, model);
    try {
    const now = Date.now();
    const attribution = signalAborted(ctx.signal) ? "unconfirmed" : "legacy-terminal";
    const intent = pauseIntentFor(model, "runtime", observation, attribution, false, now);
    if (intent) await applyProviderPause(provider, intent, now);
    if (claim) {
      if (succeeded) await claim.ownerStore.settleTrial(claim);
      else await claim.ownerStore.releaseTrial(claim);
    }
    if (claim && pendingClaims?.get(model) === claim) pendingClaims.delete(model);
    if (pendingClaims && !pendingClaims.size && providerClaimsBySession.get(session) === pendingClaims) {
      providerClaimsBySession.delete(session);
      if (providerTrialSessionRefBySession.get(session) === sessionReference) {
        if (sessionReference) providerTrialSessionRefs.delete(sessionReference);
        providerTrialSessionRefBySession.delete(session);
      }
    }
    } catch (error) {
      providerCooldownWriteFailed = true;
      if (claim && pendingClaims?.get(model) === claim) pendingClaims.delete(model);
      if (pendingClaims && !pendingClaims.size && providerClaimsBySession.get(session) === pendingClaims) {
        providerClaimsBySession.delete(session);
        if (providerTrialSessionRefBySession.get(session) === sessionReference) {
          if (sessionReference) providerTrialSessionRefs.delete(sessionReference);
          providerTrialSessionRefBySession.delete(session);
        }
      }
      throw error;
    }
  }

  // ── Opt-in pre-dispatch sign-in eligibility (ADR 0026) ──────────────────
  // Resolving a credential may refresh an expired OAuth token, so the signal
  // is opt-in and cached per session: `signInEligibility: "exclude"` pays for
  // one resolution per configured provider per minute, and every other config
  // keeps dispatching exactly as before. A dead credential then excludes its
  // provider from candidate pools before admission, so a tier whose only model
  // is unreachable fails inside its own boundary instead of sending a request
  // that Pi rejects after the turn started.
  const SIGN_IN_ELIGIBILITY_TTL_MS = 60_000;
  interface SignInEligibilityEntry {
    readonly at: number;
    /** Configuration generation the answer describes. */
    readonly generation: number;
    /** Providers the answer looked at; a new pool provider makes it stale. */
    readonly checked: ReadonlySet<string>;
    readonly excluded: ReadonlySet<string>;
  }
  const signInEligibilityBySession = new WeakMap<object, SignInEligibilityEntry>();

  function signInEligibilityConfig(ctx: ExtensionContext): BifrostConfig {
    return bootstrapVerifiedSelectionConfig(ctx) ?? state.config;
  }

  /**
   * Providers the configured pools can select. Discovery goes through the same
   * `findCandidates` the router uses, so a bare entry that matches by substring
   * of a model id or provider name (`"dead"`) resolves to the providers it can
   * actually reach; matching only exact ids here would let an unchecked
   * provider through the exclusion.
   */
  function configuredPoolProviders(config: BifrostConfig, ctx: ExtensionContext): string[] {
    const scope = compileRoutingScope(config.routingScope);
    const providers = new Set<string>();
    for (const [tier, pool] of Object.entries(config.models ?? {})) {
      for (const entry of Array.isArray(pool) ? pool : [pool]) {
        if (typeof entry !== "string" || entry.trim() === "") continue;
        for (const model of findCandidates(ctx, entry)) {
          // A provider a hard scope forbids for this tier can never be selected
          // from it, so waiting on its sign-in only delays the turn.
          if (!checkProviderScope(scope, model.provider, { tier }).allowed) continue;
          providers.add(model.provider);
        }
      }
    }
    // Direct-model rules (a rule whose `model` is `provider/id`) bypass the tier
    // pools above, so their providers must be checked here too; otherwise a
    // provider sign-in eligibility excludes at runtime would never be resolved
    // and the model could be dispatched unchecked.
    //
    // Read the rules from the pipeline that will classify this turn, not from
    // `config.rules` and not from `loadRules` directly. A route file can replace
    // the inline rules without a reload: `loadRules` would then describe rules
    // the cached pipeline is not using, and a direct model the pipeline still
    // resolves could reach dispatch unchecked. The pipeline is the only source
    // that cannot disagree with classification.
    //
    // `compiledRules` is what classification actually matches. Raw rules would
    // include a pattern compilation drops, making the turn spend a credential
    // resolution on a model no prompt can select.
    const tierNames = new Set(Object.keys(config.models ?? {}));
    for (const rule of getPipeline(ctx).compiledRules) {
      if (!rule.model.includes("/")) continue;
      // A rule naming a tier is an alias, not a direct model.
      if (tierNames.has(rule.model)) continue;
      const modelParts = rule.model.split("/");
      const provider = modelParts[0];
      if (provider === undefined) continue;
      const model = ctx.modelRegistry.find(provider, modelParts.slice(1).join("/"));
      if (!model) continue;
      // A direct model has no owning tier, so only the global scope governs.
      if (!checkProviderScope(scope, model.provider, {}).allowed) continue;
      providers.add(model.provider);
    }
    return [...providers];
  }

  /**
   * Refresh the per-session exclusion set when the configuration asks for it,
   * and return the answer this turn owns so selection can apply it without
   * reading the clock again.
   */
  async function prepareSignInEligibility(
    ctx: ExtensionContext,
    attempt = 0,
  ): Promise<ReadonlySet<string> | undefined> {
    const session = ctx.sessionManager;
    const config = signInEligibilityConfig(ctx);
    if (config.signInEligibility !== "exclude") {
      signInEligibilityBySession.delete(session);
      return undefined;
    }
    const generation = state.configGeneration ?? 0;
    const providers = configuredPoolProviders(config, ctx);
    const cached = signInEligibilityBySession.get(session);
    // A cached answer only describes the configuration and the pools it was
    // resolved from. A reload, or a registry refresh that makes a newly added
    // provider selectable, has to be checked before that provider is dispatched.
    if (cached
      && cached.generation === generation
      && Date.now() - cached.at < SIGN_IN_ELIGIBILITY_TTL_MS
      && providers.every((provider) => cached.checked.has(provider))) return cached.excluded;
    if (providers.length === 0) {
      const empty = new Set<string>();
      signInEligibilityBySession.set(session, { at: Date.now(), generation, checked: new Set(), excluded: empty });
      return empty;
    }
    const resolved = await resolveProviderAuth(ctx.modelRegistry, providers, ctx.signal === undefined ? {} : { signal: ctx.signal });
    // A cancelled wait is not a result: caching it would pin an empty exclusion
    // set for the TTL and hide a dead provider the next turn could have found.
    if (signalAborted(ctx.signal)) return undefined;
    // The wait outlived the pools it described: a reload during resolution
    // invalidates the answer, and caching it would hide the new configuration.
    // The turn is still going to select from the reloaded pools, so check those
    // before it does instead of leaving it with no exclusions at all.
    if ((state.configGeneration ?? 0) !== generation) {
      if (attempt >= 2) {
        // Three generations moved while resolving: the answer never described
        // the pools the turn is about to select from. Continuing would dispatch
        // an unchecked provider whenever no fresh cache entry exists, so the
        // turn stops and asks for a retry instead.
        throw new Error("Bifrost: the configuration changed while provider sign-in was being resolved, so this turn was not dispatched without a completed check. Retry the turn.");
      }
      return prepareSignInEligibility(ctx, attempt + 1);
    }
    // An unresolved check is not proof: only a resolution Pi reports as dead
    // excludes, because a transient failure must not route away from a
    // provider that would have answered.
    const excluded = new Set(resolved
      .filter((entry) => entry.state === "invalid" || entry.state === "not_configured")
      .map((entry) => entry.provider));
    signInEligibilityBySession.set(session, { at: Date.now(), generation, checked: new Set(providers), excluded });
    return excluded;
  }

  /**
   * The answer routing applies: what this turn's `prepareSignInEligibility`
   * resolved, kept for the whole turn. Age is not a routing concern, because
   * prepare runs first and re-checks an entry that is close to its limit; a
   * wall-clock read here could instead drop a known-dead provider between
   * preparation and selection.
   */
  function sessionSignInExclusions(ctx: ExtensionContext): ReadonlySet<string> | undefined {
    if (signInEligibilityConfig(ctx).signInEligibility !== "exclude") return undefined;
    const entry = signInEligibilityBySession.get(ctx.sessionManager);
    if (!entry) return undefined;
    // Never apply an answer resolved from a configuration that has since been
    // replaced: it describes pools the reload may have changed.
    if (entry.generation !== (state.configGeneration ?? 0)) {
      signInEligibilityBySession.delete(ctx.sessionManager);
      return undefined;
    }
    return entry.excluded;
  }

  /**
   * The settled answer for everything that is not the current Auto turn: an
   * expired entry is not evidence, so physical routing and the preview report
   * both stop applying it once the next turn would re-check.
   */
  function cachedSignInExclusions(ctx: ExtensionContext): ReadonlySet<string> | undefined {
    const exclusions = sessionSignInExclusions(ctx);
    const entry = signInEligibilityBySession.get(ctx.sessionManager);
    if (!entry || exclusions === undefined) return undefined;
    if (Date.now() - entry.at >= SIGN_IN_ELIGIBILITY_TTL_MS) return undefined;
    return exclusions;
  }

  function signInExclusionFor(
    ctx: ExtensionContext,
    prepared?: ReadonlySet<string>,
  ): ((model: Model<Api>) => boolean) | undefined {
    // A turn passes the answer it just prepared: it describes the pools that
    // turn selects from, even if preparing them took the entry past the TTL.
    const cached = prepared ?? cachedSignInExclusions(ctx);
    if (!cached || cached.size === 0) return undefined;
    return (model) => cached.has(model.provider);
  }

  function latestUserInputs(ctx: ExtensionContext): SessionMessageEntry[] {
    return ctx.sessionManager.getBranch().filter((entry): entry is SessionMessageEntry => entry.type === "message" && entry.message.role === "user");
  }

  function recordDimoutInput(ctx: ExtensionContext, event: InputEvent): void {
    const session = ctx.sessionManager;
    if (!isBifrostAuto(ctx.model) || state.dimoutPolicy?.enabled !== true) return;
    const prompt = event.text.trim();
    const freshUserSource = event.source === "interactive" || event.source === "rpc";
    if (dimoutInputs.has(session) || !freshUserSource || event.streamingBehavior || !prompt || prompt.startsWith("/")) {
      dimoutInputs.set(session, null);
      return;
    }
    const { branchEpoch, manualGeneration } = v2Receipts.forSession(session);
    dimoutInputs.set(session, { prompt, precedingUserId: latestUserInputs(ctx).at(-1)?.id, generation: state.configGeneration ?? 0, branchEpoch, manualGeneration });
  }

  function consumeDimoutInput(ctx: ExtensionContext, request: ModelRouteRequest) {
    if (request.reason !== "user") return undefined;
    const handoff = dimoutInputs.get(ctx.sessionManager);
    dimoutInputs.delete(ctx.sessionManager);
    if (!handoff) return undefined;
    const users = latestUserInputs(ctx);
    const user = users.at(-1);
    if (user && users.at(-2)?.id === handoff.precedingUserId && request.messages.some((message) => message === user.message)) {
      return { ...handoff, userMessage: user.message };
    }
    return undefined;
  }

  function dimoutInputMatches(input: ReturnType<typeof consumeDimoutInput>, prompt: string, generation: number, boundary?: AutoUserBoundary): boolean {
    return input !== undefined && boundary !== undefined && input.prompt === prompt.trim() && input.generation === generation
      && input.userMessage === boundary.message && input.branchEpoch === boundary.branchEpoch && input.manualGeneration === boundary.manualGeneration;
  }

  function freshDimoutGeneration(classification: ClassificationResult, config: BifrostConfig, generation: number, bypass: boolean): number | undefined {
    if (bypass || config !== state.config || !dimoutGenerationCurrent(generation) || state.dimoutPolicy?.enabled !== true) return;
    if (classification.kind === "classified" && classification.source !== "inline"
      && Object.hasOwn(config.models ?? {}, classification.tier)) return generation;
    return undefined;
  }

  function dimoutGenerationCurrent(generation: number | undefined, signal?: AbortSignal): boolean {
    return generation === undefined || (generation === (state.configGeneration ?? 0) && state.enabled && !state.pinned && !signalAborted(signal));
  }

  function resolveForTier(
    ctx: ExtensionContext,
    tier: string,
    affinityContext?: AffinityRoutingContext,
    bypassV2Snapshot = false,
    random?: () => number,
    preparedSignIn?: ReadonlySet<string>,
    excludedRequestModels?: ReadonlySet<string>,
    dimoutGeneration?: number,
  ): ConfiguredTierResolution<Model<Api>> {
    let reliabilityState = reliabilityV2Enabled() && !bypassV2Snapshot
      ? projectReliabilityV2ForRouting(
          state.reliabilityV2Store?.readSnapshot(),
          reliabilityV2Config(state.config.reliability),
          Date.now(),
        )
      : state.reliabilityStore.getState();
    if (providerCooldownsEnabled()) {
      if (providerCooldownWriteFailed) throw new Error("Bifrost provider cooldown state could not be saved; routing is blocked.");
      if (!state.providerCooldownStore) throw new Error("Bifrost provider cooldown state is unavailable; routing is blocked.");
      const registryModels = typeof ctx.modelRegistry.getAll === "function"
        ? ctx.modelRegistry.getAll() : ctx.modelRegistry.getAvailable();
      reliabilityState = projectProviderCooldownsForRouting(
        reliabilityState,
        state.providerCooldownStore,
        registryModels,
        state.config.reliability?.cooldownOnAllowanceExhausted !== false
          && state.config.reliability?.allowanceCooldownScope !== "model",
      );
    }
    const bootstrap = bootstrapVerifiedSelectionConfig(ctx);
    return resolveConfiguredTier(
      ctx,
      tier,
      bootstrap ?? state.config,
      reliabilityState,
      state.config.reliability,
      undefined,
      state.config.economics !== undefined && state.economicPolicyValid === true && state.economicPolicy !== undefined && state.economicSnapshot !== undefined
        ? { policy: state.economicPolicy, snapshot: state.economicSnapshot, dimout: state.dimoutPolicy,
          dimoutIntent: !bootstrap && dimoutGeneration !== undefined && dimoutGenerationCurrent(dimoutGeneration, ctx.signal)
            ? "automatic_classified_tier" : "bypass" }
        : undefined,
      random,
      affinityContext,
      signInExclusionFor(ctx, preparedSignIn),
      excludedRequestModels,
    );
  }

  function resolveAllowanceAlternative(
    ctx: ExtensionContext,
    requestedTier: string,
    failedModelKey: string,
    randomValue: number,
    explicitTier = false,
    preparedSignIn?: ReadonlySet<string>,
  ): { model: Model<Api>; selectedTier: string; attempt: ReturnType<typeof resolveForTier> } | undefined {
    const random = () => randomValue;
    const firstAttempt = resolveForTier(ctx, requestedTier, undefined, false, random, preparedSignIn);
    const first = firstAttempt.resolution;
    if (first.selected && modelKey(first.selected) !== failedModelKey
      && (!explicitTier || first.selectedTier === requestedTier)) {
      return { model: first.selected, selectedTier: first.selectedTier ?? requestedTier, attempt: firstAttempt };
    }
    if (explicitTier) return undefined;
    if (hasExplicitTierPolicy(state.config, requestedTier)) return undefined;

    const orderedTiers = [state.config.default, ...Object.keys(state.config.models ?? {})]
      .filter((tier, index, tiers): tier is string => typeof tier === "string" && tier !== requestedTier && tiers.indexOf(tier) === index);
    for (const tier of orderedTiers) {
      const attempt = resolveForTier(ctx, tier, undefined, false, random, preparedSignIn);
      const result = attempt.resolution;
      if (!result.selected || modelKey(result.selected) === failedModelKey) continue;
      return { model: result.selected, selectedTier: result.selectedTier ?? tier, attempt };
    }
    return undefined;
  }

  function clearAllowanceRetry(session: IdentityObject, reason: string): void {
    const token = allowanceRetryBySession.get(session) ?? allowanceRetryAttemptBySession.get(session);
    if (reason === "agent_settled") allowanceRetryCancelledBySession.delete(session);
    else if (token && !["explicit_rule_matched", "explicit_tier_override"].includes(reason)) {
      allowanceRetryCancelledBySession.set(session, token);
    }
    allowanceRetryBySession.delete(session);
    allowanceRetryAttemptBySession.delete(session);
    pendingAllowanceFailureBySession.delete(session);
    autoRouteProofsBySession.delete(session);
    const sessionReference = allowanceRetrySessionRefs.get(session);
    if (sessionReference) allowanceRetrySessions.delete(sessionReference);
    allowanceRetrySessionRefs.delete(session);
    if (token) debugLifecycle("reliability", reason === "agent_settled" ? "allowance_retry_settled" : "allowance_retry_cancelled", session, token.userMessage.deref(), {
      model: token.candidateKey,
      tier: token.requestedTier,
      reason,
    });
  }

  function allowanceRetryOffNotice(): string {
    return "Terminal allowance retry is off. No terminal allowance retry was sent.";
  }

  function setAllowanceRetryStopReason(ctx: ExtensionContext, reason: string): void {
    allowanceRetryStopReasonBySession.set(ctx.sessionManager, reason);
  }

  function takeAllowanceRetryStopReason(ctx: ExtensionContext): string | undefined {
    const reason = allowanceRetryStopReasonBySession.get(ctx.sessionManager);
    allowanceRetryStopReasonBySession.delete(ctx.sessionManager);
    return reason;
  }

  function logUnconfirmedRuntimeFailure(ctx: ExtensionContext, model: string, allowanceObservation: ReturnType<typeof runtimeAllowanceEvidence>): void {
    const reason = allowanceObservation ? takeAllowanceRetryStopReason(ctx) : undefined;
    const notice = `Bifrost could not confirm failure state for ${model}; inspect local reliability state.`;
    log(ctx, reason !== undefined && reason.length > 0 ? `${notice} ${reason}` : notice, "warning");
  }

  function currentAllowanceRetry(ctx: ExtensionContext, boundary: AutoUserBoundary, now = Date.now()): AllowanceRetryToken | undefined {
    const token = allowanceRetryBySession.get(ctx.sessionManager);
    if (!token) return undefined;
    const valid = token.sessionId === boundary.sessionId
      && token.entryId === boundary.entryId
      && token.userMessage.deref() === boundary.message
      && token.branchEpoch === boundary.branchEpoch
      && token.manualGeneration === boundary.manualGeneration
      && token.configGeneration === boundary.configGeneration
      && now < token.expiresAt
      && state.enabled && !state.pinned
      && state.config.reliability?.retryOnAllowanceExhausted === true
      && allowanceRetryBoundaryStillSafe(ctx, token, boundary.message);
    if (!valid) {
      clearAllowanceRetry(ctx.sessionManager, now >= token.expiresAt ? "expired" : "ownership_changed");
      return undefined;
    }
    return token;
  }

  function matchesPreparedAllowanceBoundary(
    tokens: readonly (AllowanceRetryToken | undefined)[],
    boundary: AutoUserBoundary,
  ): boolean {
    return tokens.some(token => token?.entryId === boundary.entryId && token.userMessage.deref() === boundary.message);
  }

  function allowanceRetryBoundaryStillSafe(ctx: ExtensionContext, token: AllowanceRetryToken, message: IdentityObject): boolean {
    if (signalAborted(ctx.signal) || hasPendingMessages(ctx) || !state.enabled || state.pinned
      || state.config.reliability?.enabled === false || state.config.reliability?.cooldownOnAllowanceExhausted === false
      || state.config.reliability?.retryOnAllowanceExhausted !== true
      || !autoBoundaryStillActive(ctx, { ...token, message })) return false;
    const assistant = ctx.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.id === token.assistantEntryId);
    return assistant !== undefined && assistant.type === "message"
      && isSideEffectFreeAllowanceFailure(ctx, assistant.message, token.assistantEntryId,
        { entryId: token.entryId, message }, token.failedModelKey, [], [], token.approvedAssistantEntryIds, true) !== undefined;
  }

  function nativeFailoverCurrent(ctx: ExtensionContext, request: ModelRouteRequest, proof: AutoRouteProof, boundary: AutoUserBoundary): boolean {
    return state.config.reliability?.enabled !== false
      && !signalAborted(ctx.signal) && !signalAborted(request.signal) && !hasPendingMessages(ctx)
      && autoBoundaryStillActive(ctx, { ...proof, message: boundary.message })
      && !routingPolicyInvalid(state) && !providerCooldownWriteFailed;
  }

  function nativeRetryFacts(ctx: ExtensionContext, request: ModelRouteRequest, boundary: AutoUserBoundary): RetryLineageFact[] | undefined {
    const activity = allowanceActivityBySession.get(ctx.sessionManager);
    if (!activity || activity.multipleUsers || activity.firstUser !== boundary.message || !request.failed) return undefined;
    const branch = ctx.sessionManager.getBranch();
    const start = branch.findIndex(entry => entry.type === "message" && entry.id === boundary.entryId && entry.message === boundary.message);
    const failedMessage = request.failed.message;
    if (start < 0 || request.messages.some(message => message === failedMessage)) return undefined;
    return branch.slice(start + 1).map((entry): RetryLineageFact => {
      if (entry.type === "context_edit" && entry.replacement === null) return { kind: "omission", target: entry.targetId };
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
        && Array.isArray(entry.message.content) && entry.message.content.length === 0) {
        return { kind: "failure", id: entry.id, model: `${entry.message.provider}/${entry.message.model}`,
          matchesLatest: entry.message === failedMessage };
      }
      return { kind: "other" };
    });
  }

  function nativeRetryProof(ctx: ExtensionContext, request: ModelRouteRequest, boundary: AutoUserBoundary): AutoRouteProof | undefined {
    if (!nativeFailoverEnabled(state.config.reliability)) return undefined;
    if (request.reason !== "retry" || !request.failed || isVirtualModel(request.failed.model)) return undefined;
    const failedKey = modelKey(request.failed.model);
    const proof = uniqueV1RouteProof(ctx, boundary, failedKey);
    if (!proof?.nativeFailoverOrigin || !proof.attemptedModels || !nativeFailoverCurrent(ctx, request, proof, boundary)) return undefined;
    if (proof.explicitTier && proof.selectedTier !== proof.requestedTier) return undefined;
    if (allowanceRetryAttemptBySession.has(ctx.sessionManager)) return undefined;
    const facts = nativeRetryFacts(ctx, request, boundary);
    return facts && provesNativeRetryLineage(facts, proof.attemptedModels) ? proof : undefined;
  }

  async function settleNativeFailure(ctx: ExtensionContext, proof: AutoRouteProof, receipt: AutoDispatchReceipt | undefined): Promise<boolean> {
    if (reliabilityV2Enabled()) {
      if (!receipt || receipt.modelKey !== proof.modelKey || receipt.outcome !== "failure" || receipt.finalizing || receipt.finalized
        || receipt.renewalFailed || receipt.configGeneration !== proof.configGeneration) return false;
      // Duplicate is not fresh settlement authority for a changed-model dispatch.
      return settleV2Receipt(ctx, receipt, "failure", "native", true);
    }
    const failure = trackerFor(ctx).failureFor(proof.modelKey);
    if (!failure) return false;
    const allowanceEvidence = runtimeAllowanceEvidence(failure.allowanceEvidence, {
      modelKey: proof.modelKey, attribution: "legacy-terminal", now: Date.now(),
    });
    const saved = state.reliabilityStore.recordFailure(
      proof.modelKey, "agent_settled",
      allowanceEvidence ? "allowance_exhausted" : failure.reason ?? "provider request failed",
      undefined, failure.failureObservation,
      allowanceEvidence && state.config.reliability?.allowanceCooldownScope === "model"
        ? allowanceEvidence : undefined,
    );
    // The V1 store updates its in-memory state even when persistence fails.
    // Do not count this outcome again at agent settlement.
    trackerFor(ctx).release(proof.modelKey);
    return saved;
  }

  function recordAutoRouteProof(session: IdentityObject, proof: AutoRouteProof): void {
    const proofs = (autoRouteProofsBySession.get(session) ?? []).filter((prior) =>
      prior.userMessage.deref() !== undefined && prior.entryId !== proof.entryId);
    proofs.push(proof);
    while (proofs.length > 8) proofs.shift();
    autoRouteProofsBySession.set(session, proofs);
  }

  function saveClassifierDecision(prompt: string, result: ClassificationResult, cacheEligible: boolean): void {
    try {
      if (result.kind !== "classified" || result.source !== "classifier"
        || !cacheEligible) return;
      const maxEntries = state.config.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES;
      state.cacheEntries = updateCache(state.cacheEntries, prompt, result.tier, maxEntries, activeClassifierCacheKey(state.config, detectionEngine));
      discardAllClassifierPipelines();
      saveCache(cachePath(process.cwd(), state.config.cache?.path), state.cacheEntries);
    } catch {
      // Cache persistence must never fail the route.
      debug("virtual", "cache.save_error", { category: "cache_write_failed" });
    }
  }

  state.selectPhysicalFromVirtual = async (ctx) => {
    if (!isBifrostAuto(ctx.model)) return true;
    // Prefer the last dispatched model; otherwise resolve the default tier —
    // without requiring v2's dispatch sidecar for this explicit manual exit.
    const physical = lastDispatchedPhysical(ctx)
      ?? (state.config.default !== undefined && state.config.default.length > 0 ? resolveForTier(ctx, state.config.default, undefined, true).resolution.selected : undefined);
    if (!physical) {
      log(ctx, "Bifrost: no healthy physical model to fall back to; configure a default-tier model or select one in /model", "warning");
      return false;
    }
    selfSelect.claim(ctx.sessionManager, modelKey(physical));
    try {
      if (!(await pi.setModel(physical))) {
        log(ctx, `Bifrost: failed to activate ${modelKey(physical)}; select a physical model in /model`, "error");
        return false;
      }
      overrideFor(ctx).clear();
      return true;
    } catch {
      log(ctx, `Bifrost: cannot activate ${modelKey(physical)}`, "error");
      return false;
    } finally {
      // The key's safety comes from this finally: pi.setModel awaits its
      // model_select emission, but _emitModelSelect early-returns without an
      // event on same-model sets — either way the key dies here.
      selfSelect.release(ctx.sessionManager);
    }
  };

  // Virtual adapter for `bifrost/auto`: selecting it makes Pi dispatch each request
  // through route() below instead of Bifrost switching the active model at input time.
  // - `user` requests classify + select from configured pools (inline tier handoff applies);
  // - `continuation`/`retry` stay sticky so prompt caches and thinking signatures stay valid;
  // - `direct` requests use the last dispatched or default-tier model;
  // - the dispatched thinking level is clamped to the target model's capabilities;
  // - disabled/pinned never dispatches; unresolvable pools fail fresh sessions with an
  //   actionable error and visibly keep the last dispatched model afterwards.
  // Prompts are never replayed. Model identity stays visible in Pi's footer and messages.
  pi.registerVirtualModel({
    provider: BIFROST_AUTO_PROVIDER,
    id: BIFROST_AUTO_ID,
    name: "Bifrost Auto",
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    async route(request, ctx) {
      const dimoutInput = consumeDimoutInput(ctx, request);
      const v2Active = reliabilityV2Enabled();
      const rawRequestReason: unknown = request.reason;
      const requestReason = rawRequestReason === "user" || rawRequestReason === "retry" || rawRequestReason === "continuation" || rawRequestReason === "direct"
        ? rawRequestReason : "unknown";
      let requestCorrelationId: string | undefined;
      if (isDebugEnabled()) {
        try { requestCorrelationId = randomUUID(); } catch { /* optional correlation */ }
      }
      let correlationTurn: object | undefined = debugRequestTurn(ctx, request);
      debugLifecycle("virtual", "request", ctx.sessionManager, correlationTurn, {
        request_correlation_id: requestCorrelationId ?? null,
        reason: requestReason,
        reliabilityMode: v2Active ? "reliability_v2" : "reliability_v1",
      });
      let autoBoundary: AutoUserBoundary | undefined;
      let dispatchReceipt: AutoDispatchReceipt | undefined;
      // The answer prepared for this user turn. Selection applies this set
      // instead of re-reading the cache, so a slow turn cannot lose an
      // exclusion it already proved.
      let turnSignInExclusions: ReadonlySet<string> | undefined;
      let activeRouteTier: string | undefined;
      let activeRouteRequestedTier: string | undefined;
      let activeRouteExplicitTier = false;
      let dispatchRecoveryToken: AllowanceRetryToken | undefined;
      let nativeTransition: AutoRouteProof | undefined;
      let dimoutGeneration: number | undefined;
      const assertDimoutCurrent = () => {
        if (!dimoutGenerationCurrent(dimoutGeneration, request.signal) || !dimoutGenerationCurrent(dimoutGeneration, ctx.signal)) {
          throw new Error("Bifrost: Dimout routing became stale; the turn was not sent.");
        }
      };
      let nativeSource: AutoRouteProof | undefined;
      function assertNativeReserveCurrent(): void {
        const policy = state.economicPolicy;
        if (!nativeTransition || policy === undefined || !hasHardEconomicAdmission(policy)) return;
        const snapshot = state.economicSnapshot;
        const key = nativeTransition.modelKey;
        if (state.economicPolicyValid !== true || !snapshot || evaluateReserves({
          snapshot, policy, candidate: { model: key, provider: key.slice(0, key.indexOf("/")) },
          requestedTier: nativeTransition.requestedTier, evaluatedTier: nativeTransition.selectedTier,
          hostCapabilities: { accountDispatch: false }, now: Date.now(),
        }).disposition === "rejected") {
          throw new Error("Bifrost: native failover reserve evidence no longer admits the alternate; no alternate was dispatched.");
        }
      }
      const assertNativeTransitionCurrent = () => {
        if (!nativeSource) return;
        if (!autoBoundary || nativeRetryProof(ctx, request, autoBoundary) !== nativeSource) {
          throw new Error("Bifrost: native failover authority or projection changed; no alternate was dispatched.");
        }
        assertNativeReserveCurrent();
      };
      let rejectionCategory = "preflight_rejection";
      let terminalRouteCategory: string | undefined;
      let activeRouteOrigin = request.reason === "direct" ? "direct" : request.reason === "retry" ? "retry" : request.reason === "continuation" ? "continuation" : "automatic";
      let classifierDispatchGeneration: number | undefined;
      let classifierDispatchSession: ClassifierSessionRuntime | undefined;
      let classifierDispatchGuardEnabled = false;
      let contextualRoute: TypeSafeContext | undefined;
      function assertV2RouteAvailable(): void {
        if (state.reliabilityV2ConfigValid !== true) {
          rejectionCategory = "reliability_config_invalid";
          throw new Error("Bifrost reliability v2 config is invalid; fix it and run /bifrost reload.");
        }
        if (!state.reliabilityV2Store) {
          rejectionCategory = "reliability_state_unavailable";
          throw new Error("Bifrost reliability v2 is unavailable; run /bifrost reliability migrate [--fresh] after reviewing the v2 config.");
        }
        try { state.reliabilityV2Store.readSnapshot(); }
        catch {
          rejectionCategory = "reliability_state_unavailable";
          throw new Error("Bifrost reliability v2 state is missing or unavailable; run /bifrost reliability migrate [--fresh] or repair the sidecar before routing.");
        }
        if (!state.enabled || state.pinned) {
          rejectionCategory = "disabled_or_pinned";
          throw new Error("Bifrost Auto is disabled or pinned; turn it on or select Auto again before routing.");
        }
        if (request.reason === "direct") {
          rejectionCategory = "direct_unsupported";
          throw new Error("Bifrost reliability v2 does not support direct utility requests; select Auto for a user turn or use reliability stateVersion 1.");
        }
      }

      async function prepareV2RouteBoundary(): Promise<void> {
        assertV2RouteAvailable();
        autoBoundary = findAutoUserBoundary(ctx, request);
        if (!autoBoundary) {
          rejectionCategory = "boundary_unproven";
          throw new Error("Bifrost reliability v2 could not prove this Auto request belongs to one persisted user turn; the turn was not sent.");
        }
        correlationTurn = autoBoundary.message;
        debugLifecycle("virtual", "boundary", ctx.sessionManager, correlationTurn, { reason: requestReason, status: "proven" });
        const owner = v2Receipts.forSession(ctx.sessionManager);
        if (request.reason === "user") {
          if (v2Receipts.find(ctx.sessionManager, autoBoundary.entryId, autoBoundary.message)) {
            rejectionCategory = "duplicate_turn_receipt";
            throw new Error("Bifrost reliability v2 already owns this user turn; it will not create a second dispatch receipt.");
          }
          for (const previous of Array.from(owner.receipts.values())) {
            if (previous.userEntryId === autoBoundary.entryId) continue;
            const stale = previous.branchEpoch !== owner.branchEpoch
              || previous.configGeneration !== (state.configGeneration ?? 0)
              || previous.manualGeneration !== owner.manualGeneration;
            await settleV2Receipt(ctx, previous, stale ? "cancelled" : previous.outcome ?? "cancelled");
          }
          if (!autoBoundaryStillActive(ctx, autoBoundary)) {
            rejectionCategory = "boundary_changed";
            throw new Error("Bifrost reliability v2 routing boundary changed; resubmit the turn.");
          }
        } else {
          dispatchReceipt = v2Receipts.find(ctx.sessionManager, autoBoundary.entryId, autoBoundary.message);
          if (!dispatchReceipt) {
            rejectionCategory = "receipt_unowned";
            throw new Error("Bifrost reliability v2 has no owned receipt for this continuation or retry; it will not dispatch without one.");
          }
          if (dispatchReceipt.sessionId !== autoBoundary.sessionId
            || dispatchReceipt.branchEpoch !== autoBoundary.branchEpoch
            || dispatchReceipt.manualGeneration !== autoBoundary.manualGeneration
            || Date.now() >= dispatchReceipt.proofUntil) {
            await settleV2Receipt(ctx, dispatchReceipt, "cancelled");
            dispatchReceipt = undefined;
            rejectionCategory = "receipt_stale";
            throw new Error("Bifrost reliability v2 receipt is stale or expired; this continuation was not sent. Start a new user turn.");
          }
          if (!continuationReceiptActive(ctx, autoBoundary, dispatchReceipt)) {
            rejectionCategory = "receipt_invalid";
            throw new Error("Bifrost reliability v2 receipt is no longer valid; the continuation was not sent.");
          }
          if (request.reason !== "retry" || !nativeFailoverEnabled(state.config.reliability)) dispatchReceipt.outcome = undefined;
        }
      }

      try {
      if (requestReason === "user" && state.enabled && !state.pinned) await joinAutoBootstrap(ctx);
      // Cached: the first Auto request in a session pays for one resolution per
      // configured provider, later requests reuse it for the TTL. New user
      // turns prepare eligibility here. A proven changed-model retry refreshes
      // eligibility separately; sticky continuations do not select again.
      if (requestReason === "user" && state.enabled && !state.pinned) turnSignInExclusions = await prepareSignInEligibility(ctx);
      if (v2Active) await prepareV2RouteBoundary();
      const canProveAffinityBoundary = typeof Reflect.get(ctx.sessionManager, "getHeader") === "function"
        && typeof Reflect.get(ctx.sessionManager, "getBranch") === "function";
      if (request.reason === "user" && canProveAffinityBoundary && !autoBoundary) {
        autoBoundary = findAutoUserBoundary(ctx, request);
        if (autoBoundary) {
          correlationTurn = autoBoundary.message;
          debugLifecycle("reliability", "boundary", ctx.sessionManager, correlationTurn, { reason: requestReason, status: "proven" });
        }
      }
      if (request.reason === "user" && canProveAffinityBoundary
        && state.enabled && !state.pinned
        && affinityObservationEnabled(resolvePiAffinityMode(state.config.affinity?.mode, "auto").mode)
        && !affinityStore) affinityStore = createRuntimeAffinityStore();
      if (!v2Active && affinityStore && canProveAffinityBoundary && request.reason === "user") {
        autoBoundary = findAutoUserBoundary(ctx, request);
        if (autoBoundary) {
          correlationTurn = autoBoundary.message;
          debugLifecycle("virtual", "boundary", ctx.sessionManager, correlationTurn, { reason: requestReason, status: "proven" });
        }
        if (autoBoundary) finalizePriorAffinityProofs(ctx, autoBoundary.entryId);
      }
      } catch (error) {
        debugLifecycle("virtual", "route_rejected", ctx.sessionManager, correlationTurn, {
          request_correlation_id: requestCorrelationId ?? null,
          reason: requestReason,
          category: rejectionCategory,
          reliabilityMode: v2Active ? "reliability_v2" : "reliability_v1",
        });
        throw error;
      }
      let routeFailure: { tier: string; pool: string | string[] | undefined; reason?: RoutedModelResolution["fallbackReason"]; skipped?: readonly SkippedCandidate[]; reserveExcluded?: ReserveExclusionSummary; explicitBoundary?: boolean; message?: string } | undefined;
      const ownership = createDispatchOwnership({
        claimTrial: (key) => state.reliabilityStore.tryClaimTrial(key),
        abandonTrial: (key) => state.reliabilityStore.abandonTrial(key),
        begin: (key) => trackerFor(ctx).begin(key),
        release: (key) => trackerFor(ctx).release(key),
      });
      function assertContinuationReceipt(): void {
        if (!autoBoundary || !dispatchReceipt || !continuationReceiptActive(ctx, autoBoundary, dispatchReceipt)) {
          terminalRouteCategory = "receipt_invalid";
          throw new Error("Bifrost reliability v2 receipt is no longer valid; the continuation was not sent.");
        }
      }

      function assertClassifierCurrent(): void {
        if (contextualRoute && !contextualRoute.isCurrent()) throw new Error("Bifrost classifier context changed; the turn was not sent.");
        if (classifierDispatchGuardEnabled
          && (classifierDispatchGeneration === undefined || !classifierDispatchSession
            || !classifierSessionIsCurrent(ctx.sessionManager, classifierDispatchSession, classifierDispatchGeneration))) {
          terminalRouteCategory = "classifier_state_changed";
          throw new Error("Bifrost classifier settings changed before dispatch; no model was sent. Resubmit after repair.");
        }
      }

      async function prepareV1Dispatch(model: Model<Api>, currentRequest: ModelRouteRequest): Promise<void> {
        if (!isVirtualModel(model)) await claimProviderDispatch(ctx, model);
        assertClassifierCurrent();
        assertNativeTransitionCurrent();
        if (affinityStore && state.enabled && !state.pinned && activeRouteOrigin === "automatic" && (currentRequest.reason === "user" || nativeTransition) && autoBoundary && !isVirtualModel(model)) {
          const pendingMap = pendingAffinity(ctx.sessionManager, true);
          if (pendingMap !== undefined) {
            pendingMap.set(autoBoundary.entryId, {
              userEntryId: autoBoundary.entryId,
              userMessage: new WeakRef(autoBoundary.message),
              modelKey: modelKey(model),
              dispatchId: randomUUID(),
            });
          }
        }
      }

      // A changed-model retry owns a new receipt. Never renew the failed model's receipt for its alternate.
      async function admitNewV2Receipt(model: Model<Api>, boundary: AutoUserBoundary, store: ReliabilityV2Store): Promise<void> {
        const key = modelKey(model);
        if (activeRouteTier === undefined || activeRouteTier.length === 0) throw new Error("Bifrost reliability v2 could not bind the selected model to a configured tier.");
        const receipt = v2Receipts.create({
          session: ctx.sessionManager,
          sessionId: boundary.sessionId,
          userEntryId: boundary.entryId,
          userMessage: boundary.message,
          configGeneration: boundary.configGeneration,
          modelKey: key,
          requestedTier: activeRouteRequestedTier ?? activeRouteTier,
          tier: activeRouteTier,
          explicitTier: activeRouteExplicitTier,
          affinityEligible: state.enabled && !state.pinned && activeRouteOrigin === "automatic",
          retryEligible: activeRouteOrigin === "automatic" || activeRouteOrigin === "explicit_tier",
          observationsEnabled: state.config.reliability?.observations?.enabled === true,
          admittedAt: Date.now(),
          proofUntil: Date.now() + V2_MAX_DISPATCH_LIFETIME_MS,
          leases: [],
          store,
        });
        dispatchReceipt = receipt;
        debugLifecycle("reliability", "admission_started", ctx.sessionManager, boundary.message, {
          request_correlation_id: requestCorrelationId ?? null,
          model: key,
          tier: receipt.tier,
          reason: requestReason,
        });
        const admission = await store.admit({
          ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId,
          modelKeys: [key],
        });
        if (admission.status !== "admitted") {
          terminalRouteCategory = "admission_rejected";
          v2Receipts.remove(ctx.sessionManager, receipt);
          dispatchReceipt = undefined;
          debugLifecycle("reliability", "admission_blocked", ctx.sessionManager, boundary.message, {
            request_correlation_id: requestCorrelationId ?? null,
            model: key,
            tier: receipt.tier,
            status: admission.status,
            category: "admission_rejected",
          });
          const reason = admission.status === "blocked" ? "a circuit is open or another trial owns it" : "reliability state rejected admission";
          throw new Error(`Bifrost reliability v2 blocked ${key}: ${reason}. No provider request was sent.`);
        }
        receipt.leases = admission.leases ?? [];
        receipt.proofUntil = admission.state.dispatches[receipt.dispatchId]?.proofUntil ?? receipt.proofUntil;
        assertClassifierCurrent();
        debugLifecycle("reliability", "admitted", ctx.sessionManager, boundary.message, {
          request_correlation_id: requestCorrelationId ?? null,
          model: key,
          tier: receipt.tier,
          status: "admitted",
        });
        if (!autoBoundaryStillActive(ctx, boundary) || state.reliabilityV2Store !== store) {
          terminalRouteCategory = "boundary_changed_during_admission";
          await settleV2Receipt(ctx, receipt, "cancelled");
          dispatchReceipt = undefined;
          throw new Error("Bifrost Auto boundary or configuration changed during admission; the turn was not sent.");
        }
        if (dispatchRecoveryToken && !allowanceRetryBoundaryStillSafe(ctx, dispatchRecoveryToken, boundary.message)) {
          terminalRouteCategory = "allowance_retry_boundary_changed_during_admission";
          await settleV2Receipt(ctx, receipt, "cancelled");
          dispatchReceipt = undefined;
          throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
        }
        assertNativeTransitionCurrent();
        receipt.providerTrialClaim = await claimProviderDispatch(ctx, model);
        assertNativeTransitionCurrent();
        if (receipt.providerTrialClaim?.renewalFailed === true) {
          terminalRouteCategory = "provider_trial_renewal_failed";
          throw new Error("Bifrost provider recovery-trial renewal failed; the continuation was not sent.");
        }
        assertClassifierCurrent();
        startV2Heartbeat(ctx, receipt);
      }

      async function renewOwnedV2Receipt(model: Model<Api>, boundary: AutoUserBoundary): Promise<void> {
        assertContinuationReceipt();
        const receipt = dispatchReceipt;
        if (receipt === undefined) throw new Error("Bifrost reliability v2 receipt is no longer valid; the continuation was not sent.");
        const pool = state.config.models?.[receipt.tier];
        const bindingStillConfigured = pool !== undefined && findCandidates(ctx, pool).some((candidate) => modelKey(candidate) === receipt.modelKey);
        if (receipt.modelKey !== modelKey(model) || !bindingStillConfigured) {
          terminalRouteCategory = "receipt_invalid";
          throw new Error("Bifrost reliability v2 receipt is no longer valid; the continuation was not sent.");
        }
        const claim = await claimProviderDispatch(ctx, model);
        if (!continuationReceiptActive(ctx, boundary, receipt)) {
          if (claim && receipt.providerTrialClaim !== claim) {
            try { await finishProviderDispatch(ctx, receipt.modelKey, undefined, false, claim); }
            catch { /* preserve the stale-receipt rejection */ }
          }
          assertContinuationReceipt();
        }
        const trialRenewalFailed = (): boolean => receipt.providerTrialClaim?.renewalFailed === true;
        receipt.providerTrialClaim = claim;
        if (trialRenewalFailed()) {
          terminalRouteCategory = "provider_trial_renewal_failed";
          throw new Error("Bifrost provider recovery-trial renewal failed; the continuation was not sent.");
        }
        await renewV2Receipt(ctx, receipt);
        assertContinuationReceipt();
        if (trialRenewalFailed()) {
          terminalRouteCategory = "provider_trial_renewal_failed";
          throw new Error("Bifrost provider recovery-trial renewal failed; the continuation was not sent.");
        }
        if (dispatchRecoveryToken && !allowanceRetryBoundaryStillSafe(ctx, dispatchRecoveryToken, boundary.message)) {
          terminalRouteCategory = "allowance_retry_boundary_changed_during_admission";
          throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
        }
        if (receipt.renewalFailed) {
          terminalRouteCategory = "lease_renewal_failed";
          throw new Error("Bifrost reliability v2 could not renew this turn's lease; the continuation was not sent.");
        }
        assertClassifierCurrent();
      }

      const route = createVirtualRoute({
        overrides: overrideFor(ctx),
        retryAlternate: async (currentRequest) => {
          if (!nativeFailoverEnabled(state.config.reliability)) return undefined;
          const boundary = autoBoundary ?? findAutoUserBoundary(ctx, currentRequest);
          const proof = boundary && nativeRetryProof(ctx, currentRequest, boundary);
          if (!boundary || !proof) { if (dispatchReceipt) dispatchReceipt.outcome = undefined; return undefined; }
          autoBoundary = boundary;
          correlationTurn = boundary.message;
          const settled = await settleNativeFailure(ctx, proof, dispatchReceipt);
          if (v2Active) dispatchReceipt = undefined;
          if (!settled || nativeRetryProof(ctx, currentRequest, boundary) !== proof) {
            throw new Error("Bifrost: native failover stopped; failed dispatch settlement or routing authority could not be confirmed.");
          }
          pendingAllowanceFailureBySession.delete(ctx.sessionManager);
          const pauseConfirmed = await confirmNativeInferredRate(ctx, currentRequest);
          if (!pauseConfirmed || nativeRetryProof(ctx, currentRequest, boundary) !== proof) {
            throw new Error("Bifrost: native failover stopped; provider pause or routing authority could not be confirmed.");
          }
          nativeSource = proof;
          const currentSignIn = await prepareSignInEligibility(ctx);
          assertNativeTransitionCurrent();
          turnSignInExclusions = new Set([...(proof.signInExclusions ?? []), ...(currentSignIn ?? [])]);
          const excluded = new Set(proof.attemptedModels);
          const resolved = resolveForTier(ctx, proof.requestedTier, undefined, false, undefined, turnSignInExclusions, excluded).resolution;
          const candidate = resolved.selected;
          const selectedTier = resolved.selectedTier ?? proof.requestedTier;
          if (!candidate || excluded.has(modelKey(candidate)) || (proof.explicitTier && selectedTier !== proof.requestedTier)) {
            throw new Error("Bifrost: No other eligible model for this turn. No alternate was sent for this retry. Review the failed turn. Run /bifrost inspect before resubmitting.");
          }
          nativeTransition = { ...proof, modelKey: modelKey(candidate), selectedTier, attemptedModels: [...excluded, modelKey(candidate)], signInExclusions: turnSignInExclusions };
          if (proof.nativeFailoverOrigin === undefined) throw new Error("Bifrost: native failover origin is unavailable; no alternate was sent.");
          activeRouteOrigin = proof.nativeFailoverOrigin;
          activeRouteTier = selectedTier;
          activeRouteRequestedTier = proof.requestedTier;
          activeRouteExplicitTier = proof.explicitTier;
          return candidate;
        },
        fallback: () => routeFailure?.explicitBoundary === true || v2Active ? undefined : lastDispatchedPhysical(ctx) ?? (state.config.default !== undefined && state.config.default.length > 0 ? resolveForTier(ctx, state.config.default, undefined, false, undefined, turnSignInExclusions).resolution.selected : undefined),
        sticky: () => routeFailure?.explicitBoundary === true || v2Active ? undefined : lastDispatchedPhysical(ctx),
        select: async (prompt, forcedTier, signal) => {
          let activeRecoveryToken: AllowanceRetryToken | undefined;
          dispatchRecoveryToken = undefined;
          let recoveryRuleTier: string | undefined;
          if (request.reason === "user" && autoBoundary) {
            const prepared = allowanceRetryBySession.get(ctx.sessionManager);
            const cancelled = allowanceRetryCancelledBySession.get(ctx.sessionManager);
            const token = currentAllowanceRetry(ctx, autoBoundary);
            if (token && (forcedTier === undefined || forcedTier.length === 0 || forcedTier === token.requestedTier)) {
              const ruleTarget = token.explicitTier ? undefined : getPipeline(ctx).matchRule(prompt);
              recoveryRuleTier = ruleTarget !== undefined && ruleTarget.includes("/") ? ruleTarget : undefined;
              if (recoveryRuleTier === undefined) {
                activeRecoveryToken = token;
                dispatchRecoveryToken = token;
                allowanceRetryBySession.delete(ctx.sessionManager);
                allowanceRetryAttemptBySession.set(ctx.sessionManager, token);
                debugLifecycle("reliability", "allowance_retry_consumed", ctx.sessionManager, token.userMessage.deref(), {
                  model: token.candidateKey,
                  tier: token.requestedTier,
                  reason: "internal_user_generation",
                });
              } else {
                clearAllowanceRetry(ctx.sessionManager, "explicit_rule_matched");
                forcedTier = recoveryRuleTier;
              }
            } else if (token && hasText(forcedTier)) {
              clearAllowanceRetry(ctx.sessionManager, "explicit_tier_override");
              terminalRouteCategory = "allowance_retry_tier_changed";
              throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the requested tier changed; no model was dispatched.");
            } else if (matchesPreparedAllowanceBoundary([prepared, cancelled], autoBoundary)) {
              terminalRouteCategory = "allowance_retry_boundary_changed";
              throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
            }
          } else if (request.reason === "user" && hasText(forcedTier)) {
            clearAllowanceRetry(ctx.sessionManager, "explicit_tier_override");
          }
          activeRouteOrigin = activeRecoveryToken ? "recovery" : hasText(forcedTier) ? "explicit_tier" : "automatic";
          if (routingPolicyInvalid(state)) {
            terminalRouteCategory = "routing_policy_invalid";
            const tier = state.config.default ?? "default";
            routeFailure = {
              tier,
              pool: state.config.models?.[tier],
              explicitBoundary: true,
              message: "Bifrost Auto is blocked by invalid routing policy config; fix it and run /bifrost reload",
            };
            throw new Error(routeFailure.message);
          }
          if (bifrostInactive(state)) {
            terminalRouteCategory = "disabled_or_pinned";
            throw new Error("Bifrost: virtual auto is disabled or pinned; select a physical model");
          }
          if (!activeRecoveryToken && classifierEnablementFor(ctx).enabled && shouldRefreshRegistry(state, Date.now(), REGISTRY_REFRESH_TTL_MS)) {
            try {
              const outcome = await waitForRegistryRefresh(
                (refreshSignal) => ctx.modelRegistry.refresh(refreshSignal ? { signal: refreshSignal } : undefined),
                signal,
                (result) => updateRegistryInventoryEvidence(state, ctx, result),
              );
              if (outcome === "aborted") {
                terminalRouteCategory = "request_cancelled";
                updateRegistryInventoryEvidence(state, ctx);
                throw new Error("Bifrost: model registry refresh aborted");
              }
              state.lastRegistryRefreshAt = Date.now();
              state.forceRegistryRefresh = false;
              discardAllClassifierPipelines();
            } catch (error) {
              updateRegistryInventoryEvidence(state, ctx);
              if (signalAborted(signal)) {
                terminalRouteCategory = "request_cancelled";
                throw error;
              }
              debug("virtual", "registry.refresh.error", { category: "registry_refresh_failure" });
            }
            // The refresh can make a configured provider selectable for the
            // first time, and the answer cached before it covered the pools as
            // they were. Ask again before those pools can pick it. This runs
            // outside the refresh catch: a preparation failure must stop the
            // turn, never become a dispatch with no completed check.
            turnSignInExclusions = await prepareSignInEligibility(ctx);
          }
          if (bifrostInactive(state)) {
            terminalRouteCategory = "disabled_or_pinned";
            throw new Error("Bifrost: virtual auto was disabled or pinned during routing; select a physical model");
          }
          const classificationConfig = state.config;
          const contextualDecision = conversationContext.eligibleForDecision(ctx, request);
          const cacheEligible = classifierCacheEnabled(classificationConfig, effectiveBackendOf(classificationConfig, detectionEngine).backend, contextualDecision);
          debugLifecycle("classifier-context", "cache_policy", ctx.sessionManager, correlationTurn, {
            request_correlation_id: requestCorrelationId ?? null, eligible: cacheEligible, reason: contextualDecision ? "contextual_decision" : "prompt_only_policy",
          });
          const classificationGeneration = state.configGeneration ?? 0;
          const classifierSession = classifierSessionFor(ctx.sessionManager);
          const classifierGeneration = classifierSession.generation;
          const classifierWasEnabled = classifierEnablementFor(ctx).enabled;
          classifierDispatchGeneration = classifierGeneration;
          classifierDispatchSession = classifierSession;
          classifierDispatchGuardEnabled = classifierWasEnabled;
          let classification: ClassificationResult = activeRecoveryToken
            ? { kind: "fallback", tier: activeRecoveryToken.requestedTier }
            : recoveryRuleTier !== undefined
              ? { kind: "classified", tier: recoveryRuleTier, source: "regex" }
              : forcedTier !== undefined && forcedTier.length > 0
            ? { kind: "classified", tier: forcedTier, source: "inline" }
            : await withDebugRequest(requestCorrelationId, () => {
                contextualRoute = conversationContext.forRoute(ctx, request, autoBoundary, requestCorrelationId);
                return classifyForSession(ctx, prompt, signal, {
      cacheEligible,
      ...(contextualRoute === undefined ? {} : { directContext: contextualRoute }),
    });
              });
          assertClassifierCurrent();
          if (contextualRoute && classification.classificationOutcome === "aborted") {
            terminalRouteCategory = "request_cancelled";
            throw new Error("Bifrost: route aborted");
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            terminalRouteCategory = "classifier_state_changed";
            throw new Error("Bifrost classifier settings changed during routing; no model was dispatched. Resubmit after repair.");
          }
          if (!signalAborted(signal)) reportClassifierAttempt(ctx, classification, correlationTurn, requestCorrelationId);
          const verifiedBootstrapConfig = bootstrapVerifiedSelectionConfig(ctx);
          const bootstrapFallbackTier = verifiedBootstrapConfig?.default ?? state.config.default;
          if (classification.kind === "unclassified" && (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || verifiedBootstrapConfig !== undefined)
            && hasText(bootstrapFallbackTier)) {
            classification = { kind: "fallback", tier: bootstrapFallbackTier, ...(classification.classifierAttempt ? { classifierAttempt: classification.classifierAttempt } : {}) };
          }
          if (signalAborted(signal)) {
            terminalRouteCategory = "request_cancelled";
            throw new Error("Bifrost: route aborted");
          }
          if (bifrostInactive(state)) {
            terminalRouteCategory = "disabled_or_pinned";
            throw new Error("Bifrost: virtual auto was disabled or pinned during routing; select a physical model");
          }
          if (classification.kind !== "unclassified" && classification.tier.includes("/")) {
            activeRouteOrigin = "explicit_model";
          }
          if (!hasText(forcedTier) && state.config !== classificationConfig) {
            terminalRouteCategory = "config_changed_during_route";
            throw new Error("Bifrost: configuration changed during routing; retry the turn");
          }
          if (classification.kind === "unclassified") {
          if (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config)) {
              routeFailure = { tier: "default", pool: state.config.models?.[state.config.default ?? "default"], explicitBoundary: true };
            }
            terminalRouteCategory = "unclassified_request";
            throw new Error("Bifrost: no configured tier for virtual request");
          }
          const classifierIdentity = classification.kind === "classified" && classification.judgment
            ? { classifierBackend: classification.judgment.backend, classifierModel: classification.judgment.model }
            : {};
          // Resolve from current config on every attempt. A registry refresh
          // may overlap /bifrost reload, so options cannot be captured ahead.
          let routeStart = performance.now();
          const affinityMode = resolvePiAffinityMode(
            state.config.affinity?.mode,
            bifrostInactive(state) ? "physical" : "auto",
          );
          const affinity: AffinityRoutingContext = {
            intrinsicOrigin: activeRouteOrigin,
            effectiveMode: affinityMode.mode,
            modeSource: affinityMode.source,
            ...(activeRouteOrigin === "automatic" && affinityStore ? (() => { const anchor = affinityAnchor(ctx); return anchor ? { anchor } : {}; })() : {}),
          };
          let recoveryResolution = activeRecoveryToken
            ? resolveAllowanceAlternative(ctx, activeRecoveryToken.requestedTier, activeRecoveryToken.failedModelKey, activeRecoveryToken.randomValue, activeRecoveryToken.explicitTier, turnSignInExclusions)
            : undefined;
          if (activeRecoveryToken && !recoveryResolution) {
            terminalRouteCategory = "allowance_retry_candidate_unavailable";
            debugLifecycle("reliability", "allowance_retry_cancelled", ctx.sessionManager, activeRecoveryToken.userMessage.deref(), {
              model: activeRecoveryToken.candidateKey,
              tier: activeRecoveryToken.requestedTier,
              reason: "candidate_unavailable",
            });
            throw new Error("Bifrost: the prepared usage-limit retry has no eligible configured model now; no model was dispatched. The failed turn was not replayed.");
          }
          dimoutGeneration = freshDimoutGeneration(classification, classificationConfig, classificationGeneration, hasText(forcedTier) || verifiedBootstrapConfig !== undefined || activeRecoveryToken !== undefined || !dimoutInputMatches(dimoutInput, prompt, classificationGeneration, autoBoundary));
          let attempt = recoveryResolution?.attempt ?? resolveForTier(ctx, classification.tier, affinity, false, undefined, turnSignInExclusions, undefined, dimoutGeneration);
          let routingDurationMs = +(performance.now() - routeStart).toFixed(3);
          let resolved = attempt.resolution;
          if (!activeRecoveryToken && !resolved.selected && resolved.primary.candidates.length === 0) {
            // Registry merge can lag the first request; one bounded refresh + re-resolve.
            try {
              const outcome = await waitForRegistryRefresh(
                (refreshSignal) => ctx.modelRegistry.refresh(refreshSignal ? { signal: refreshSignal } : undefined),
                signal,
                (result) => updateRegistryInventoryEvidence(state, ctx, result),
              );
              if (outcome === "aborted") {
                updateRegistryInventoryEvidence(state, ctx);
                throw new Error("Bifrost: model registry refresh aborted");
              }
              state.lastRegistryRefreshAt = Date.now();
              state.forceRegistryRefresh = false;
              discardAllClassifierPipelines();
            } catch (error) {
              updateRegistryInventoryEvidence(state, ctx);
              if (signalAborted(signal)) throw error;
              debug("virtual", "registry.refresh.error", { category: "registry_refresh_failure" });
            }
            // An empty pool can become selectable only because of this
            // refresh, so the pre-refresh sign-in answer cannot cover it. A
            // failed preparation stops the turn instead of selecting from an
            // unchecked pool.
            turnSignInExclusions = await prepareSignInEligibility(ctx);
            routeStart = performance.now();
            assertDimoutCurrent();
            attempt = resolveForTier(ctx, classification.tier, affinity, false, undefined, turnSignInExclusions, undefined, dimoutGeneration);
            routingDurationMs += +(performance.now() - routeStart).toFixed(3);
            resolved = attempt.resolution;
          }
          dimoutObservations.update(ctx, dimoutGeneration, resolved.requestedTier, resolved.primary.dimout,
            () => dimoutGenerationCurrent(dimoutGeneration, signal) && dimoutGenerationCurrent(dimoutGeneration, ctx.signal)
              && autoBoundary !== undefined && autoBoundaryStillActive(ctx, autoBoundary)
              && state.dimoutPolicy?.mode === "observe" && !routingPolicyInvalid(state),
            state.config.dimoutWidget);
          dimoutGeneration = resolved.primary.dimout?.status === "preferred" ? dimoutGeneration : undefined;
          if (state.config.debug?.enabled === true) {
            debugLifecycle("virtual", "route_decision", ctx.sessionManager, correlationTurn, {
              request_correlation_id: requestCorrelationId ?? null,
              decision: buildRouteDecisionSummary(classification, attempt),
              routingDurationMs,
            });
          }
          const model = resolved.selected;
          if (!model) {
            state.forceRegistryRefresh = true;
            const lastPhysical = request.reason === "user" && !v2Active ? lastDispatchedPhysical(ctx) : undefined;
            const configuredLastModel = lastPhysical && [...resolved.primary.candidates, ...(resolved.fallback?.candidates ?? [])]
              .some((candidate) => modelKey(candidate) === modelKey(lastPhysical));
            const blockedStickyModel: boolean = lastPhysical !== undefined && state.config.reliability?.enabled !== false
              && state.config.reliability?.cooldownOnAllowanceExhausted !== false
              && hasActiveAllowanceCooldown(state.reliabilityStore.getState(), modelKey(lastPhysical), Date.now());
            const turnSignInExclusion = signInExclusionFor(ctx, turnSignInExclusions);
            routeFailure = {
              tier: classification.tier,
              pool: state.config.models?.[classification.tier],
              reason: resolved.fallbackReason,
              skipped: resolved.skipped,
              reserveExcluded: reserveExclusionSummary(resolved),
              // A dead provider the sign-in check excluded must not be revived by
              // the keep-last-model path: that path exists to reuse a working
              // model, not to re-send a request the filter just ruled out.
              explicitBoundary: activeRecoveryToken !== undefined || resolved.explicitBoundary === true || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || v2Active || blockedStickyModel
                || (lastPhysical !== undefined && configuredLastModel !== true)
                || (lastPhysical !== undefined && !lastModelFallbackAllowed({
                  lastPhysical,
                  candidates: [...resolved.primary.candidates, ...(resolved.fallback?.candidates ?? [])],
                  // The same evidence the selection above used: a slow classifier
                  // can put the turn past the cache TTL, and reading the clock here
                  // would then revive the provider this turn already excluded.
                  ...(turnSignInExclusion === undefined ? {} : { excludedBySignIn: turnSignInExclusion }),
                })),
              ...(blockedStickyModel ? {
                message: `Bifrost: the last dispatched model is on an active model-only allowance cooldown and no configured alternative resolved for tier ${classification.tier}; no model was dispatched.`,
              } : {}),
            };
            if (activeRecoveryToken) {
              routeFailure.message = "Bifrost: the prepared allowance retry no longer has an eligible configured model; no model was dispatched. The failed turn was not replayed.";
              debugLifecycle("reliability", "allowance_retry_cancelled", ctx.sessionManager, activeRecoveryToken.userMessage.deref(), {
                model: activeRecoveryToken.candidateKey,
                tier: activeRecoveryToken.requestedTier,
                reason: "candidate_unavailable",
              });
            }
            debug("virtual", "fail", { tier: classification.tier, reason: resolved.fallbackReason, pool: routeFailure.pool, skipped: resolved.skipped });
            debugLifecycle("virtual", "no_route", ctx.sessionManager, correlationTurn, {
              request_correlation_id: requestCorrelationId ?? null,
              reason: requestReason,
              tier: classification.tier,
              category: resolved.fallbackReason ?? "no_eligible_model",
              reliabilityMode: v2Active ? "reliability_v2" : "reliability_v1",
            });
            return undefined;
          }
          activeRouteTier = resolved.selectedTier ?? classification.tier;
          activeRouteRequestedTier = classification.tier;
          activeRouteExplicitTier = activeRecoveryToken?.explicitTier ?? (activeRouteOrigin === "explicit_tier");
          if (bifrostInactive(state)) throw new Error("Bifrost: virtual auto was disabled or pinned during routing; select a physical model");
          debug("virtual", "select", { tier: classification.tier, model: modelKey(model), source: classification.kind === "classified" ? classification.source : "fallback", ...classifierIdentity, skipped: resolved.skipped, routingDurationMs });
          debugLifecycle("virtual", "selected", ctx.sessionManager, correlationTurn, {
            request_correlation_id: requestCorrelationId ?? null,
            reason: requestReason,
            model: modelKey(model),
            tier: activeRouteTier,
            origin: activeRouteOrigin,
            source: classification.kind === "classified" ? classification.source : "fallback",
            reliabilityMode: v2Active ? "reliability_v2" : "reliability_v1",
          });
          if (request.reason === "user" && autoBoundary) {
            const { message: _userMessage, ...routeBoundary } = autoBoundary;
            recordAutoRouteProof(ctx.sessionManager, {
              ...routeBoundary,
              userMessage: new WeakRef(autoBoundary.message),
              modelKey: modelKey(model),
              requestedTier: classification.tier,
              selectedTier: activeRouteTier,
              explicitTier: activeRouteExplicitTier,
              ...(activeRouteOrigin === "automatic" || activeRouteOrigin === "explicit_tier"
                ? { nativeFailoverOrigin: activeRouteOrigin, attemptedModels: [modelKey(model)], signInExclusions: turnSignInExclusions } : {}),
            });
          }
          if (activeRecoveryToken) {
            debugLifecycle("reliability", "allowance_retry_selected", ctx.sessionManager, activeRecoveryToken.userMessage.deref(), {
              model: modelKey(model),
              tier: activeRouteTier,
              reason: modelKey(model) === activeRecoveryToken.candidateKey ? "prepared_candidate" : "revalidated_alternative",
            });
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            terminalRouteCategory = "classifier_state_changed";
            throw new Error("Bifrost classifier settings changed during routing; no model was dispatched. Resubmit after repair.");
          }
          assertClassifierCurrent();
          saveClassifierDecision(prompt, classification, cacheEligible);
          const dimoutDetail = dimoutRouteDetail(resolved);
          const classificationLabel = activeRecoveryToken
            ? "allowance recovery"
            : autoRouteClassificationLabel(classification, state.config.classifier?.fallback);
          log(ctx, `Bifrost auto: ${activeRouteTier} → ${modelKey(model)} (${classificationLabel}${resolved.fallbackReason ? `; ${resolved.fallbackReason}` : ""}${resolved.skipped.length > 0 ? `; ${resolved.skipped.length} skipped: ${resolved.skipped.map((s) => s.key).join(", ")}` : ""}${dimoutDetail ? `; ${dimoutDetail}` : ""})`);
          return model;
        },
        onDispatch: (model, thinkingLevel, intent) => {
          assertDimoutCurrent();
          if (v2Active && request.reason !== "user") assertContinuationReceipt();
          assertNativeTransitionCurrent();
          assertClassifierCurrent();
          const key = modelKey(model);
          if (nativeTransition && nativeSource !== undefined) {
            recordAutoRouteProof(ctx.sessionManager, nativeTransition);
            log(ctx, `Bifrost: Pi retry selected ${key} after ${nativeSource.modelKey} failed.`, "warning");
          }
          debugLifecycle("virtual", "dispatch", ctx.sessionManager, correlationTurn, {
            request_correlation_id: requestCorrelationId ?? null,
            model: key,
            reason: requestReason,
            intent,
            reliabilityMode: v2Active ? "reliability_v2" : "reliability_v1",
          });
          if (v2Active) {
            debug("virtual", "dispatch", { model: key, thinkingLevel, reliabilityStateVersion: 2 });
            const retry = allowanceRetryAttemptBySession.get(ctx.sessionManager);
            if (activeRouteOrigin === "recovery" && retry) {
              const failureLabel = retry.failureCategory === "billing_denied" ? "billing was denied" : "usage limit reached";
              log(ctx, `Bifrost: ${failureLabel} for ${retry.failedModelKey}; retrying once with ${key} (${activeRouteTier ?? retry.selectedTier}).`, "warning");
            }
            return;
          }
          ownership.claim(key, intent, (trial) => debug("virtual", "trial", { model: key, allowed: trial.allowed, claimed: trial.claimed }));
          const retry = allowanceRetryAttemptBySession.get(ctx.sessionManager);
          if (activeRouteOrigin === "recovery" && retry) {
            const failureLabel = retry.failureCategory === "billing_denied" ? "billing was denied" : "usage limit reached";
            log(ctx, `Bifrost: ${failureLabel} for ${retry.failedModelKey}; retrying once with ${key} (${activeRouteTier ?? retry.selectedTier}).`, "warning");
          }
          debug("virtual", "dispatch", { model: key, thinkingLevel });
        },
        beforeDispatch: async (model, currentRequest) => {
          assertDimoutCurrent();
          assertClassifierCurrent();
          assertNativeTransitionCurrent();
          if (dispatchRecoveryToken) {
            const recoveryUser = dispatchRecoveryToken.userMessage.deref();
            if (!recoveryUser || !allowanceRetryBoundaryStillSafe(ctx, dispatchRecoveryToken, recoveryUser)) {
              terminalRouteCategory = "allowance_retry_boundary_changed";
              throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
            }
          }
          if (!v2Active) {
            await prepareV1Dispatch(model, currentRequest);
            return;
          }
          const boundary = autoBoundary;
          const store = state.reliabilityV2Store;
          if (!boundary || !store || currentRequest.reason === "direct") {
            terminalRouteCategory = currentRequest.reason === "direct" ? "direct_unsupported" : "dispatch_boundary_unavailable";
            throw new Error("Bifrost reliability v2 requires a proven Auto user-turn receipt; direct dispatch is unsupported.");
          }
          if (!autoBoundaryStillActive(ctx, boundary)) {
            terminalRouteCategory = "boundary_changed";
            throw new Error("Bifrost Auto boundary changed before admission; the turn was not sent.");
          }
          if (currentRequest.reason === "user" || nativeTransition) {
            await admitNewV2Receipt(model, boundary, store);
          } else {
            await renewOwnedV2Receipt(model, boundary);
          }
        },
        onDispatchFailed: async (model) => {
          const key = modelKey(model);
          debug("virtual", "dispatch.release", { model: key });
          if (v2Active) {
            if (dispatchReceipt) {
              if (dispatchReceipt.providerTrialClaim) {
                try { await finishProviderDispatch(ctx, key, undefined, false, dispatchReceipt.providerTrialClaim); }
                catch { log(ctx, `Bifrost could not confirm recovery-trial release for provider ${model.provider}.`, "warning"); }
                dispatchReceipt.providerTrialClaim = undefined;
              }
              await settleV2Receipt(ctx, dispatchReceipt, "cancelled");
            }
            dispatchReceipt = undefined;
            return;
          }
          try { await finishProviderDispatch(ctx, key, undefined, false); }
          catch { log(ctx, `Bifrost could not confirm recovery-trial release for provider ${model.provider}.`, "warning"); }
          // Release only the bookkeeping this dispatch owns.
          if ((nativeTransition || dimoutGeneration !== undefined) && autoBoundary) pendingAffinity(ctx.sessionManager)?.delete(autoBoundary.entryId);
          ownership.fail(key);
        },
        onDegrade: (model) => {
          const detail = routeFailure ? poolProblem(routeFailure.tier, routeFailure.pool, routeFailure.skipped) : "no configured model resolved";
          debug("virtual", "degrade", { model: modelKey(model), tier: routeFailure?.tier });
          log(ctx, `Bifrost: keeping ${modelKey(model)} (last dispatched) — ${detail}`, "warning");
        },
        routeError: (detail) => {
          const failureMessage = routeFailure?.message;
          if (failureMessage !== undefined && failureMessage.length > 0) return new Error(failureMessage);
          if (!routeFailure) return new Error(`Bifrost: ${detail}`);
          const problem = noModelError(routeFailure.tier, routeFailure.pool, routeFailure.reason, routeFailure.skipped, routeFailure.reserveExcluded);
          return new Error(problem);
        },
      });
      try {
        return await route(request);
      } catch (error) {
        debugLifecycle("virtual", "route_rejected", ctx.sessionManager, correlationTurn, {
          request_correlation_id: requestCorrelationId ?? null,
          reason: requestReason,
          category: routeFailure?.explicitBoundary === true ? "policy_no_route" : routeFailure ? "model_unavailable" : terminalRouteCategory ?? "route_exception",
          reliabilityMode: v2Active ? "reliability_v2" : "reliability_v1",
        });
        throw error;
      } finally {
        conversationContext.releaseRoute(ctx.sessionManager, contextualRoute);
      }
    },
  });

  const handleCommand = createCommandRouter(state);

  // Agent-facing configuration tool. The companion `configure-bifrost` skill
  // teaches the agent how to compose a policy from the user's goal; this tool
  // owns inspection, validation, offline preview, and the approved write.
  if (typeof pi.registerTool === "function") {
    const configTool = createBifrostConfigTool({
      extensionDir,
      reload: (ctx) => reloadBifrostConfig(state, ctx),
      dimoutObservation: (ctx) => {
        const diagnostics = state.getAllowanceDiagnostics?.() ?? [];
        const { dimout } = inspectDimoutFields(state.dimoutPolicy, state.economicPolicy, state.economicSnapshot, Date.now(), diagnostics);
        const report = { ...dimoutObservations.inspect(ctx, state.configGeneration ?? 0) };
        defineOptionalValue(report, "rules", dimout?.rules);
        return report;
      },
      loadedEconomics: () => state.economicPolicyValid === false
        ? { configured: true, spendCap: false, mode: "invalid" }
        : summarizeEconomicConfig(state.config),
      // Opt-in live check for the configuration tool. `probe.ts` owns the
      // transport; this adapter only maps catalog keys to models and back, so
      // core policy never sends a provider request on its own.
      probeModels: async (models, ctx, signal) => {
        const wanted = new Set(models);
        const targets = ctx.modelRegistry.getAll()
          .filter((model) => wanted.has(`${model.provider}/${model.id}`));
        if (targets.length === 0) return [];
        // The check authorizes only the primary probe: an empty streamed answer
        // is reported as an error instead of falling back to a session-backed prompt.
        // Its results stay out of the init cache: they answer a narrower
        // question, and `/bifrost init` must not inherit a failure for an hour.
        const { results } = await runProbe(ctx, {
          ...probeOptionsFromConfig(state.config.probe),
          models: targets,
          ...(signal === undefined ? {} : { signal }),
          sessionFallback: false,
          persist: false,
        });
        return results.map((result) => ({
          model: `${result.provider}/${result.model}`,
          status: result.status,
          ...(result.error !== undefined && result.error.length > 0 ? { reason: result.error } : {}),
        }));
      },
      classifierRuntime: (targetConfig, ctx) => {
        const sessionOverride = classifierSessionFor(ctx.sessionManager).override;
        const projectedEnabled = targetConfig.classifier?.enabled !== false;
        const diskState = loadRuntimeState(runtimeStatePath(process.cwd()), {
          enabled: state.enabled, pinned: false, classifierEnabled: projectedEnabled, classifierSource: "configuration",
        });
        const projection = resolveClassifierEnablement(
          projectedEnabled,
          diskState.legacyClassifierEnabled,
          sessionOverride,
          diskState.runtimeStateIssue,
        );
        const activeEnabled = state.config.classifier?.enabled !== false;
        const actual = resolveClassifierEnablement(
          activeEnabled,
          state.legacyClassifierEnabled,
          sessionOverride,
          state.classifierRuntimeStateIssue,
        );
        const runtimeReport = {
          enabled: projection.enabled,
          configuredEnabled: projectedEnabled,
          source: projection.source,
          backend: state.effectiveClassifierBackend(targetConfig, ctx).backend,
          criteriaTiers: Object.keys(targetConfig.classifier?.criteria ?? {}),
          ...(projection.legacyConflict ? { legacyConflict: projection.legacyConflict } : {}),
          ...(projection.runtimeStateIssue ? { runtimeStateIssue: projection.runtimeStateIssue } : {}),
          actual: {
            enabled: actual.enabled,
            configuredEnabled: activeEnabled,
            source: actual.source,
            backend: state.effectiveClassifierBackend(state.config, ctx).backend,
            criteriaTiers: Object.keys(state.config.classifier?.criteria ?? {}),
            ...(actual.legacyConflict ? { legacyConflict: actual.legacyConflict } : {}),
            ...(actual.runtimeStateIssue ? { runtimeStateIssue: actual.runtimeStateIssue } : {}),
          },
          loadedConfigDigest: configAgentConfigDigest(state.config),
        };
        defineOptionalValue(runtimeReport, "configGeneration", state.configGeneration);
        const diskStateReport: { enabled: boolean } = { enabled: diskState.enabled };
        defineOptionalValue(diskStateReport, "legacyClassifierEnabled", diskState.legacyClassifierEnabled);
        defineOptionalValue(diskStateReport, "runtimeStateIssue", diskState.runtimeStateIssue);
        defineOptionalValue(runtimeReport, "diskState", diskStateReport);
        return runtimeReport;
      },
      render: reportText,
    });
    pi.registerTool({ ...configTool, renderResult: renderConfigAgentResult });
    pi.registerTool(createDiagnosticsTool(state, {
      signInEntry: ctx => signInEligibilityBySession.get(ctx.sessionManager),
      signInTtlMs: SIGN_IN_ELIGIBILITY_TTL_MS,
      bootstrapActive: ctx => autoBootstrapBySession.has(ctx.sessionManager),
      classifierSession: ctx => classifierSessions.get(ctx.sessionManager),
    }));

  }

  pi.registerCommand("bifrost", {
    description: "Bifrost model router control",
    getArgumentCompletions: getBifrostCommandCompletions,
    handler: (args, ctx) => runBifrostCommand(args, ctx, handleCommand),
  });

  pi.on("session_start", async (_event, ctx) => {
    conversationContext.invalidate(ctx.sessionManager, "session_start");
    v2Receipts.advanceBranch(ctx.sessionManager);
    // Native RPC can bind the same replacement twice; do not cancel its startup read.
    const activateAllowance = allowanceSession !== ctx.sessionManager;
    allowanceSession = ctx.sessionManager;
    if (activateAllowance) retireAllowanceBinding();
    const activationEpoch = allowanceEpoch;
    dimoutObservations.reset(ctx.sessionManager);
    dimoutInputs.delete(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    classifierSessionFor(ctx.sessionManager);
    advanceAutoBootstrapLifecycle(ctx.sessionManager, false, ctx);
    cancelAutoBootstrap(ctx.sessionManager, ctx);
    const branch = ctx.sessionManager.getBranch();
    const branchLength = branch.length;
    const branchHeadId = branch.at(-1)?.id;
    const lifecycle = autoBootstrapLifecycleBySession.get(ctx.sessionManager) ?? 0;
    await cleanupProviderTrials(ctx.sessionManager);
    clearAllowanceRetry(ctx.sessionManager, "session_start");
    const classifierRuntime = classifierEnablementFor(ctx);
    if (classifierRuntime.legacyConflict && ctx.hasUI) {
      const conflict = classifierRuntime.legacyConflict;
      const message = conflict.configured
        ? "Classifier paused: legacy classifierEnabled=false conflicts with classifier.enabled=true. /bifrost classifier on or off affects only this session. To resume configured behavior after restart, back up .pi/bifrost-state.json, remove only classifierEnabled, then run /bifrost reload."
        : "Classifier stays disabled: classifier.enabled=false overrides legacy classifierEnabled=true. Run /bifrost classifier on only if you want to enable it for this session.";
      ctx.ui.notify(message, "warning");
    }
    if (classifierRuntime.runtimeStateIssue && ctx.hasUI) {
      ctx.ui.notify("Classifier is paused because .pi/bifrost-state.json is unreadable or invalid. Repair it as a JSON object with boolean enabled and classifierEnabled fields if present, then run /bifrost reload.", "warning");
    }
    debugLifecycle("bifrost", "session_start", ctx.sessionManager, undefined, { reliabilityMode: reliabilityV2Enabled() ? "reliability_v2" : "reliability_v1" });
    classifierNoticeStates.delete(ctx.sessionManager);
    overrideFor(ctx).clear();
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityV2Enabled()) await cleanupV2Receipts(ctx.sessionManager);
    syncBifrostModeStatus(ctx, state);
    clearBifrostWidgets(ctx);
    const currentBranch = ctx.sessionManager.getBranch();
    if (lifecycle === (autoBootstrapLifecycleBySession.get(ctx.sessionManager) ?? 0)
      && currentBranch.length === branchLength && currentBranch.at(-1)?.id === branchHeadId) {
      startAutoBootstrap(ctx);
    }
    if (activateAllowance && activationEpoch === allowanceEpoch) startAllowanceAcquisition(ctx, true);
  });

  pi.on("session_before_tree", async (_event, ctx) => {
    conversationContext.invalidate(ctx.sessionManager, "branch_changed");
    v2Receipts.advanceBranch(ctx.sessionManager);
    retireAllowanceBinding();
    dimoutObservations.reset(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    advanceAutoBootstrapLifecycle(ctx.sessionManager, false, ctx);
    cancelAutoBootstrap(ctx.sessionManager, ctx);
    await cleanupProviderTrials(ctx.sessionManager);
    clearAllowanceRetry(ctx.sessionManager, "branch_changed");
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityV2Enabled()) await cleanupV2Receipts(ctx.sessionManager);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    conversationContext.invalidate(ctx.sessionManager, "session_shutdown");
    allowanceSession = undefined;
    retireAllowanceBinding();
    dimoutObservations.reset(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    const classifierSession = classifierSessions.get(ctx.sessionManager);
    classifierSession?.controller.abort(new Error("Classifier session ended"));
    classifierSessions.delete(ctx.sessionManager);
    advanceAutoBootstrapLifecycle(ctx.sessionManager);
    cancelAutoBootstrap(ctx.sessionManager);
    await cleanupProviderTrials(ctx.sessionManager);
    clearAllowanceRetry(ctx.sessionManager, "session_shutdown");
    debugLifecycle("bifrost", "session_shutdown", ctx.sessionManager, undefined, { category: "session_cleanup" });
    classifierNoticeStates.delete(ctx.sessionManager);
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityV2Enabled()) await cleanupV2Receipts(ctx.sessionManager);
    await flushDebug();
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!allowanceActivityBySession.has(ctx.sessionManager)) {
      allowanceActivityBySession.set(ctx.sessionManager, { multipleUsers: false });
    }
  });

  pi.on("message_start", async (event, ctx) => {
    if (event.message.role !== "user") return;
    const activity = allowanceActivityBySession.get(ctx.sessionManager);
    if (!activity) return;
    if (activity.firstUser) activity.multipleUsers = true;
    else activity.firstUser = event.message;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (signalAborted(ctx.signal)) return;
    trackerFor(ctx).observe(event.messages, (model, message) => {
      const observedAt = Date.now();
      return normalizeFailureObservation({
        outcomeId: randomUUID(), modelKey: model, source: "runtime", observedAt,
        ...(typeof message.errorMessage === "string" ? { errorText: message.errorMessage } : {}),
      }, { now: observedAt });
    });
  });

  pi.on("turn_end", async (event, ctx) => {
    pendingInferredRateBySession.delete(ctx.sessionManager);
    if (signalAborted(ctx.signal)) return;
    const allowanceRetryEnabled = state.config.reliability?.enabled !== false
      && state.config.reliability?.cooldownOnAllowanceExhausted !== false
      && state.config.reliability?.retryOnAllowanceExhausted === true;
    if ((!reliabilityV2Enabled() && !affinityStore && !allowanceRetryEnabled && !providerCooldownsEnabled()) || event.message.role !== "assistant") return;
    const boundary = turnUserBoundary(ctx, event);
    if (!boundary) return;
    if (providerCooldownsEnabled() && event.message.stopReason === "error"
      && typeof event.message.provider === "string" && typeof event.message.model === "string"
      && typeof event.message.errorMessage === "string" && hasExplicit429StatusText(event.message.errorMessage)) {
      const observation = normalizeFailureObservation({ outcomeId: randomUUID(),
        modelKey: `${event.message.provider}/${event.message.model}`, source: "runtime", errorText: event.message.errorMessage });
      if (observation?.category === "rate_limit" && observation.categoryEvidence === "text_heuristic") pendingInferredRateBySession.set(ctx.sessionManager, {
        provider: event.message.provider, entryId: event.messageEntryId, configGeneration: state.configGeneration ?? 0,
      });
    }
    if (!reliabilityV2Enabled()) {
      const proof = pendingAffinity(ctx.sessionManager)?.get(boundary.entryId);
      if (proof && proof.userMessage.deref() === boundary.message && (event.message.stopReason === "stop" || event.message.stopReason === "length")) {
        proof.outcome = "success";
        proof.assistantEntryId = event.messageEntryId;
        proof.successObservedAt = Date.now();
      } else if (proof && proof.userMessage.deref() === boundary.message && event.message.stopReason === "toolUse") {
        proof.outcome = undefined;
        proof.assistantEntryId = undefined;
        proof.successObservedAt = undefined;
      } else if (proof && proof.userMessage.deref() === boundary.message) {
        proof.outcome = event.message.stopReason === "error" ? "failure" : "unknown";
        proof.assistantEntryId = undefined;
        proof.successObservedAt = undefined;
      }
      const provider = event.message.provider;
      const model = event.message.model;
      if ((allowanceRetryEnabled || providerCooldownsEnabled()) && event.message.stopReason === "error"
        && typeof provider === "string" && typeof model === "string") {
        const failedModelKey = `${provider}/${model}`;
        const eventErrorMessage: unknown = ownDataField(event.message, "errorMessage");
        const observation = normalizeFailureObservation({
          outcomeId: randomUUID(), modelKey: failedModelKey, source: "runtime", observedAt: Date.now(),
          ...(typeof eventErrorMessage === "string" ? { errorText: eventErrorMessage } : {}),
        });
        const allowanceEvidence = runtimeAllowanceEvidence(observation, {
          modelKey: failedModelKey, attribution: "legacy-terminal", now: Date.now(),
        });
        try { await finishProviderDispatch(ctx, failedModelKey, allowanceEvidence, false); }
        catch {
          setAllowanceRetryStopReason(ctx, "Provider cooldown could not be saved; no automatic retry was sent.");
          if (allowanceRetryEnabled && allowanceEvidence) return;
        }
        const routeProof = uniqueV1RouteProof(ctx, boundary, failedModelKey);
        if (routeProof && allowanceEvidence) {
          const safeFailure = isSideEffectFreeAllowanceFailure(ctx, event.message, event.messageEntryId, boundary,
            failedModelKey, event.toolResults, event.toolResultEntryIds);
          if (safeFailure !== undefined) pendingAllowanceFailureBySession.set(ctx.sessionManager, {
            sessionId: routeProof.sessionId,
            entryId: routeProof.entryId,
            userMessage: new WeakRef(boundary.message),
            branchEpoch: routeProof.branchEpoch,
            manualGeneration: routeProof.manualGeneration,
            configGeneration: routeProof.configGeneration,
            assistantEntryId: event.messageEntryId,
            assistantMessage: new WeakRef(event.message),
            failedModelKey,
            requestedTier: routeProof.requestedTier,
            selectedTier: routeProof.selectedTier,
            explicitTier: routeProof.explicitTier,
            observation: allowanceEvidence,
          });
          else {
            setAllowanceRetryStopReason(ctx, allowanceFailureStopReason(ctx, event, boundary, failedModelKey, allowanceEvidence.category));
          }
        }
      }
      if (providerCooldownsEnabled() && typeof provider === "string" && typeof model === "string"
        && (event.message.stopReason === "stop" || event.message.stopReason === "length" || event.message.stopReason === "toolUse")) {
        try { await finishProviderDispatch(ctx, `${provider}/${model}`, undefined, true); }
        catch { log(ctx, `Bifrost could not confirm recovery-trial settlement for provider ${provider}.`, "warning"); }
      }
      return;
    }
    const receipt = v2Receipts.find(ctx.sessionManager, boundary.entryId, boundary.message);
    if (!receipt) return;
    if (receipt.sessionId !== sessionHeaderId(ctx.sessionManager)
      || receipt.branchEpoch !== v2Receipts.forSession(ctx.sessionManager).branchEpoch) return;
    const assistantProvider = event.message.provider;
    const assistantModel = event.message.model;
    if (typeof assistantProvider !== "string" || typeof assistantModel !== "string"
      || `${assistantProvider}/${assistantModel}` !== receipt.modelKey) return;
    let providerObservation: ReturnType<typeof normalizeFailureObservation> | undefined;
    if (event.message.stopReason === "error") {
      receipt.outcome = "failure";
      receipt.assistantEntryId = undefined;
      receipt.successObservedAt = undefined;
      if (receipt.observationsEnabled || state.config.reliability?.cooldownOnAllowanceExhausted !== false || providerCooldownsEnabled()) {
        const errorText: unknown = ownDataField(event.message, "errorMessage");
        const observation = normalizeFailureObservation({
          outcomeId: receipt.outcomeId,
          modelKey: receipt.modelKey,
          source: "runtime",
          ...(typeof errorText === "string" ? { errorText } : {}),
        });
        receipt.failureObservation = receipt.observationsEnabled ? observation : undefined;
        receipt.allowanceEvidence = runtimeAllowanceEvidence(observation, {
          modelKey: receipt.modelKey, outcomeId: receipt.outcomeId,
          attribution: "legacy-terminal", now: Date.now(),
        });
        providerObservation = currentReceiptAllowance(ctx, receipt);
      }
      try { await finishProviderDispatch(ctx, receipt.modelKey, providerObservation, false, receipt.providerTrialClaim); }
      catch {
        setAllowanceRetryStopReason(ctx, "Provider cooldown could not be saved; no automatic retry was sent.");
        receipt.providerTrialClaim = undefined;
        return;
      }
      receipt.providerTrialClaim = undefined;
      debugLifecycle("reliability", "outcome_observed", ctx.sessionManager, boundary.message, {
        model: receipt.modelKey,
        outcome: "failure",
        source: "turn_end",
        ...(receipt.allowanceEvidence?.category === "allowance_exhausted" ? {
          category: "allowance_exhausted",
          evidence: receipt.allowanceEvidence.categoryEvidence,
          scope: "model-only",
        } : {}),
      });
    }
    else if (event.message.stopReason === "stop" || event.message.stopReason === "length") {
      receipt.outcome = "success";
      receipt.failureObservation = undefined;
      receipt.allowanceEvidence = undefined;
      receipt.assistantEntryId = event.messageEntryId;
      receipt.successObservedAt = Date.now();
      debugLifecycle("reliability", "outcome_observed", ctx.sessionManager, boundary.message, {
        model: receipt.modelKey,
        outcome: "success",
        source: "turn_end",
      });
      try { await finishProviderDispatch(ctx, receipt.modelKey, undefined, true, receipt.providerTrialClaim); }
      catch { log(ctx, `Bifrost could not confirm recovery-trial settlement for provider ${assistantProvider}.`, "warning"); }
      receipt.providerTrialClaim = undefined;
    }
    else if (event.message.stopReason === "toolUse") {
      receipt.outcome = undefined;
      receipt.assistantEntryId = undefined;
      receipt.successObservedAt = undefined;
      receipt.failureObservation = undefined;
      receipt.allowanceEvidence = undefined;
      debugLifecycle("reliability", "outcome_observed", ctx.sessionManager, boundary.message, {
        model: receipt.modelKey,
        outcome: "provisional",
        source: "turn_end",
      });
      await renewV2Receipt(ctx, receipt);
    }
    const allowanceEvidence = currentReceiptAllowance(ctx, receipt);
    if (allowanceRetryEnabled && event.message.stopReason === "error" && allowanceEvidence
      && (receipt.retryEligible || hasActiveAllowanceRetryAttempt(ctx, boundary, receipt.modelKey))) {
      const safeFailure = receipt.retryEligible && isSideEffectFreeAllowanceFailure(ctx, event.message, event.messageEntryId, boundary,
        receipt.modelKey, event.toolResults, event.toolResultEntryIds);
      if (safeFailure !== undefined && safeFailure !== false) pendingAllowanceFailureBySession.set(ctx.sessionManager, {
        sessionId: receipt.sessionId,
        entryId: receipt.userEntryId,
        userMessage: new WeakRef(boundary.message),
        branchEpoch: receipt.branchEpoch,
        manualGeneration: receipt.manualGeneration,
        configGeneration: receipt.configGeneration,
        assistantEntryId: event.messageEntryId,
        assistantMessage: new WeakRef(event.message),
        failedModelKey: receipt.modelKey,
        requestedTier: receipt.requestedTier,
        selectedTier: receipt.tier,
        explicitTier: receipt.explicitTier,
        observation: allowanceEvidence,
        receipt,
      });
      else {
        setAllowanceRetryStopReason(ctx, allowanceFailureStopReason(ctx, event, boundary, receipt.modelKey, allowanceEvidence.category));
      }
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    conversationContext.remember(ctx, event);
    const inferredRate = pendingInferredRateBySession.get(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    if (inferredRate && event.outcome === "error" && !signalAborted(ctx.signal) && providerCooldownsEnabled()
      && inferredRate.configGeneration === (state.configGeneration ?? 0)
      && event.context.contextEntries.some((entry) => entry.sourceEntry.id === inferredRate.entryId
        && entry.messages.some((message) => message.role === "assistant" && message.stopReason === "error"))) {
      await persistInferredRatePause(ctx, inferredRate.provider);
    }
    const pending = pendingAllowanceFailureBySession.get(ctx.sessionManager);
    if (!pending) return;
    pendingAllowanceFailureBySession.delete(ctx.sessionManager);
    const retry = await retryAllowanceFailure(ctx, pending, event);
    if (retry) return retry;
    return;
  });

  pi.on("agent_settled", async (_event, ctx) => {
    conversationContext.settle(ctx, _event.aborted);
    dimoutInputs.delete(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    const settled = trackerFor(ctx).settle();
    clearAllowanceRetry(ctx.sessionManager, "agent_settled");
    // Clear at settle, not agent_end: agent_end handlers can queue fresh work
    // whose input-prepared tiers are still pending. Queued user input drains
    // before agent_end, so anything left here was abandoned.
    overrideFor(ctx).clear();
    if (reliabilityV2Enabled()) {
      const owner = v2Receipts.forSession(ctx.sessionManager);
      for (const receipt of Array.from(owner.receipts.values())) {
        const stale = receipt.sessionId !== sessionHeaderId(ctx.sessionManager)
          || receipt.branchEpoch !== owner.branchEpoch
          || receipt.manualGeneration !== owner.manualGeneration;
        await settleV2Receipt(ctx, receipt, stale || signalAborted(ctx.signal) ? "cancelled" : receipt.outcome ?? "cancelled");
      }
      await cleanupProviderTrials(ctx.sessionManager);
      return;
    }
    if (affinityStore) {
      const pending = pendingAffinity(ctx.sessionManager);
      if (pending) {
        for (const proof of pending.values()) promotePendingAffinity(ctx, proof);
        pending.clear();
      }
    }
    await cleanupProviderTrials(ctx.sessionManager);
    if (settled.length === 0) return;
    if (!state.enabled || state.config.reliability?.enabled === false) {
      // Policy off mid-run: still resolve claimed trials so models never wedge.
      for (const outcome of settled) state.reliabilityStore.abandonTrial(outcome.model);
      return;
    }
    // Only explicit known completion can settle success. Cancellation, a
    // missing assistant response, and unknown stop reasons release the claim
    // without changing the circuit. Failures use an explicit write so an empty
    // host error string can never be mistaken for successful settlement.
    for (const outcome of settled) {
      debugLifecycle("reliability", "legacy_outcome_observed", ctx.sessionManager, undefined, {
        model: outcome.model,
        outcome: outcome.outcome,
        attribution: "model_only",
        category: outcome.failureObservation?.category === "allowance_exhausted"
          ? "allowance_exhausted" : outcome.outcome === "abandoned" ? "outcome_abandoned" : outcome.outcome === "failure" ? "provider_failed" : "provider_succeeded",
        ...(outcome.failureObservation?.category === "allowance_exhausted" ? {
          evidence: outcome.failureObservation.categoryEvidence,
          scope: "model-only",
        } : {}),
      });
      if (outcome.outcome === "abandoned" || (outcome.outcome === "failure" && signalAborted(ctx.signal))) {
        state.reliabilityStore.abandonTrial(outcome.model);
        continue;
      }
      if (outcome.outcome === "failure") {
        const allowanceObservation = runtimeAllowanceEvidence(outcome.allowanceEvidence, {
          modelKey: outcome.model, attribution: "legacy-terminal", now: Date.now(),
        });
        const saved = state.reliabilityStore.recordFailure(
          outcome.model,
          "agent_settled",
          allowanceObservation ? "allowance_exhausted" : outcome.reason ?? "provider request failed",
          undefined,
          outcome.failureObservation,
          allowanceObservation && state.config.reliability?.allowanceCooldownScope === "model"
            ? allowanceObservation : undefined,
        );
        if (!saved) {
          logUnconfirmedRuntimeFailure(ctx, outcome.model, allowanceObservation);
          continue;
        }
        if (allowanceObservation && state.config.reliability?.cooldownOnAllowanceExhausted !== false) {
          const providerScoped = state.config.reliability?.allowanceCooldownScope !== "model";
          let openUntil: number | undefined;
          try {
            openUntil = providerScoped
              ? state.providerCooldownStore?.read(outcome.model.slice(0, outcome.model.indexOf("/")), true).openUntil
              : state.reliabilityStore.getCircuitState(outcome.model).openUntil;
          } catch { /* best-effort message, routing remains fail-closed */ }
          const notice = allowancePauseNotice(outcome.model, providerScoped, openUntil, Date.now());
          const retryEnabled = state.config.reliability?.retryOnAllowanceExhausted === true;
          const action = takeAllowanceRetryStopReason(ctx)
            ?? (retryEnabled ? "No terminal allowance retry was available. Review the failed turn. Run /bifrost inspect to check model availability." : allowanceRetryOffNotice());
          log(ctx, `${notice} ${action}`, "warning");
        } else if (allowanceObservation) {
          log(ctx, `Bifrost: ${outcome.model} hit a provider billing or usage limit. Terminal allowance retry requires reliability and allowance cooldowns to be enabled.`, "warning");
        } else {
          log(ctx, `Bifrost: recorded provider failure for ${outcome.model}; future prompts may route around it.`, "warning");
        }
        continue;
      }
      state.reliabilityStore.recordSettled(outcome.model);
    }
  });

  pi.on("model_select", async (event, ctx) => {
    // Swallow only this session's own programmatic activation, matched by exact model.
    if (selfSelect.consume(ctx.sessionManager, event.source, modelKey(event.model))) {
      const branch = ctx.sessionManager.getBranch();
      const tail: unknown = branch.at(-1);
      const previous: unknown = branch.at(-2);
      const hasThinkingChange = ownDataField(tail, "type") === "thinking_level_change";
      const entry: unknown = hasThinkingChange ? previous : tail;
      const entryId: unknown = ownDataField(entry, "id");
      const entryParentId: unknown = ownDataField(entry, "parentId");
      const tailId: unknown = ownDataField(tail, "id");
      const tailThinkingLevel: unknown = ownDataField(tail, "thinkingLevel");
      if (ownDataField(entry, "type") === "model_change" && typeof entryId === "string"
        && (entryParentId === undefined || typeof entryParentId === "string")
        && ownDataField(entry, "provider") === event.model.provider && ownDataField(entry, "modelId") === event.model.id
        && (!hasThinkingChange || (ownDataField(tail, "parentId") === entryId
          && typeof tailId === "string" && typeof tailThinkingLevel === "string"
          && tailThinkingLevel === ctx.thinkingLevel))) {
        selfSetModelChangeBySession.set(ctx.sessionManager, {
          entryId,
          ...(typeof entryParentId === "string" ? { parentId: entryParentId } : {}),
          modelKey: modelKey(event.model),
          ...(hasThinkingChange && typeof tailId === "string" && typeof tailThinkingLevel === "string"
            ? { thinkingEntryId: tailId, thinkingLevel: tailThinkingLevel } : {}),
        });
      }
      return;
    }
    // Session restore replays a recorded selection; it is not a user action.
    if (isPassiveModelSelection(event.source)) {
      debug("bifrost", "model_select.restore", { model: modelKey(event.model) });
      return;
    }
    conversationContext.invalidate(ctx.sessionManager, "model_selection");
    retireAllowanceBinding();
    dimoutObservations.hideAll();
    // Selecting the virtual profile is an explicit request for per-prompt routing.
    if (isBifrostAuto(ctx.model)) {
      advanceAutoBootstrapLifecycle(ctx.sessionManager, true, ctx);
      affinityStore?.reset(ctx.sessionManager);
      pendingAffinityBySession.delete(ctx.sessionManager);
      if (reliabilityV2Enabled()) {
        v2Receipts.advanceManual(ctx.sessionManager);
        await cleanupV2Receipts(ctx.sessionManager);
      }
      await cleanupProviderTrials(ctx.sessionManager);
      overrideFor(ctx).clear();
      state.pinned = false;
      state.enabled = true;
      startAutoBootstrap(ctx);
      state.saveModeState();
      debugLifecycle("bifrost", "manual_selection", ctx.sessionManager, undefined, { target: "auto", category: "user_selected_auto" });
      debug("bifrost", "model_select.virtual_auto");
      syncBifrostModeStatus(ctx, state);
      clearBifrostWidgets(ctx);
      const bootstrap = autoBootstrapBySession.get(ctx.sessionManager);
      if (bootstrap) renderAutoBootstrapProgress(ctx, bootstrap);
      log(ctx, "Bifrost Auto selected; routing each prompt to a physical model");
      return;
    }
    advanceAutoBootstrapLifecycle(ctx.sessionManager, false, ctx);
    cancelAutoBootstrap(ctx.sessionManager, ctx);
    if (!state.enabled) return;

    state.pinned = true;
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityV2Enabled()) {
      v2Receipts.advanceManual(ctx.sessionManager);
      await cleanupV2Receipts(ctx.sessionManager);
    }
    await cleanupProviderTrials(ctx.sessionManager);
    state.saveModeState();
    debugLifecycle("bifrost", "manual_selection", ctx.sessionManager, undefined, { target: modelKey(ctx.model), category: "physical_model_pinned" });
    debug("bifrost", "model_select", { model: modelKey(ctx.model) });
    syncBifrostModeStatus(ctx, state);
    clearBifrostWidgets(ctx);
    log(
      ctx,
      `Model manually changed to ${modelKey(ctx.model)}; Bifrost pinned.`,
    );
  });

  function physicalTrialRelease(key: string): () => void {
    const store = state.reliabilityStore;
    const ownedRecord = store.getState().models[key];
    return () => {
      // Reload or another claim replaces the record, even for the same model key.
      if (ownedRecord && store.getState().models[key] === ownedRecord) store.abandonTrial(key);
    };
  }

  pi.on("input", async (event, ctx): Promise<InputEventResult> => {
    recordDimoutInput(ctx, event);
    installPendingBootstrapConfig(ctx.sessionManager);
    const admissionSession = ctx.sessionManager;
    selfSetModelChangeBySession.delete(admissionSession);
    const admissionSessionId = sessionHeaderId(admissionSession);
    const admissionLifecycle = autoBootstrapLifecycleBySession.get(admissionSession) ?? 0;
    const admissionBranch = admissionSession.getBranch();
    const admissionBranchLength = admissionBranch.length;
    const admissionBranchHeadId = admissionBranch.at(-1)?.id;
    const admissionBranchEntryIds = admissionBranch.map((entry) => entry.id);
    const admissionManualGeneration = v2Receipts.forSession(admissionSession).manualGeneration;
    const admissionSignal = ctx.signal;
    let admissionClassifier: { session: ClassifierSessionRuntime; generation: number } | undefined;
    let admissionProviderClaim: { key: string; claim: ProviderTrialClaim } | undefined;
    let dimoutGeneration: number | undefined;
    let pressureModelKey: string | undefined;
    let deferredPressureDispatch: { key: string; releaseTrial?: (() => void) | undefined } | undefined;
    let pressureAccepted = false;
    const beginPhysicalDispatch = (key: string, releaseTrial: (() => void) | undefined) => {
      if (key === pressureModelKey) deferredPressureDispatch = { key, releaseTrial };
      else trackerFor(ctx).begin(key);
    };
    const physicalDimoutCurrent = () => dimoutGenerationCurrent(dimoutGeneration, admissionSignal);
    const physicalRouteCurrent = (enabled: boolean, session: ClassifierSessionRuntime, generation: number) =>
      physicalDimoutCurrent() && (!enabled || classifierSessionIsCurrent(ctx.sessionManager, session, generation));
    const physicalAdmissionCurrent = () => physicalDimoutCurrent() && !signalAborted(admissionSignal);
    const recordPressureModel = (resolved: ConfiguredTierResolution<Model<Api>>["resolution"]) => {
      if (resolved.primary.dimout?.status !== "preferred") dimoutGeneration = undefined;
      if (dimoutGeneration !== undefined && resolved.selected) pressureModelKey = modelKey(resolved.selected);
    };
    const result = await (async (): Promise<InputEventResult> => {
    const originalText = event.text;
    const editorTextAtInput = readEditorText(ctx);
    let routeBoundary = routingPolicyInvalid(state) || hasExplicitTierPolicies(state.config) || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || reliabilityV2Enabled();
    let strictBoundary = routeBoundary || providerCooldownsEnabled();
    let begunStrictModel: string | undefined;
    let claimedTrial: (() => void) | undefined;
    let claimedProviderTrial: ProviderTrialClaim | undefined;
    try {
    if (event.source === "extension") {
      routeBoundary = false;
      strictBoundary = false;
      return { action: "continue" };
    }
    // pi-subagents 0.77.0 was verified to set PI_SUBAGENT_CHILD=1 in its async
    // child runner (src/runs/background/subagent-runner.js). Treat that as the
    // child-host contract; do not infer it from run IDs. The bypass preserves a
    // child host's fixed physical model identity, but
    // an explicitly selected bifrost/auto child owns per-request virtual
    // dispatch (including the inline tier handoff below), so only physical
    // selections take the early return.
    const explicitSubagentChild = process.env["PI_SUBAGENT_CHILD"] === "1" && !isBifrostAuto(ctx.model);
    if (explicitSubagentChild) {
      debug("input", "subagent", {
        source: "PI-subagent",
        model: modelKey(ctx.model),
        thinkingLevel: ctx.thinkingLevel,
      });
      routeBoundary = false;
      strictBoundary = false;
      debug("input", "bypass", { enabled: state.enabled, pinned: state.pinned, reason: "subagent_child_host" });
      syncBifrostModeStatus(ctx, state);
      return { action: "continue" };
    }
    if (state.enabled && reliabilityV2Enabled() && !isBifrostAuto(ctx.model)) {
      return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost reliability stateVersion 2 supports Auto turns only; select bifrost/auto or use reliability stateVersion 1. The turn was not sent.");
    }
    if (bifrostInactive(state)) {
      routeBoundary = false;
      strictBoundary = false;
    }
    clearBifrostWidgets(ctx);
    const activeBootstrap = autoBootstrapBySession.get(ctx.sessionManager);
    if (activeBootstrap) renderAutoBootstrapProgress(ctx, activeBootstrap);
    if (bifrostInactive(state)) {
      const pinnedModel = ctx.model;
      if (state.enabled && state.pinned && pinnedModel && !isVirtualModel(pinnedModel) && providerCooldownsEnabled()) {
        try { claimedProviderTrial = await claimProviderDispatch(ctx, pinnedModel); }
        catch (error) {
          return strictInputHandled(ctx, state, originalText, editorTextAtInput,
            providerAdmissionNotice(pinnedModel.provider, error));
        }
      }
      debug("input", "bypass", { enabled: state.enabled, pinned: state.pinned });
      syncBifrostModeStatus(ctx, state);
      // The accepted turn owns the claim until turn_end settles it.
      claimedProviderTrial = undefined;
      return { action: "continue" };
    }

    const text = event.text.trim();
    if (text.startsWith("/")) {
      routeBoundary = false;
      strictBoundary = false;
      return { action: "continue" };
    }
    await joinAutoBootstrap(ctx);
    if (affinityRetentionEnabled(state.config.affinity?.mode) && !isBifrostAuto(ctx.model)) {
      return strictInputHandled(ctx, state, originalText, editorTextAtInput, `Bifrost ${state.config.affinity?.mode} is supported for Auto user turns only; select bifrost/auto, or use affinity mode observe for physical routing. The turn was not sent.`);
    }
    if (routingPolicyInvalid(state)) {
      return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /bifrost reload.");
    }

    // Inline tier override: "frontier debug this" forces that tier for one prompt.
    // Pi reserves / for commands, ! for bash. Just type the tier name as first word.
    const { forcedTier, promptText } = parseInlineOverride(text, state.config.models);
    if (hasText(forcedTier)) {
      routeBoundary = hasExplicitTierPolicy(state.config, forcedTier)
        || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config);
      strictBoundary = routeBoundary || providerCooldownsEnabled();
    }
    if (hasText(forcedTier)) {
      debug("input", "inline_override", { tier: forcedTier });
    }

    // Inline override should strip the tier keyword from what LLM sees.
    const defaultAction = hasText(forcedTier)
      ? { action: "transform" as const, text: promptText }
      : { action: "continue" as const };

    // Virtual auto: Pi dispatches the physical model in route(); skip the
    // legacy input-time switch. Hand the stripped prompt + forced tier across.
    if (isBifrostAuto(ctx.model)) {
      routeBoundary = routeBoundary || (hasText(forcedTier) && hasExplicitTierPolicy(state.config, forcedTier));
      strictBoundary = routeBoundary || providerCooldownsEnabled();
      overrideFor(ctx).prepare(forcedTier, promptText, event.streamingBehavior);
      debug("input", "virtual_auto", { forcedTier, streamingBehavior: event.streamingBehavior });
      syncBifrostModeStatus(ctx, state);
      return defaultAction;
    }

    const endInput = debugMeasure("input", "total");
    debug("input", "prompt", { length: promptText.length });

    const shouldRefresh = classifierEnablementFor(ctx).enabled
      ? shouldRefreshRegistry(state, Date.now(), REGISTRY_REFRESH_TTL_MS)
      : false;

    try {
      if (shouldRefresh) {
        setBifrostWorkingMessage(ctx, "Bifrost checking models...");
        const endRefresh = debugMeasure("input", "registry.refresh");
        let refreshOutcome: "success" | "error" | "aborted" = "error";
        try {
          const result = await waitForRegistryRefresh(
            (signal) => ctx.modelRegistry.refresh(signal ? { signal } : undefined),
            ctx.signal,
            (refreshResult) => updateRegistryInventoryEvidence(state, ctx, refreshResult),
          );
          if (result === "aborted") {
            updateRegistryInventoryEvidence(state, ctx);
            refreshOutcome = "aborted";
            endInput({ outcome: "aborted" });
            return routeBoundary
              ? strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing was cancelled; the turn was not sent. Resubmit after repair.")
              : defaultAction;
          }
          refreshOutcome = "success";
          state.lastRegistryRefreshAt = Date.now();
          state.forceRegistryRefresh = false;
          discardAllClassifierPipelines();
        } catch {
          updateRegistryInventoryEvidence(state, ctx);
          debug("input", "registry.refresh.error", { category: "registry_refresh_failure" });
          console.error("[bifrost] model registry refresh failed");
        } finally {
          endRefresh({ outcome: refreshOutcome });
        }
      }

      if (bifrostInactive(state)) return { action: "continue" };
      if (routingPolicyInvalid(state)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /bifrost reload.");
      }

      setBifrostStatus(ctx, hasText(forcedTier) ? `using ${forcedTier}...` : "classifying prompt...", "accent");
      uiBusy(ctx, hasText(forcedTier) ? `Bifrost using ${forcedTier}...` : "Bifrost classifying...");
      setBifrostWorkingMessage(ctx, hasText(forcedTier) ? `Bifrost using ${forcedTier}...` : "Bifrost classifying...");
      const endClassify = debugMeasure("input", "classify");
      const classificationConfig = state.config;
      const cacheEligible = classifierCacheEnabled(classificationConfig, effectiveBackendOf(classificationConfig, detectionEngine).backend);
      const classificationGeneration = state.configGeneration ?? 0;
      const observationOwner = dimoutObservations.capture(ctx, classificationGeneration, state.dimoutPolicy?.mode, state.dimoutPolicy?.enabled);
      const classifierSession = classifierSessionFor(ctx.sessionManager);
      const classifierGeneration = classifierSession.generation;
      const classifierWasEnabled = classifierEnablementFor(ctx).enabled;
      if (classifierWasEnabled) admissionClassifier = { session: classifierSession, generation: classifierGeneration };
      let classification = hasText(forcedTier)
        ? { kind: "classified" as const, tier: forcedTier, source: "inline" as const }
        : await classifyForSession(ctx, promptText, ctx.signal);
      if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
        endClassify({ kind: "unclassified", outcome: "aborted" });
        endInput({ outcome: "classifier_state_changed" });
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
      }
      if (!signalAborted(ctx.signal)) reportClassifierAttempt(ctx, classification);
      const verifiedBootstrapConfig = bootstrapVerifiedSelectionConfig(ctx);
      const bootstrapFallbackTier = verifiedBootstrapConfig?.default ?? state.config.default;
      if (classification.kind === "unclassified" && (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || verifiedBootstrapConfig !== undefined)
        && hasText(bootstrapFallbackTier)) {
        classification = { kind: "fallback", tier: bootstrapFallbackTier, ...(classification.classifierAttempt ? { classifierAttempt: classification.classifierAttempt } : {}) };
      }

      if (bifrostInactive(state)) return { action: "continue" };
      if (routingPolicyInvalid(state)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /bifrost reload.");
      }
      if (!hasText(forcedTier) && state.config !== classificationConfig) {
        routeBoundary = routeBoundary || hasExplicitTierPolicies(state.config) || hasHardProviderScope(state.config);
        strictBoundary = routeBoundary || providerCooldownsEnabled();
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost configuration changed during routing; the turn was not sent. Resubmit after repair.")
          : { action: "continue" };
      }
      if (signalAborted(ctx.signal)) {
        endClassify({ kind: classification.kind, outcome: "aborted" });
        endInput({ outcome: "aborted" });
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing was cancelled; the turn was not sent. Resubmit after repair.")
          : defaultAction;
      }

      if (classification.kind === "classified") {
        const tag = classification.source === "inline" ? "!" : classification.source;
        console.error(`[bifrost] classify: ${classification.tier} [${tag}]`);
      }

      endClassify({ kind: classification.kind, tier: classification.kind !== "unclassified" ? classification.tier : undefined });
      uiDone(ctx);
      setBifrostWorkingMessage(ctx, undefined);

      if (classification.kind === "unclassified") {
        if (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config)) {
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing policy could not resolve a tier; the turn was not sent. Configure a default tier or classify the request, then resubmit.");
        }
        routeBoundary = false;
        strictBoundary = providerCooldownsEnabled();
        log(ctx, "Bifrost: no tier matched — using default model", "warning");
        debug("input", "unclassified");
        syncBifrostModeStatus(ctx, state);
        endInput();
        if (ctx.model && !isVirtualModel(ctx.model) && providerCooldownsEnabled()) {
          try { claimedProviderTrial = await claimProviderDispatch(ctx, ctx.model); }
          catch (error) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput,
              providerAdmissionNotice(ctx.model.provider, error));
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
          }
          claimedProviderTrial = undefined;
        }
        return defaultAction;
      }

      if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
        endInput({ outcome: "classifier_state_changed" });
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
      }
      const tier = classification.tier;
      routeBoundary = hasExplicitTierPolicy(state.config, tier)
        || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || verifiedBootstrapConfig !== undefined;
      strictBoundary = routeBoundary || providerCooldownsEnabled();
      const routeStart = performance.now();
      const physicalAffinityMode = resolvePiAffinityMode(state.config.affinity?.mode, "physical");
      const physicalAffinity: AffinityRoutingContext = {
        intrinsicOrigin: hasText(forcedTier) ? "explicit_tier" : "automatic",
        effectiveMode: physicalAffinityMode.mode,
        modeSource: physicalAffinityMode.source,
      };
      dimoutGeneration = freshDimoutGeneration(classification, classificationConfig, classificationGeneration, hasText(forcedTier) || verifiedBootstrapConfig !== undefined);
      const attempt = resolveForTier(ctx, tier, physicalAffinity, false, undefined, undefined, undefined, dimoutGeneration);
      const routingDurationMs = +(performance.now() - routeStart).toFixed(3);
      const options = attempt.options;
      const strategy = options.requestedStrategy;
      const source = classification.kind === "classified"
        ? classification.source
        : "fallback";
      const classifierIdentity = classification.kind === "classified" && classification.judgment
        ? { classifierBackend: classification.judgment.backend, classifierModel: classification.judgment.model }
        : {};
      const resolved = attempt.resolution;
      dimoutObservations.update(ctx, dimoutGeneration, resolved.requestedTier, resolved.primary.dimout,
        () => physicalDimoutCurrent() && dimoutGenerationCurrent(dimoutGeneration, ctx.signal) && observationOwner()
          && state.dimoutPolicy?.mode === "observe" && !routingPolicyInvalid(state),
        state.config.dimoutWidget);
      recordPressureModel(resolved);
      if (state.config.debug?.enabled === true) {
        debug("input", "route_decision", {
          decision: buildRouteDecisionSummary(classification, attempt),
        });
      }
      const model = resolved.selected;
      const selectedTier = resolved.selectedTier ?? tier;

      // Claim the single half-open trial before using the selected model.
      if (model) {
        try { claimedProviderTrial = await claimProviderDispatch(ctx, model); }
        catch (error) {
          const message = providerAdmissionNotice(model.provider, error);
          endInput({ model: modelKey(model), outcome: "provider_cooldown_blocked" });
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, message);
        }
        if (!physicalRouteCurrent(classifierWasEnabled, classifierSession, classifierGeneration)) {
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Routing settings changed; the turn was not sent. Resubmit after repair.");
        }
        const selectedKey = modelKey(model);
        const trial = state.reliabilityStore.tryClaimTrial(selectedKey);
        if (!trial.allowed) {
          debug("input", "trial_unavailable", { model: modelKey(model) });
          log(ctx, `Bifrost: ${modelKey(model)} is not available for a new recovery check. Run /bifrost inspect.`, "warning");
          syncBifrostModeStatus(ctx, state);
          endInput();
          if (claimedProviderTrial) {
            try { await finishProviderDispatch(ctx, selectedKey, undefined, false, claimedProviderTrial); }
            catch {
              claimedProviderTrial = undefined;
              return strictInputHandled(ctx, state, originalText, editorTextAtInput,
                "Bifrost could not release the unused provider recovery trial; the turn was not sent.");
            }
            claimedProviderTrial = undefined;
          }
          if (routeBoundary) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput,
              "Bifrost strict route is unavailable; the turn was not sent. Resubmit after repair.");
          }
          if (ctx.model && !isVirtualModel(ctx.model) && providerCooldownsEnabled()) {
            try { claimedProviderTrial = await claimProviderDispatch(ctx, ctx.model); }
            catch (error) {
              return strictInputHandled(ctx, state, originalText, editorTextAtInput,
                providerAdmissionNotice(ctx.model.provider, error));
            }
            if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
              return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
            }
            claimedProviderTrial = undefined;
          }
          return defaultAction;
        }
        if (trial.claimed) claimedTrial = physicalTrialRelease(selectedKey);
      }

      if (!model) {
        state.forceRegistryRefresh = true;
        debug("input", "no_model", { tier, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache" });
        if (providerCooldownsEnabled() && ctx.model) {
          try {
            const paused = requireProviderCooldownStore().read(ctx.model.provider,
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
              && state.config.reliability?.allowanceCooldownScope !== "model");
            if (paused.openUntil !== undefined || paused.trialActive) {
              return strictInputHandled(ctx, state, originalText, editorTextAtInput,
                `Bifrost: provider ${ctx.model.provider} ${providerBlockState(paused)}; no configured route can handle this turn. Run /bifrost inspect.`);
            }
          } catch {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput,
              "Bifrost provider cooldown state is unavailable; the turn was not sent.");
          }
        }
        const activeModelAllowanceCooldown: boolean = !bifrostInactive(state)
          && state.config.reliability?.enabled !== false
          && state.config.reliability?.cooldownOnAllowanceExhausted !== false
          && state.config.reliability?.stateVersion !== 2
          && hasActiveAllowanceCooldown(state.reliabilityStore.getState(), modelKey(ctx.model), Date.now());
        if (activeModelAllowanceCooldown) {
          const message = "Bifrost: the active physical model is on an active model-only allowance cooldown and no configured alternative resolved; the turn was not sent. Wait for cooldown or select another tier/model.";
          debug("input", "allowance_cooldown_no_route", { model: modelKey(ctx.model), scope: "model-only" });
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, message);
        }
        const why = resolved.fallbackReason ? ` (${resolved.fallbackReason})` : "";
        const reserveExcluded = reserveExclusionSummary(resolved);
        const reserveDetail = reserveExcluded.count > 0
          ? `; reserve policy excluded ${reserveExcluded.count} candidate(s)${reserveExcluded.reasonCodes.length ? ` (reasons: ${reserveExcluded.reasonCodes.join(", ")})` : ""}`
          : "";
        const eligibility = resolved.fallbackReason === "requested_tier_excluded" || reserveExcluded.count > 0 ? "eligible" : "healthy";
        log(ctx, `Bifrost: tier "${tier}" matched but no ${eligibility} model available${why}${reserveDetail}`, "warning");
        syncBifrostModeStatus(ctx, state);
        endInput();
        if (!routeBoundary && ctx.model && !isVirtualModel(ctx.model) && providerCooldownsEnabled()) {
          try { claimedProviderTrial = await claimProviderDispatch(ctx, ctx.model); }
          catch (error) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput,
              providerAdmissionNotice(ctx.model.provider, error));
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
          }
          claimedProviderTrial = undefined;
        }
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, `Bifrost strict route for tier "${tier}" has no ${eligibility} model; the turn was not sent. Resubmit after repair.`)
          : defaultAction;
      }

      if (
        classification.kind === "classified" &&
        classification.source === "classifier"
      ) {
        const maxEntries = state.config.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES;
        if (cacheEligible) {
          const endCacheSave = debugMeasure("input", "cacheSave");
          state.cacheEntries = updateCache(state.cacheEntries, promptText, tier, maxEntries, activeClassifierCacheKey(state.config, detectionEngine));
          discardAllClassifierPipelines();
          saveCache(cachePath(process.cwd(), state.config.cache?.path), state.cacheEntries);
          endCacheSave({ entries: state.cacheEntries.length });
        }
      }

      if (modelKey(model) === modelKey(ctx.model)) {
        uiDone(ctx);
        syncBifrostModeStatus(ctx, state);
        const reason = [resolved.fallbackReason, dimoutRouteDetail(resolved)].filter((part): part is string => part !== undefined && part.length > 0).join(", ");
        log(ctx, `Bifrost: ${selectedTier} → ${modelKey(model)} (already active, ${source}${reason ? `, ${reason}` : ""})`);
        debug("input", "model_unchanged", { model: modelKey(model), selectedTier, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache", ...classifierIdentity, thinkingLevel: ctx.thinkingLevel });
        debug("input", "model_selected", { model: modelKey(model), tier: selectedTier, strategy, source, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache", ...classifierIdentity, thinkingLevel: ctx.thinkingLevel });
        begunStrictModel = modelKey(model);
        beginPhysicalDispatch(begunStrictModel, claimedTrial);
        endInput({ model: modelKey(model), tier: selectedTier, strategy, source, thinkingLevel: ctx.thinkingLevel });
        if (claimedProviderTrial) admissionProviderClaim = { key: modelKey(model), claim: claimedProviderTrial };
        claimedProviderTrial = undefined;
        claimedTrial = undefined;
        begunStrictModel = undefined;
        return defaultAction;
      }

      uiBusy(ctx, `Bifrost routing to ${modelKey(model)}...`);
      setBifrostWorkingMessage(ctx, `Bifrost routing to ${modelKey(model)}...`);
      if (bifrostInactive(state)) return { action: "continue" };
      if (routingPolicyInvalid(state)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /bifrost reload.");
      }
      selfSelect.claim(ctx.sessionManager, modelKey(model));
      const endSwitch = debugMeasure("input", "setModel");
      let ok = false;
      let setModelThrew = false;
      try {
        ok = await pi.setModel(model);
      } catch {
        setModelThrew = true;
        debug("input", "setModel.throw", { model: modelKey(model), category: "set_model_failure" });
      } finally {
        // Key lives only inside the awaited setModel window (see selectPhysicalFromVirtual).
        selfSelect.release(ctx.sessionManager);
      }
      if (!physicalRouteCurrent(classifierWasEnabled, classifierSession, classifierGeneration)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Routing settings changed; the turn was not sent. Resubmit after repair.");
      }
      try { endSwitch({ model: modelKey(model), ok }); } catch { /* optional timing output */ }
      try { uiDone(ctx); } catch { /* optional UI output must not suppress an activated turn */ }
      try { setBifrostWorkingMessage(ctx, undefined); } catch { /* optional UI output must not suppress an activated turn */ }
      if (!ok) {
        state.forceRegistryRefresh = true;
        const reason = setModelThrew
          ? "setModel threw"
          : "setModel returned false";
        state.reliabilityStore.recordFailure(modelKey(model), "setModel", reason);
        await finishProviderDispatch(ctx, modelKey(model), undefined, false, claimedProviderTrial);
        claimedProviderTrial = undefined;
        claimedTrial = undefined;
        try { syncBifrostModeStatus(ctx, state); } catch { /* best effort */ }
        try { log(ctx, `Bifrost: no API key for ${modelKey(model)}`, "error"); } catch { /* best effort */ }
        try { endInput({ model: modelKey(model), ok: false }); } catch { /* optional timing output */ }
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, `Bifrost strict route could not activate ${modelKey(model)}; the turn was not sent. Resubmit after repair.`)
          : defaultAction;
      }

      const detail = [
        selectedTier !== tier ? `selected tier ${selectedTier}` : undefined,
        resolved.fallbackReason,
        dimoutRouteDetail(resolved),
        resolved.skipped.length > 0 ? `${resolved.skipped.length} skipped` : undefined,
      ].filter((part): part is string => part !== undefined && part.length > 0).join(", ");
      const doneMsg = classification.kind === "classified"
        ? `Bifrost: ${tier} → ${modelKey(model)} (${classification.source}${detail ? `; ${detail}` : ""})`
        : `Bifrost: ${tier} → ${modelKey(model)} (fallback${detail ? `; ${detail}` : ""})`;
      begunStrictModel = modelKey(model);
      beginPhysicalDispatch(begunStrictModel, claimedTrial);
      if (claimedProviderTrial) admissionProviderClaim = { key: modelKey(model), claim: claimedProviderTrial };
      claimedProviderTrial = undefined;
      claimedTrial = undefined;
      begunStrictModel = undefined;
      try { syncBifrostModeStatus(ctx, state); } catch { /* optional status must not suppress an activated turn */ }
      try { log(ctx, doneMsg); } catch { /* optional notification must not suppress an activated turn */ }
      try { debug("input", "model_selected", { model: modelKey(model), tier: selectedTier, strategy, source, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache", ...classifierIdentity, routingDurationMs, thinkingLevel: ctx.thinkingLevel }); } catch { /* optional trace output */ }
      try { endInput({ model: modelKey(model), tier: selectedTier, strategy, source, thinkingLevel: ctx.thinkingLevel }); } catch { /* optional timing output */ }
      return defaultAction;
    } finally {
      try {
        if (claimedProviderTrial) {
          const pending = providerClaimsBySession.get(ctx.sessionManager);
          for (const [key, claim] of pending ?? []) {
            if (claim !== claimedProviderTrial) continue;
            stopProviderTrialHeartbeat(ctx.sessionManager, key);
            pending?.delete(key);
          }
          await claimedProviderTrial.ownerStore.releaseTrial(claimedProviderTrial);
          if (isEmptyCollection(pending)) {
            providerClaimsBySession.delete(ctx.sessionManager);
            const reference = providerTrialSessionRefBySession.get(ctx.sessionManager);
            if (reference) providerTrialSessionRefs.delete(reference);
            providerTrialSessionRefBySession.delete(ctx.sessionManager);
          }
        }
      } catch { providerCooldownWriteFailed = true; }
      try { claimedTrial?.(); } catch { /* best effort */ }
      try { uiDone(ctx); } catch { /* best effort */ }
      try { setBifrostWorkingMessage(ctx, undefined); } catch { /* best effort */ }
      try { syncBifrostModeStatus(ctx, state); } catch { /* best effort */ }
    }
    } catch (error) {
      if (!strictBoundary) throw error;
      try { if (begunStrictModel !== undefined && begunStrictModel.length > 0) trackerFor(ctx).release(begunStrictModel); } catch { /* best effort */ }
      try { claimedTrial?.(); } catch { /* best effort */ }
      return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost strict routing failed; the turn was not sent. Resubmit after repair.");
    }
    })();

    try {
    if (result.action === "handled") dimoutInputs.delete(ctx.sessionManager);
    const isUserTurn = event.source !== "extension" && event.text.trim() !== "" && !event.text.trim().startsWith("/");
    const acceptedAction = result.action === "continue" || result.action === "transform";
    const activeModel = ctx.model;
    const selfSetModelChange = selfSetModelChangeBySession.get(admissionSession);
    selfSetModelChangeBySession.delete(admissionSession);
    if (isUserTurn && acceptedAction && state.enabled && providerCooldownsEnabled()
      && activeModel && !isVirtualModel(activeModel)) {
      const releaseAdmissionClaim = async (): Promise<void> => {
        const owned = admissionProviderClaim;
        if (!owned || providerClaimsBySession.get(admissionSession)?.get(owned.key) !== owned.claim) return;
        try { await finishProviderDispatch(ctx, owned.key, undefined, false, owned.claim); }
        catch { providerCooldownWriteFailed = true; }
      };
      const admissionIsCurrent = (): boolean => {
        const currentBranch = admissionSession.getBranch();
        const branchPrefixIsOriginal = admissionBranchEntryIds.every((id, index) => currentBranch[index]?.id === id);
        const branchIsOriginal = branchPrefixIsOriginal && currentBranch.length === admissionBranchLength
          && currentBranch.at(-1)?.id === admissionBranchHeadId;
        const modelChange = currentBranch[admissionBranchLength] as {
          type?: unknown; id?: unknown; parentId?: unknown; provider?: unknown; modelId?: unknown;
        } | undefined;
        const thinkingChange = currentBranch[admissionBranchLength + 1] as {
          type?: unknown; id?: unknown; parentId?: unknown; thinkingLevel?: unknown;
        } | undefined;
        const branchHasOnlyOwnSetModelEntries = selfSetModelChange !== undefined
          && selfSetModelChange.modelKey === modelKey(activeModel)
          && currentBranch.length === admissionBranchLength + (hasText(selfSetModelChange.thinkingEntryId) ? 2 : 1)
          && modelChange?.type === "model_change"
          && modelChange.id === selfSetModelChange.entryId
          && modelChange.parentId === admissionBranchHeadId
          && modelChange.provider === activeModel.provider
          && modelChange.modelId === activeModel.id
          && (!hasText(selfSetModelChange.thinkingEntryId) || (
            thinkingChange?.type === "thinking_level_change"
            && thinkingChange.id === selfSetModelChange.thinkingEntryId
            && thinkingChange.parentId === selfSetModelChange.entryId
            && thinkingChange.thinkingLevel === selfSetModelChange.thinkingLevel
            && selfSetModelChange.thinkingLevel === ctx.thinkingLevel
          ));
        return physicalAdmissionCurrent()
          && (!admissionClassifier || classifierSessionIsCurrent(admissionSession, admissionClassifier.session, admissionClassifier.generation))
          && ctx.sessionManager === admissionSession
          && ctx.model === activeModel
          && modelKey(ctx.model) === modelKey(activeModel)
          && sessionHeaderId(admissionSession) === admissionSessionId
          && (autoBootstrapLifecycleBySession.get(admissionSession) ?? 0) === admissionLifecycle
          && (state.pinned || v2Receipts.forSession(admissionSession).manualGeneration === admissionManualGeneration)
          && (branchIsOriginal || (branchPrefixIsOriginal && branchHasOnlyOwnSetModelEntries));
      };
      if (!admissionIsCurrent()) {
        await releaseAdmissionClaim();
        return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
          "Bifrost routing became stale before provider admission; the turn was not sent.");
      }
      if (reliabilityV2Enabled()) {
        return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
          "Bifrost reliability stateVersion 2 supports Auto turns only; the physical turn was not sent.");
      }

      const actualKey = modelKey(activeModel);
      const claims = providerClaimsBySession.get(admissionSession);
      const claimsReference = providerTrialSessionRefBySession.get(admissionSession);
      for (const [key, claim] of Array.from(claims ?? [])) {
        if (key === actualKey) continue;
        stopProviderTrialHeartbeat(admissionSession, key);
        try { await claim.ownerStore.releaseTrial(claim); }
        catch {
          providerCooldownWriteFailed = true;
          return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
            "Bifrost could not release an unused provider recovery trial; the turn was not sent.");
        }
        if (claims?.get(key) === claim) claims.delete(key);
        if (!admissionIsCurrent()) {
          await releaseAdmissionClaim();
          if (claims && !claims.size && providerClaimsBySession.get(admissionSession) === claims) {
            providerClaimsBySession.delete(admissionSession);
            if (providerTrialSessionRefBySession.get(admissionSession) === claimsReference) {
              if (claimsReference) providerTrialSessionRefs.delete(claimsReference);
              providerTrialSessionRefBySession.delete(admissionSession);
            }
          }
          return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
            "Bifrost routing became stale before provider admission; the turn was not sent.");
        }
      }
      if (claims && !claims.size && providerClaimsBySession.get(admissionSession) === claims) {
        providerClaimsBySession.delete(admissionSession);
        if (providerTrialSessionRefBySession.get(admissionSession) === claimsReference) {
          if (claimsReference) providerTrialSessionRefs.delete(claimsReference);
          providerTrialSessionRefBySession.delete(admissionSession);
        }
      }
      let finalClaim: ProviderTrialClaim | undefined;
      try { finalClaim = await claimProviderDispatch(ctx, activeModel); }
      catch (error) {
        return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
          providerAdmissionNotice(activeModel.provider, error));
      }
      if (!admissionIsCurrent()) {
        const currentClaims = providerClaimsBySession.get(admissionSession);
        const currentReference = providerTrialSessionRefBySession.get(admissionSession);
        if (finalClaim && currentClaims?.get(actualKey) === finalClaim) {
          stopProviderTrialHeartbeat(admissionSession, actualKey);
          try { await finalClaim.ownerStore.releaseTrial(finalClaim); }
          catch { providerCooldownWriteFailed = true; }
          if (currentClaims.get(actualKey) === finalClaim) currentClaims.delete(actualKey);
          if (!currentClaims.size && providerClaimsBySession.get(admissionSession) === currentClaims) {
            providerClaimsBySession.delete(admissionSession);
            if (providerTrialSessionRefBySession.get(admissionSession) === currentReference) {
              if (currentReference) providerTrialSessionRefs.delete(currentReference);
              providerTrialSessionRefBySession.delete(admissionSession);
            }
          }
        }
        return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
          "Bifrost routing became stale before provider admission; the turn was not sent.");
      }
    }
    if (acceptedAction && !physicalDimoutCurrent()) {
      return strictInputHandled(ctx, state, event.text, readEditorText(ctx), "Bifrost: Dimout routing became stale; the turn was not sent.");
    }
    if (acceptedAction && deferredPressureDispatch) trackerFor(ctx).begin(deferredPressureDispatch.key);
    pressureAccepted = acceptedAction === true;
    return result;
    } finally {
      if (!pressureAccepted) deferredPressureDispatch?.releaseTrial?.();
    }
  });
}
