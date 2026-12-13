import type { EconomicDiagnostic } from "./contracts.ts";
import type { EconomicEvidencePolicy } from "./policy-validation.ts";
import { MAX_SCOPE_ALIASES, boundedId, diagnostic, safeEpoch, safeRevision, objectFields, arrayItems, type DiagnosticDetail } from "./validation-primitives.ts";

export const MAX_WINDOWS_PER_ECONOMIC_SIGNAL = 16;

/** A qualified source may declare a complete, bounded inventory of window identities. */
export function validExpectedWindowIds(ids: unknown): ids is readonly string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= MAX_WINDOWS_PER_ECONOMIC_SIGNAL
    && Array.from(ids).every((id) => boundedId(id)) && new Set(ids).size === ids.length;
}
const MAX_CURRENCY_CODE = 3;
export const REPAIR_OBSERVATION = "Discard this observation and request a fresh, correctly ordered source snapshot.";
type Fields = Record<string, unknown>;

function observationDiagnostic(code: string, detail: DiagnosticDetail = {}): EconomicDiagnostic {
  return diagnostic(code, "error", detail, REPAIR_OBSERVATION);
}

function invalidQuantity(value: unknown): boolean {
  return typeof value !== "number" || !Number.isFinite(value) || value < 0;
}

function invalidLimit(window: Fields): boolean {
  const { limit, remaining } = window;
  return limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0
    || (typeof remaining === "number" && remaining > limit));
}

function invalidRatio(window: Fields): boolean {
  const { unit, remaining, limit } = window;
  return unit === "ratio" && ((typeof remaining === "number" && remaining > 1) || limit !== undefined);
}

function validateWindowQuantity(window: Fields, detail: DiagnosticDetail): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (invalidQuantity(window["remaining"])) diagnostics.push(observationDiagnostic("observation.invalid_remaining", detail));
  if (invalidLimit(window)) diagnostics.push(observationDiagnostic("observation.invalid_limit", detail));
  if (invalidRatio(window)) diagnostics.push(observationDiagnostic("observation.invalid_ratio", detail));
  return diagnostics;
}

function validateWindowIdentity(window: Fields, detail: DiagnosticDetail): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (!boundedId(window["id"])) diagnostics.push(observationDiagnostic("observation.invalid_window_id", detail));
  const period = objectFields(window["period"]);
  if (!boundedId(period?.["id"]) || !safeRevision(period["sequence"])) {
    diagnostics.push(observationDiagnostic("observation.invalid_period", detail));
  }
  if (!["requests", "tokens", "credits", "ratio", "currency"].some((unit) => unit === window["unit"])) {
    diagnostics.push(observationDiagnostic("observation.invalid_unit", detail));
  }
  return diagnostics;
}

function validateWindowCurrency(window: Fields, detail: DiagnosticDetail): EconomicDiagnostic[] {
  const currency = window["currency"];
  if (window["unit"] === "currency") {
    return !boundedId(currency, MAX_CURRENCY_CODE) || !/^[A-Z]{3}$/.test(currency)
      ? [observationDiagnostic("observation.invalid_currency", detail)] : [];
  }
  return currency !== undefined ? [observationDiagnostic("observation.incompatible_currency", detail)] : [];
}

function validateWindow(window: Fields, detail: DiagnosticDetail, accepted: boolean): EconomicDiagnostic[] {
  return [
    ...(Object.hasOwn(window, "stamp") && (!accepted || !validStamp(window["stamp"]))
      ? [observationDiagnostic("observation.invalid_stamp", detail)] : []),
    ...validateWindowIdentity(window, detail),
    ...validateWindowQuantity(window, detail),
    ...validateWindowCurrency(window, detail),
    ...(window["resetsAt"] !== undefined && !safeEpoch(window["resetsAt"])
      ? [observationDiagnostic("observation.invalid_reset", detail)] : []),
  ];
}

function validateSignalBinding(signal: Fields, policy: EconomicEvidencePolicy, detail: DiagnosticDetail): EconomicDiagnostic[] {
  const { sourceId, scopeRef } = signal;
  const sources = arrayItems(objectFields(policy)?.["sources"]);
  const source = objectFields(sources.find((entry) => objectFields(entry)?.["id"] === sourceId));
  const scopes = objectFields(objectFields(policy)?.["scopes"]);
  const diagnostics: EconomicDiagnostic[] = [];
  if (!source || source["scopeRef"] !== scopeRef || typeof scopeRef !== "string" || !Object.hasOwn(scopes ?? {}, scopeRef)) {
    diagnostics.push(observationDiagnostic("observation.unknown_source", detail));
  }
  if (!boundedId(sourceId, MAX_SCOPE_ALIASES) || !boundedId(scopeRef, MAX_SCOPE_ALIASES)) {
    diagnostics.push(observationDiagnostic("observation.invalid_binding", detail));
  }
  return diagnostics;
}

function validateSignalFacts(signal: Fields, detail: DiagnosticDetail): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const { billing, observedAt, expiresAt, revision } = signal;
  if (!["subscription", "metered", "free", "unknown"].some((kind) => kind === billing)) diagnostics.push(observationDiagnostic("observation.invalid_billing", detail));
  if (!safeEpoch(observedAt) || !safeEpoch(expiresAt) || expiresAt <= observedAt) {
    diagnostics.push(observationDiagnostic("observation.invalid_freshness", detail));
  }
  if (!safeRevision(revision)) diagnostics.push(observationDiagnostic("observation.invalid_revision", detail));
  return diagnostics;
}

function validateSignalWindows(signal: Fields, detail: DiagnosticDetail, accepted: boolean): EconomicDiagnostic[] {
  const windows = signal["windows"];
  if (!Array.isArray(windows) || windows.length > MAX_WINDOWS_PER_ECONOMIC_SIGNAL) {
    return [observationDiagnostic("observation.window_limit", detail)];
  }
  const entries: readonly unknown[] = windows;
  const diagnostics: EconomicDiagnostic[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const window = objectFields(raw) ?? {};
    const id = window["id"];
    const windowDetail = { ...detail, windowId: id };
    diagnostics.push(...validateWindow(window, windowDetail, accepted));
    if (boundedId(id)) {
      if (seen.has(id)) diagnostics.push(observationDiagnostic("observation.duplicate_window", windowDetail));
      seen.add(id);
    }
  }
  return diagnostics;
}

function validStamp(value: unknown): boolean {
  const stamp = objectFields(value);
  if (!stamp || Array.isArray(value)) return false;
  const { observedAt, expiresAt, revision } = stamp;
  return Object.keys(stamp).length === 3 && safeEpoch(observedAt) && safeEpoch(expiresAt)
    && expiresAt > observedAt && safeRevision(revision);
}

export function validateEconomicSignal(value: unknown, policy: EconomicEvidencePolicy, accepted = false): EconomicDiagnostic[] {
  const signal = objectFields(value) ?? {};
  const detail = { sourceId: signal["sourceId"], scopeRef: signal["scopeRef"] };
  return [
    ...(Object.hasOwn(signal, "runtime") && !accepted ? [observationDiagnostic("observation.internal_field", detail)] : []),
    ...validateSignalBinding(signal, policy, detail),
    ...validateSignalFacts(signal, detail),
    ...validateSignalWindows(signal, detail, accepted),
  ];
}
