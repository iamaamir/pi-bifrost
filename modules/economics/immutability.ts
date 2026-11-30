import type { EconomicSignal } from "./contracts.ts";

/** Copy a signal and its mutable nested window records. */
export function cloneEconomicSignal(signal: EconomicSignal): EconomicSignal {
  return {
    ...signal,
    windows: signal.windows.map((window) => ({ ...window, period: { ...window.period } })),
  };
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
