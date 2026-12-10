/**
 * Affinity evidence projection for inspect and diagnostics consumers. It reads
 * mode, source and an optional anchor; it never chooses a route.
 */

import type { Evidence } from "../diagnostics/report.ts";
import { affinityObservationEnabled, type AffinityMode, type PiAffinityModeSource } from "./mode.ts";
import type { AffinityAnchor } from "./observation.ts";

export type AffinityInspectEvidence = {
  mode: AffinityMode;
  source: PiAffinityModeSource;
  status: "anchored" | "locality_unknown" | "disabled";
  anchor?: { model: string; provider: string; lastSuccessfulAt: string; ageMs: number };
};

/** Consumers choose whether their access contract permits an existing anchor. */
export function inspectAffinityFacts(mode: AffinityMode, source: PiAffinityModeSource, anchor?: AffinityAnchor, now?: number): AffinityInspectEvidence {
  if (!affinityObservationEnabled(mode)) return { mode, source, status: "disabled" };
  if (!anchor) return { mode, source, status: "locality_unknown" };
  const date = new Date(anchor.lastSuccessfulDispatchAt);
  return { mode, source, status: "anchored", anchor: {
    model: anchor.modelKey, provider: anchor.provider,
    lastSuccessfulAt: Number.isNaN(date.getTime()) ? "unknown" : date.toISOString(),
    ageMs: Math.max(0, (now ?? Date.now()) - anchor.lastSuccessfulDispatchAt),
  } };
}

export function affinityEvidence(mode: AffinityMode, source: PiAffinityModeSource, anchor?: AffinityAnchor): Evidence {
  const facts = inspectAffinityFacts(mode, source, anchor);
  const status = facts.status === "anchored" ? "available" : facts.status === "disabled" ? "disabled" : "unknown";
  return { source: "affinity", status,
    ...(facts.status === "locality_unknown" ? { reason: "anchor_not_collected" } : {}),
    facts: { mode: facts.mode, modeSource: facts.source, state: facts.status } };
}

/** Maps the legacy inspect projection to the same domain-owned evidence. */
export function affinityInspectEvidence(inspect: AffinityInspectEvidence): Evidence {
  const at = inspect.anchor ? Date.parse(inspect.anchor.lastSuccessfulAt) : Number.NaN;
  return affinityEvidence(inspect.mode, inspect.source, Number.isFinite(at) ? {
    modelKey: inspect.anchor!.model, provider: inspect.anchor!.provider, lastSuccessfulDispatchAt: at,
  } : undefined);
}
