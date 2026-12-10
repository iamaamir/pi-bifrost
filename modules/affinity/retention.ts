/**
 * Affinity retention decision: given the already-resolved final pool, the
 * strategy winner and a caller-owned anchor, decide whether the anchor may be
 * kept. The resolver still owns pool composition, candidate identity and
 * applying the returned key back to its selected objects.
 */

import type { AffinityMode, PiAffinityModeSource } from "./mode.ts";
import { affinityRetentionEnabled } from "./mode.ts";
import type { AffinityObservation } from "./observation.ts";

export type AffinitySelection = "strategy" | "retained_anchor" | "no_anchor" | "anchor_not_eligible" | "not_applicable";

export type AffinityRouteObservation = AffinityObservation & {
  readonly mode: AffinityMode;
  readonly modeSource?: PiAffinityModeSource;
  readonly selection: AffinitySelection;
  readonly strategyWinner?: string;
  readonly selectedModel?: string;
  readonly selectedTier?: string;
};

export interface AffinityRetentionInput {
  readonly mode: AffinityMode;
  readonly observation: AffinityObservation;
  readonly anchorModelKey?: string;
  /** Ordered final eligible pool the strategy selected from. */
  readonly eligibleModelKeys: readonly string[];
  readonly strategyWinner?: string;
}

export interface AffinityRetentionDecision {
  readonly selection: AffinitySelection;
  /** Present only when the resolver must replace its selected candidate. */
  readonly retainedModelKey?: string;
}

/**
 * The anchor is retained only when it is in the final pool and the strategy did
 * select something else. No winner means no new selection; an anchor that is
 * already the winner is reported as the strategy result.
 */
export function decideAffinityRetention(input: AffinityRetentionInput): AffinityRetentionDecision {
  let selection: AffinitySelection = input.observation.status === "not_applicable"
    ? "not_applicable"
    : input.anchorModelKey === undefined
      ? "no_anchor"
      : "strategy";
  if (affinityRetentionEnabled(input.mode)
    && input.observation.status !== "not_applicable"
    && input.anchorModelKey !== undefined) {
    if (!input.eligibleModelKeys.includes(input.anchorModelKey)) {
      selection = "anchor_not_eligible";
    } else if (input.strategyWinner !== undefined && input.strategyWinner !== input.anchorModelKey) {
      return { selection: "retained_anchor", retainedModelKey: input.anchorModelKey };
    }
  }
  return { selection };
}
