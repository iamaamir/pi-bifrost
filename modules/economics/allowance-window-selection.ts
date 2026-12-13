import { AUTHORITY_RANK, type EconomicAuthority } from "./authority.ts";
import type { AllowanceWindow, EconomicSignal, EconomicSnapshot, ReserveRuleReason } from "./contracts.ts";
import type { EconomicEvidencePolicy } from "./policy-validation.ts";
import { effectiveWindowStamp, isRuntimeEconomicSignal, runtimeAllowanceBinding } from "./immutability.ts";
import { safeEpoch } from "./validation-primitives.ts";

function windowFresh(signal: EconomicSignal, window: AllowanceWindow, now: number): boolean {
  const stamp = effectiveWindowStamp(signal, window);
  if (!safeEpoch(now) || now < stamp.observedAt || now >= stamp.expiresAt) return false;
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
type WinningWindow = RankedWindow & { oldestObservedAt: number };

/** Conservative exclusive bound on evidence from an already-evaluated window.
 * Include all relevant fresh facts and future observation transitions; this
 * may expire presentation before the winning fact itself expires.
 */
export function windowEvidenceDeadline(snapshot: EconomicSnapshot, scopeRef: string, windowId: string, now: number): number {
  let deadline = 8.64e15;
  for (const signal of snapshot.signals) {
    if (signal.scopeRef !== scopeRef) continue;
    const window = signal.windows.find((item) => item.id === windowId);
    if (!window) continue;
    const stamp = effectiveWindowStamp(signal, window);
    if (stamp.observedAt > now) deadline = Math.min(deadline, stamp.observedAt);
    else if (windowFresh(signal, window, now)) deadline = Math.min(deadline, stamp.expiresAt, window.resetsAt ?? deadline);
  }
  return deadline;
}

export function allowanceRatio(window: AllowanceWindow): number | undefined {
  return window.unit === "ratio"
    ? window.remaining
    : window.limit !== undefined && window.limit > 0 ? window.remaining / window.limit : undefined;
}

export function selectWindowFact(
  snapshot: EconomicSnapshot,
  policy: EconomicEvidencePolicy,
  scopeRef: string,
  windowId: string,
  now: number,
): WinningWindow | ReserveRuleReason {
  const signals = snapshot.signals.filter((signal) => signal.scopeRef === scopeRef && signal.windows.some((window) => window.id === windowId));
  if (signals.length === 0) return "missing_fact";
  const sources = new Map(policy.sources.map((source) => [source.id, source]));
  const fresh = signals.filter((signal) => {
    const window = signal.windows.find((item) => item.id === windowId);
    return window !== undefined && windowFresh(signal, window, now);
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
      if (chosen) return { ...chosen, oldestObservedAt: effectiveWindowStamp(chosen.signal, chosen.window).observedAt };
    }
    return "missing_fact";
  }
  return selectHighestAuthority(usable);
}

function selectHighestAuthority(usable: readonly RankedWindow[]): WinningWindow | ReserveRuleReason {
  const highest = Math.max(...usable.map((entry) => AUTHORITY_RANK[entry.authority]));
  const top = usable.filter((entry) => AUTHORITY_RANK[entry.authority] === highest);
  const [chosen, ...rest] = top;
  if (chosen === undefined) return "invalid_fact";
  const [peer] = rest;
  if (peer !== undefined && rest.some((entry) => !sameComparableFact(chosen.window, entry.window))) {
    return chosen.window.period.id !== peer.window.period.id || chosen.window.period.sequence !== peer.window.period.sequence
      ? "period_conflict"
      : "source_conflict";
  }
  return { ...chosen, oldestObservedAt: Math.min(...top.map(({ signal, window }) => effectiveWindowStamp(signal, window).observedAt)) };
}

/** Only an accepted, bound source can establish expected coverage. Facts may be sparse. */
export function allowanceWindowInventory(snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy, scopeRef: string): { windowIds: readonly string[]; known: boolean } {
  const signals = snapshot.signals.filter((signal) => signal.scopeRef === scopeRef);
  const windowIds = new Set(signals.flatMap((signal) => signal.windows.map((window) => window.id)));
  const scope = policy.scopes[scopeRef];
  let known = false;
  for (const signal of signals) {
    if (!isRuntimeEconomicSignal(signal)) continue;
    const source = policy.sources.find((item) => item.id === signal.sourceId && item.scopeRef === scopeRef);
    const binding = source && runtimeAllowanceBinding(source);
    if (scope?.kind !== "provider" || !binding || binding.provider !== scope.provider || !binding.expectedWindowIds) continue;
    known = true;
    for (const id of binding.expectedWindowIds) windowIds.add(id);
  }
  return { windowIds: [...windowIds].sort(), known };
}
