/**
 * Affinity mode contract: the single owner of accepted mode names, their
 * aliases and meaning, and the Pi surface defaults. Consumers ask behavioral
 * questions here instead of comparing raw mode strings.
 */

/** Every accepted spelling. `retain-within-tier` is the legacy name for `sticky`. */
export const AFFINITY_MODE_NAMES = ["off", "observe", "sticky", "retain-within-tier"] as const;

export type AffinityMode = (typeof AFFINITY_MODE_NAMES)[number];

export type PiAffinitySurface = "auto" | "physical";

export type PiAffinityModeSource = "config" | "auto_default" | "physical_default";

export function isAffinityMode(value: unknown): value is AffinityMode {
  return typeof value === "string" && (AFFINITY_MODE_NAMES as readonly string[]).includes(value);
}

const AFFINITY_RETENTION_MODES: ReadonlySet<AffinityMode | undefined> = new Set(["sticky", "retain-within-tier"]);

/** Whether this mode may retain an eligible anchor instead of the strategy winner. */
export function affinityRetentionEnabled(mode: AffinityMode | undefined): boolean {
  return AFFINITY_RETENTION_MODES.has(mode);
}

/** Whether this mode reports an anchor observation at all. */
export function affinityObservationEnabled(mode: AffinityMode | undefined): boolean {
  return mode === "observe" || affinityRetentionEnabled(mode);
}

/** Exact off check for evidence projection; an out-of-contract value is not off. */
export function affinityModeIsOff(mode: AffinityMode): boolean {
  return mode === "off";
}

/** Pi-host defaults are surface-specific; resolve-only consumers keep their existing config semantics. */
export function resolvePiAffinityMode(
  configuredMode: AffinityMode | undefined,
  surface: PiAffinitySurface,
): { readonly mode: AffinityMode; readonly source: PiAffinityModeSource } {
  if (configuredMode !== undefined) return { mode: configuredMode, source: "config" };
  return surface === "auto"
    ? { mode: "sticky", source: "auto_default" }
    : { mode: "off", source: "physical_default" };
}
