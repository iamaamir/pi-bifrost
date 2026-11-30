import type { EconomicDiagnostic, EconomicSignal, EconomicSnapshot, PublishObservationResult, ReservePolicy } from "./contracts.ts";
import { cloneEconomicSignal, deepFreeze } from "./immutability.ts";
import { validateEconomicSignal, REPAIR_OBSERVATION } from "./observation-validation.ts";
import { validateEconomicEvidencePolicy, validateEconomicPolicy, type EconomicEvidencePolicy } from "./policy-validation.ts";
import {
  MAX_ECONOMIC_SIGNALS,
  MAX_ECONOMIC_WATERMARKS,
  validateEconomicSnapshotShape,
  watermarkKey,
} from "./snapshot-validation.ts";
import { diagnostic } from "./validation-primitives.ts";

export function emptyEconomicSnapshot(): EconomicSnapshot {
  return { revision: 0, signals: [], watermarks: [] };
}

function publicationFailure(
  snapshot: EconomicSnapshot,
  code: PublishObservationResult["code"],
  diagnostic: EconomicDiagnostic,
): PublishObservationResult {
  return { accepted: false, code, snapshot, diagnostics: [diagnostic] };
}

function priorSignalFailure(
  snapshot: EconomicSnapshot,
  prior: EconomicSignal | undefined,
  observation: EconomicSignal,
): PublishObservationResult | undefined {
  if (!prior) return undefined;
  const detail = { sourceId: observation.sourceId, scopeRef: observation.scopeRef };
  if (observation.revision < prior.revision || observation.observedAt < prior.observedAt) {
    return publicationFailure(snapshot, "observation_stale", diagnostic("observation.stale_signal", "warning", detail, REPAIR_OBSERVATION));
  }
  if (observation.revision !== prior.revision) return undefined;
  const duplicate = prior.billing === observation.billing
    && prior.observedAt === observation.observedAt
    && prior.expiresAt === observation.expiresAt
    && stableValue(prior.windows) === stableValue(observation.windows);
  return publicationFailure(
    snapshot,
    duplicate ? "observation_duplicate" : "observation_revision_conflict",
    diagnostic(duplicate ? "observation.duplicate" : "observation.equal_revision_conflict", "warning", detail, REPAIR_OBSERVATION),
  );
}

function stableValue(value: unknown): string | undefined {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableValue(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function watermarkFailure(
  snapshot: EconomicSnapshot,
  watermarks: ReadonlyMap<string, EconomicSnapshot["watermarks"][number]>,
  observation: EconomicSignal,
): PublishObservationResult | undefined {
  for (const window of observation.windows) {
    const previous = watermarks.get(watermarkKey({ sourceId: observation.sourceId, scopeRef: observation.scopeRef, windowId: window.id }));
    if (!previous) continue;
    const detail = { sourceId: observation.sourceId, scopeRef: observation.scopeRef, windowId: window.id };
    if (window.period.sequence < previous.periodSequence) {
      return publicationFailure(snapshot, "observation_stale", diagnostic("observation.stale_period", "warning", detail, REPAIR_OBSERVATION));
    }
    if (window.period.sequence === previous.periodSequence && window.period.id !== previous.periodId) {
      return publicationFailure(snapshot, "observation_period_conflict", diagnostic("observation.period_conflict", "warning", detail, REPAIR_OBSERVATION));
    }
    if (window.period.sequence === previous.periodSequence && observation.revision < previous.revision) {
      return publicationFailure(snapshot, "observation_stale", diagnostic("observation.stale_revision", "warning", detail, REPAIR_OBSERVATION));
    }
  }
  return undefined;
}

function nextSnapshot(
  snapshot: EconomicSnapshot,
  observation: EconomicSignal,
  signals: readonly EconomicSignal[],
  watermarks: EconomicSnapshot["watermarks"],
): EconomicSnapshot {
  return deepFreeze({
    revision: snapshot.revision + 1,
    signals: [...signals.map(cloneEconomicSignal), cloneEconomicSignal(observation)],
    watermarks: watermarks.map((watermark) => ({ ...watermark })),
  });
}

export function publishEconomicObservation(
  snapshot: EconomicSnapshot,
  policy: ReservePolicy,
  observation: EconomicSignal,
): PublishObservationResult {
  const validation = validateEconomicPolicy(policy, { accountDispatch: true });
  if (!validation.valid) return { accepted: false, code: "observation_invalid", snapshot, diagnostics: validation.diagnostics };
  return publishValidatedObservation(snapshot, policy, observation);
}

export function publishEconomicEvidence(
  snapshot: EconomicSnapshot,
  policy: EconomicEvidencePolicy,
  observation: EconomicSignal,
): PublishObservationResult {
  const validation = validateEconomicEvidencePolicy(policy, { accountDispatch: true });
  if (!validation.valid) return { accepted: false, code: "observation_invalid", snapshot, diagnostics: validation.diagnostics };
  return publishValidatedObservation(snapshot, policy, observation);
}

function publishValidatedObservation(
  snapshot: EconomicSnapshot,
  policy: EconomicEvidencePolicy,
  observation: EconomicSignal,
): PublishObservationResult {
  const shapeDiagnostics = validateEconomicSnapshotShape(snapshot, policy);
  const observationDiagnostics = validateEconomicSignal(observation, policy);
  const initialDiagnostics = [...shapeDiagnostics, ...observationDiagnostics];
  if (initialDiagnostics.length > 0) return { accepted: false, code: "observation_invalid", snapshot, diagnostics: initialDiagnostics };

  const prior = snapshot.signals.find((signal) => signal.sourceId === observation.sourceId && signal.scopeRef === observation.scopeRef);
  const priorFailure = priorSignalFailure(snapshot, prior, observation);
  if (priorFailure) return priorFailure;

  const existingWatermarks = new Map(snapshot.watermarks.map((watermark) => [watermarkKey(watermark), watermark]));
  const staleWindow = watermarkFailure(snapshot, existingWatermarks, observation);
  if (staleWindow) return staleWindow;

  const signalKey = JSON.stringify([observation.sourceId, observation.scopeRef]);
  const signals = snapshot.signals.filter((signal) => JSON.stringify([signal.sourceId, signal.scopeRef]) !== signalKey);
  if (signals.length >= MAX_ECONOMIC_SIGNALS) {
    return publicationFailure(snapshot, "snapshot_full", diagnostic("snapshot.signal_limit", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef }));
  }
  const watermarks = snapshot.watermarks.filter((watermark) => !(watermark.sourceId === observation.sourceId
    && watermark.scopeRef === observation.scopeRef
    && observation.windows.some((window) => window.id === watermark.windowId)));
  for (const window of observation.windows) {
    watermarks.push({
      sourceId: observation.sourceId,
      scopeRef: observation.scopeRef,
      windowId: window.id,
      periodId: window.period.id,
      periodSequence: window.period.sequence,
      revision: observation.revision,
    });
  }
  if (watermarks.length > MAX_ECONOMIC_WATERMARKS) {
    return publicationFailure(snapshot, "snapshot_full", diagnostic("snapshot.watermark_limit", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef }));
  }
  return { accepted: true, code: "observation_accepted", snapshot: nextSnapshot(snapshot, observation, signals, watermarks), diagnostics: [] };
}
