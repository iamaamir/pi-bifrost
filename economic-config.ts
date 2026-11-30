// Compatibility boundary: canonical normalization and reconciliation live in Economics.
export { normalizeEconomicPolicy } from "./modules/economics/normalize.ts";
export { reconcileEconomicSnapshot } from "./modules/economics/reconciliation.ts";
export type { EconomicSnapshotReconciliation } from "./modules/economics/reconciliation.ts";
