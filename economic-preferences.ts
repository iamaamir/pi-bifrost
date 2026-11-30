// Compatibility boundary: canonical billing projection lives in modules/economics.
export { projectBillingPreference } from "./modules/economics/billing-preference.ts";
export type {
  BillingPreferenceEffect,
  BillingPreferenceFreshness,
  BillingPreferenceInput,
  BillingPreferenceProjection,
  BillingPreferenceTrace,
} from "./modules/economics/billing-preference.ts";
export type { PreferredBillingClass } from "./modules/economics/contracts.ts";
