import type { AcceptedEconomicSignal, EconomicSignal, AllowanceWindow, EconomicSource, RuntimeAllowanceBinding } from "./contracts.ts";
import { boundedId } from "./validation-primitives.ts";
import { MAX_WINDOWS_PER_ECONOMIC_SIGNAL } from "./observation-validation.ts";

const runtimeSources = new WeakMap<object, RuntimeAllowanceBinding>();
const runtimeSignals = new WeakSet<object>();

/** Internal composition owns registration; names or copied fields grant no trust. */
export function runtimeEconomicSource(source: EconomicSource, binding: RuntimeAllowanceBinding): EconomicSource {
  const accepted = Object.freeze({ ...source });
  runtimeSources.set(accepted, copyRuntimeBinding(binding));
  return accepted;
}

function copyRuntimeBinding(binding: RuntimeAllowanceBinding): RuntimeAllowanceBinding {
  const ids = binding.expectedWindowIds;
  if (!boundedId(binding.provider) || (ids !== undefined && (!Array.isArray(ids) || !ids.length
    || ids.length > MAX_WINDOWS_PER_ECONOMIC_SIGNAL || !ids.every((id) => boundedId(id)) || new Set(ids).size !== ids.length))) {
    throw new Error("Invalid runtime allowance binding");
  }
  return Object.freeze({ provider: binding.provider, ...(ids === undefined ? {} : { expectedWindowIds: Object.freeze([...ids]) }) });
}

/** Scope and expected windows belong to the registered source, not the sample. */
export function runtimeAllowanceBinding(source: EconomicSource): RuntimeAllowanceBinding | undefined { return runtimeSources.get(source); }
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
