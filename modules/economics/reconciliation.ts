import type {
  EconomicConfig,
  EconomicDiagnostic,
  EconomicSnapshot,
  EconomicSignal,
  EconomicSource,
  ReservePolicy,
} from "./contracts.ts";
import { cloneEconomicSignal, deepFreeze } from "./immutability.ts";
import { normalizeEconomicPolicy } from "./normalize.ts";
import { emptyEconomicSnapshot, publishEconomicEvidence, publishEconomicObservation, retireRuntimeEconomicEvidence } from "./publication.ts";
import { validateEconomicEvidencePolicy, type EconomicEvidencePolicy } from "./policy-validation.ts";
import type { EconomicScope } from "./scope.ts";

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
  const prior = retireRuntimeEconomicEvidence(previous ?? emptyEconomicSnapshot());
  const policy = normalizeEconomicPolicy(nextConfig);
  if (!policy) return disabledReconciliation(prior, previousPolicy, previousQuarantine);

  const evidence = reconcileBindings(prior, previousPolicy, { kind: "legacy", policy }, nextConfig?.observations, previousQuarantine);
  return { ...evidence, policy, historyPolicy: policy };
}

type Binding = { kind: "legacy"; policy: ReservePolicy } | { kind: "evidence"; policy: EconomicEvidencePolicy };
type ReconciledFacts = Pick<EconomicSnapshotReconciliation, "snapshot" | "diagnostics" | "quarantinedSourceRevisions">;

export function reconcileEconomicEvidence(
  previous: EconomicSnapshot | undefined,
  previousPolicy: EconomicEvidencePolicy | undefined,
  next: EconomicEvidencePolicy & { readonly observations?: readonly EconomicSignal[] },
  previousQuarantine: ReadonlyMap<string, number> = new Map(),
): ReconciledFacts {
  const prior = previous ?? emptyEconomicSnapshot();
  const validation = validateEconomicEvidencePolicy(next);
  if (!validation.valid) return { snapshot: prior, diagnostics: validation.diagnostics, quarantinedSourceRevisions: previousQuarantine };
  return reconcileBindings(retireRuntimeEconomicEvidence(prior), previousPolicy, { kind: "evidence", policy: next }, next.observations, previousQuarantine);
}

function reconcileBindings(
  prior: EconomicSnapshot,
  previousPolicy: EconomicEvidencePolicy | undefined,
  binding: Binding,
  observations: readonly EconomicSignal[] | undefined,
  previousQuarantine: ReadonlyMap<string, number>,
): ReconciledFacts {
  const { policy } = binding;
  const diagnostics: EconomicDiagnostic[] = [];
  const quarantinedSourceRevisions = new Map(previousQuarantine);
  const compatibleSources = compatibleSourceIds(previousPolicy, policy);
  quarantineInvalidatedBindings(prior, previousPolicy, policy, quarantinedSourceRevisions, diagnostics);
  const retained = retainCompatibleSnapshot(prior, policy, compatibleSources);
  const snapshot = replayConfiguredObservations(retained, binding, observations, quarantinedSourceRevisions, diagnostics);
  return { snapshot, diagnostics, quarantinedSourceRevisions };
}

function disabledReconciliation(
  prior: EconomicSnapshot,
  previousPolicy: ReservePolicy | undefined,
  previousQuarantine: ReadonlyMap<string, number>,
): EconomicSnapshotReconciliation {
  return {
    snapshot: prior,
    diagnostics: [],
    quarantinedSourceRevisions: previousQuarantine,
    ...(previousPolicy ? { historyPolicy: previousPolicy } : {}),
  };
}

function compatibleSourceIds(
  previousPolicy: EconomicEvidencePolicy | undefined,
  nextPolicy: EconomicEvidencePolicy,
): Set<string> {
  return new Set(nextPolicy.sources
    .filter((source) => isCompatibleSource(source, previousPolicy, nextPolicy))
    .map((source) => source.id));
}

function isCompatibleSource(
  source: EconomicSource,
  previousPolicy: EconomicEvidencePolicy | undefined,
  nextPolicy: EconomicEvidencePolicy,
): boolean {
  const oldSource = previousPolicy?.sources.find((candidate) => candidate.id === source.id && candidate.scopeRef === source.scopeRef);
  if (!oldSource) return false;
  const oldScope = previousPolicy?.scopes[source.scopeRef];
  const nextScope = nextPolicy.scopes[source.scopeRef];
  return oldSource.authority === source.authority && sameScope(oldScope, nextScope);
}

function quarantineInvalidatedBindings(
  prior: EconomicSnapshot,
  previousPolicy: EconomicEvidencePolicy | undefined,
  nextPolicy: EconomicEvidencePolicy,
  quarantine: Map<string, number>,
  diagnostics: EconomicDiagnostic[],
): void {
  for (const source of nextPolicy.sources) {
    const oldSource = previousPolicy?.sources.find((candidate) => candidate.id === source.id);
    if (!oldSource || isCompatibleSource(source, previousPolicy, nextPolicy)) continue;
    const priorRevisions = prior.signals
      .filter((signal) => signal.sourceId === source.id)
      .map((signal) => signal.revision);
    if (priorRevisions.length === 0) continue;
    const oldRevision = Math.max(...priorRevisions);
    if (oldRevision > (quarantine.get(source.id) ?? -1)) quarantine.set(source.id, oldRevision);
    diagnostics.push(bindingInvalidated(source.id, source.scopeRef));
  }
}

function bindingInvalidated(sourceId: string, scopeRef: string): EconomicDiagnostic {
  return {
    code: "observation.binding_invalidated",
    severity: "warning",
    sourceId,
    scopeRef,
    repair: "Provide a fresh observation for the changed source or scope binding.",
  };
}

function retainCompatibleSnapshot(
  prior: EconomicSnapshot,
  policy: EconomicEvidencePolicy,
  compatibleSources: ReadonlySet<string>,
): EconomicSnapshot {
  const signals = prior.signals.filter((signal) => {
    const source = policy.sources.find((candidate) => candidate.id === signal.sourceId && candidate.scopeRef === signal.scopeRef);
    return Boolean(source && compatibleSources.has(source.id));
  }).map(cloneEconomicSignal);
  const nextSourceKeys = new Set(policy.sources.map((source) => `${source.id}\u0000${source.scopeRef}`));
  const watermarks = prior.watermarks
    .filter((item) => nextSourceKeys.has(`${item.sourceId}\u0000${item.scopeRef}`))
    .map((item) => ({ ...item }));
  return deepFreeze({ revision: prior.revision, signals, watermarks: [...watermarks] });
}

function replayConfiguredObservations(
  prior: EconomicSnapshot,
  binding: Binding,
  observations: readonly EconomicSignal[] | undefined,
  quarantine: Map<string, number>,
  diagnostics: EconomicDiagnostic[],
): EconomicSnapshot {
  let snapshot = prior;
  for (const observation of observations ?? []) {
    const quarantineRevision = quarantine.get(observation.sourceId);
    if (quarantineRevision !== undefined && observation.revision <= quarantineRevision) {
      diagnostics.push(bindingInvalidated(observation.sourceId, observation.scopeRef));
      continue;
    }
    const result = publishBoundObservation(snapshot, binding, observation);
    if (result.accepted) {
      snapshot = result.snapshot;
      quarantine.delete(observation.sourceId);
    } else if (result.code !== "observation_duplicate") {
      diagnostics.push(...result.diagnostics);
    }
  }
  return snapshot;
}

function publishBoundObservation(snapshot: EconomicSnapshot, binding: Binding, observation: EconomicSignal) {
  return binding.kind === "legacy"
    ? publishEconomicObservation(snapshot, binding.policy, observation)
    : publishEconomicEvidence(snapshot, binding.policy, observation);
}

function sameScope(left: EconomicScope | undefined, right: EconomicScope | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return left === right;
  return sameDeclaredScope(left, right);
}

function sameDeclaredScope(left: EconomicScope, right: EconomicScope): boolean {
  if (left.kind === "model" && right.kind === "model") return left.model === right.model;
  if (left.kind === "provider" && right.kind === "provider") return left.provider === right.provider;
  return left.kind === "account" && right.kind === "account"
    && left.provider === right.provider && left.accountRef === right.accountRef && left.epoch === right.epoch;
}
