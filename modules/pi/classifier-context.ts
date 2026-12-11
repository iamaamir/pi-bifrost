import type { AgentBeforeSettleEvent, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "./state.ts";
import { classifierContextEnabled } from "../../classifier-semantics.ts";
import { isBifrostAuto } from "../../virtual-model.ts";
import type { TypeSafeContext } from "../../typesafe-classifier.ts";
import { captureClassifierHistory } from "../conversation-context/capture.ts";

type Manager = ExtensionContext["sessionManager"];
type Epochs = { readonly branchEpoch: number; readonly manualGeneration: number };
type Authority = Epochs & { readonly sessionId: string; readonly configGeneration: number };
type Boundary = Authority & { readonly entryId: string; readonly message: object };
type PriorProof = Authority & { readonly userMessage: WeakRef<object> };
type Witness = { readonly proof: PriorProof; readonly assistant: WeakRef<object>; readonly leaf: string; readonly classifierGeneration: number; settled: boolean };

interface Dependencies {
  readonly getState: () => Pick<BifrostState, "config" | "enabled" | "pinned" | "configGeneration">;
  readonly getEpochs: (manager: Manager) => Epochs;
  readonly classifierEnabled: (ctx: ExtensionContext) => boolean;
  readonly classifierGeneration: (manager: Manager) => number;
  readonly lastProof: (manager: Manager) => PriorProof | undefined;
}

function entryMatches(ctx: ExtensionContext, id: string, message: object): boolean {
  const entry = ctx.sessionManager.getEntry(id);
  return entry?.type === "message" && entry.message === message;
}

/** Shared host scope for routing and status. A settled witness is checked separately. */
export function classifierHistoryEligible(state: Pick<BifrostState, "config" | "enabled" | "pinned">, ctx: ExtensionContext, classifierEnabled: boolean): boolean {
  return classifierContextEnabled(state.config) && state.enabled && !state.pinned
    && isBifrostAuto(ctx.model) && process.env.PI_SUBAGENT_CHILD !== "1" && classifierEnabled;
}

function completed(event: AgentBeforeSettleEvent, ctx: ExtensionContext): boolean {
  return event.outcome === "completed" && !event.continue && !event.context.canContinue
    && event.context.pendingMessages.length === 0 && !ctx.signal?.aborted;
}

/** One content-free settlement witness per host session. Epochs belong to the existing dispatch owner. */
export function createPiClassifierContext(deps: Dependencies) {
  const witnesses = new WeakMap<object, Witness>();

  function invalidate(manager: object): void {
    witnesses.delete(manager);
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
    invalidate(ctx.sessionManager);
    if (!enabled(ctx) || !completed(event, ctx)) return;
    const proof = deps.lastProof(ctx.sessionManager);
    const assistant = event.context.llmMessages.at(-1);
    const leaf = ctx.sessionManager.getLeafId();
    if (!proof || !leaf || assistant?.role !== "assistant" || assistant.stopReason !== "stop") return;
    if (!authority(ctx, proof) || !proof.userMessage.deref() || !entryMatches(ctx, leaf, assistant)) return;
    witnesses.set(ctx.sessionManager, { proof, assistant: new WeakRef(assistant), leaf, settled: false,
      classifierGeneration: deps.classifierGeneration(ctx.sessionManager) });
  }

  function settle(ctx: ExtensionContext, aborted: boolean): void {
    const witness = witnesses.get(ctx.sessionManager);
    if (!witness) return;
    if (aborted || ctx.sessionManager.getLeafId() !== witness.leaf || !authority(ctx, witness.proof)) {
      invalidate(ctx.sessionManager);
      return;
    }
    witness.settled = true;
  }

  function eligibleWitness(ctx: ExtensionContext, witness: Witness | undefined): witness is Witness {
    return witness?.settled === true && authority(ctx, witness.proof)
      && witness.classifierGeneration === deps.classifierGeneration(ctx.sessionManager);
  }

  function eligibleForDecision(ctx: ExtensionContext, request: ModelRouteRequest): boolean {
    return request.reason === "user" && enabled(ctx);
  }

  function forRoute(ctx: ExtensionContext, request: ModelRouteRequest, boundary?: Boundary): TypeSafeContext | undefined {
    if (!boundary || !eligibleForDecision(ctx, request)) return undefined;
    const witness = witnesses.get(ctx.sessionManager);
    if (!eligibleWitness(ctx, witness)) return undefined;
    const user = witness.proof.userMessage.deref();
    const assistant = witness.assistant.deref();
    if (!user || !assistant) return undefined;
    return routeContext(ctx, request, boundary, witness, { user, assistant });
  }

  function routeContext(ctx: ExtensionContext, request: ModelRouteRequest, boundary: Boundary, witness: Witness, exchange: { user: object; assistant: object }): TypeSafeContext | undefined {
    const config = deps.getState().config;
    const controller = new AbortController();
    const current = () => deps.getState().config === config && authority(ctx, boundary)
      && witnesses.get(ctx.sessionManager) === witness
      && deps.classifierGeneration(ctx.sessionManager) === witness.classifierGeneration
      && ctx.sessionManager.getLeafId() === boundary.entryId && entryMatches(ctx, boundary.entryId, boundary.message)
      && !request.signal?.aborted && !ctx.signal?.aborted;
    const isCurrent = () => {
      if (!current()) controller.abort(new Error("Classifier context authority changed"));
      return !controller.signal.aborted;
    };
    if (!isCurrent()) return undefined;
    return { signal: controller.signal, isCurrent, capture: () =>
      captureClassifierHistory(request.messages, boundary.message, exchange) };
  }

  return { invalidate, remember, settle, forRoute, eligibleForDecision };
}
