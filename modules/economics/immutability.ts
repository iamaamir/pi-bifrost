import type { AcceptedEconomicSignal, EconomicSignal, AllowanceWindow, EconomicSource, RuntimeAllowanceBinding } from "./contracts.ts";
import { boundedId } from "./validation-primitives.ts";
import { validExpectedWindowIds } from "./observation-validation.ts";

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
  if (!boundedId(binding.provider) || (ids !== undefined && !validExpectedWindowIds(ids))) {
    throw new Error("Invalid runtime allowance binding");
  }
  return Object.freeze({ provider: binding.provider, ...(ids === undefined ? {} : { expectedWindowIds: Object.freeze([...ids]) }) });
}

/** Scope and expected windows belong to the registered source, not the sample. */
export function runtimeAllowanceBinding(source: EconomicSource): RuntimeAllowanceBinding | undefined { return runtimeSources.get(source); }
export function isRuntimeEconomicSource(source: unknown): boolean { return typeof source === "object" && source !== null && runtimeSources.has(source); }
export function retireRuntimeEconomicSource(source: EconomicSource): void { runtimeSources.delete(source); }
export function isRuntimeEconomicSignal(signal: unknown): signal is AcceptedEconomicSignal { return typeof signal === "object" && signal !== null && runtimeSignals.has(signal); }
export function acceptRuntimeEconomicSignal(signal: AcceptedEconomicSignal): AcceptedEconomicSignal {
  runtimeSignals.add(signal);
  return signal;
}
export function effectiveWindowStamp(signal: EconomicSignal, window: AllowanceWindow): Pick<EconomicSignal, "observedAt" | "expiresAt" | "revision"> {
  if (!isRuntimeEconomicSignal(signal)) return signal;
  const accepted = signal.windows.find((item) => item === window);
  if (accepted === undefined) throw new Error("Window does not belong to accepted signal");
  return accepted.stamp;
}

/** Copy a signal and its mutable nested window records. */
export function cloneEconomicSignal(signal: EconomicSignal): EconomicSignal {
  if (isRuntimeEconomicSignal(signal)) {
    return acceptRuntimeEconomicSignal({ ...signal,
      windows: signal.windows.map((window) => ({ ...window, period: { ...window.period }, stamp: { ...window.stamp } })),
    });
  }
  return { ...signal, windows: signal.windows.map((window) => ({ ...window, period: { ...window.period } })) };
}

/**
 * Recursively freeze copied economic DTOs; never pass caller-owned records.
 * Publication, normalization and reconciliation use this shared copy discipline.
 */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    const children: unknown[] = Object.values(value);
    for (const child of children) deepFreeze(child);
  }
  return value;
}
