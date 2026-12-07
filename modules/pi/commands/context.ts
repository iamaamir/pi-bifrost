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

/**
 * Render a filesystem path on one line. Backslashes double so output escapes
 * cannot be confused with literal backslashes; newlines and other control
 * characters cannot split the status line or reach the terminal raw.
 */
export function displayPath(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(
      /[\u0000-\u001f\u007f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}

export async function uiResult(ctx: ExtensionContext, title: string, lines: string[]): Promise<void> {
  if (await showBifrostResult(ctx, title, lines)) return;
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

/** Render a timestamp as ISO text, or `unknown` for an invalid value. */
export function formatDiagnosticTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}
