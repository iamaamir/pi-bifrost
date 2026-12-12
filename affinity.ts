/**
 * Compatibility subpath for the published `pi-bifrost/affinity.ts` import.
 * The affinity capability owns the behavior in modules/affinity/; this file
 * preserves the existing root exports only.
 */

export type {
  AffinityMode,
  PiAffinityModeSource,
  PiAffinitySurface,
} from "./modules/affinity/mode.ts";
export { resolvePiAffinityMode } from "./modules/affinity/mode.ts";
export type {
  AffinityAnchor,
  AffinityObservation,
  AffinityObservationInput,
  AffinityTargetOrigin,
} from "./modules/affinity/observation.ts";
export { observeAffinity } from "./modules/affinity/observation.ts";
export type {
  AffinityRouteObservation,
  AffinitySelection,
} from "./modules/affinity/retention.ts";
export type { AffinityInspectEvidence } from "./modules/affinity/evidence.ts";
export {
  affinityEvidence,
  affinityInspectEvidence,
  inspectAffinityFacts,
} from "./modules/affinity/evidence.ts";
