import { inspectV2ModelScope, type ReliabilityV2State } from "./reliability-v2.ts";
import type { Evidence } from "./modules/diagnostics/contracts.ts";

export interface ReliabilityV2InspectEvidence {
  readonly version: 2;
  readonly status: "initialized" | "unavailable";
  readonly revision?: number;
  readonly observationsEnabled: boolean;
  readonly cooldownOnAllowanceExhausted: boolean;
  readonly scopes?: readonly {
    readonly model: string;
    readonly generation: number;
    readonly recentFailureCount: number;
    readonly openUntil?: number;
  }[];
  readonly observations?: readonly {
    readonly model: string;
    readonly category: string;
    readonly categoryEvidence: string;
    readonly observedAt: number;
    readonly retryAt?: number;
    readonly source: string;
  }[];
  readonly observationCount?: number;
  readonly reasonCode?: string;
}


/** Status for the legacy full-inspection section, owned by the V2 projection. */
export function reliabilityV2SectionEvidence(inspect: ReliabilityV2InspectEvidence): Evidence {
  const initialized = inspect.status === "initialized";
  return { source: "reliability_v2", status: initialized ? "available" : "unavailable",
    ...(initialized ? {} : { reason: inspect.reasonCode ?? "state_unavailable" }),
    facts: { state: inspect.status } };
}

/** Legacy full inspection only. The bounded tool uses the exact-scope projection. */
export function inspectReliabilityV2Facts(snapshot: Readonly<ReliabilityV2State>, observationsEnabled: boolean, cooldownOnAllowanceExhausted: boolean): ReliabilityV2InspectEvidence {
  const scopes = Object.entries(snapshot.scopes).flatMap(([scopeKey, scope]) => {
    const [, length, candidate] = /^model:(\d+):(.+)$/.exec(scopeKey) ?? [];
    const model = Number(length) === candidate?.length ? candidate : undefined;
    return model !== undefined ? [inspectV2ModelScope(model, scope)] : [];
  });
  const observations = Object.values(snapshot.settledOutcomes).flatMap(({ observation }) => observation ? [{
    model: observation.modelKey, category: observation.category, categoryEvidence: observation.categoryEvidence,
    observedAt: observation.observedAt, ...(observation.retryAt === undefined ? {} : { retryAt: observation.retryAt }),
    source: observation.source,
  }] : []);
  return { version: 2, status: "initialized", revision: snapshot.revision, observationsEnabled,
    cooldownOnAllowanceExhausted, scopes: scopes.slice(0, 200), observations: observations.slice(0, 200),
    observationCount: observations.length };
}
