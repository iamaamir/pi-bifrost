/**
 * Affinity mode contract: the single owner of accepted mode names, their
 * aliases and meaning, and the Pi surface defaults. Consumers ask behavioral
 * questions here instead of comparing raw mode strings.
 */

export const AFFINITY_MODE_NAMES = ["off", "observe", "sticky", "retain-within-tier"] as const;

/** Every accepted spelling, including the legacy retention alias. */
export type AffinityMode = (typeof AFFINITY_MODE_NAMES)[number];

/** The normalized spelling used for behavior. */
export type CanonicalAffinityMode = "off" | "observe" | "sticky";

export type PiAffinitySurface = "auto" | "physical";

export type PiAffinityModeSource = "config" | "auto_default" | "physical_default";

/** Preferred name for within-tier retention. */
const PREFERRED_AFFINITY_MODE: CanonicalAffinityMode = "sticky";

/** Accepted historical spelling. It keeps its own text in authored output. */
const LEGACY_AFFINITY_MODE = "retain-within-tier";

const AFFINITY_MODE_CANONICAL: Readonly<Record<AffinityMode, CanonicalAffinityMode>> = Object.freeze({
  off: "off",
  observe: "observe",
  sticky: "sticky",
  [LEGACY_AFFINITY_MODE]: "sticky",
});

interface AffinityModeBehavior {
  /** The mode produces an affinity observation for automatic targets. */
  readonly observes: boolean;
  /** The mode may keep an eligible anchor over the strategy winner. */
  readonly retains: boolean;
}

const AFFINITY_MODE_BEHAVIOR: Readonly<Record<CanonicalAffinityMode, AffinityModeBehavior>> = Object.freeze({
  off: Object.freeze({ observes: false, retains: false }),
  observe: Object.freeze({ observes: true, retains: false }),
  sticky: Object.freeze({ observes: true, retains: true }),
});

/** The Pi Auto default. Physical routing and the resolve-only API stay off. */
const AUTO_AFFINITY_MODE: CanonicalAffinityMode = PREFERRED_AFFINITY_MODE;

/** Normalize an accepted spelling to the mode that owns its behavior. */
export function canonicalAffinityMode(mode: AffinityMode): CanonicalAffinityMode {
  return AFFINITY_MODE_CANONICAL[mode];
}

export function isAffinityMode(value: unknown): value is AffinityMode {
  return typeof value === "string" && Object.hasOwn(AFFINITY_MODE_CANONICAL, value);
}

function behavior(mode: AffinityMode | undefined): AffinityModeBehavior {
  return mode !== undefined && isAffinityMode(mode)
    ? AFFINITY_MODE_BEHAVIOR[canonicalAffinityMode(mode)]
    : AFFINITY_MODE_BEHAVIOR.off;
}

/** Whether this mode reports an anchor observation at all. */
export function affinityObservationEnabled(mode: AffinityMode | undefined): boolean {
  return behavior(mode).observes;
}

/** Exact off check for evidence projection; an out-of-contract value is not off. */
export function affinityModeIsOff(mode: AffinityMode): boolean {
  return mode === "off";
}

/** Whether this mode may retain an eligible anchor instead of the strategy winner. */
export function affinityRetentionEnabled(mode: AffinityMode | undefined): boolean {
  return behavior(mode).retains;
}

/** Pi-host defaults are surface-specific; resolve-only consumers keep their existing config semantics. */
export function resolvePiAffinityMode(
  configuredMode: AffinityMode | undefined,
  surface: PiAffinitySurface,
): { readonly mode: AffinityMode; readonly source: PiAffinityModeSource } {
  if (configuredMode !== undefined) return { mode: configuredMode, source: "config" };
  return surface === "auto"
    ? { mode: AUTO_AFFINITY_MODE, source: "auto_default" }
    : { mode: "off", source: "physical_default" };
}
