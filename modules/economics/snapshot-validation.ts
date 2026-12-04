import { effectiveWindowStamp, isRuntimeEconomicSignal, isRuntimeEconomicSource } from "./immutability.ts";
import type { AllowanceWindow, EconomicDiagnostic, EconomicSignal, EconomicSnapshot, EconomicValidationResult, EconomicWindowWatermark, ReservePolicy } from "./contracts.ts";
import { diagnostic, safeEpoch, safeRevision, boundedId, MAX_SCOPE_ALIASES } from "./validation-primitives.ts";
import { MAX_WINDOWS_PER_ECONOMIC_SIGNAL, validateEconomicSignal } from "./observation-validation.ts";
import { validateEconomicEvidencePolicy, validateEconomicPolicy, type EconomicEvidencePolicy } from "./policy-validation.ts";

export const MAX_ECONOMIC_SIGNALS = 256;
export const MAX_ECONOMIC_WATERMARKS = MAX_ECONOMIC_SIGNALS * MAX_WINDOWS_PER_ECONOMIC_SIGNAL;

export function watermarkKey(value: Pick<EconomicWindowWatermark, "sourceId" | "scopeRef" | "windowId">): string {
  return JSON.stringify([value.sourceId, value.scopeRef, value.windowId]);
}

function registeredWatermark(watermark: EconomicWindowWatermark, policy: EconomicEvidencePolicy): boolean {
  return (Array.isArray(policy.sources) ? policy.sources : [])
    .some((source) => source?.id === watermark.sourceId && source?.scopeRef === watermark.scopeRef);
}

function malformedWatermark(watermark: EconomicWindowWatermark): boolean {
  return !safeRevision(watermark.periodSequence) || !safeRevision(watermark.revision)
    || !boundedId(watermark.sourceId, MAX_SCOPE_ALIASES)
    || !boundedId(watermark.scopeRef, MAX_SCOPE_ALIASES)
    || !boundedId(watermark.windowId) || !boundedId(watermark.periodId);
}

function invalidWatermark(watermark: EconomicWindowWatermark, policy: EconomicEvidencePolicy): boolean {
  const conflict = (watermark as unknown as Record<string, unknown>).conflictedUntil;
  return malformedWatermark(watermark) || !registeredWatermark(watermark, policy)
    || (conflict !== undefined && (!safeEpoch(conflict)
      || !policy.sources.some((source) => source.id === watermark.sourceId && isRuntimeEconomicSource(source))));
}

function validateWatermarks(snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const keys = new Set<string>();
  for (const watermark of Array.isArray(snapshot?.watermarks) ? snapshot.watermarks : []) {
    if (!watermark || typeof watermark !== "object" || Array.isArray(watermark)) {
      diagnostics.push(diagnostic("snapshot.invalid_watermark"));
      continue;
    }
    const key = watermarkKey(watermark);
    if (invalidWatermark(watermark, policy)) {
      diagnostics.push(diagnostic("snapshot.invalid_watermark", "error", { sourceId: watermark.sourceId, scopeRef: watermark.scopeRef, windowId: watermark.windowId }));
    }
    if (keys.has(key)) diagnostics.push(diagnostic("snapshot.duplicate_watermark", "error", { sourceId: watermark.sourceId, scopeRef: watermark.scopeRef, windowId: watermark.windowId }));
    keys.add(key);
  }
  return diagnostics;
}

function matchingWatermark(signal: EconomicSignal, window: AllowanceWindow, watermarks: EconomicSnapshot["watermarks"]) {
  return watermarks.find((item) => item && typeof item === "object" && !Array.isArray(item)
    && watermarkKey(item) === watermarkKey({ sourceId: signal.sourceId, scopeRef: signal.scopeRef, windowId: window.id }));
}

function missingWatermark(signal: EconomicSignal, window: AllowanceWindow, watermarks: EconomicSnapshot["watermarks"]): boolean {
  const watermark = matchingWatermark(signal, window, watermarks);
  return !watermark || !window.period || watermark.periodId !== window.period.id
    || watermark.periodSequence !== window.period.sequence || watermark.revision < effectiveWindowStamp(signal, window).revision;
}

function signalWatermarkDiagnostic(signal: EconomicSignal, window: AllowanceWindow): EconomicDiagnostic {
  return diagnostic("snapshot.watermark_missing", "error", { sourceId: signal.sourceId, scopeRef: signal.scopeRef, windowId: window.id });
}

function validateSignalWatermarkWindow(
  signal: EconomicSignal,
  window: AllowanceWindow,
  watermarks: EconomicSnapshot["watermarks"],
): EconomicDiagnostic[] {
  if (!window || typeof window !== "object" || !boundedId(window.id)) return [];
  return missingWatermark(signal, window, watermarks) ? [signalWatermarkDiagnostic(signal, window)] : [];
}

function validateSignalWatermarks(snapshot: EconomicSnapshot): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const watermarks = Array.isArray(snapshot?.watermarks) ? snapshot.watermarks : [];
  for (const signal of Array.isArray(snapshot?.signals) ? snapshot.signals : []) {
    if (!signal || typeof signal !== "object" || !Array.isArray(signal.windows)) continue;
    for (const window of signal.windows) diagnostics.push(...validateSignalWatermarkWindow(signal, window, watermarks));
  }
  return diagnostics;
}

function validateSignals(snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const signalKeys = new Set<string>();
  for (const signal of Array.isArray(snapshot?.signals) ? snapshot.signals : []) {
    if (!signal || typeof signal !== "object" || Array.isArray(signal)) {
      diagnostics.push(diagnostic("snapshot.invalid_signal"));
      continue;
    }
    diagnostics.push(...validateEconomicSignal(signal, policy, isRuntimeEconomicSignal(signal)));
    const key = JSON.stringify([signal.sourceId, signal.scopeRef]);
    if (signalKeys.has(key)) diagnostics.push(diagnostic("snapshot.duplicate_signal", "error", { sourceId: signal.sourceId, scopeRef: signal.scopeRef }));
    signalKeys.add(key);
  }
  return diagnostics;
}

function validateSnapshotHeader(snapshot: EconomicSnapshot): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (!safeRevision(snapshot?.revision)) diagnostics.push(diagnostic("snapshot.invalid_revision"));
  if (!Array.isArray(snapshot?.signals) || snapshot.signals.length > MAX_ECONOMIC_SIGNALS) diagnostics.push(diagnostic("snapshot.signal_limit"));
  if (!Array.isArray(snapshot?.watermarks) || snapshot.watermarks.length > MAX_ECONOMIC_WATERMARKS) diagnostics.push(diagnostic("snapshot.watermark_limit"));
  return diagnostics;
}

export function validateEconomicSnapshotShape(snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy): EconomicDiagnostic[] {
  if (!policy || typeof policy !== "object") return [diagnostic("snapshot.invalid_policy")];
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
