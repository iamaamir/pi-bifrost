import { emptyEconomicSnapshot, publishEconomicObservation } from "./economic-signals.ts";
import type {
  EconomicConfig,
  EconomicDiagnostic,
  EconomicSignal,
  EconomicSnapshot,
  EconomicSource,
  ReservePolicy,
} from "./modules/economics/contracts.ts";
import { deepFreeze } from "./modules/economics/immutability.ts";
import { normalizeEconomicPolicy } from "./modules/economics/normalize.ts";
import type { EconomicScope } from "./modules/economics/scope.ts";

// Compatibility boundary: normalization lives in modules/economics.
export { normalizeEconomicPolicy } from "./modules/economics/normalize.ts";

export interface EconomicSnapshotReconciliation {
  readonly snapshot: EconomicSnapshot;
  readonly diagnostics: readonly EconomicDiagnostic[];
  readonly policy?: ReservePolicy;
  /** Last active binding used only to reconcile facts across a disabled period. */
  readonly historyPolicy?: ReservePolicy;
  readonly quarantinedSourceRevisions: ReadonlyMap<string, number>;
}

/**
 * Keep facts only while their source and scope binding remain compatible.
 * Retain compatible window watermarks even when a binding changes, so an old
 * configured observation cannot become current again on reload.
 */
export function reconcileEconomicSnapshot(
  previous: EconomicSnapshot | undefined,
  previousPolicy: ReservePolicy | undefined,
  nextConfig: EconomicConfig | undefined,
  previousQuarantine: ReadonlyMap<string, number> = new Map(),
): EconomicSnapshotReconciliation {
  const prior = previous ?? emptyEconomicSnapshot();
  const policy = normalizeEconomicPolicy(nextConfig);
  if (!policy) {
    return {
      snapshot: prior,
      diagnostics: [],
      quarantinedSourceRevisions: previousQuarantine,
      ...(previousPolicy ? { historyPolicy: previousPolicy } : {}),
    };
  }

  const diagnostics: EconomicDiagnostic[] = [];
  const quarantinedSourceRevisions = new Map(previousQuarantine);
  const compatibleSource = (source: EconomicSource): boolean => {
    const oldSource = previousPolicy?.sources.find((candidate) => candidate.id === source.id && candidate.scopeRef === source.scopeRef);
    if (!oldSource) return false;
    const oldScope = previousPolicy?.scopes[source.scopeRef];
    const nextScope = policy.scopes[source.scopeRef];
    return oldSource.authority === source.authority && sameScope(oldScope, nextScope);
  };
  const compatibleSources = new Set(policy.sources.filter(compatibleSource).map((source) => source.id));
  for (const source of policy.sources) {
    const oldSource = previousPolicy?.sources.find((candidate) => candidate.id === source.id);
    if (oldSource && !compatibleSource(source)) {
      const priorRevisions = prior.signals.filter((signal) => signal.sourceId === source.id).map((signal) => signal.revision);
      if (priorRevisions.length > 0) {
        const oldRevision = Math.max(...priorRevisions);
        if (oldRevision > (quarantinedSourceRevisions.get(source.id) ?? -1)) quarantinedSourceRevisions.set(source.id, oldRevision);
        diagnostics.push({ code: "observation.binding_invalidated", severity: "warning", sourceId: source.id, scopeRef: source.scopeRef, repair: "Provide a fresh observation for the changed source or scope binding." });
      }
    }
  }
  const nextSignals = prior.signals.filter((signal) => {
    const source = policy.sources.find((candidate) => candidate.id === signal.sourceId && candidate.scopeRef === signal.scopeRef);
    const keep = Boolean(source && compatibleSources.has(source.id));
    return keep;
  }).map(cloneSignal);
  const nextSourceKeys = new Set(policy.sources.map((source) => `${source.id}\u0000${source.scopeRef}`));
  const watermarks = prior.watermarks
    .filter((item) => nextSourceKeys.has(`${item.sourceId}\u0000${item.scopeRef}`))
    .map((item) => ({ ...item }));
  let snapshot: EconomicSnapshot = deepFreeze({ revision: prior.revision, signals: nextSignals, watermarks: [...watermarks] });

  for (const observation of nextConfig?.observations ?? []) {
    const quarantineRevision = quarantinedSourceRevisions.get(observation.sourceId);
    if (quarantineRevision !== undefined && observation.revision <= quarantineRevision) {
      diagnostics.push({ code: "observation.binding_invalidated", severity: "warning", sourceId: observation.sourceId, scopeRef: observation.scopeRef, repair: "Provide a fresh observation for the changed source or scope binding." });
      continue;
    }
    const result = publishEconomicObservation(snapshot, policy, observation as EconomicSignal);
    if (result.accepted) {
      snapshot = result.snapshot;
      quarantinedSourceRevisions.delete(observation.sourceId);
    }
    else if (result.code !== "observation_duplicate") diagnostics.push(...result.diagnostics);
  }
  return { snapshot, diagnostics, policy, historyPolicy: policy, quarantinedSourceRevisions };
}

function sameScope(left: EconomicScope | undefined, right: EconomicScope | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return left === right;
  if (left.kind === "model" && right.kind === "model") return left.model === right.model;
  if (left.kind === "provider" && right.kind === "provider") return left.provider === right.provider;
  return left.kind === "account" && right.kind === "account"
    && left.provider === right.provider && left.accountRef === right.accountRef && left.epoch === right.epoch;
}

function cloneSignal(signal: EconomicSignal): EconomicSignal {
  return {
    ...signal,
    windows: signal.windows.map((window) => ({ ...window, period: { ...window.period } })),
  };
}
