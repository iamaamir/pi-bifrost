import type { EconomicSignal } from "./contracts.ts";

/**
 * Recursive freeze for economic DTO copies.
 *
 * Publication, policy normalization and reconciliation exchange frozen DTOs.
 * This is the single owner of that copy discipline for the economic domain. It
 * freezes only objects the caller has already copied; it must never be pointed
 * at caller-owned configuration or observation records.
 */
export function cloneEconomicSignal(signal: EconomicSignal): EconomicSignal {
  return {
    ...signal,
    windows: signal.windows.map((window) => ({ ...window, period: { ...window.period } })),
  };
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
