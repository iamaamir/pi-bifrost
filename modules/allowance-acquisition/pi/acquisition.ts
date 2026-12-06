import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReportedAllowanceWindow } from "../../economics/publication.ts";
import { readUsage, type UsageReadResult } from "../http.ts";
import { createAllowanceRefresh } from "../refresh.ts";
import { resolveUsageBinding, type UsageProvider } from "./providers.ts";

export interface ActiveAllowanceBinding {
  readonly provider: UsageProvider;
  readonly modelIds: readonly string[];
}

export interface ActiveAllowanceResult {
  readonly kind: UsageReadResult["kind"];
  readonly provider: string;
  readonly windows?: readonly ReportedAllowanceWindow[];
  readonly observedAt?: number;
  readonly retryAfterMs?: number;
}

type IsCurrent = () => boolean;
type Commit = (result: ActiveAllowanceResult) => void;

/** Pi owns auth and lifecycle; this module owns one bounded read per provider. */
export function createActiveAllowanceAcquisition(providers: readonly UsageProvider[]) {
  const refresh = createAllowanceRefresh(() => performance.now(), providers.map((item) => item.provider));

  async function read(ctx: ExtensionContext, binding: ActiveAllowanceBinding, signal: AbortSignal): Promise<UsageReadResult> {
    const requestSignal = ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal;
    const auth = await resolveUsageBinding(ctx, binding.provider, binding.modelIds, requestSignal);
    if (requestSignal.aborted) return { kind: "unavailable" };
    if (auth.kind !== "ok") return auth;
    const headers = binding.provider.requestHeaders(auth.apiKey);
    if (!headers) return { kind: "denied" };
    const response = await readUsage(binding.provider.endpoint, binding.provider.origin, headers, requestSignal);
    if (response.kind !== "ok") return response;
    const windows = binding.provider.decode(response.payload, response.receivedAt, auth.apiKey);
    if (windows === "denied") return { kind: "denied" };
    if (!windows.length || windows.length > 4) return { kind: "invalid" };
    return { kind: "ok", payload: windows, receivedAt: response.receivedAt };
  }

  function demand(ctx: ExtensionContext, binding: ActiveAllowanceBinding, current: IsCurrent, commit: Commit): void {
    void refresh.demand(binding.provider.provider, true,
      (signal) => read(ctx, binding, signal),
      (result) => {
        if (!current()) return;
        if (result.kind === "denied" || result.kind === "unsupported") {
          commit({ kind: result.kind, provider: binding.provider.provider });
          return;
        }
        if (result.kind === "ok") {
          commit({ kind: "ok", provider: binding.provider.provider,
            windows: result.payload as readonly ReportedAllowanceWindow[], observedAt: result.receivedAt });
          return;
        }
        commit({ kind: result.kind, provider: binding.provider.provider,
          ...(result.kind === "throttled" && result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
        });
      });
  }

  return { demand, retire: refresh.retire, get active() { return refresh.active; } };
}
