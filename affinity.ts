import type { Evidence } from "./modules/diagnostics/report.ts";
export type AffinityTargetOrigin =
  | "automatic"
  | "explicit_tier"
  | "explicit_model"
  | "pinned"
  | "off"
  | "direct"
  | "continuation"
  | "retry";

export type AffinityMode = "off" | "observe" | "sticky" | "retain-within-tier";

/** Both configuration names enable the same bounded model retention. */
export function isStickyAffinityMode(mode: unknown): mode is "sticky" | "retain-within-tier" {
  return mode === "sticky" || mode === "retain-within-tier";
}
export type PiAffinitySurface = "auto" | "physical";
export type PiAffinityModeSource = "config" | "auto_default" | "physical_default";
export type AffinitySelection = "strategy" | "retained_anchor" | "no_anchor" | "anchor_not_eligible" | "not_applicable";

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

export interface AffinityAnchor {
  readonly modelKey: string;
  readonly provider: string;
  readonly lastSuccessfulDispatchAt: number;
}

export interface AffinityObservationInput {
  /** Only "automatic" user routing receives an affinity observation. */
  readonly targetOrigin: string;
  /** The final eligible pool for the actually selected target tier, after fallback and hard filters. */
  readonly eligibleModelKeys: readonly string[];
  readonly baseStrategyWinner?: string;
  readonly anchor?: AffinityAnchor;
  /** Snapshot time; the caller must refresh/revalidate before any later dispatch. */
  readonly snapshotAsOf: number;
  /** Provider identity is reported only when the caller explicitly asks for this advisory fact. */
  readonly includeSameProviderAdvisory?: boolean;
}

export type AffinityObservation =
  | {
    readonly version: 1;
    readonly status: "not_applicable";
    readonly snapshotAsOf: number;
  }
  | {
    readonly version: 1;
    readonly status: "locality_unknown" | "current_eligible" | "switch_required" | "no_route";
    readonly snapshotAsOf: number;
    readonly anchor?: {
      readonly modelKey: string;
      readonly provider: string;
      readonly lastSuccessfulDispatchAt: number;
      readonly ageMs: number;
    };
    readonly baseStrategyWinner?: string;
    readonly baseStrategyComparison: "no_anchor" | "no_selection" | "selected_anchor" | "selected_other";
    /** Same-provider candidate evidence only; it does not claim cache reuse or savings. */
    readonly sameProviderCandidateAvailable?: boolean;
  };

export type AffinityRouteObservation = AffinityObservation & {
  readonly mode: AffinityMode;
  readonly modeSource?: PiAffinityModeSource;
  readonly selection: AffinitySelection;
  readonly strategyWinner?: string;
  readonly selectedModel?: string;
  readonly selectedTier?: string;
};

const MAX_MODEL_KEY_LENGTH = 512;
const MAX_PROVIDER_LENGTH = 128;
const MAX_POOL_SIZE = 512;
const MAX_EPOCH = 8.64e15;

function validEpoch(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= MAX_EPOCH;
}

function parseModelKey(value: unknown): { key: string; provider: string } | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_MODEL_KEY_LENGTH || value.trim() !== value) {
    return undefined;
  }
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  const provider = value.slice(0, separator);
  if (provider.length > MAX_PROVIDER_LENGTH || provider.includes("/")
    || /[\u0000-\u0020\u007f]/u.test(value)) {
    return undefined;
  }
  return { key: value, provider };
}

function invalidInput(): never {
  throw new Error("Invalid affinity observation input.");
}

function validateAutomaticInput(input: AffinityObservationInput): {
  asOf: number;
  eligible: readonly { key: string; provider: string }[];
  baseWinner?: string;
  anchor?: { key: string; provider: string; at: number };
  includeSameProvider: boolean;
} {
  if (!Array.isArray(input.eligibleModelKeys) || input.eligibleModelKeys.length > MAX_POOL_SIZE
    || input.includeSameProviderAdvisory !== undefined && typeof input.includeSameProviderAdvisory !== "boolean") {
    return invalidInput();
  }

  const eligible = input.eligibleModelKeys.map((value) => {
    const parsed = parseModelKey(value);
    if (!parsed) return invalidInput();
    return parsed;
  });
  if (new Set(eligible.map(({ key }) => key)).size !== eligible.length) return invalidInput();

  let baseWinner: string | undefined;
  if (input.baseStrategyWinner !== undefined) {
    const parsed = parseModelKey(input.baseStrategyWinner);
    if (!parsed || !eligible.some(({ key }) => key === parsed.key)) return invalidInput();
    baseWinner = parsed.key;
  }

  let anchor: { key: string; provider: string; at: number } | undefined;
  if (input.anchor !== undefined) {
    const value = input.anchor as AffinityAnchor;
    const parsed = parseModelKey(value?.modelKey);
    if (!parsed || typeof value.provider !== "string" || value.provider !== parsed.provider
      || value.provider.length > MAX_PROVIDER_LENGTH || !validEpoch(value.lastSuccessfulDispatchAt)
      || value.lastSuccessfulDispatchAt > input.snapshotAsOf) {
      return invalidInput();
    }
    anchor = { key: parsed.key, provider: parsed.provider, at: value.lastSuccessfulDispatchAt };
  }

  return {
    asOf: input.snapshotAsOf,
    eligible,
    ...(baseWinner !== undefined ? { baseWinner } : {}),
    ...(anchor ? { anchor } : {}),
    includeSameProvider: input.includeSameProviderAdvisory === true,
  };
}

/** Derive advisory facts from a caller-owned successful-dispatch anchor and final eligible pool. */
export function observeAffinity(input: AffinityObservationInput): AffinityObservation {
  if (!input || typeof input !== "object" || !validEpoch(input.snapshotAsOf)) return invalidInput();
  const asOf = input.snapshotAsOf;
  const origin = input.targetOrigin;
  if (origin !== "automatic") {
    return Object.freeze({ version: 1, status: "not_applicable", snapshotAsOf: asOf });
  }
  const snapshot = validateAutomaticInput(input);

  const anchor = snapshot.anchor;
  const baseStrategyComparison = !anchor
    ? "no_anchor"
    : snapshot.baseWinner === undefined
      ? "no_selection"
      : snapshot.baseWinner === anchor.key
        ? "selected_anchor"
        : "selected_other";
  if (!anchor) {
    return Object.freeze({
      version: 1,
      status: "locality_unknown",
      snapshotAsOf: snapshot.asOf,
      baseStrategyComparison,
    });
  }

  const currentEligible = snapshot.eligible.some(({ key }) => key === anchor.key);
  const status = snapshot.baseWinner === undefined
    ? "no_route"
    : currentEligible
      ? "current_eligible"
      : "switch_required";
  const sameProviderCandidateAvailable = snapshot.eligible.some(({ provider }) => provider === anchor.provider);
  return Object.freeze({
    version: 1,
    status,
    snapshotAsOf: snapshot.asOf,
    anchor: Object.freeze({
      modelKey: anchor.key,
      provider: anchor.provider,
      lastSuccessfulDispatchAt: anchor.at,
      ageMs: snapshot.asOf - anchor.at,
    }),
    ...(snapshot.baseWinner !== undefined ? { baseStrategyWinner: snapshot.baseWinner } : {}),
    baseStrategyComparison,
    ...(snapshot.includeSameProvider ? { sameProviderCandidateAvailable } : {}),
  });
}

export type AffinityInspectEvidence = {
  mode: AffinityMode;
  source: PiAffinityModeSource;
  status: "anchored" | "locality_unknown" | "disabled";
  anchor?: { model: string; provider: string; lastSuccessfulAt: string; ageMs: number };
};

/** Consumers choose whether their access contract permits an existing anchor. */
export function inspectAffinityFacts(mode: AffinityMode, source: PiAffinityModeSource, anchor?: AffinityAnchor, now?: number): AffinityInspectEvidence {
  if (mode === "off") return { mode, source, status: "disabled" };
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
