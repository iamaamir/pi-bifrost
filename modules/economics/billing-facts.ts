import { isRuntimeEconomicSignal } from "./immutability.ts";
import { AUTHORITY_RANK, type EconomicAuthority } from "./authority.ts";
import type { BillingMode, EconomicSignal, EconomicSnapshot, ReservePolicy } from "./contracts.ts";
import { matchScope, type DispatchScope, type EconomicHostCapabilities } from "./scope.ts";

export type BillingPreferenceFreshness =
  | "fresh"
  | "stale"
  | "missing"
  | "conflict"
  | "unsupported_scope"
  | "invalid_context";
interface BillingFactContext {
  readonly snapshot: EconomicSnapshot;
  readonly policy: ReservePolicy;
  readonly now: number;
}

export interface ScopeFact {
  readonly billingClass: BillingMode;
  readonly sourceAliases: readonly string[];
  readonly authorities: readonly EconomicAuthority[];
  readonly freshness: BillingPreferenceFreshness;
}

interface ScopeResolution {
  readonly signal?: EconomicSignal;
  readonly freshness: BillingPreferenceFreshness;
}

function isFresh(signal: EconomicSignal, now: number): boolean {
  return now >= signal.observedAt && now < signal.expiresAt;
}

function resolvedSignal(
  signals: readonly EconomicSignal[],
  authorities: ReadonlyMap<string, EconomicAuthority>,
  sourceOrder: readonly string[] | undefined,
): ScopeResolution {
  if (signals.length === 0) return { freshness: "missing" };
  if (sourceOrder !== undefined) {
    for (const sourceId of sourceOrder) {
      const selected = signals.find((signal) => signal.sourceId === sourceId && signal.billing !== "unknown");
      if (selected) return { signal: selected, freshness: "fresh" };
    }
    return { freshness: "fresh" };
  }

  return resolveHighestBillingAuthority(signals, authorities);
}

function resolveHighestBillingAuthority(
  signals: readonly EconomicSignal[],
  authorities: ReadonlyMap<string, EconomicAuthority>,
): ScopeResolution {
  const highest = Math.max(...signals.map((signal) => AUTHORITY_RANK[authorities.get(signal.sourceId) ?? "estimated"]));
  const top = signals.filter((signal) => AUTHORITY_RANK[authorities.get(signal.sourceId) ?? "estimated"] === highest);
  const first = top[0];
  if (!first) return { freshness: "missing" };
  const unresolved = top.find((signal) => signal.billing === "unknown");
  if (unresolved) return { signal: unresolved, freshness: "fresh" };
  if (top.some((signal) => signal.billing !== first.billing)) return { freshness: "conflict" };
  return { signal: first, freshness: "fresh" };
}

export function statusFact(freshness: BillingPreferenceFreshness): ScopeFact {
  return { billingClass: "unknown", sourceAliases: [], authorities: [], freshness };
}

function resolveScopeFact(
  scopeRef: string,
  candidate: DispatchScope,
  input: BillingFactContext,
  capabilities: EconomicHostCapabilities,
): ScopeFact {
  const scope = Object.hasOwn(input.policy.scopes, scopeRef) ? input.policy.scopes[scopeRef] : undefined;
  if (!scope) return statusFact("invalid_context");
  const matches = matchScope(scope, candidate, capabilities);
  if (matches === false) return statusFact("missing");
  if (matches === "unsupported") return statusFact("unsupported_scope");

  return resolveMatchingScope(scopeRef, input);
}

function resolveMatchingScope(scopeRef: string, input: BillingFactContext): ScopeFact {
  const sources = input.policy.sources.filter((source) => source.scopeRef === scopeRef);
  const sourceIds = new Set(sources.map((source) => source.id));
  const allSignals = input.snapshot.signals.filter((signal) => !isRuntimeEconomicSignal(signal) && signal.scopeRef === scopeRef && sourceIds.has(signal.sourceId));
  const freshSignals = allSignals.filter((signal) => isFresh(signal, input.now));
  if (allSignals.length === 0) return statusFact("missing");
  const authorities = new Map(sources.map((source) => [source.id, source.authority]));
  if (freshSignals.length === 0) return traceSignal(allSignals[0], authorities, "stale");
  const sourceOrder = input.policy.sourceOrder && Object.hasOwn(input.policy.sourceOrder, scopeRef)
    ? input.policy.sourceOrder[scopeRef]
    : undefined;
  const resolution = resolvedSignal(freshSignals, authorities, sourceOrder);
  return traceSignal(resolution.signal, authorities, resolution.freshness);
}

function traceSignal(
  signal: EconomicSignal | undefined,
  authorities: ReadonlyMap<string, EconomicAuthority>,
  freshness: BillingPreferenceFreshness,
): ScopeFact {
  if (!signal) return statusFact(freshness);
  return {
    billingClass: signal.billing,
    sourceAliases: [signal.sourceId],
    authorities: [authorities.get(signal.sourceId) ?? "estimated"],
    freshness,
  };
}

function combineScopeFacts(facts: readonly ScopeFact[]): ScopeFact {
  if (facts.length === 0) return statusFact("missing");
  const unresolved = facts.find((fact) => fact.freshness !== "fresh");
  if (unresolved) {
    return {
      ...statusFact(unresolved.freshness),
      sourceAliases: facts.flatMap((fact) => fact.sourceAliases),
      authorities: facts.flatMap((fact) => fact.authorities),
    };
  }
  if (facts.some((fact) => fact.billingClass === "unknown")) {
    return {
      ...statusFact("fresh"),
      sourceAliases: facts.flatMap((fact) => fact.sourceAliases),
      authorities: facts.flatMap((fact) => fact.authorities),
    };
  }
  const [first, ...rest] = facts;
  if (rest.some((fact) => fact.billingClass !== first.billingClass)) {
    return {
      ...statusFact("conflict"),
      sourceAliases: facts.flatMap((fact) => fact.sourceAliases),
      authorities: facts.flatMap((fact) => fact.authorities),
    };
  }
  return {
    billingClass: first.billingClass,
    sourceAliases: facts.flatMap((fact) => fact.sourceAliases),
    authorities: facts.flatMap((fact) => fact.authorities),
    freshness: "fresh",
  };
}

export function candidateFact(candidate: DispatchScope, input: BillingFactContext, capabilities: EconomicHostCapabilities): ScopeFact {
  const facts: ScopeFact[] = [];
  for (const scopeRef of Object.keys(input.policy.scopes)) {
    const scope = input.policy.scopes[scopeRef];
    const matches = matchScope(scope, candidate, capabilities);
    if (matches === false) continue;
    facts.push(matches === "unsupported" ? statusFact("unsupported_scope") : resolveScopeFact(scopeRef, candidate, input, capabilities));
  }
  return combineScopeFacts(facts);
}
