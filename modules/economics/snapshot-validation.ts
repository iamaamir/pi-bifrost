import { isRuntimeEconomicSignal, isRuntimeEconomicSource } from "./immutability.ts";
import type { EconomicDiagnostic, EconomicSnapshot, EconomicValidationResult, EconomicWindowWatermark, ReservePolicy } from "./contracts.ts";
import { diagnostic, safeEpoch, safeRevision, boundedId, MAX_SCOPE_ALIASES, objectFields, arrayItems } from "./validation-primitives.ts";
import { MAX_WINDOWS_PER_ECONOMIC_SIGNAL, validateEconomicSignal } from "./observation-validation.ts";
import { validateEconomicEvidencePolicy, validateEconomicPolicy, type EconomicEvidencePolicy } from "./policy-validation.ts";

export const MAX_ECONOMIC_SIGNALS = 256;
export const MAX_ECONOMIC_WATERMARKS = MAX_ECONOMIC_SIGNALS * MAX_WINDOWS_PER_ECONOMIC_SIGNAL;
type Fields = Record<string, unknown>;

export function watermarkKey(value: Pick<EconomicWindowWatermark, "sourceId" | "scopeRef" | "windowId">): string {
  return JSON.stringify([value.sourceId, value.scopeRef, value.windowId]);
}

function rawWatermarkKey(value: Fields): string {
  return JSON.stringify([value["sourceId"], value["scopeRef"], value["windowId"]]);
}

function record(value: unknown): Fields | undefined {
  return Array.isArray(value) ? undefined : objectFields(value);
}

function registeredWatermark(watermark: Fields, policy: EconomicEvidencePolicy): boolean {
  return arrayItems(policy.sources).some((value) => {
    const source = objectFields(value);
    return source?.["id"] === watermark["sourceId"] && source?.["scopeRef"] === watermark["scopeRef"];
  });
}

function malformedWatermark(watermark: Fields): boolean {
  return !safeRevision(watermark["periodSequence"]) || !safeRevision(watermark["revision"])
    || !boundedId(watermark["sourceId"], MAX_SCOPE_ALIASES)
    || !boundedId(watermark["scopeRef"], MAX_SCOPE_ALIASES)
    || !boundedId(watermark["windowId"]) || !boundedId(watermark["periodId"]);
}

function invalidWatermark(watermark: Fields, policy: EconomicEvidencePolicy): boolean {
  const conflict = watermark["conflictedUntil"];
  return malformedWatermark(watermark) || !registeredWatermark(watermark, policy)
    || (conflict !== undefined && (!safeEpoch(conflict)
      || !policy.sources.some((source) => source.id === watermark["sourceId"] && isRuntimeEconomicSource(source))));
}

function validateWatermarks(snapshot: Fields, policy: EconomicEvidencePolicy): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const keys = new Set<string>();
  for (const value of arrayItems(snapshot["watermarks"])) {
    const watermark = record(value);
    if (!watermark) {
      diagnostics.push(diagnostic("snapshot.invalid_watermark"));
      continue;
    }
    const key = rawWatermarkKey(watermark);
    const detail = { sourceId: watermark["sourceId"], scopeRef: watermark["scopeRef"], windowId: watermark["windowId"] };
    if (invalidWatermark(watermark, policy)) {
      diagnostics.push(diagnostic("snapshot.invalid_watermark", "error", detail));
    }
    if (keys.has(key)) diagnostics.push(diagnostic("snapshot.duplicate_watermark", "error", detail));
    keys.add(key);
  }
  return diagnostics;
}

function matchingWatermark(signal: Fields, window: Fields, watermarks: readonly unknown[]) {
  const key = JSON.stringify([signal["sourceId"], signal["scopeRef"], window["id"]]);
  for (const value of watermarks) {
    const item = record(value);
    if (item !== undefined && rawWatermarkKey(item) === key) return item;
  }
  return undefined;
}

function missingWatermark(signal: Fields, window: Fields, watermarks: readonly unknown[]): boolean {
  const watermark = matchingWatermark(signal, window, watermarks);
  const period = objectFields(window["period"]);
  if (!watermark || !period || watermark["periodId"] !== period["id"]
    || watermark["periodSequence"] !== period["sequence"]) return true;
  const stamp = isRuntimeEconomicSignal(signal) ? objectFields(window["stamp"]) : signal;
  const revision = stamp?.["revision"];
  const recorded = watermark["revision"];
  return typeof recorded === "number" && typeof revision === "number" && recorded < revision;
}

function validateSignalWatermarkWindow(signal: Fields, value: unknown, watermarks: readonly unknown[]): EconomicDiagnostic[] {
  const window = objectFields(value);
  if (!window || !boundedId(window["id"])) return [];
  return missingWatermark(signal, window, watermarks)
    ? [diagnostic("snapshot.watermark_missing", "error", { sourceId: signal["sourceId"], scopeRef: signal["scopeRef"], windowId: window["id"] })] : [];
}

function validateSignalWatermarks(snapshot: Fields): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const watermarks = arrayItems(snapshot["watermarks"]);
  for (const value of arrayItems(snapshot["signals"])) {
    const signal = objectFields(value);
    if (!signal) continue;
    for (const window of arrayItems(signal["windows"])) diagnostics.push(...validateSignalWatermarkWindow(signal, window, watermarks));
  }
  return diagnostics;
}

function validateSignals(snapshot: Fields, policy: EconomicEvidencePolicy): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const signalKeys = new Set<string>();
  for (const value of arrayItems(snapshot["signals"])) {
    const signal = record(value);
    if (!signal) {
      diagnostics.push(diagnostic("snapshot.invalid_signal"));
      continue;
    }
    diagnostics.push(...validateEconomicSignal(signal, policy, isRuntimeEconomicSignal(signal)));
    const key = JSON.stringify([signal["sourceId"], signal["scopeRef"]]);
    if (signalKeys.has(key)) diagnostics.push(diagnostic("snapshot.duplicate_signal", "error", { sourceId: signal["sourceId"], scopeRef: signal["scopeRef"] }));
    signalKeys.add(key);
  }
  return diagnostics;
}

function validateSnapshotHeader(snapshot: Fields): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (!safeRevision(snapshot["revision"])) diagnostics.push(diagnostic("snapshot.invalid_revision"));
  const { signals, watermarks } = snapshot;
  if (!Array.isArray(signals) || signals.length > MAX_ECONOMIC_SIGNALS) diagnostics.push(diagnostic("snapshot.signal_limit"));
  if (!Array.isArray(watermarks) || watermarks.length > MAX_ECONOMIC_WATERMARKS) diagnostics.push(diagnostic("snapshot.watermark_limit"));
  return diagnostics;
}

export function validateEconomicSnapshotShape(value: EconomicSnapshot, policy: EconomicEvidencePolicy): EconomicDiagnostic[] {
  if (!objectFields(policy)) return [diagnostic("snapshot.invalid_policy")];
  const snapshot = objectFields(value) ?? {};
  return [
    ...validateSnapshotHeader(snapshot),
    ...validateSignals(snapshot, policy),
    ...validateWatermarks(snapshot, policy),
    ...validateSignalWatermarks(snapshot),
  ];
}

export function validateEconomicSnapshot(
  snapshot: EconomicSnapshot,
  policy: ReservePolicy,
  now: number,
): EconomicValidationResult {
  const policyResult = validateEconomicPolicy(policy, { accountDispatch: true });
  return policyResult.valid ? validateSnapshotAndClock(snapshot, policy, now) : policyResult;
}

export function validateEconomicEvidenceSnapshot(
  snapshot: EconomicSnapshot,
  policy: EconomicEvidencePolicy,
  now: number,
): EconomicValidationResult {
  const policyResult = validateEconomicEvidencePolicy(policy, { accountDispatch: true });
  return policyResult.valid ? validateSnapshotAndClock(snapshot, policy, now) : policyResult;
}

function validateSnapshotAndClock(snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy, now: number): EconomicValidationResult {
  const diagnostics = validateEconomicSnapshotShape(snapshot, policy);
  if (!safeEpoch(now)) diagnostics.push(diagnostic("snapshot.invalid_clock"));
  return { valid: diagnostics.length === 0, diagnostics };
}
