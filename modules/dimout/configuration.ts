import type { EconomicSource, ReservePolicy } from "../economics/contracts.ts";
import type { EconomicEvidencePolicy } from "../economics/policy-validation.ts";
import { boundedId, canonicalModelId, MAX_SCOPE_ALIASES } from "../economics/validation-primitives.ts";

export const MAX_DIMOUT_RULES = 64;
export const MAX_DIMOUT_ALTERNATIVES = 64;

interface DimoutRule {
  readonly scopeRef: string;
  readonly windowId?: string | undefined;
  readonly alternatives: readonly string[];
  readonly allowSameScope?: boolean | undefined;
  readonly remainingRatioAtOrBelow?: number;
  readonly minimumAuthority?: EconomicSource["authority"];
  readonly maxAgeMs?: number | undefined;
}

export interface DimoutConfig {
  readonly enabled?: boolean;
  readonly mode?: "observe";
  readonly tiers?: Readonly<Record<string, DimoutRule>>;
}

type NormalizedRule = DimoutRule & Required<Pick<DimoutRule, "remainingRatioAtOrBelow" | "minimumAuthority">>;
export interface DimoutPolicy {
  readonly enabled: boolean;
  readonly mode: ReservePolicy["mode"];
  readonly modeSource: "inherited" | "explicit";
  readonly tiers: Readonly<Record<string, NormalizedRule>>;
}

type Inspection = { readonly valid: false; readonly field?: string }
  | { readonly valid: true; readonly policy: DimoutPolicy; readonly hasRules: boolean };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeAlternatives(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_DIMOUT_ALTERNATIVES) return;
  const items: readonly unknown[] = raw;
  const keys = [...items];
  return keys.every(canonicalModelId) && new Set(keys).size === keys.length ? Object.freeze(keys) : undefined;
}

function validThreshold(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function validMaxAge(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function validAuthority(value: unknown): value is EconomicSource["authority"] {
  return value === "estimated" || value === "declared" || value === "authoritative";
}

function ruleRecord(raw: unknown): raw is Record<string, unknown> & { allowSameScope?: boolean | undefined } {
  return record(raw) && (raw["allowSameScope"] === undefined || typeof raw["allowSameScope"] === "boolean") && Object.keys(raw).every((key) => [
    "scopeRef", "windowId", "alternatives", "allowSameScope", "remainingRatioAtOrBelow", "minimumAuthority", "maxAgeMs",
  ].includes(key));
}

function validWindowId(value: unknown): value is string | undefined {
  return value === undefined || boundedId(value);
}

function hasScope(scopes: unknown, scopeRef: string): boolean {
  return scopes !== null && scopes !== undefined && Object.hasOwn(Object(scopes), scopeRef);
}

function normalizeRule(raw: unknown, scopes: EconomicEvidencePolicy["scopes"]): NormalizedRule | undefined {
  if (!ruleRecord(raw)) return;
  const { scopeRef, windowId, alternatives, allowSameScope, remainingRatioAtOrBelow = 0.25, minimumAuthority = "declared", maxAgeMs } = raw;
  if (!boundedId(scopeRef, MAX_SCOPE_ALIASES) || !hasScope(scopes, scopeRef) || !validWindowId(windowId)) return;
  const keys = normalizeAlternatives(alternatives);
  if (!keys || !validThreshold(remainingRatioAtOrBelow) || !validAuthority(minimumAuthority) || !validMaxAge(maxAgeMs)) return;
  return Object.freeze({ scopeRef, windowId, alternatives: keys, allowSameScope, remainingRatioAtOrBelow, minimumAuthority, maxAgeMs });
}

function normalizeActivation(raw: Record<string, unknown>, inherited: ReservePolicy["mode"]): Pick<DimoutPolicy, "enabled" | "mode" | "modeSource"> | undefined {
  const { enabled = true, mode } = raw;
  if (typeof enabled !== "boolean" || (mode !== undefined && mode !== "observe")) return;
  return { enabled, mode: mode ?? inherited, modeSource: mode === "observe" ? "explicit" : "inherited" };
}

export function inspectDimoutConfig(raw: unknown, policy: Pick<ReservePolicy, "mode" | "scopes">, tiers?: Readonly<Record<string, unknown>>): Inspection {
  if (!record(raw) || !Object.keys(raw).every((key) => ["enabled", "mode", "tiers"].includes(key))) return { valid: false };
  const activation = normalizeActivation(raw, policy.mode);
  if (!activation) return { valid: false, field: "enabled/mode" };
  const rules = raw["tiers"];
  if (!activation.enabled && rules === undefined) {
    return { valid: true, hasRules: false, policy: Object.freeze({ ...activation, tiers: Object.freeze(emptyRuleMap()) }) };
  }
  const normalized = normalizeRules(rules, policy.scopes, tiers);
  return typeof normalized === "string" ? { valid: false, field: normalized }
    : { valid: true, hasRules: Object.keys(normalized).length > 0, policy: Object.freeze({ ...activation, tiers: normalized }) };
}

function emptyRuleMap(): Record<string, NormalizedRule> {
  const rules: Record<string, NormalizedRule> = {};
  Object.setPrototypeOf(rules, null);
  return rules;
}

function normalizeRules(raw: unknown, scopes: EconomicEvidencePolicy["scopes"], tiers?: Readonly<Record<string, unknown>>) {
  if (!record(raw)) return "tiers";
  const rules = raw;
  const normalized = emptyRuleMap();
  const names = Object.keys(rules);
  if (!names.length || names.length > MAX_DIMOUT_RULES) return "tiers";
  for (const name of names) {
    if (!boundedId(name) || (tiers && !Object.hasOwn(tiers, name))) return "tiers.*";
    const rule = normalizeRule(rules[name], scopes);
    if (!rule) return "tiers.*.scopeRef/windowId/alternatives/allowSameScope/remainingRatioAtOrBelow/minimumAuthority/maxAgeMs";
    normalized[name] = rule;
  }
  return Object.freeze(normalized);
}
