import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostConfig } from "../../../config.ts";
import type { ClassifierEnablement } from "../../../runtime-state.ts";
import { clearProbeProgress } from "../../../ui/probe-progress.ts";
import { initSummaryPanel } from "../../../ui/init-save-summary.ts";
import { summaryPanel, summaryText, type SummaryPanelContent } from "../../../ui/summary-panel.ts";
import { showBifrostResult } from "../../../result-viewer.ts";
import { setBifrostModeStatus } from "../../../ux-status.ts";
import type { BifrostState } from "../state.ts";

/** Enablement facts are read from the session, never recomputed here. */
type ClassifierRuntimeState = Pick<BifrostState, "config" | "getClassifierEnablementForSession">;

/** The mode-status widget reads only these facts, so it need not name the full state. */
type BifrostModeStatusState = Pick<
  BifrostState,
  "enabled" | "pinned" | "config" | "economicPolicyValid" | "dimoutPolicy" | "getClassifierEnablementForSession"
>;

export function classifierEnablementFor(
  state: ClassifierRuntimeState,
  ctx: ExtensionContext,
  config: BifrostConfig = state.config,
): ClassifierEnablement {
  return state.getClassifierEnablementForSession(ctx.sessionManager, config);
}

/** One-line explanation of a saved-vs-configured classifier enablement conflict. */
export function classifierConflictNote(
  conflict: { readonly saved: boolean; readonly configured: boolean },
  source: string,
): string {
  if (source === "session") return "explicit session-only override is active";
  if (!conflict.configured && conflict.saved)
    return "configured off takes precedence; /bifrost classifier on overrides only this session";
  return "classification paused. /bifrost classifier on or off affects only this session. To resume configured behavior after restart, back up .pi/bifrost-state.json, remove only classifierEnabled, then run /bifrost reload";
}

export function log(ctx: ExtensionContext, message: string, type?: "info" | "warning" | "error") {
  if (ctx.hasUI) {
    ctx.ui.notify(message, type ?? "info");
  } else {
    console.error(`[bifrost] ${message}`);
  }
}

export function uiBusy(ctx: ExtensionContext, message: string) {
  if (ctx.mode === "tui" && ctx.hasUI) {
    ctx.ui.setWorkingMessage(message);
    ctx.ui.setWorkingVisible(true);
  } else {
    console.error(`[bifrost] ${message}`);
  }
}

export function uiDone(ctx: ExtensionContext) {
  if (ctx.mode === "tui" && ctx.hasUI) {
    ctx.ui.setWorkingMessage(undefined);
    ctx.ui.setWorkingVisible(false);
  }
}

/** One headless path for every command result; `bareBlank` keeps separators unprefixed. */
function uiHeadless(lines: readonly string[], bareBlank = false) {
  for (const line of lines) console.error(bareBlank && !line ? "" : `[bifrost] ${line}`);
}

export function uiOutput(ctx: ExtensionContext, lines: string[], summary = false) {
  if (ctx.mode === "tui" && ctx.hasUI) {
    if (summary) ctx.ui.setWidget("bifrost-output", (_tui, theme) => initSummaryPanel(theme, lines));
    else ctx.ui.setWidget("bifrost-output", lines);
  } else {
    uiHeadless(lines);
  }
}

/** Render structured panel content; headless output keeps the same facts as plain text. */
export function uiSummary(ctx: ExtensionContext, content: SummaryPanelContent) {
  if (ctx.mode === "tui" && ctx.hasUI) {
    ctx.ui.setWidget("bifrost-output", (_tui, theme) => summaryPanel(theme, content));
  } else {
    uiHeadless(summaryText(content), true);
  }
}

function currentOrTrue(isCurrent?: () => boolean): boolean {
  return !isCurrent || isCurrent();
}

export async function uiResult(
  ctx: ExtensionContext,
  title: string,
  lines: string[],
  isCurrent?: () => boolean,
): Promise<void> {
  if (await showBifrostResult(ctx, title, lines, isCurrent)) return;
  // The viewer await is a suspension before first headless output; recheck at the effect.
  if (!currentOrTrue(isCurrent)) return;
  for (const line of lines) console.error(`[bifrost] ${line}`);
}

export function clearBifrostWidgets(ctx: ExtensionContext) {
  if (ctx.mode === "tui" && ctx.hasUI) {
    ctx.ui.setWidget("bifrost-output", []);
    clearProbeProgress(ctx);
  }
}

export function syncBifrostModeStatus(ctx: ExtensionContext, state: BifrostModeStatusState) {
  setBifrostModeStatus(ctx, {
    enabled: state.enabled,
    pinned: state.pinned,
    classifierEnabled: classifierEnablementFor(state, ctx).enabled,
    // The footer label is "reserve"; Dimout or billing preference alone is not a reserve.
    economicMode: state.config.economics?.admission?.length ? state.config.economics.mode : undefined,
    economicPolicyValid: state.economicPolicyValid,
  });
}
