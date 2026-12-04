import type { AllowanceWindow, EconomicDiagnostic, EconomicSignal } from "./contracts.ts";
import type { EconomicEvidencePolicy } from "./policy-validation.ts";
import { MAX_SCOPE_ALIASES, boundedId, diagnostic, safeEpoch, safeRevision } from "./validation-primitives.ts";

export const MAX_WINDOWS_PER_ECONOMIC_SIGNAL = 16;

/** A qualified source may declare a complete, bounded inventory of window identities. */
export function validExpectedWindowIds(ids: unknown): ids is readonly string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= MAX_WINDOWS_PER_ECONOMIC_SIGNAL
    && Array.from(ids).every((id) => boundedId(id)) && new Set(ids).size === ids.length;
}
const MAX_CURRENCY_CODE = 3;
export const REPAIR_OBSERVATION = "Discard this observation and request a fresh, correctly ordered source snapshot.";

function observationDiagnostic(code: string, detail: Partial<Pick<EconomicDiagnostic, "sourceId" | "scopeRef" | "windowId">> = {}): EconomicDiagnostic {
  return diagnostic(code, "error", detail, REPAIR_OBSERVATION);
}

function invalidQuantity(value: unknown): boolean {
  return typeof value !== "number" || !Number.isFinite(value) || value < 0;
}

function invalidLimit(window: AllowanceWindow): boolean {
  return window?.limit !== undefined && (!Number.isFinite(window.limit) || window.limit <= 0 || window.remaining > window.limit);
}

function invalidRatio(window: AllowanceWindow): boolean {
  return window?.unit === "ratio" && (window.remaining > 1 || window.limit !== undefined);
}

function validateWindowQuantity(window: AllowanceWindow, detail: { sourceId: string; scopeRef: string; windowId?: string }): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (invalidQuantity(window?.remaining)) diagnostics.push(observationDiagnostic("observation.invalid_remaining", detail));
  if (invalidLimit(window)) diagnostics.push(observationDiagnostic("observation.invalid_limit", detail));
  if (invalidRatio(window)) diagnostics.push(observationDiagnostic("observation.invalid_ratio", detail));
  return diagnostics;
}

function validateWindowIdentity(window: AllowanceWindow, detail: { sourceId: string; scopeRef: string; windowId?: string }): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (!boundedId(window?.id)) diagnostics.push(observationDiagnostic("observation.invalid_window_id", detail));
  if (!boundedId(window?.period?.id) || !safeRevision(window?.period?.sequence)) {
    diagnostics.push(observationDiagnostic("observation.invalid_period", detail));
  }
  if (!["requests", "tokens", "credits", "ratio", "currency"].includes(window?.unit)) {
    diagnostics.push(observationDiagnostic("observation.invalid_unit", detail));
  }
  return diagnostics;
}

function validateWindowCurrency(window: AllowanceWindow, detail: { sourceId: string; scopeRef: string; windowId?: string }): EconomicDiagnostic[] {
  if (window?.unit === "currency") {
    return !boundedId(window.currency, MAX_CURRENCY_CODE) || !/^[A-Z]{3}$/.test(window.currency)
      ? [observationDiagnostic("observation.invalid_currency", detail)] : [];
  }
  return window?.currency !== undefined ? [observationDiagnostic("observation.incompatible_currency", detail)] : [];
}

function validateWindow(window: AllowanceWindow, sourceId: string, scopeRef: string, accepted: boolean): EconomicDiagnostic[] {
  const detail = { sourceId, scopeRef, windowId: window?.id };
  return [
    ...(window && Object.hasOwn(window, "stamp") && (!accepted || !validStamp((window as unknown as Record<string, unknown>).stamp))
      ? [observationDiagnostic("observation.invalid_stamp", detail)] : []),
    ...validateWindowIdentity(window, detail),
    ...validateWindowQuantity(window, detail),
    ...validateWindowCurrency(window, detail),
    ...(window?.resetsAt !== undefined && !safeEpoch(window.resetsAt)
      ? [observationDiagnostic("observation.invalid_reset", detail)] : []),
  ];
}

function validateSignalBinding(signal: EconomicSignal, policy: EconomicEvidencePolicy, detail: { sourceId: string; scopeRef: string }): EconomicDiagnostic[] {
  const source = (Array.isArray(policy?.sources) ? policy.sources : []).find((entry) => entry?.id === signal?.sourceId);
  const diagnostics: EconomicDiagnostic[] = [];
  if (!source || source.scopeRef !== signal?.scopeRef || !Object.hasOwn(policy.scopes ?? {}, signal?.scopeRef)) {
    diagnostics.push(observationDiagnostic("observation.unknown_source", detail));
  }
  if (!boundedId(signal?.sourceId, MAX_SCOPE_ALIASES) || !boundedId(signal?.scopeRef, MAX_SCOPE_ALIASES)) {
    diagnostics.push(observationDiagnostic("observation.invalid_binding", detail));
  }
  return diagnostics;
}

function validateSignalFacts(signal: EconomicSignal, detail: { sourceId: string; scopeRef: string }): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (!( ["subscription", "metered", "free", "unknown"] as const).includes(signal?.billing)) diagnostics.push(observationDiagnostic("observation.invalid_billing", detail));
  if (!safeEpoch(signal?.observedAt) || !safeEpoch(signal?.expiresAt) || signal.expiresAt <= signal.observedAt) {
    diagnostics.push(observationDiagnostic("observation.invalid_freshness", detail));
  }
  if (!safeRevision(signal?.revision)) diagnostics.push(observationDiagnostic("observation.invalid_revision", detail));
  return diagnostics;
}

function validateSignalWindows(signal: EconomicSignal, detail: { sourceId: string; scopeRef: string }, accepted: boolean): EconomicDiagnostic[] {
  if (!Array.isArray(signal?.windows) || signal.windows.length > MAX_WINDOWS_PER_ECONOMIC_SIGNAL) {
    return [observationDiagnostic("observation.window_limit", detail)];
  }
  const diagnostics: EconomicDiagnostic[] = [];
  const seen = new Set<string>();
  for (const window of signal.windows) {
    diagnostics.push(...validateWindow(window, signal.sourceId, signal.scopeRef, accepted));
    if (window && typeof window === "object" && boundedId(window.id)) {
      if (seen.has(window.id)) diagnostics.push(observationDiagnostic("observation.duplicate_window", { ...detail, windowId: window.id }));
      seen.add(window.id);
    }
  }
  return diagnostics;
}

function validStamp(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const stamp = value as Record<string, unknown>;
  return Object.keys(stamp).length === 3 && safeEpoch(stamp.observedAt) && safeEpoch(stamp.expiresAt)
    && (stamp.expiresAt as number) > (stamp.observedAt as number) && safeRevision(stamp.revision);
}

export function validateEconomicSignal(signal: EconomicSignal, policy: EconomicEvidencePolicy, accepted = false): EconomicDiagnostic[] {
  const detail = { sourceId: signal?.sourceId, scopeRef: signal?.scopeRef };
  return [
    ...(signal && Object.hasOwn(signal, "runtime") && !accepted ? [observationDiagnostic("observation.internal_field", detail)] : []),
    ...validateSignalBinding(signal, policy, detail),
    ...validateSignalFacts(signal, detail),
    ...validateSignalWindows(signal, detail, accepted),
  ];
}
