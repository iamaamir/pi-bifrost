import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { debug } from "../../../debug.ts";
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

type BindingResult = Awaited<ReturnType<typeof resolveUsageBinding>>;

function bindingSummary(auth: BindingResult): Record<string, unknown> {
  if (auth.kind === "ok" || auth.kind === "unavailable") return { kind: auth.kind };
  return { kind: auth.kind, reason: auth.reason, ...(auth.modelId !== undefined && auth.modelId.length > 0 ? { modelId: auth.modelId } : {}) };
}

function usageResultSummary(result: UsageReadResult): Record<string, unknown> {
  return { kind: result.kind, ...(result.kind === "throttled" && result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}) };
}

function decodedWindowSummary(windows: readonly ReportedAllowanceWindow[] | "denied"): Record<string, unknown> {
  if (windows === "denied") return { kind: "denied", reason: "account_or_token_mismatch" };
  return { kind: windows.length > 0 && windows.length <= 4 ? "ok" : "invalid", windows: windows.slice(0, 4)
    .map((window) => ({ id: window.id, remainingRatio: window.remaining, resetsAt: window.resetsAt })) };
}

/** Pi owns auth and lifecycle; this module owns one bounded read per provider. */
export function createActiveAllowanceAcquisition(providers: readonly UsageProvider[]) {
  const refresh = createAllowanceRefresh<readonly ReportedAllowanceWindow[]>(() => performance.now(), providers.map((item) => item.provider));

  async function read(ctx: ExtensionContext, binding: ActiveAllowanceBinding, signal: AbortSignal): Promise<UsageReadResult<readonly ReportedAllowanceWindow[]>> {
    const requestSignal = ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal;
    debug("allowance", "credential_binding_started", { provider: binding.provider.provider, modelIds: binding.modelIds });
    const auth = await resolveUsageBinding(ctx, binding.provider, binding.modelIds, requestSignal);
    debug("allowance", "credential_binding_finished", { provider: binding.provider.provider, ...bindingSummary(auth) });
    if (requestSignal.aborted) return { kind: "unavailable" };
    if (auth.kind !== "ok") return auth;
    const headers = binding.provider.requestHeaders(auth.apiKey);
    if (!headers) {
      debug("allowance", "credential_binding_finished", { provider: binding.provider.provider, kind: "denied", reason: "request_headers_unavailable" });
      return { kind: "denied" };
    }
    debug("allowance", "usage_request_started", { provider: binding.provider.provider, endpoint: binding.provider.endpoint });
    const response = await readUsage(binding.provider.endpoint, binding.provider.origin, headers, requestSignal,
      (event, fields) => debug("allowance", event, { provider: binding.provider.provider, ...fields }));
    debug("allowance", "usage_request_finished", { provider: binding.provider.provider, ...usageResultSummary(response) });
    if (response.kind !== "ok") return response;
    const windows = binding.provider.decode(response.payload, response.receivedAt, auth.apiKey);
    debug("allowance", "usage_windows_decoded", { provider: binding.provider.provider, ...decodedWindowSummary(windows) });
    if (windows === "denied") return { kind: "denied" };
    if (!windows.length || windows.length > 4) return { kind: "invalid" };
    return { kind: "ok", payload: windows, receivedAt: response.receivedAt };
  }

  function demand(ctx: ExtensionContext, binding: ActiveAllowanceBinding, current: IsCurrent, commit: Commit): void {
    const pending = refresh.demand(binding.provider.provider, true,
      (signal) => read(ctx, binding, signal),
      (result) => {
        if (!current()) return;
        if (result.kind === "denied" || result.kind === "unsupported") {
          commit({ kind: result.kind, provider: binding.provider.provider });
          return;
        }
        if (result.kind === "ok") {
          commit({ kind: "ok", provider: binding.provider.provider,
            windows: result.payload, observedAt: result.receivedAt });
          return;
        }
        commit({ kind: result.kind, provider: binding.provider.provider,
          ...(result.kind === "throttled" && result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
        });
      });
    if (!pending) {
      debug("allowance", "demand_suppressed", { provider: binding.provider.provider, activeReads: refresh.active });
      return;
    }
    debug("allowance", "demand_started", { provider: binding.provider.provider, activeReads: refresh.active });
    // The refresh owner classifies request failures and releases its slot on settlement.
    void pending.then(
      (succeeded) => debug("allowance", "demand_settled", { provider: binding.provider.provider, succeeded }),
      () => debug("allowance", "demand_settled", { provider: binding.provider.provider, succeeded: false }),
    );
  }

  return { demand, retire: refresh.retire, get active() { return refresh.active; } };
}
