import type { AgentBeforeSettleEvent, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "./state.ts";
import { CLASSIFIER_BACKEND_IDS } from "../../classifier-backends.ts";
import { nativeContextApiSupported } from "../../classifier-pi-native.ts";
import { classifierContextEnabled } from "../../classifier-semantics.ts";
import { hasClassifierConfigErrors } from "../../config.ts";
import { isBifrostAuto } from "../../virtual-model.ts";
import type { NativeContextObservation, TypeSafeContext } from "../../typesafe-classifier.ts";
import type { Evidence, Fact } from "../diagnostics/contracts.ts";
import type { ClassificationResult } from "../../classification-pipeline.ts";
import { identifier } from "../diagnostics/report.ts";
import { inspectClassifierHistory } from "../conversation-context/capture.ts";

type Manager = ExtensionContext["sessionManager"];
type Epochs = { readonly branchEpoch: number; readonly manualGeneration: number };
type Authority = Epochs & { readonly sessionId: string; readonly configGeneration: number };
type Boundary = Authority & { readonly entryId: string; readonly message: object };
type PriorProof = Authority & { readonly userMessage: WeakRef<object> };
type Witness = { readonly proof: PriorProof; readonly assistant: WeakRef<object>; readonly leaf: string; readonly classifierGeneration: number; settled: boolean };

// Store one transport observation, not parallel mutable backend records.
type TransportEvidence = {
  delegatedSends: number;
  delegatedHistory: NativeContextObservation["history"];
  stage?: NativeContextObservation["stage"];
  guard?: NativeContextObservation["guard"];
  model?: string;
  nativeApi?: string;
  systemOneApi?: boolean;
  contextApiSupported?: boolean;
  contextQualified?: boolean;
  outcome?: NativeContextObservation["outcome"];
};

type DecisionObservation = {
  readonly sessionId: string | undefined;
  readonly configGeneration: number;
  readonly classifierGeneration: number;
  readonly requestId?: string;
  at: number;
  invalidatedBy?: string;
  history: "not_observed" | "captured" | "omitted";
  reason?: string;
  transport?: Readonly<TransportEvidence>;
  result?: Readonly<Record<string, Fact>>;
};

/** Missing or unreadable host identity cannot establish diagnostic authority. */
export function observedClassifierSessionId(manager: Manager): string | undefined {
  try {
    return manager.getSessionId?.();
  } catch {
    return undefined;
  }
}

function observationFreshness(decision: DecisionObservation, configGeneration: number, classifierGeneration: number): string {
  if (decision.configGeneration !== configGeneration) return "previous_configuration";
  if (decision.classifierGeneration !== classifierGeneration) return "previous_classifier_generation";
  return decision.invalidatedBy ?? "current";
}

function decisionEvidence(decision: DecisionObservation, configGeneration: number, classifierGeneration: number): Evidence {
  const facts: Record<string, Fact> = {
    configGeneration: decision.configGeneration,
    currentGeneration: decision.configGeneration === configGeneration,
    classifierGeneration: decision.classifierGeneration,
    freshness: observationFreshness(decision, configGeneration, classifierGeneration),
    history: decision.history,
  };
  if (identifier(decision.requestId)) facts.requestCorrelationId = decision.requestId;
  if (decision.reason) facts.historyReason = decision.reason;
  Object.assign(facts, decision.transport, decision.result);
  return { source: "classifier_context_last", status: "available", sourceObservedAt: decision.at, facts };
}

function recordNativeObservation(decision: DecisionObservation, observation: NativeContextObservation): void {
  decision.transport = nativeEvidenceFacts(observation);
  decision.at = Date.now();
  if (observation.contextQualified === false && decision.history !== "captured") {
    decision.history = "omitted";
    decision.reason = nativeContextApiSupported(observation.api) ? "native_adapter_unqualified" : "native_api_unsupported";
  }
}

function nativeEvidenceFacts(native: NativeContextObservation): TransportEvidence {
  const facts: TransportEvidence = {
    stage: native.stage, guard: native.guard, delegatedSends: native.delegatedSends,
    delegatedHistory: native.history,
  };
  if (identifier(native.model)) facts.model = native.model;
  if (identifier(native.api)) facts.nativeApi = native.api;
  if (native.api !== undefined) {
    facts.systemOneApi = native.api === "typesafe-system-one" || native.api === "cloudflare-workers-ai-system-one";
    facts.contextApiSupported = nativeContextApiSupported(native.api);
  }
  if (native.contextQualified !== undefined) facts.contextQualified = native.contextQualified;
  if (native.outcome) facts.outcome = native.outcome;
  return facts;
}

function nativeAvailability(last: DecisionObservation | undefined, model: string | undefined, configGeneration: number, classifierGeneration: number): Pick<Evidence, "status" | "reason"> {
  if (!model) return { status: "unknown", reason: "native_recipient_floating" };
  if (!last || observationFreshness(last, configGeneration, classifierGeneration) !== "current") {
    return { status: "unknown", reason: "native_api_not_observed" };
  }
  if (last.transport?.model !== model || last.transport.contextQualified === undefined) {
    return { status: "unknown", reason: "native_api_not_observed" };
  }
  if (last.transport.contextQualified) return { status: "available", reason: "native_api_last_observed" };
  return { status: "disabled", reason: last.transport.contextApiSupported ? "native_adapter_unqualified" : "native_api_unsupported" };
}

function availabilityLabel(status: Evidence["status"], configured: boolean): string {
  if (!configured) return "off";
  if (status === "available") return "eligible";
  return status === "disabled" ? "inactive" : "unknown";
}

interface Dependencies {
  readonly getState: () => Pick<BifrostState, "config" | "enabled" | "pinned" | "configGeneration">;
  readonly getEpochs: (manager: Manager) => Epochs;
  readonly classifierEnabled: (ctx: ExtensionContext) => boolean;
  readonly typeSafeCredentialAvailable: () => boolean;
  readonly classifierGeneration: (manager: Manager) => number;
  readonly lastProof: (manager: Manager) => PriorProof | undefined;
  readonly trace: (manager: object, turn: object | undefined, event: string, reason: string, requestId?: string) => void;
}

function entryMatches(ctx: ExtensionContext, id: string, message: object): boolean {
  const entry = ctx.sessionManager.getEntry(id);
  return entry?.type === "message" && entry.message === message;
}

function currentBoundary(ctx: ExtensionContext, boundary: Boundary): boolean {
  return ctx.sessionManager.getLeafId() === boundary.entryId && entryMatches(ctx, boundary.entryId, boundary.message);
}

type HistoryScope = Pick<BifrostState, "config" | "enabled" | "pinned">;

function inactiveScope(state: HistoryScope, ctx: ExtensionContext, classifierEnabled: boolean): string | undefined {
  if (!classifierContextEnabled(state.config)) return state.config.classifier?.context?.enabled === true ? "recipient_inactive" : "opt_in_off";
  if (!state.enabled || state.pinned) return "routing_inactive";
  if (!isBifrostAuto(ctx.model)) return "physical_model";
  if (process.env.PI_SUBAGENT_CHILD === "1") return "child_agent";
  return classifierEnabled ? undefined : "classifier_inactive";
}

function completed(event: AgentBeforeSettleEvent, ctx: ExtensionContext): boolean {
  return event.outcome === "completed" && !event.continue && !event.context.canContinue
    && event.context.pendingMessages.length === 0 && !ctx.signal?.aborted;
}

/** One content-free settlement witness per host session. Epochs belong to the existing dispatch owner. */
export function createPiClassifierContext(deps: Dependencies) {
  const witnesses = new WeakMap<object, Witness[]>();
  const decisions = new WeakMap<object, DecisionObservation>();
  const activeRoutes = new WeakMap<object, AbortController>();

  function revokeRoute(manager: object): void {
    const controller = activeRoutes.get(manager);
    activeRoutes.delete(manager);
    controller?.abort(new Error("Classifier context authority changed"));
  }

  function releaseRoute(manager: object, context: TypeSafeContext | undefined): void {
    const controller = activeRoutes.get(manager);
    if (controller && controller.signal === context?.signal) activeRoutes.delete(manager);
  }

  function invalidateObservation(manager: object, reason: string): void {
    if (reason === "next_settlement") return;
    if (reason === "session_start" || reason === "session_shutdown") {
      decisions.delete(manager);
      return;
    }
    const decision = decisions.get(manager);
    if (decision) decision.invalidatedBy = reason;
  }

  function invalidate(manager: object, reason: string): void {
    invalidateObservation(manager, reason);
    revokeRoute(manager);
    if (reason === "next_settlement") return;
    const prior = witnesses.get(manager);
    witnesses.delete(manager);
    for (const witness of prior ?? []) deps.trace(manager, witness.proof.userMessage.deref(), "witness_invalidated", reason);
  }

  function scopeReason(ctx: ExtensionContext): string | undefined {
    return inactiveScope(deps.getState(), ctx, deps.classifierEnabled(ctx));
  }

  function enabled(ctx: ExtensionContext): boolean {
    return scopeReason(ctx) === undefined;
  }

  function authority(ctx: ExtensionContext, boundary: Authority): boolean {
    const epochs = deps.getEpochs(ctx.sessionManager);
    return ctx.sessionManager.getHeader()?.id === boundary.sessionId
      && epochs.branchEpoch === boundary.branchEpoch && epochs.manualGeneration === boundary.manualGeneration
      && (deps.getState().configGeneration ?? 0) === boundary.configGeneration && enabled(ctx);
  }

  /**
   * Read-only diagnostic authority snapshot. Reuses the scope and epoch
   * owners; creates no witness, active route or observation.
   */
  function diagnosticAuthority(ctx: ExtensionContext, scoped = false): { readonly admitted: boolean; readonly reason?: string; readonly isCurrent: () => boolean; readonly publishCurrent: () => boolean } {
    const sessionId = observedClassifierSessionId(ctx.sessionManager);
    if (!sessionId) return { admitted: false, reason: "session_identity_missing", isCurrent: () => false, publishCurrent: () => false };
    const epochs = deps.getEpochs(ctx.sessionManager);
    const boundary: Authority = {
      ...epochs,
      sessionId,
      configGeneration: deps.getState().configGeneration ?? 0,
    };
    const identityCurrent = (): boolean => {
      const now = deps.getEpochs(ctx.sessionManager);
      return observedClassifierSessionId(ctx.sessionManager) === boundary.sessionId
        && now.branchEpoch === boundary.branchEpoch && now.manualGeneration === boundary.manualGeneration
        && (deps.getState().configGeneration ?? 0) === boundary.configGeneration
        && !ctx.signal?.aborted;
    };
    const reason = scopeReason(ctx) ?? (identityCurrent() ? undefined : "authority_revoked");
    const admitted = reason === undefined;
    // Scoped currency recomputes the owner's scope decision on every check.
    // Publication requires scoped currency when the snapshot was admitted;
    // an initially denied snapshot may still publish its denial report.
    return {
      admitted,
      ...(reason ? { reason } : {}),
      isCurrent: () => identityCurrent() && (!scoped || enabled(ctx)),
      publishCurrent: () => identityCurrent() && (!scoped || !admitted || enabled(ctx)),
    };
  }

  function completionWitness(ctx: ExtensionContext, event: AgentBeforeSettleEvent): Witness | undefined {
    if (!enabled(ctx) || !completed(event, ctx)) return undefined;
    const proof = deps.lastProof(ctx.sessionManager);
    const assistant = event.context.llmMessages.at(-1);
    const leaf = ctx.sessionManager.getLeafId();
    if (!proof || !leaf || assistant?.role !== "assistant" || assistant.stopReason !== "stop") return undefined;
    if (!authority(ctx, proof) || !proof.userMessage.deref() || !entryMatches(ctx, leaf, assistant)) return undefined;
    return { proof, assistant: new WeakRef(assistant), leaf, settled: false,
      classifierGeneration: deps.classifierGeneration(ctx.sessionManager) };
  }

  function remember(ctx: ExtensionContext, event: AgentBeforeSettleEvent): void {
    invalidate(ctx.sessionManager, "next_settlement");
    const witness = completionWitness(ctx, event);
    if (!witness) return;
    const sessionWitnesses = witnesses.get(ctx.sessionManager) ?? [];
    sessionWitnesses.push(witness);
    witnesses.set(ctx.sessionManager, sessionWitnesses.slice(-10));
    deps.trace(ctx.sessionManager, witness.proof.userMessage.deref(), "witness_created", "completion_observed");
  }

  function settle(ctx: ExtensionContext, aborted: boolean): void {
    const sessionWitnesses = witnesses.get(ctx.sessionManager);
    const witness = sessionWitnesses?.at(-1);
    if (!witness) return;
    if (aborted || ctx.sessionManager.getLeafId() !== witness.leaf || !authority(ctx, witness.proof)) {
      invalidate(ctx.sessionManager, aborted ? "settlement_aborted" : "settlement_changed");
      return;
    }
    witness.settled = true;
    deps.trace(ctx.sessionManager, witness.proof.userMessage.deref(), "witness_settled", "completion_confirmed");
  }

  function eligibleWitness(ctx: ExtensionContext, witness: Witness | undefined): witness is Witness {
    return witness?.settled === true && authority(ctx, witness.proof)
      && witness.classifierGeneration === deps.classifierGeneration(ctx.sessionManager);
  }

  function eligibleForDecision(ctx: ExtensionContext, request: ModelRouteRequest): boolean {
    return request.reason === "user" && enabled(ctx);
  }

  function beginObservation(ctx: ExtensionContext, requestId?: string): DecisionObservation {
    const decision: DecisionObservation = {
      sessionId: observedClassifierSessionId(ctx.sessionManager),
      configGeneration: deps.getState().configGeneration ?? 0,
      classifierGeneration: deps.classifierGeneration(ctx.sessionManager),
      requestId, at: Date.now(), history: "not_observed",
    };
    // Unobserved identity must not retain a record or affect routing.
    if (decision.sessionId) decisions.set(ctx.sessionManager, decision);
    else decisions.delete(ctx.sessionManager);
    return decision;
  }

  function forRoute(ctx: ExtensionContext, request: ModelRouteRequest, boundary?: Boundary, requestId?: string): TypeSafeContext | undefined {
    revokeRoute(ctx.sessionManager);
    const decision = beginObservation(ctx, requestId);
    const omit = (reason: string): undefined => {
      decision.history = "omitted";
      decision.reason = reason;
      deps.trace(ctx.sessionManager, boundary?.message, "history_omitted", reason, requestId);
      return undefined;
    };
    if (request.reason !== "user") return omit("non_user_request");
    const inactive = inactiveScope(deps.getState(), ctx, deps.classifierEnabled(ctx));
    if (inactive) return omit(inactive);
    const native = deps.getState().config.classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative;
    const missing = (reason: string): TypeSafeContext | undefined => {
      omit(reason);
      return native ? routeContext(ctx, request, boundary, undefined, decision) : undefined;
    };
    if (!boundary) return missing("boundary_unproved");
    const all = witnesses.get(ctx.sessionManager) ?? [];
    const maximum = historyLimit(deps.getState());
    const recent = recentEligibleWitnesses(ctx, all, maximum);
    if (!recent.length) return missing(all.length ? "witness_stale_or_unsettled" : "witness_missing");
    return routeContext(ctx, request, boundary, recent, decision);
  }

  function isLiveWitness(ctx: ExtensionContext, witness: Witness): boolean {
    return eligibleWitness(ctx, witness) && Boolean(witness.proof.userMessage.deref()) && Boolean(witness.assistant.deref());
  }

  function recentEligibleWitnesses(ctx: ExtensionContext, all: readonly Witness[], maximum: number): Witness[] {
    const recent: Witness[] = [];
    for (const witness of all.slice(-maximum).reverse()) {
      if (!isLiveWitness(ctx, witness)) break;
      recent.push(witness);
    }
    return recent.reverse();
  }

  function routeContext(
    ctx: ExtensionContext,
    request: ModelRouteRequest,
    boundary: Boundary | undefined,
    exchanges: readonly Witness[] | undefined,
    decision: DecisionObservation,
  ): TypeSafeContext | undefined {
    const requestId = decision.requestId;
    const config = deps.getState().config;
    const controller = new AbortController();
    const generation = deps.classifierGeneration(ctx.sessionManager);
    const decisionAuthority = boundary ?? {
      ...deps.getEpochs(ctx.sessionManager),
      sessionId: ctx.sessionManager.getHeader()?.id ?? "",
      configGeneration: deps.getState().configGeneration ?? 0,
    };
    const manager = ctx.sessionManager;
    const current = () => {
      if (deps.getState().config !== config || !authority(ctx, decisionAuthority)) return false;
      if (deps.classifierGeneration(manager) !== generation) return false;
      if (exchanges && exchanges.some(witness => !witnesses.get(manager)?.includes(witness))) return false;
      if (boundary && !currentBoundary(ctx, boundary)) return false;
      return !request.signal?.aborted && !ctx.signal?.aborted;
    };
    const isCurrent = () => {
      if (!current() && !controller.signal.aborted) {
        controller.abort(new Error("Classifier context authority changed"));
        deps.trace(ctx.sessionManager, boundary?.message, "authority_revoked", "authority_changed", requestId);
      }
      return !controller.signal.aborted;
    };
    const initiallyCurrent = isCurrent();
    if (!initiallyCurrent && config.classifier?.backend !== CLASSIFIER_BACKEND_IDS.piNative) return undefined;
    if (initiallyCurrent) activeRoutes.set(manager, controller);
    const capture = () => {
      if (!boundary || !exchanges) return undefined;
      const settled = exchanges.map(witness => ({ user: witness.proof.userMessage.deref(), assistant: witness.assistant.deref() }));
      if (settled.some(exchange => !exchange.user || !exchange.assistant)) return undefined;
      const result = inspectClassifierHistory(request.messages, boundary.message, settled as { user: object; assistant: object }[]);
      if ("history" in result) {
        decision.history = "captured";
        decision.reason = (result.history.exchanges?.length ?? 1) === 1 ? "bounded_exchange" : "bounded_exchanges";
        deps.trace(ctx.sessionManager, boundary.message, "history_captured", decision.reason, requestId);
        return result.history;
      }
      decision.history = "omitted";
      decision.reason = result.reason;
      deps.trace(ctx.sessionManager, boundary.message, "history_omitted", result.reason, requestId);
      return undefined;
    };
    return {
      signal: controller.signal, isCurrent, capture,
      // A superseded callback can update only its detached decision object.
      observeNative: observation => recordNativeObservation(decision, observation),
      observeDirect: (sends, history, outcome) => {
        decision.transport = { delegatedSends: sends, delegatedHistory: sends === 0 ? "not_observed" : history ? "included" : "prompt-only", outcome };
        decision.at = Date.now();
      },
    };
  }

  function witnessState(ctx: ExtensionContext): string {
    const witness = witnesses.get(ctx.sessionManager)?.at(-1);
    if (!witness) return "missing";
    if (!eligibleWitness(ctx, witness)) return "stale_or_unsettled";
    if (!witness.proof.userMessage.deref() || !witness.assistant.deref()) return "collected";
    return "settled";
  }

  /** Passive read. The adapter admits only an existing current classifier session. */
  function evidence(ctx: ExtensionContext): Evidence[] {
    const state = deps.getState();
    const last = currentObservation(ctx);
    const generation = deps.classifierGeneration(ctx.sessionManager);
    const current = currentEvidence(ctx, state, last, generation);
    const historical = last ? decisionEvidence(last, state.configGeneration ?? 0, generation)
      : { source: "classifier_context_last", status: "unknown" as const, reason: "decision_not_observed" };
    return [current, historical];
  }

  function currentObservation(ctx: ExtensionContext): DecisionObservation | undefined {
    const observed = decisions.get(ctx.sessionManager);
    const sessionId = observedClassifierSessionId(ctx.sessionManager);
    return sessionId && observed?.sessionId === sessionId ? observed : undefined;
  }

  function effectiveInactiveReason(state: HistoryScope): string | undefined {
    // Context scope already requires an explicit direct backend and enabled classifier.
    const backend = state.config.classifier?.backend;
    if (hasClassifierConfigErrors(state.config, backend, true)) return "classifier_config_invalid";
    if (backend === CLASSIFIER_BACKEND_IDS.typesafe && !deps.typeSafeCredentialAvailable()) return "typesafe_credential_missing";
    return undefined;
  }

  function historyLimit(state: ReturnType<Dependencies["getState"]>): number {
    return state.config.classifier?.context?.maxExchanges ?? 3;
  }

  function currentEvidence(ctx: ExtensionContext, state: ReturnType<Dependencies["getState"]>, last: DecisionObservation | undefined, generation: number): Evidence {
    const classifier = state.config.classifier;
    const configured = classifier?.context?.enabled === true;
    const native = classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative;
    const model = classifier?.piNative?.model;
    // Effective availability is diagnostic-only: keep routing/cache eligibility unchanged.
    const inactive = inactiveScope(state, ctx, deps.classifierEnabled(ctx)) ?? effectiveInactiveReason(state);
    const availability = inactive ? { status: "disabled" as const, reason: inactive }
      : native ? nativeAvailability(last, model, state.configGeneration ?? 0, generation)
        : { status: "available" as const };
    return {
      source: "classifier_context", ...availability,
      facts: { configured, availability: availabilityLabel(availability.status, configured),
        scope: inactive ?? "eligible_auto", witness: witnessState(ctx), maxExchanges: historyLimit(state),
        ...(native && identifier(model) ? { configuredModel: model } : {}) },
    };
  }

  function resultObserver(ctx: ExtensionContext): (result: ClassificationResult) => void {
    const decision = currentObservation(ctx);
    return result => {
      if (!decision) return;
      decision.result = {
        classification: result.kind === "classified" ? result.source : result.kind,
        ...(result.kind === "classified" && result.judgment ? { classificationBackend: result.judgment.backend } : {}),
      };
      decision.at = Date.now();
    };
  }

  return { invalidate, remember, settle, forRoute, releaseRoute, eligibleForDecision, evidence, resultObserver, diagnosticAuthority };
}
