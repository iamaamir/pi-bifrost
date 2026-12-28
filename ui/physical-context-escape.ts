import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";

/** Observe Escape without taking terminal or dialog input away from Pi. */
export function observePhysicalContextEscape(
  ctx: ExtensionContext,
  revoke: () => void,
  observeEditorInput: () => void,
): (() => void) | undefined {
  if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.onTerminalInput !== "function") return undefined;
  let active = true;
  try {
    const unsubscribe = ctx.ui.onTerminalInput(data => {
      if (!active || data.startsWith("\u001b[200~") || isKeyRelease(data)) return undefined;
      if (matchesKey(data, Key.escape)) revoke();
      else observeEditorInput();
      return undefined;
    });
    if (typeof unsubscribe !== "function") {
      active = false;
      return undefined;
    }
    return () => {
      active = false;
      try { unsubscribe(); } catch { /* A failed UI cleanup must not resume a handled turn. */ }
    };
  } catch {
    active = false;
    return undefined;
  }
}
