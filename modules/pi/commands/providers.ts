import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { uiBusy, uiDone, uiOutput } from "./host-ops.ts";

// Pi adapter handler for /bifrost providers: a read-only model-registry query
// rendered through the host output helpers. No routing or session-state effect.

export function handleProviders(ctx: ExtensionContext): void {
  uiBusy(ctx, "Loading providers...");
  const available = ctx.modelRegistry.getAvailable();
  const counts = new Map<string, number>();
  for (const m of available) {
    counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
  }
  uiDone(ctx);
  uiOutput(ctx, [
    "available providers:",
    ...Array.from(counts.entries()).map(
      ([provider, count]) => `  ${provider}: ${count} model(s)`,
    ),
  ]);
}
