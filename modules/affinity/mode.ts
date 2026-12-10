/**
 * Affinity mode contract: the single owner of accepted mode names, their
 * meaning, and the Pi surface defaults. Consumers ask behavioral questions
 * here instead of comparing raw mode strings.
 */

export const AFFINITY_MODE_NAMES = ["off", "observe", "retain-within-tier"] as const;

export type AffinityMode = (typeof AFFINITY_MODE_NAMES)[number];

export type PiAffinitySurface = "auto" | "physical";

export type PiAffinityModeSource = "config" | "auto_default" | "physical_default";

interface AffinityModeBehavior {
  /** The mode produces an affinity observation for automatic targets. */
  readonly observes: boolean;
  /** The mode may keep an eligible anchor over the strategy winner. */
  readonly retains: boolean;
}

const AFFINITY_MODE_BEHAVIOR: Readonly<Record<AffinityMode, AffinityModeBehavior>> = Object.freeze({
  off: Object.freeze({ observes: false, retains: false }),
  observe: Object.freeze({ observes: true, retains: false }),
  "retain-within-tier": Object.freeze({ observes: true, retains: true }),
});

/** The Pi Auto default. Physical routing and the resolve-only API stay off. */
export const AUTO_AFFINITY_MODE: AffinityMode = "retain-within-tier";

export function isAffinityMode(value: unknown): value is AffinityMode {
  return typeof value === "string" && Object.hasOwn(AFFINITY_MODE_BEHAVIOR, value);
}

function behavior(mode: AffinityMode | undefined): AffinityModeBehavior {
  return mode !== undefined && isAffinityMode(mode) ? AFFINITY_MODE_BEHAVIOR[mode] : AFFINITY_MODE_BEHAVIOR.off;
}

/** Whether this mode reports an anchor observation at all. */
export function affinityObservationEnabled(mode: AffinityMode | undefined): boolean {
  return behavior(mode).observes;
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
