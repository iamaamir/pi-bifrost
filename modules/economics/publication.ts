import type { AcceptedEconomicSignal, AcceptedEconomicWindowWatermark, AllowanceWindow, EconomicDiagnostic, EconomicSignal, EconomicSource, EconomicSnapshot, PublishObservationResult, ReservePolicy } from "./contracts.ts";
import { acceptRuntimeEconomicSignal, isRuntimeEconomicSignal, isRuntimeEconomicSource, runtimeAllowanceBinding, cloneEconomicSignal, deepFreeze } from "./immutability.ts";
import { validateEconomicSignal, REPAIR_OBSERVATION } from "./observation-validation.ts";
import { validateEconomicEvidencePolicy, validateEconomicPolicy, type EconomicEvidencePolicy } from "./policy-validation.ts";
import {
  MAX_ECONOMIC_SIGNALS,
  MAX_ECONOMIC_WATERMARKS,
  validateEconomicSnapshotShape,
  watermarkKey,
} from "./snapshot-validation.ts";
import { diagnostic } from "./validation-primitives.ts";

export type ReportedAllowanceWindow = Pick<AllowanceWindow, "id" | "remaining"> & { readonly resetsAt: number };
export const REPORTED_ALLOWANCE_MAX_AGE_MS = 120_000;

/** Canonical local continuity and revisions, never provider billing-cycle identities. */
export function publishReportedAllowance(
  snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy, source: EconomicSource,
  windows: readonly ReportedAllowanceWindow[], observedAt: number,
): PublishObservationResult {
  if (!Array.isArray(policy.sources) || !policy.sources.includes(source) || !isRuntimeEconomicSource(source)) {
    return publicationFailure(snapshot, "observation_invalid", diagnostic("observation.runtime_source"));
  }
  const matches = (item: { sourceId: string; scopeRef: string }) => item.sourceId === source.id && item.scopeRef === source.scopeRef;
  const marks = snapshot.watermarks.filter(matches);
  if (marks.some((mark) => !/^[1-9]\d*$/.test(mark.periodId))) {
    return publicationFailure(snapshot, "observation_invalid", diagnostic("observation.invalid_period"));
  }
  const revision = Math.max(0, ...snapshot.signals.filter(matches).map((signal) => signal.revision), ...marks.map((mark) => mark.revision)) + 1;
  const observation: EconomicSignal = {
    sourceId: source.id, scopeRef: source.scopeRef, billing: "unknown", observedAt, expiresAt: observedAt + REPORTED_ALLOWANCE_MAX_AGE_MS, revision,
    windows: windows.map((window) => localAllowanceWindow(window, marks.find((mark) => mark.windowId === window.id), observedAt)),
  };
  return publishSparseEconomicEvidence(snapshot, policy, observation);
}

function localAllowanceWindow(window: ReportedAllowanceWindow, mark: EconomicSnapshot["watermarks"][number] | undefined, observedAt: number): AllowanceWindow {
  const advanced = mark && observedAt >= Number(mark.periodId) ? 1 : 0;
  return { ...window, unit: "ratio", period: { id: String(window.resetsAt), sequence: mark ? mark.periodSequence + advanced : 1 } };
}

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
  sparse = false,
  withdraw: readonly string[] = [],
  conflicts: readonly string[] = [],
): PublishObservationResult {
  const initialDiagnostics = publicationDiagnostics(snapshot, policy, observation, sparse);
  if (initialDiagnostics.length > 0) return { accepted: false, code: "observation_invalid", snapshot, diagnostics: initialDiagnostics };

  const prior = snapshot.signals.find((signal) => signal.sourceId === observation.sourceId && signal.scopeRef === observation.scopeRef);
  const provenanceFailure = priorProvenanceFailure(snapshot, prior, sparse);
  if (provenanceFailure) return provenanceFailure;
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
  const watermarks = publicationWatermarks(snapshot, prior, observation, conflicts);
  if (watermarks.length > MAX_ECONOMIC_WATERMARKS) {
    return publicationFailure(snapshot, "snapshot_full", diagnostic("snapshot.watermark_limit", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef }));
  }
  const committed = sparse ? sparseSignal(prior, observation, withdraw) : observation;
  if (committed.windows.length > 16) return publicationFailure(snapshot, "snapshot_full", diagnostic("snapshot.window_limit"));
  return { accepted: true, code: "observation_accepted", snapshot: nextSnapshot(snapshot, committed, signals, watermarks), diagnostics: [] };
}

function publicationDiagnostics(snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy, observation: EconomicSignal, sparse: boolean): EconomicDiagnostic[] {
  const shapeDiagnostics = validateEconomicSnapshotShape(snapshot, policy);
  const observationDiagnostics = validateEconomicSignal(observation, policy);
  const initialDiagnostics = [...shapeDiagnostics, ...observationDiagnostics];
  if (!sparse && usesRuntimeSource(policy, observation)) {
    initialDiagnostics.push(diagnostic("observation.runtime_source"));
  }
  return initialDiagnostics;
}

function usesRuntimeSource(policy: EconomicEvidencePolicy, observation: EconomicSignal): boolean {
  return policy.sources.some((source) => source.id === observation.sourceId && isRuntimeEconomicSource(source));
}

function priorProvenanceFailure(snapshot: EconomicSnapshot, prior: EconomicSignal | undefined, sparse: boolean): PublishObservationResult | undefined {
  if (prior && isRuntimeEconomicSignal(prior) !== sparse) {
    return publicationFailure(snapshot, "observation_invalid", diagnostic("observation.provenance_conflict"));
  }
  return undefined;
}

function publicationWatermarks(snapshot: EconomicSnapshot, prior: EconomicSignal | undefined, observation: EconomicSignal, conflicts: readonly string[]): AcceptedEconomicWindowWatermark[] {
  const watermarks: AcceptedEconomicWindowWatermark[] = snapshot.watermarks.map((watermark) => {
    const previous = prior?.windows.find((window) => window.id === watermark.windowId);
    return watermark.sourceId === observation.sourceId && watermark.scopeRef === observation.scopeRef
      && conflicts.includes(watermark.windowId) && previous?.resetsAt !== undefined
      ? { ...watermark, conflictedUntil: previous.resetsAt } : watermark;
  }).filter((watermark) => !(watermark.sourceId === observation.sourceId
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
  return watermarks;
}

function sparseSignal(prior: EconomicSignal | undefined, observation: EconomicSignal, withdraw: readonly string[]): AcceptedEconomicSignal {
  return acceptRuntimeEconomicSignal({ ...observation, runtime: true,
    windows: [
      ...retainedWindows(prior, observation, withdraw),
      ...observation.windows.map((window) => ({ ...window,
        stamp: { observedAt: observation.observedAt, expiresAt: Math.min(observation.expiresAt, window.resetsAt ?? observation.expiresAt), revision: observation.revision } })),
    ],
  } as AcceptedEconomicSignal);
}

function retainedWindows(prior: EconomicSignal | undefined, observation: EconomicSignal, withdraw: readonly string[]) {
  if (!prior || !isRuntimeEconomicSignal(prior)) return [];
  return prior.windows.filter((window) => !withdraw.includes(window.id)
    && !observation.windows.some((update) => update.id === window.id));
}

/** Host-only sparse ingress; never used by authored replay or Router normalization. */
export function publishSparseEconomicEvidence(
  snapshot: EconomicSnapshot, policy: EconomicEvidencePolicy, observation: EconomicSignal, withdraw: readonly string[] = [],
): PublishObservationResult {
  const validation = validateEconomicEvidencePolicy(policy, { accountDispatch: true });
  if (!validation.valid) return { accepted: false, code: "observation_invalid", snapshot, diagnostics: validation.diagnostics };
  const initialDiagnostics = [...validateEconomicSnapshotShape(snapshot, policy), ...validateEconomicSignal(observation, policy)];
  if (initialDiagnostics.length) return { accepted: false, code: "observation_invalid", snapshot, diagnostics: initialDiagnostics };
  const source = policy.sources.find((item) => item.id === observation.sourceId && item.scopeRef === observation.scopeRef);
  if (!source || !isRuntimeEconomicSource(source) || observation.billing !== "unknown"
    || withdraw.length > 16 || withdraw.some((id) => typeof id !== "string")) {
    return { accepted: false, code: "observation_invalid", snapshot, diagnostics: validation.diagnostics };
  }
  if (!matchesRuntimeBinding(source, policy, observation)) {
    return publicationFailure(snapshot, "observation_invalid", diagnostic("observation.runtime_binding"));
  }
  const prior = snapshot.signals.find((signal) => signal.sourceId === observation.sourceId && signal.scopeRef === observation.scopeRef);
  const conflicts: string[] = [];
  const windows = observation.windows.filter((window) => {
    if (window.resetsAt !== undefined && window.resetsAt <= observation.observedAt) return false;
    const previous = prior?.windows.find((item) => item.id === window.id);
    const watermark = snapshot.watermarks.find((item) => item.sourceId === observation.sourceId
      && item.scopeRef === observation.scopeRef && item.windowId === window.id) as AcceptedEconomicWindowWatermark | undefined;
    if (conflictStillLatched(watermark, window, observation.observedAt)) return false;
    if (previous?.resetsAt !== undefined && observation.observedAt < previous.resetsAt
      && window.resetsAt !== undefined && window.resetsAt !== previous.resetsAt) {
      conflicts.push(window.id);
      return false;
    }
    return true;
  });
  return publishValidatedObservation(snapshot, policy, { ...observation, windows }, true, [...withdraw, ...conflicts], conflicts);
}

function matchesRuntimeBinding(source: EconomicSource, policy: EconomicEvidencePolicy, observation: EconomicSignal): boolean {
  const binding = runtimeAllowanceBinding(source);
  if (!binding) return false;
  const scope = policy.scopes[source.scopeRef];
  const ids = binding.expectedWindowIds;
  return scope?.kind === "provider" && scope.provider === binding.provider
    && (!ids || observation.windows.every((window) => ids.includes(window.id)));
}

type EvidenceBinding = Pick<EconomicSignal, "sourceId" | "scopeRef">;

function removeRetiredEvidence(snapshot: EconomicSnapshot, matches: (item: EvidenceBinding) => boolean): EconomicSnapshot {
  const signals = snapshot.signals.filter((signal) => !matches(signal));
  const watermarks = snapshot.watermarks.filter((item) => !matches(item));
  if (signals.length === snapshot.signals.length && watermarks.length === snapshot.watermarks.length) return snapshot;
  return deepFreeze({ revision: snapshot.revision + 1,
    signals: signals.map(cloneEconomicSignal),
    watermarks: watermarks.map((item) => ({ ...item })),
  });
}

function retireRegisteredEvidence(snapshot: EconomicSnapshot, source: EconomicSource): EconomicSnapshot {
  if (!isRuntimeEconomicSource(source)) return snapshot;
  const matches = (item: EvidenceBinding) => item.sourceId === source.id && item.scopeRef === source.scopeRef;
  const signal = snapshot.signals.find(matches);
  if (signal && !isRuntimeEconomicSignal(signal)) return snapshot;
  return removeRetiredEvidence(snapshot, matches);
}

/** Canonical retirement also drops ordering state; manual/quarantine state is untouched. */
export function retireRuntimeEconomicEvidence(snapshot: EconomicSnapshot, source?: EconomicSource): EconomicSnapshot {
  if (source) return retireRegisteredEvidence(snapshot, source);
  const ids = new Set(snapshot.signals.filter(isRuntimeEconomicSignal).map((signal) => signal.sourceId));
  return removeRetiredEvidence(snapshot, (item) => ids.has(item.sourceId));
}

function conflictStillLatched(watermark: AcceptedEconomicWindowWatermark | undefined, window: AllowanceWindow, observedAt: number): boolean {
  if (watermark?.conflictedUntil === undefined) return false;
  return observedAt < watermark.conflictedUntil || window.resetsAt === undefined
    || window.resetsAt <= watermark.conflictedUntil || window.period.sequence <= watermark.periodSequence;
}
