// Compatibility boundary: canonical definitions live in modules/economics.
export type { EconomicAuthority } from "./modules/economics/authority.ts";
export type {
  AllowanceUnit,
  AllowanceWindow,
  BillingMode,
  EconomicDiagnostic,
  EconomicPreference,
  EconomicSignal,
  EconomicSnapshot,
  EconomicSource,
  EconomicValidationResult,
  EconomicWindowWatermark,
  EvaluateReservesInput,
  PreferredBillingClass,
  PublishObservationResult,
  ReserveEvaluation,
  ReservePolicy,
  ReserveRule,
  ReserveRuleReason,
  ReserveRuleResult,
  ReserveRuleStatus,
  UnknownHandling,
} from "./modules/economics/contracts.ts";
export type { DispatchScope, EconomicHostCapabilities, EconomicScope } from "./modules/economics/scope.ts";
export { validateEconomicPolicy } from "./modules/economics/policy-validation.ts";
export { validateEconomicSnapshot } from "./modules/economics/snapshot-validation.ts";
export { emptyEconomicSnapshot, publishEconomicObservation } from "./modules/economics/publication.ts";
export { evaluateReserves, hasHardEconomicAdmission } from "./modules/economics/reserve-evaluation.ts";
