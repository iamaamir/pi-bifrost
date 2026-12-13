import type { EconomicConfig, ReservePolicy } from "./contracts.ts";
import { deepFreeze } from "./immutability.ts";

/**
 * Copy a validated configured policy into the core reserve-policy DTO.
 *
 * Normalization drops config-only data (`observations`) and freezes the copied
 * policy, while leaving the caller's configuration object untouched. Callers
 * pass schema-validated configuration; this function does not validate it.
 */
export function normalizeEconomicPolicy(config: EconomicConfig): ReservePolicy;
export function normalizeEconomicPolicy(config: EconomicConfig | undefined): ReservePolicy | undefined;
export function normalizeEconomicPolicy(config: EconomicConfig | undefined): ReservePolicy | undefined {
  if (!config) return undefined;
  return deepFreeze({
    mode: config.mode,
    scopes: Object.fromEntries(Object.entries(config.scopes).map(([key, scope]) => [key, { ...scope }])),
    sources: config.sources.map((source) => ({ ...source })),
    ...(config.preference ? { preference: { ...config.preference } } : {}),
    ...(config.sourceOrder ? { sourceOrder: Object.fromEntries(Object.entries(config.sourceOrder).map(([key, value]) => [key, [...value]])) } : {}),
    admission: config.admission.map((rule) => ({ ...rule })),
    ...(config.tierOverrides ? { tierOverrides: cloneTierOverrides(config.tierOverrides) } : {}),
  });
}

function cloneTierOverrides(
  overrides: NonNullable<EconomicConfig["tierOverrides"]>,
): NonNullable<ReservePolicy["tierOverrides"]> {
  return Object.fromEntries(Object.entries(overrides).map(([tier, rules]) => [
    tier,
    Object.fromEntries(Object.entries(rules).map(([rule, value]) => [rule, { ...value }])),
  ]));
}
