import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REGISTRY_REFRESH_TTL_MS } from "./registry-refresh.ts";

export { REGISTRY_REFRESH_TTL_MS };

export interface RegistryRefreshState {
  lastRegistryRefreshAt?: number;
  forceRegistryRefresh?: boolean;
}

export interface BifrostModeState {
  enabled: boolean;
  pinned: boolean;
  classifierEnabled: boolean;
  economicMode?: "observe" | "policy";
  dimoutEnabled?: boolean;
  economicPolicyValid?: boolean;
}

export function shouldRefreshRegistry(
  state: RegistryRefreshState,
  now = Date.now(),
  ttlMs = REGISTRY_REFRESH_TTL_MS,
): boolean {
  if (state.forceRegistryRefresh) return true;
  if (state.lastRegistryRefreshAt === undefined) return true;
  return now - state.lastRegistryRefreshAt >= ttlMs;
}

function statusText(ctx: ExtensionContext, tone: "dim" | "accent" | "success" | "warning" | "error", message: string): string {
  const bullet = tone === "success"
    ? ctx.ui.theme.fg("success", "●")
    : tone === "warning"
      ? ctx.ui.theme.fg("warning", "●")
      : tone === "error"
        ? ctx.ui.theme.fg("error", "●")
        : tone === "accent"
          ? ctx.ui.theme.fg("accent", "●")
          : ctx.ui.theme.fg("dim", "●");

  const textColor = tone === "success"
    ? "success"
    : tone === "warning"
      ? "warning"
      : tone === "error"
        ? "error"
        : tone === "accent"
          ? "accent"
          : "dim";

  return `${bullet}${ctx.ui.theme.fg("dim", " Bifrost · ")}${ctx.ui.theme.fg(textColor, message)}`;
}

export function setBifrostStatus(
  ctx: ExtensionContext,
  message?: string,
  tone: "dim" | "accent" | "success" | "warning" | "error" = "dim",
): void {
  if (!ctx.hasUI) return;
  if (!message) {
    ctx.ui.setStatus("bifrost-state", undefined);
    return;
  }

  const text = statusText(ctx, tone, message);
  ctx.ui.setStatus("bifrost-state", text);
}

export function setBifrostWorkingMessage(ctx: ExtensionContext, message?: string): void {
  if (!ctx.hasUI) return;
  ctx.ui.setWorkingMessage(message);
}

function economicStatus(state: BifrostModeState): string {
  if (!state.economicMode) return "";
  const reserve = ` · reserve ${state.economicMode}`;
  if (state.dimoutEnabled === undefined) return reserve;
  return state.dimoutEnabled ? ` · Dimout/reserve ${state.economicMode}` : ` · Dimout off · reserve ${state.economicMode}`;
}

function modeLabel(state: BifrostModeState): { tone: "warning" | "success" | "error"; text: string } {
  if (!state.enabled) return { tone: "warning", text: "off" };
  if (state.pinned) return { tone: "warning", text: "pinned" };
  if (state.economicPolicyValid === false) return { tone: "error", text: "routing policy invalid" };
  const reserve = economicStatus(state);
  if (!state.classifierEnabled) return { tone: "warning", text: `on · classifier off${reserve}` };
  return { tone: "success", text: `on${reserve}` };
}

export function setBifrostModeStatus(ctx: ExtensionContext, state: BifrostModeState): void {
  if (!ctx.hasUI) return;

  const label = modeLabel(state);
  const text = statusText(ctx, label.tone, label.text);
  ctx.ui.setStatus("bifrost-state", text);
}
