import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observePhysicalContextEscape } from "../../ui/physical-context-escape.ts";
import type { TypeSafeContext } from "../../typesafe-classifier.ts";
import type { createPiClassifierContext } from "./classifier-context.ts";

type Owner = ReturnType<typeof createPiClassifierContext>;

export function createPhysicalContextInput(
  ctx: ExtensionContext,
  owner: Owner,
  interactive: boolean,
  editorChanged: () => void,
) {
  const manager = ctx.sessionManager;
  const token = owner.startPhysicalInput(manager, interactive);
  let context: TypeSafeContext | undefined;
  let stopEscape: (() => void) | undefined;
  let unavailable = false;
  let historyMayHaveBeenSent = false;

  function start(): void {
    if (context || unavailable || !interactive || ctx.mode !== "tui") return;
    const candidate = owner.forPhysical(ctx, token);
    if (!candidate) return;
    const unsubscribe = observePhysicalContextEscape(ctx,
      () => owner.cancelPhysicalInput(ctx.sessionManager, token), editorChanged);
    if (!unsubscribe) {
      unavailable = true;
      owner.releaseRoute(ctx.sessionManager, candidate);
      return;
    }
    stopEscape = unsubscribe;
    context = candidate;
  }

  function release(): void {
    stopEscape?.();
    stopEscape = undefined;
    owner.releaseRoute(ctx.sessionManager, context);
    context = undefined;
  }

  function classifierContext(): TypeSafeContext | undefined {
    if (!context) return undefined;
    return {
      ...context,
      capture: () => {
        const captured = context?.capture();
        if (captured) historyMayHaveBeenSent = true;
        return captured;
      },
      observeNative: observation => {
        context?.observeNative?.(observation);
        if (observation.history === "included" && observation.delegatedSends > 0) historyMayHaveBeenSent = true;
      },
      observeDirect: (sends, history, outcome) => {
        context?.observeDirect?.(sends, history, outcome);
        if (sends > 0 && history) historyMayHaveBeenSent = true;
      },
    };
  }

  return {
    token,
    start,
    release,
    get context() { return context; },
    get unavailable() { return unavailable; },
    get historyMayHaveBeenSent() { return historyMayHaveBeenSent; },
    contextIsStale: () => !!context && !context.isCurrent(),
    classificationCancelled: (outcome: string | undefined) => !!context && (!context.isCurrent() || outcome === "aborted"),
    inputSuperseded: (forcedTier: boolean) => !forcedTier && !unavailable && ctx.mode === "tui" && interactive
      && owner.physicalEnabled(ctx) && !owner.physicalInputCurrent(ctx.sessionManager, token),
    admissionCurrent: (dimoutCurrent: boolean, aborted: boolean) => dimoutCurrent && !aborted && (!context || context.isCurrent()),
    markUnattributedAccepted: (): void => owner.markPhysicalInputAmbiguous(manager),
    acceptCurrent: (accepted: boolean): boolean => {
      if (!accepted || !context) return true;
      if (!context.isCurrent()) return false;
      owner.acceptPhysicalInput(ctx, token, context);
      return true;
    },
    classifierContext,
    modelChangeNotice(selected: string | undefined, current: string, directRule: boolean): string | undefined {
      if (!context || !selected || selected === current) return undefined;
      if (directRule && !historyMayHaveBeenSent) return undefined;
      return `Bifrost recommends ${selected}; generation did not start.${historyMayHaveBeenSent ? " Prior conversation context may have been sent to the classifier." : ""} Use Pi's Open model selector action (app.model.select; Ctrl+L by default, or your custom keymap) to select it, then resubmit. Selecting a model pins Bifrost; run /bifrost unpin to resume routing.`;
    },
    contextualRejection(outcome: string, action?: string): string {
      if (!historyMayHaveBeenSent) return action ? `${outcome} ${action}` : outcome;
      return `${outcome} Generation did not start. Prior conversation context may have been sent to the classifier.${action ? ` ${action}` : ""}`;
    },
  };
}
