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
import { inspectClassifierHistory, inspectSettledClassifierHistory, type ContextMessage } from "../conversation-context/capture.ts";
import { collectPhysicalMessages, selectSettledPhysicalWitnesses, verifyPhysicalMessages, type PhysicalMessage } from "./physical-context-proof.ts";

type Manager = ExtensionContext["sessionManager"];
type Epochs = { readonly branchEpoch: number; readonly manualGeneration: number };
type Authority = Epochs & { readonly sessionId: string; readonly configGeneration: number };
type Boundary = Authority & { readonly entryId: string; readonly message: object };
type PriorProof = Authority & { readonly userMessage: WeakRef<object> };
type PhysicalWitness = { readonly authority: Authority; readonly classifierGeneration: number; readonly leaf: string; readonly messages: readonly PhysicalMessage[]; readonly inputProvenance: "interactive"; settled: boolean };

type Witness = { readonly proof: PriorProof; readonly assistant: WeakRef<object>; readonly leaf: string; readonly classifierGeneration: number; settled: boolean };

function publishPhysicalHistory(selected: readonly { readonly messages: readonly PhysicalMessage[] }[],
  messages: ContextMessage[], decision: DecisionObservation) {
  const exchanges: { user: object; assistant: object }[] = [];
  for (const witness of selected) {
    const user = witness.messages[0]?.message.deref();
    const assistant = witness.messages.at(-1)?.message.deref();
    if (!user || !assistant) return undefined;
    exchanges.push({ user, assistant });
  }
  const result = inspectSettledClassifierHistory(messages, exchanges);
  decision.history = "history" in result ? "captured" : "omitted";
  decision.reason = "history" in result ? "bounded_exchanges" : result.reason;
  return "history" in result ? result.history : undefined;
}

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
  if (!ctx.model) return "physical_model";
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
  const physicalWitnesses = new WeakMap<object, PhysicalWitness[]>();
  const physicalInputs = new WeakMap<object, { token: symbol; interactive: boolean; pendingLeaf?: string | null; controller?: AbortController; ambiguous: boolean }>();
  const taintedPhysicalInputs = new WeakSet<object>();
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
    physicalWitnesses.delete(manager);
    physicalInputs.get(manager)?.controller?.abort(new Error("Classifier context authority changed"));
    physicalInputs.delete(manager);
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
    if (!isBifrostAuto(ctx.model)) {
      rememberPhysical(ctx, event);
      return;
    }
    const witness = completionWitness(ctx, event);
    if (!witness) return;
    const sessionWitnesses = witnesses.get(ctx.sessionManager) ?? [];
    sessionWitnesses.push(witness);
    witnesses.set(ctx.sessionManager, sessionWitnesses.slice(-10));
    deps.trace(ctx.sessionManager, witness.proof.userMessage.deref(), "witness_created", "completion_observed");
  }

  function settle(ctx: ExtensionContext, aborted: boolean): void {
    if (!isBifrostAuto(ctx.model)) {
      settlePhysical(ctx, aborted);
      return;
    }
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

  function physicalEnabled(ctx: ExtensionContext): boolean {
    const state = deps.getState();
    return !isBifrostAuto(ctx.model) && !!ctx.model && state.enabled && !state.pinned
      && classifierContextEnabled(state.config) && process.env.PI_SUBAGENT_CHILD !== "1"
      && deps.classifierEnabled(ctx);
  }

  function rememberPhysical(ctx: ExtensionContext, event: AgentBeforeSettleEvent): void {
    const input = physicalInputs.get(ctx.sessionManager);
    const pendingLeaf = input?.pendingLeaf;
    const ambiguous = input?.ambiguous ?? true;
    if (input) delete input.pendingLeaf;
    if (pendingLeaf === undefined || ambiguous || !physicalEnabled(ctx) || !completed(event, ctx)) return;
    const witness = physicalSettlement(ctx, event, pendingLeaf);
    if (!witness) return;
    const all = physicalWitnesses.get(ctx.sessionManager) ?? [];
    physicalWitnesses.set(ctx.sessionManager, [...all, witness].slice(-10));
  }

  function physicalSettlementMessages(ctx: ExtensionContext, event: AgentBeforeSettleEvent, pendingLeaf: string | null) {
    const { contextEntries, contextMessages, llmMessages } = event.context;
    const leaf = ctx.sessionManager.getLeafId();
    const sessionId = ctx.sessionManager.getHeader()?.id;
    const last = llmMessages.at(-1);
    if (!leaf || !sessionId || last?.role !== "assistant" || last.stopReason !== "stop") return undefined;
    const messages = collectPhysicalMessages(contextEntries, contextMessages, llmMessages, leaf, id => ctx.sessionManager.getEntry(id));
    if (!messages || messages[0]?.role !== "user" || messages[0].parentId !== pendingLeaf || messages.at(-1)?.message.deref() !== last) return undefined;
    return { leaf, sessionId, messages };
  }

  function physicalSettlement(ctx: ExtensionContext, event: AgentBeforeSettleEvent, pendingLeaf: string | null): PhysicalWitness | undefined {
    const result = physicalSettlementMessages(ctx, event, pendingLeaf);
    if (!result) return undefined;
    return { authority: { ...deps.getEpochs(ctx.sessionManager), sessionId: result.sessionId,
      configGeneration: deps.getState().configGeneration ?? 0 }, classifierGeneration: deps.classifierGeneration(ctx.sessionManager),
      leaf: result.leaf, messages: result.messages, inputProvenance: "interactive", settled: false };
  }

  function physicalWitnessCurrent(ctx: ExtensionContext, witness: PhysicalWitness): boolean {
    const epochs = deps.getEpochs(ctx.sessionManager);
    return physicalEnabled(ctx) && ctx.sessionManager.getHeader()?.id === witness.authority.sessionId
      && epochs.branchEpoch === witness.authority.branchEpoch && epochs.manualGeneration === witness.authority.manualGeneration
      && (deps.getState().configGeneration ?? 0) === witness.authority.configGeneration
      && deps.classifierGeneration(ctx.sessionManager) === witness.classifierGeneration;
  }

  function settlePhysical(ctx: ExtensionContext, aborted: boolean): void {
    const witness = physicalWitnesses.get(ctx.sessionManager)?.at(-1);
    if (!witness) return;
    if (aborted || ctx.signal?.aborted || ctx.sessionManager.getLeafId() !== witness.leaf || !physicalWitnessCurrent(ctx, witness)) {
      physicalWitnesses.delete(ctx.sessionManager);
      return;
    }
    witness.settled = true;
  }

  function startPhysicalInput(manager: Manager, interactive: boolean): symbol {
    const previous = physicalInputs.get(manager);
    previous?.controller?.abort(new Error("Classifier input superseded"));
    const token = Symbol("physical-input");
    const ambiguous = taintedPhysicalInputs.has(manager) || !interactive || previous?.pendingLeaf !== undefined || previous?.ambiguous === true;
    if (ambiguous) taintedPhysicalInputs.add(manager);
    physicalInputs.set(manager, { token, interactive, ambiguous });
    return token;
  }

  function cancelPhysicalInput(manager: Manager, token: symbol): void {
    const input = physicalInputs.get(manager);
    if (input?.token === token) input.controller?.abort(new Error("Physical classifier preflight cancelled"));
  }

  function markPhysicalInputAmbiguous(manager: Manager): void {
    taintedPhysicalInputs.add(manager);
    const input = physicalInputs.get(manager);
    if (input) input.ambiguous = true;
  }

  function acceptPhysicalInput(ctx: ExtensionContext, token: symbol, context: TypeSafeContext): void {
    const input = physicalInputs.get(ctx.sessionManager);
    if (input?.token === token && input.interactive && !input.ambiguous && context.isCurrent()) input.pendingLeaf = ctx.sessionManager.getLeafId();
  }

  function physicalInputIdentity(ctx: ExtensionContext, manager: Manager, token: symbol, model: ExtensionContext["model"], leaf: string | null,
    sessionId: string | undefined, config: ReturnType<Dependencies["getState"]>["config"], owner: Dependencies,
    isEnabled: (ctx: ExtensionContext) => boolean): boolean {
    return physicalInputs.get(manager)?.token === token && isEnabled(ctx) && ctx.model === model
      && manager.getLeafId() === leaf && manager.getHeader()?.id === sessionId && !!sessionId && owner.getState().config === config;
  }

  function physicalRouteEpochs(manager: Manager, owner: Dependencies, epochs: Epochs, configGeneration: number, generation: number): boolean {
    const current = owner.getEpochs(manager);
    return (owner.getState().configGeneration ?? 0) === configGeneration && current.branchEpoch === epochs.branchEpoch
      && current.manualGeneration === epochs.manualGeneration && owner.classifierGeneration(manager) === generation;
  }

  function forPhysical(ctx: ExtensionContext, token: symbol): TypeSafeContext | undefined {
    if (!physicalEnabled(ctx) || physicalInputs.get(ctx.sessionManager)?.token !== token) return undefined;
    revokeRoute(ctx.sessionManager);
    const decision = beginObservation(ctx);
    const manager = ctx.sessionManager;
    const config = deps.getState().config;
    const model = ctx.model;
    const leaf = manager.getLeafId();
    const sessionId = manager.getHeader()?.id;
    const epochs = { ...deps.getEpochs(manager) };
    const generation = deps.classifierGeneration(manager);
    const configGeneration = deps.getState().configGeneration ?? 0;
    const controller = new AbortController();
    activeRoutes.set(manager, controller);
    const input = physicalInputs.get(manager);
    if (!input || input.token !== token) return undefined;
    input.controller = controller;
    let captured: readonly PhysicalMessage[] | undefined;
    const historyBoundaryIdle = () => ctx.isIdle() && !ctx.hasPendingMessages();
    const verifiedMessages = (proofs: readonly PhysicalMessage[]) => verifyPhysicalMessages(proofs, id => manager.getEntry(id));
    const current = () => physicalInputIdentity(ctx, manager, token, model, leaf, sessionId, config, deps, physicalEnabled)
      && physicalRouteEpochs(manager, deps, epochs, configGeneration, generation)
      && !ctx.signal?.aborted && !controller.signal.aborted
      && (!captured || (historyBoundaryIdle() && !taintedPhysicalInputs.has(manager) && !!verifiedMessages(captured)));
    const isCurrent = () => {
      if (!current() && !controller.signal.aborted) controller.abort(new Error("Classifier context authority changed"));
      return !controller.signal.aborted;
    };
    const capture = () => {
      if (!isCurrent() || !historyBoundaryIdle()) return undefined;
      if (taintedPhysicalInputs.has(manager)) {
        decision.history = "omitted";
        decision.reason = "input_provenance_ambiguous";
        return undefined;
      }
      const selected = selectSettledPhysicalWitnesses(physicalWitnesses.get(manager) ?? [], historyLimit(deps.getState()), leaf,
        witness => physicalWitnessCurrent(ctx, witness));
      if (!selected.length) return undefined;
      const proofs = selected.flatMap(witness => witness.messages);
      const messages = verifiedMessages(proofs);
      if (!messages) return undefined;
      const history = publishPhysicalHistory(selected, messages, decision);
      if (history) captured = proofs;
      return history;
    };
    return { signal: controller.signal, isCurrent, capture,
      observeNative: observation => recordNativeObservation(decision, observation),
      observeDirect: (sends, history, outcome) => {
        decision.transport = { delegatedSends: sends, delegatedHistory: sends === 0 ? "not_observed" : history ? "included" : "prompt-only", outcome };
        decision.at = Date.now();
      } };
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
    return isBifrostAuto(ctx.model) ? autoWitnessState(ctx) : physicalWitnessState(ctx);
  }

  function physicalWitnessState(ctx: ExtensionContext): string {
    const witness = physicalWitnesses.get(ctx.sessionManager)?.at(-1);
    if (!witness) return "missing";
    if (!witness.settled || !physicalWitnessCurrent(ctx, witness)) return "stale_or_unsettled";
    return witness.messages.every(message => message.message.deref()) ? "settled" : "collected";
  }

  function autoWitnessState(ctx: ExtensionContext): string {
    const witness = witnesses.get(ctx.sessionManager)?.at(-1);
    if (!witness) return "missing";
    if (!eligibleWitness(ctx, witness)) return "stale_or_unsettled";
    return witness.proof.userMessage.deref() && witness.assistant.deref() ? "settled" : "collected";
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
    const inactive = evidenceInactiveReason(ctx, state);
    const availability = evidenceAvailability(inactive, native, last, model, state.configGeneration ?? 0, generation);
    return {
      source: "classifier_context", ...availability,
      facts: { configured, availability: availabilityLabel(availability.status, configured),
        scope: inactive ?? (isBifrostAuto(ctx.model) ? "eligible_auto" : "eligible_physical"), witness: witnessState(ctx), maxExchanges: historyLimit(state),
        ...(native && identifier(model) ? { configuredModel: model } : {}) },
    };
  }

  function evidenceInactiveReason(ctx: ExtensionContext, state: HistoryScope): string | undefined {
    const hostInactive = !isBifrostAuto(ctx.model) && (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.onTerminalInput !== "function");
    return inactiveScope(state, ctx, deps.classifierEnabled(ctx)) ?? (hostInactive ? "physical_model" : undefined)
      ?? effectiveInactiveReason(state)
      ?? (taintedPhysicalInputs.has(ctx.sessionManager) && !isBifrostAuto(ctx.model) ? "input_provenance_ambiguous" : undefined);
  }

  function evidenceAvailability(inactive: string | undefined, native: boolean, last: DecisionObservation | undefined,
    model: string | undefined, configGeneration: number, generation: number): Pick<Evidence, "status" | "reason"> {
    if (inactive) return { status: "disabled", reason: inactive };
    return native ? nativeAvailability(last, model, configGeneration, generation) : { status: "available" };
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

  return { invalidate, remember, settle, forRoute, startPhysicalInput, cancelPhysicalInput, markPhysicalInputAmbiguous, acceptPhysicalInput, forPhysical, physicalEnabled,
    physicalInputCurrent: (manager: Manager, token: symbol) => physicalInputs.get(manager)?.token === token, releaseRoute, eligibleForDecision, evidence, resultObserver, diagnosticAuthority };
}
