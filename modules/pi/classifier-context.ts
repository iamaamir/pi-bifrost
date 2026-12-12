import type { AgentBeforeSettleEvent, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "./state.ts";
import { CLASSIFIER_BACKEND_IDS } from "../../classifier-backends.ts";
import { classifierContextEnabled } from "../../classifier-semantics.ts";
import { isBifrostAuto } from "../../virtual-model.ts";
import type { TypeSafeContext } from "../../typesafe-classifier.ts";
import { inspectClassifierHistory } from "../conversation-context/capture.ts";

type Manager = ExtensionContext["sessionManager"];
type Epochs = { readonly branchEpoch: number; readonly manualGeneration: number };
type Authority = Epochs & { readonly sessionId: string; readonly configGeneration: number };
type Boundary = Authority & { readonly entryId: string; readonly message: object };
type PriorProof = Authority & { readonly userMessage: WeakRef<object> };
type SettledExchange = { readonly witness: Witness; readonly user: object; readonly assistant: object };
type Witness = { readonly proof: PriorProof; readonly assistant: WeakRef<object>; readonly leaf: string; readonly classifierGeneration: number; settled: boolean };

interface Dependencies {
  readonly getState: () => Pick<BifrostState, "config" | "enabled" | "pinned" | "configGeneration">;
  readonly getEpochs: (manager: Manager) => Epochs;
  readonly classifierEnabled: (ctx: ExtensionContext) => boolean;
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

/** Shared host scope for routing and status. A settled witness is checked separately. */
export function classifierHistoryEligible(state: HistoryScope, ctx: ExtensionContext, classifierEnabled: boolean): boolean {
  return inactiveScope(state, ctx, classifierEnabled) === undefined;
}

function completed(event: AgentBeforeSettleEvent, ctx: ExtensionContext): boolean {
  return event.outcome === "completed" && !event.continue && !event.context.canContinue
    && event.context.pendingMessages.length === 0 && !ctx.signal?.aborted;
}

/** One content-free settlement witness per host session. Epochs belong to the existing dispatch owner. */
export function createPiClassifierContext(deps: Dependencies) {
  const witnesses = new WeakMap<object, Witness>();

  function invalidate(manager: object, reason: string): void {
    const witness = witnesses.get(manager);
    witnesses.delete(manager);
    if (witness) deps.trace(manager, witness.proof.userMessage.deref(), "witness_invalidated", reason);
  }

  function enabled(ctx: ExtensionContext): boolean {
    const state = deps.getState();
    return classifierHistoryEligible(state, ctx, deps.classifierEnabled(ctx));
  }

  function authority(ctx: ExtensionContext, boundary: Authority): boolean {
    const epochs = deps.getEpochs(ctx.sessionManager);
    return ctx.sessionManager.getHeader()?.id === boundary.sessionId
      && epochs.branchEpoch === boundary.branchEpoch && epochs.manualGeneration === boundary.manualGeneration
      && (deps.getState().configGeneration ?? 0) === boundary.configGeneration && enabled(ctx);
  }

  function remember(ctx: ExtensionContext, event: AgentBeforeSettleEvent): void {
    invalidate(ctx.sessionManager, "next_settlement");
    if (!enabled(ctx) || !completed(event, ctx)) return;
    const proof = deps.lastProof(ctx.sessionManager);
    const assistant = event.context.llmMessages.at(-1);
    const leaf = ctx.sessionManager.getLeafId();
    if (!proof || !leaf || assistant?.role !== "assistant" || assistant.stopReason !== "stop") return;
    if (!authority(ctx, proof) || !proof.userMessage.deref() || !entryMatches(ctx, leaf, assistant)) return;
    witnesses.set(ctx.sessionManager, { proof, assistant: new WeakRef(assistant), leaf, settled: false,
      classifierGeneration: deps.classifierGeneration(ctx.sessionManager) });
    deps.trace(ctx.sessionManager, proof.userMessage.deref(), "witness_created", "completion_observed");
  }

  function settle(ctx: ExtensionContext, aborted: boolean): void {
    const witness = witnesses.get(ctx.sessionManager);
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

  function forRoute(ctx: ExtensionContext, request: ModelRouteRequest, boundary?: Boundary, requestId?: string): TypeSafeContext | undefined {
    const omit = (reason: string): undefined => {
      deps.trace(ctx.sessionManager, boundary?.message, "history_omitted", reason, requestId);
      return undefined;
    };
    if (request.reason !== "user") return omit("non_user_request");
    const inactive = inactiveScope(deps.getState(), ctx, deps.classifierEnabled(ctx));
    if (inactive) return omit(inactive);
    const native = deps.getState().config.classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative;
    const missing = (reason: string): TypeSafeContext | undefined => {
      omit(reason);
      return native ? routeContext(ctx, request, boundary, undefined, requestId) : undefined;
    };
    if (!boundary) return missing("boundary_unproved");
    const witness = witnesses.get(ctx.sessionManager);
    if (!eligibleWitness(ctx, witness)) return missing(witness ? "witness_stale_or_unsettled" : "witness_missing");
    const user = witness.proof.userMessage.deref();
    const assistant = witness.assistant.deref();
    if (!user || !assistant) return missing("witness_collected");
    return routeContext(ctx, request, boundary, { witness, user, assistant }, requestId);
  }

  function routeContext(
    ctx: ExtensionContext,
    request: ModelRouteRequest,
    boundary: Boundary | undefined,
    exchange: SettledExchange | undefined,
    requestId?: string,
  ): TypeSafeContext | undefined {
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
      if (exchange && witnesses.get(manager) !== exchange.witness) return false;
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
    const capture = () => {
      if (!boundary || !exchange) return undefined;
      const result = inspectClassifierHistory(request.messages, boundary.message, { user: exchange.user, assistant: exchange.assistant });
      if ("history" in result) {
        deps.trace(ctx.sessionManager, boundary.message, "history_captured", "bounded_exchange", requestId);
        return result.history;
      }
      deps.trace(ctx.sessionManager, boundary.message, "history_omitted", result.reason, requestId);
      return undefined;
    };
    return { signal: controller.signal, isCurrent, capture };
  }

  return { invalidate, remember, settle, forRoute, eligibleForDecision };
}
