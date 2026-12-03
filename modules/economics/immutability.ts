import type { AcceptedEconomicSignal, EconomicSignal, AllowanceWindow, EconomicSource } from "./contracts.ts";

const runtimeSources = new WeakSet<object>();
const runtimeSignals = new WeakSet<object>();

/** Internal composition owns registration; names or copied fields grant no trust. */
export function runtimeEconomicSource(source: EconomicSource): EconomicSource {
  const accepted = Object.freeze({ ...source });
  runtimeSources.add(accepted);
  return accepted;
}
export function isRuntimeEconomicSource(source: EconomicSource): boolean { return runtimeSources.has(source); }
export function retireRuntimeEconomicSource(source: EconomicSource): void { runtimeSources.delete(source); }
export function isRuntimeEconomicSignal(signal: EconomicSignal): signal is AcceptedEconomicSignal { return runtimeSignals.has(signal); }
export function acceptRuntimeEconomicSignal(signal: AcceptedEconomicSignal): AcceptedEconomicSignal {
  runtimeSignals.add(signal);
  return signal;
}
export function effectiveWindowStamp(signal: EconomicSignal, window: AllowanceWindow): Pick<EconomicSignal, "observedAt" | "expiresAt" | "revision"> {
  return isRuntimeEconomicSignal(signal) ? (window as AcceptedEconomicSignal["windows"][number]).stamp : signal;
}

/** Copy a signal and its mutable nested window records. */
export function cloneEconomicSignal(signal: EconomicSignal): EconomicSignal {
  const copy = {
    ...signal,
    windows: signal.windows.map((window) => ({ ...window, period: { ...window.period },
      ...(isRuntimeEconomicSignal(signal) ? { stamp: { ...effectiveWindowStamp(signal, window) } } : {}),
    })),
  };
  return isRuntimeEconomicSignal(signal) ? acceptRuntimeEconomicSignal({ ...copy, runtime: true } as AcceptedEconomicSignal) : copy;
}

/**
 * Recursively freeze copied economic DTOs; never pass caller-owned records.
 * Publication, normalization and reconciliation use this shared copy discipline.
 */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
