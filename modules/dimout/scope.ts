/**
 * Dimout economic scope identity and candidate matching.
 *
 * A scope declares which dispatch candidates a configured allowance rule or
 * billing preference may apply to. Matching compares that declaration with a
 * concrete candidate at evaluation time. This file owns the scope shapes and
 * the single matching policy; it does not read configuration, retain
 * observations or decide whether a candidate is admitted.
 *
 * Dependency direction: root economic modules import this file. It imports
 * nothing.
 */

export type EconomicScope =
  | { readonly kind: "model"; readonly model: string }
  | { readonly kind: "provider"; readonly provider: string }
  | { readonly kind: "account"; readonly provider: string; readonly accountRef: string; readonly epoch: string };

export interface DispatchScope {
  readonly model: string;
  readonly provider: string;
  readonly accountBinding?: { readonly accountRef: string; readonly epoch: string };
}

export interface EconomicHostCapabilities {
  readonly accountDispatch: boolean;
}

/**
 * Match a declared scope against a dispatch candidate.
 *
 * Model scopes require the exact model and its provider prefix. Provider scopes
 * require the provider only. Account scopes require the candidate provider, the
 * exact account reference and the epoch, and report `"unsupported"` when the
 * host cannot dispatch account bindings or the candidate declares no binding.
 * `"unsupported"` is not a mismatch: the scope may be valid policy this host
 * cannot evaluate, so callers surface it as unknown rather than as an admission
 * or exclusion.
 */
export function matchScope(
  scope: EconomicScope,
  candidate: DispatchScope,
  capabilities: EconomicHostCapabilities,
): boolean | "unsupported" {
  if (scope.kind === "model") return scope.model === candidate.model && scope.model.slice(0, scope.model.indexOf("/")) === candidate.provider;
  if (scope.kind === "provider") return scope.provider === candidate.provider;
  if (scope.provider !== candidate.provider) return false;
  if (!capabilities.accountDispatch) return "unsupported";
  const binding = candidate.accountBinding;
  if (!binding) return "unsupported";
  return scope.accountRef === binding.accountRef && scope.epoch === binding.epoch;
}
