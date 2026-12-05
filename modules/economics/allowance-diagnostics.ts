import type { EconomicDiagnostic } from "./contracts.ts";

/** Configuration blockers take precedence over the last attempt for that scope. */
export function allowanceScopeReason(diagnostics: readonly EconomicDiagnostic[], scopeRef: string): string | undefined {
  return diagnostics.find((item) => item.scopeRef === scopeRef && item.code.startsWith("allowance.scope_"))?.code
    ?? diagnostics.find((item) => item.scopeRef === scopeRef && item.code.startsWith("allowance."))?.code;
}
