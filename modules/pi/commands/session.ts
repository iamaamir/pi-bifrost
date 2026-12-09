import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "../state.ts";
import { clearBifrostWidgets, log, syncBifrostModeStatus } from "./host-ops.ts";

// Pi adapter handlers for the session mode commands (/bifrost on|off|pin|unpin).
// They own the host effects: manual-control attribution, virtual-model
// hand-off, mode persistence, footer status and output widgets. Routing policy
// and state ownership stay with BifrostState and its existing owners.

export function handleModeOn(ctx: ExtensionContext, state: BifrostState): void {
  state.onManualControl?.(ctx.sessionManager, "on");
  state.enabled = true;
  state.saveModeState();
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost enabled");
}

export async function handleModeOff(ctx: ExtensionContext, state: BifrostState): Promise<void> {
  if (state.selectPhysicalFromVirtual && !(await state.selectPhysicalFromVirtual(ctx))) return;
  state.onManualControl?.(ctx.sessionManager, "off");
  state.enabled = false;
  state.saveModeState();
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost disabled");
}

export async function handleModePin(ctx: ExtensionContext, state: BifrostState): Promise<void> {
  if (state.selectPhysicalFromVirtual && !(await state.selectPhysicalFromVirtual(ctx))) return;
  state.onManualControl?.(ctx.sessionManager, "pin");
  state.pinned = true;
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost pinned");
}

export function handleModeUnpin(ctx: ExtensionContext, state: BifrostState): void {
  state.onManualControl?.(ctx.sessionManager, "unpin");
  state.pinned = false;
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost unpinned");
}
