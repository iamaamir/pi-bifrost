import type { ModelsRefreshResult } from "@earendil-works/pi-ai";

/**
 * Fixed freshness threshold for automatic registry refresh, checked only on
 * eligible routing/input events. It is not a periodic polling schedule, not a
 * user setting and not a provider-data freshness claim. Forced refreshes can
 * still run before the threshold elapses.
 */
export const REGISTRY_REFRESH_TTL_MS = 30_000;

export interface ProviderRefreshEvidence {
  readonly status: "complete" | "partial" | "stale";
  readonly refreshedAt: number;
}

/**
 * Project Pi's refresh result into content-free evidence for one provider.
 * The caller must pass the providers known to the current registry snapshot.
 */
function errorsHasProvider(errors: unknown, provider: string): boolean | undefined {
  if (typeof errors !== "object" || errors === null) return undefined;
  const has: unknown = Reflect.get(errors, "has");
  if (typeof has !== "function") return undefined;
  try {
    const result: unknown = Reflect.apply(has, errors, [provider]);
    return typeof result === "boolean" ? result : undefined;
  } catch {
    return undefined;
  }
}

export function projectProviderRefreshEvidence(
  result: ModelsRefreshResult | null | undefined,
  provider: string,
  knownProviders: readonly string[],
  observedAt: number,
): ProviderRefreshEvidence {
  const stale = (): ProviderRefreshEvidence => Object.freeze({ status: "stale", refreshedAt: observedAt });
  if (typeof provider !== "string" || provider.length === 0
    || !Array.isArray(knownProviders) || !knownProviders.includes(provider)
    || !Number.isFinite(observedAt) || Math.abs(observedAt) > 8_640_000_000_000_000
    || result === null || result === undefined || typeof result.aborted !== "boolean") return stale();
  if (result.aborted === true) return stale();
  const hasProviderError = errorsHasProvider(result.errors, provider);
  if (hasProviderError === undefined) return stale();
  return Object.freeze({ status: hasProviderError ? "partial" : "complete", refreshedAt: observedAt });
}

export async function waitForRegistryRefresh<T = unknown>(
  refresh: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  onCompleted?: (result: T) => void,
): Promise<"completed" | "aborted"> {
  if (signal?.aborted === true) return "aborted";
  if (signal === undefined) {
    const result = await refresh();
    onCompleted?.(result);
    return "completed";
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", abort);
    const finish = (result: "completed" | "aborted") => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const abort = () => finish("aborted");
    const complete = (result: T) => {
      if (settled) return;
      if (signal.aborted) {
        finish("aborted");
        return;
      }
      settled = true;
      cleanup();
      try {
        onCompleted?.(result);
        resolve("completed");
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      finish("aborted");
      return;
    }
    const run = async (): Promise<void> => {
      if (signal.aborted) {
        finish("aborted");
        return;
      }
      const result = await refresh(signal);
      if (settled) {
        finish("aborted");
        return;
      }
      complete(result);
    };
    void Promise.resolve().then(run).catch((error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
  });
}
