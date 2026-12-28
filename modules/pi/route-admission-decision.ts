export function hasRouteBoundary(...conditions: readonly (() => boolean)[]): boolean {
  return conditions.some((condition) => condition());
}

export function hasStrictBoundary(routeBoundary: boolean, providerCooldowns: () => boolean): boolean {
  return routeBoundary || providerCooldowns();
}

export function routingPaused(enabled: boolean, pinned: boolean): boolean {
  return !enabled || pinned;
}

export function reportForcedTier(tier: string | undefined, report: (tier: string) => void): void {
  if (tier) report(tier);
}

export function forcedTierBoundaries(
  tier: string | undefined,
  routeBoundary: boolean,
  strictBoundary: boolean,
  policyBoundary: () => boolean,
  providerCooldowns: () => boolean,
): readonly [routeBoundary: boolean, strictBoundary: boolean] {
  if (!tier) return [routeBoundary, strictBoundary];
  const route = policyBoundary();
  return [route, hasStrictBoundary(route, providerCooldowns)];
}
