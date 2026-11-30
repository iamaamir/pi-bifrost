import { AUTHORITY_RANK, type EconomicAuthority } from "./authority.ts";
import type { AllowanceWindow, EconomicSignal, EconomicSnapshot, ReservePolicy, ReserveRuleReason } from "./contracts.ts";
import { safeEpoch } from "./validation-primitives.ts";

function windowFresh(signal: EconomicSignal, window: AllowanceWindow, now: number): boolean {
  if (!safeEpoch(now) || now < signal.observedAt || now >= signal.expiresAt) return false;
  return window.resetsAt === undefined || now < window.resetsAt;
}

function unitCompatible(a: AllowanceWindow, b: AllowanceWindow): boolean {
  return a.unit === b.unit && a.currency === b.currency && a.limit === b.limit;
}

function sameComparableFact(a: AllowanceWindow, b: AllowanceWindow): boolean {
  return a.period.id === b.period.id
    && a.period.sequence === b.period.sequence
    && unitCompatible(a, b)
    && a.remaining === b.remaining
    && a.resetsAt === b.resetsAt;
}

type SelectedWindow = { signal: EconomicSignal; window: AllowanceWindow };
type RankedWindow = SelectedWindow & { authority: EconomicAuthority };

export function selectWindowFact(
  snapshot: EconomicSnapshot,
  policy: ReservePolicy,
  scopeRef: string,
  windowId: string,
  now: number,
): SelectedWindow | ReserveRuleReason {
  const signals = snapshot.signals.filter((signal) => signal.scopeRef === scopeRef && signal.windows.some((window) => window.id === windowId));
  if (signals.length === 0) return "missing_fact";
  const sources = new Map(policy.sources.map((source) => [source.id, source]));
  const fresh = signals.filter((signal) => {
    const window = signal.windows.find((item) => item.id === windowId);
    return Boolean(window && windowFresh(signal, window, now));
  });
  if (fresh.length === 0) return "stale_fact";
  const usable = fresh.flatMap((signal) => {
    const window = signal.windows.find((item) => item.id === windowId);
    const source = sources.get(signal.sourceId);
    return window && source ? [{ signal, window, authority: source.authority }] : [];
  });
  if (usable.length === 0) return "invalid_fact";
  const configuredOrder = policy.sourceOrder && Object.hasOwn(policy.sourceOrder, scopeRef)
    ? policy.sourceOrder[scopeRef] : undefined;
  if (configuredOrder) {
    for (const sourceId of configuredOrder) {
      const chosen = usable.find((entry) => entry.signal.sourceId === sourceId);
      if (chosen) return chosen;
    }
    return "missing_fact";
  }
  return selectHighestAuthority(usable);
}

function selectHighestAuthority(usable: readonly RankedWindow[]): SelectedWindow | ReserveRuleReason {
  const highest = Math.max(...usable.map((entry) => AUTHORITY_RANK[entry.authority]));
  const top = usable.filter((entry) => AUTHORITY_RANK[entry.authority] === highest);
  const [chosen, ...rest] = top;
  if (rest.some((entry) => !sameComparableFact(chosen.window, entry.window))) {
    return chosen.window.period.id !== rest[0]?.window.period.id || chosen.window.period.sequence !== rest[0]?.window.period.sequence
      ? "period_conflict"
      : "source_conflict";
  }
  return chosen;
}
