import type { EconomicDiagnostic } from "./contracts.ts";

export const MAX_SCOPE_ALIASES = 64;
export const MAX_ID = 128;
const MAX_PROVIDER_MODEL_ID = 256;
const REPAIR_POLICY = "Check the local economic source, scope, and admission policy.";

export function diagnostic(
  code: string,
  severity: EconomicDiagnostic["severity"] = "error",
  detail: Partial<Pick<EconomicDiagnostic, "sourceId" | "scopeRef" | "windowId" | "ruleId">> = {},
  repair = REPAIR_POLICY,
): EconomicDiagnostic {
  const safeDetail: { sourceId?: string; scopeRef?: string; windowId?: string; ruleId?: string } = {};
  if (safeDiagnosticId(detail.sourceId, MAX_SCOPE_ALIASES)) safeDetail.sourceId = detail.sourceId;
  if (safeDiagnosticId(detail.scopeRef, MAX_SCOPE_ALIASES)) safeDetail.scopeRef = detail.scopeRef;
  if (safeDiagnosticId(detail.windowId)) safeDetail.windowId = detail.windowId;
  if (safeDiagnosticId(detail.ruleId)) safeDetail.ruleId = detail.ruleId;
  return { code, severity, repair, ...safeDetail };
}

export function boundedId(value: unknown, max = MAX_ID): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

export function safeDiagnosticId(value: unknown, max = MAX_ID): value is string {
  return boundedId(value, max) && /^[A-Za-z0-9._:/-]+$/.test(value);
}

export function canonicalModelId(value: unknown): value is string {
  if (!boundedId(value, MAX_PROVIDER_MODEL_ID)) return false;
  const separator = value.indexOf("/");
  return separator > 0 && separator < value.length - 1
    && boundedId(value.slice(0, separator), MAX_ID)
    && boundedId(value.slice(separator + 1), MAX_PROVIDER_MODEL_ID);
}

export function safeRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

export function safeEpoch(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0 && value <= 8.64e15;
}

export function validScope(scope: unknown): boolean {
  if (scope === null || typeof scope !== "object" || !("kind" in scope)) return false;
  if (scope.kind === "model") return "model" in scope && canonicalModelId(scope.model);
  if (scope.kind === "provider") return "provider" in scope && boundedId(scope.provider, MAX_ID);
  return scope.kind === "account"
    && "provider" in scope && boundedId(scope.provider, MAX_ID)
    && "accountRef" in scope && boundedId(scope.accountRef, MAX_ID)
    && "epoch" in scope && boundedId(scope.epoch, MAX_ID);
}
