/**
 * Bounded affinity observation: validates caller-owned anchor and final-pool
 * facts, then projects content-free evidence. It never selects or retains a
 * model; the resolver applies any retention decision.
 */

export type AffinityTargetOrigin =
  | "automatic"
  | "explicit_tier"
  | "explicit_model"
  | "pinned"
  | "off"
  | "direct"
  | "continuation"
  | "retry";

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

type BaseStrategyComparison = "no_anchor" | "no_selection" | "selected_anchor" | "selected_other";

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
    readonly baseStrategyComparison: BaseStrategyComparison;
    /** Same-provider candidate evidence only; it does not claim cache reuse or savings. */
    readonly sameProviderCandidateAvailable?: boolean;
  };

const MAX_MODEL_KEY_LENGTH = 512;
const MAX_PROVIDER_LENGTH = 128;
const MAX_POOL_SIZE = 512;
const MAX_EPOCH = 8.64e15;

interface ParsedModelKey {
  readonly key: string;
  readonly provider: string;
}

interface ParsedAnchor {
  readonly key: string;
  readonly provider: string;
  readonly at: number;
}

function validEpoch(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= MAX_EPOCH;
}

function validModelKeyText(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_MODEL_KEY_LENGTH
    && value.trim() === value
    && !/[\u0000-\u0020\u007f]/u.test(value);
}

function parseModelKey(value: unknown): ParsedModelKey | undefined {
  if (!validModelKeyText(value)) return undefined;
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  const provider = value.slice(0, separator);
  if (provider.length > MAX_PROVIDER_LENGTH || provider.includes("/")) return undefined;
  return { key: value, provider };
}

function invalidInput(): never {
  throw new Error("Invalid affinity observation input.");
}

function validatePool(value: unknown): readonly ParsedModelKey[] {
  if (!Array.isArray(value) || value.length > MAX_POOL_SIZE) return invalidInput();
  const eligible = value.map((entry) => {
    const parsed = parseModelKey(entry);
    if (!parsed) return invalidInput();
    return parsed;
  });
  if (new Set(eligible.map(({ key }) => key)).size !== eligible.length) return invalidInput();
  return eligible;
}

function validateBaseWinner(value: unknown, eligible: readonly ParsedModelKey[]): string | undefined {
  if (value === undefined) return undefined;
  const parsed = parseModelKey(value);
  if (!parsed || !eligible.some(({ key }) => key === parsed.key)) return invalidInput();
  return parsed.key;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function validAnchorEpoch(value: unknown, snapshotAsOf: number): value is number {
  return validEpoch(value) && value <= snapshotAsOf;
}

function validateAnchor(value: unknown, snapshotAsOf: number): ParsedAnchor | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return invalidInput();
  const provider: unknown = value["provider"];
  const lastSuccessfulDispatchAt: unknown = value["lastSuccessfulDispatchAt"];
  const parsed = parseModelKey(value["modelKey"]);
  if (!parsed || typeof provider !== "string" || provider !== parsed.provider
    || provider.length > MAX_PROVIDER_LENGTH || !validAnchorEpoch(lastSuccessfulDispatchAt, snapshotAsOf)) {
    return invalidInput();
  }
  return { key: parsed.key, provider: parsed.provider, at: lastSuccessfulDispatchAt };
}

function validateAutomaticInput(input: AffinityObservationInput): {
  asOf: number;
  eligible: readonly ParsedModelKey[];
  baseWinner?: string;
  anchor?: ParsedAnchor;
  includeSameProvider: boolean;
} {
  if (input.includeSameProviderAdvisory !== undefined && typeof input.includeSameProviderAdvisory !== "boolean") {
    return invalidInput();
  }
  const eligible = validatePool(input.eligibleModelKeys);
  const baseWinner = validateBaseWinner(input.baseStrategyWinner, eligible);
  const anchor = validateAnchor(input.anchor, input.snapshotAsOf);
  return {
    asOf: input.snapshotAsOf,
    eligible,
    ...(baseWinner !== undefined ? { baseWinner } : {}),
    ...(anchor ? { anchor } : {}),
    includeSameProvider: input.includeSameProviderAdvisory === true,
  };
}

function compareBaseStrategy(anchor: ParsedAnchor | undefined, baseWinner: string | undefined): BaseStrategyComparison {
  if (!anchor) return "no_anchor";
  if (baseWinner === undefined) return "no_selection";
  return baseWinner === anchor.key ? "selected_anchor" : "selected_other";
}

function observationStatus(
  baseWinner: string | undefined,
  anchor: ParsedAnchor,
  eligible: readonly ParsedModelKey[],
): "current_eligible" | "switch_required" | "no_route" {
  if (baseWinner === undefined) return "no_route";
  return eligible.some(({ key }) => key === anchor.key) ? "current_eligible" : "switch_required";
}

function anchoredObservation(
  snapshot: ReturnType<typeof validateAutomaticInput>,
  anchor: ParsedAnchor,
): AffinityObservation {
  const sameProviderCandidateAvailable = snapshot.eligible.some(({ provider }) => provider === anchor.provider);
  return Object.freeze({
    version: 1,
    status: observationStatus(snapshot.baseWinner, anchor, snapshot.eligible),
    snapshotAsOf: snapshot.asOf,
    anchor: Object.freeze({
      modelKey: anchor.key,
      provider: anchor.provider,
      lastSuccessfulDispatchAt: anchor.at,
      ageMs: snapshot.asOf - anchor.at,
    }),
    ...(snapshot.baseWinner !== undefined ? { baseStrategyWinner: snapshot.baseWinner } : {}),
    baseStrategyComparison: compareBaseStrategy(anchor, snapshot.baseWinner),
    ...(snapshot.includeSameProvider ? { sameProviderCandidateAvailable } : {}),
  });
}

function snapshotAsOfOf(input: AffinityObservationInput): number {
  const candidate: unknown = input;
  if (!isRecord(candidate) || !validEpoch(candidate["snapshotAsOf"])) return invalidInput();
  return candidate["snapshotAsOf"];
}

/** Derive advisory facts from a caller-owned successful-dispatch anchor and final eligible pool. */
export function observeAffinity(input: AffinityObservationInput): AffinityObservation {
  const asOf = snapshotAsOfOf(input);
  if (input.targetOrigin !== "automatic") {
    return Object.freeze({ version: 1, status: "not_applicable", snapshotAsOf: asOf });
  }
  const snapshot = validateAutomaticInput(input);
  if (!snapshot.anchor) {
    return Object.freeze({
      version: 1,
      status: "locality_unknown",
      snapshotAsOf: snapshot.asOf,
      baseStrategyComparison: compareBaseStrategy(undefined, snapshot.baseWinner),
    });
  }
  return anchoredObservation(snapshot, snapshot.anchor);
}
