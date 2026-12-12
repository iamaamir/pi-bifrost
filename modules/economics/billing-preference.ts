import { objectFields, arrayItems } from "./validation-primitives.ts";
import { candidateFact, statusFact, type ScopeFact, type BillingPreferenceFreshness } from "./billing-facts.ts";
import { validateEconomicPolicy } from "./policy-validation.ts";
import { validateEconomicSnapshot } from "./snapshot-validation.ts";
import { type EconomicAuthority } from "./authority.ts";
import type {
  BillingMode,
  EconomicSnapshot,
  PreferredBillingClass,
  ReservePolicy,
} from "./contracts.ts";
import type { DispatchScope, EconomicHostCapabilities } from "./scope.ts";

export type { BillingPreferenceFreshness } from "./billing-facts.ts";
export type BillingPreferenceEffect = "preferred" | "baseline" | "would_prefer" | "neutral";

export interface BillingPreferenceInput {
  readonly candidates: readonly DispatchScope[];
  readonly preferredClass?: PreferredBillingClass;
  readonly snapshot: EconomicSnapshot;
  readonly policy: ReservePolicy;
  readonly now: number;
  readonly hostCapabilities?: EconomicHostCapabilities;
}

export interface BillingPreferenceTrace {
  readonly model: string;
  readonly billingClass: BillingMode;
  readonly sourceAliases: readonly string[];
  readonly authorities: readonly EconomicAuthority[];
  readonly freshness: BillingPreferenceFreshness;
  readonly effect: BillingPreferenceEffect;
}

/** Content-free projection; callers map model keys back to their own final pool. */
export interface BillingPreferenceProjection {
  readonly mode: "observe" | "policy";
  readonly preferredClass?: PreferredBillingClass;
  readonly eligibleModelKeys: readonly string[];
  readonly preferredModelKeys: readonly string[];
  readonly selectionModelKeys: readonly string[];
  readonly traces: readonly BillingPreferenceTrace[];
  readonly eligibleCount: number;
  readonly preferredCount: number;
  readonly selectionCount: number;
}

const MAX_EPOCH = 8.64e15;

function safeIdentifier(value: unknown, max: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= max
    && !/[\s\u0000-\u001f\u007f]/.test(value);
}

function safeModelKey(candidate: unknown): string | undefined {
  const fields = objectFields(candidate);
  if (!fields || Array.isArray(candidate)) return undefined;
  const { model, provider } = fields;
  if (!safeIdentifier(model, 256) || !safeIdentifier(provider, 128) || provider.includes("/")) return undefined;
  const separator = model.indexOf("/");
  if (separator <= 0 || separator === model.length - 1 || model.slice(0, separator) !== provider) return undefined;
  return model;
}

function candidateScopeValid(candidate: DispatchScope, key: string): boolean {
  if (key !== candidate.model) return false;
  if (candidate.accountBinding === undefined) return true;
  const binding = candidate.accountBinding;
  return validAccountBinding(binding);
}

function validAccountBinding(value: unknown): boolean {
  const binding = objectFields(value);
  return binding !== undefined && !Array.isArray(value)
    && validBindingPart(binding["accountRef"]) && validBindingPart(binding["epoch"]);
}

function freezeProjection(value: BillingPreferenceProjection): BillingPreferenceProjection {
  for (const trace of value.traces) {
    Object.freeze(trace.sourceAliases);
    Object.freeze(trace.authorities);
    Object.freeze(trace);
  }
  Object.freeze(value.traces);
  Object.freeze(value.eligibleModelKeys);
  Object.freeze(value.preferredModelKeys);
  Object.freeze(value.selectionModelKeys);
  return Object.freeze(value);
}

function invalidProjection(input: unknown): BillingPreferenceProjection {
  const fields = objectFields(input);
  const candidates = arrayItems(fields?.["candidates"]);
  const keys = candidates.map(safeModelKey).filter((key): key is string => key !== undefined);
  const preferredClass = fields?.["preferredClass"];
  return freezeProjection({
    mode: objectFields(fields?.["policy"])?.["mode"] === "observe" ? "observe" : "policy",
    ...(preferredClass === "subscription" || preferredClass === "metered" || preferredClass === "free"
      ? { preferredClass } : {}),
    eligibleModelKeys: [...keys],
    preferredModelKeys: [],
    selectionModelKeys: [...keys],
    traces: keys.map((model) => ({
      model,
      billingClass: "unknown",
      sourceAliases: [],
      authorities: [],
      freshness: "invalid_context",
      effect: "neutral",
    })),
    eligibleCount: keys.length,
    preferredCount: 0,
    selectionCount: keys.length,
  });
}

/**
 * Projects an optional billing-class preference over an already-final eligible pool.
 * Observe mode reports would-prefer keys but preserves membership and order exactly.
 */
export function projectBillingPreference(input: BillingPreferenceInput): BillingPreferenceProjection {
  if (!validProjectionInput(input)) return invalidProjection(input);
  const eligibleModelKeys = eligibleKeys(input);
  if (!eligibleModelKeys) return invalidProjection(input);
  const mode = input.policy.mode === "observe" ? "observe" : "policy";
  if (input.preferredClass === undefined) {
    return freezeProjection({
      mode,
      eligibleModelKeys: [...eligibleModelKeys],
      preferredModelKeys: [],
      selectionModelKeys: [...eligibleModelKeys],
      traces: [],
      eligibleCount: eligibleModelKeys.length,
      preferredCount: 0,
      selectionCount: eligibleModelKeys.length,
    });
  }

  const capabilities = input.hostCapabilities ?? { accountDispatch: false };
  if (!validBillingFacts(input, capabilities)) return invalidProjection(input);
  return projectEligibleBilling(input, eligibleModelKeys, mode, capabilities, input.preferredClass);
}

function projectEligibleBilling(
  input: BillingPreferenceInput,
  eligibleModelKeys: readonly string[],
  mode: BillingPreferenceProjection["mode"],
  capabilities: EconomicHostCapabilities,
  preferredClass: PreferredBillingClass,
): BillingPreferenceProjection {
  const facts = input.candidates.map((candidate) => candidateFact(candidate, input, capabilities));
  const preferredModelKeys = eligibleModelKeys.filter((_, index) => facts[index]?.freshness === "fresh"
    && facts[index].billingClass === preferredClass);
  const selectionModelKeys = mode === "policy" && preferredModelKeys.length > 0
    ? [...preferredModelKeys]
    : [...eligibleModelKeys];
  const traces = eligibleModelKeys.map((model, index) => billingTrace(model, facts[index] ?? statusFact("invalid_context"), preferredClass, mode));
  return freezeProjection({
    mode,
    preferredClass,
    eligibleModelKeys: [...eligibleModelKeys],
    preferredModelKeys,
    selectionModelKeys,
    traces,
    eligibleCount: eligibleModelKeys.length,
    preferredCount: preferredModelKeys.length,
    selectionCount: selectionModelKeys.length,
  });
}

function validPreferredClass(value: unknown): boolean {
  return value === undefined || value === "subscription" || value === "metered" || value === "free";
}

function validProjectionInput(value: unknown): boolean {
  const input = objectFields(value);
  if (!input || !Array.isArray(input["candidates"])) return false;
  const now = input["now"];
  const preferred = input["preferredClass"];
  return objectFields(input["snapshot"]) !== undefined && objectFields(input["policy"]) !== undefined && typeof now === "number"
    && Number.isSafeInteger(now) && now >= 0 && now <= MAX_EPOCH
    && validPreferredClass(preferred);
}

function eligibleKeys(input: BillingPreferenceInput): readonly string[] | undefined {
  const keys = input.candidates.map((candidate) => safeModelKey(candidate));
  if (!keys.every((key): key is string => key !== undefined)
    || new Set(keys).size !== keys.length
    || input.candidates.some((candidate, index) => !candidateScopeValid(candidate, keys[index] ?? ""))) return undefined;
  return keys;
}

function validBillingFacts(input: BillingPreferenceInput, capabilities: EconomicHostCapabilities): boolean {
  const structuralPolicy = validateEconomicPolicy(input.policy, { accountDispatch: true });
  const snapshotValidation = structuralPolicy.valid ? validateEconomicSnapshot(input.snapshot, input.policy, input.now) : structuralPolicy;
  return structuralPolicy.valid && snapshotValidation.valid && typeof capabilities.accountDispatch === "boolean";
}

function billingTrace(
  model: string,
  fact: ScopeFact,
  preferredClass: PreferredBillingClass | undefined,
  mode: BillingPreferenceProjection["mode"],
): BillingPreferenceTrace {
  const isPreferred = fact.freshness === "fresh" && fact.billingClass === preferredClass;
  return {
    model,
    billingClass: fact.billingClass,
    sourceAliases: [...new Set(fact.sourceAliases)],
    authorities: [...new Set(fact.authorities)],
    freshness: fact.freshness,
    effect: isPreferred ? (mode === "observe" ? "would_prefer" : "preferred")
      : mode === "observe" ? "neutral" : "baseline",
  };
}

function validBindingPart(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}
