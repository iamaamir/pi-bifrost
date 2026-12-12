import { AUTHORITY_RANK } from "./authority.ts";
import type {
  EconomicDiagnostic,
  EconomicPreference,
  EconomicSource,
  EconomicValidationResult,
  ReservePolicy,
  ReserveRule,
} from "./contracts.ts";
import type { EconomicHostCapabilities } from "./scope.ts";
import { MAX_SCOPE_ALIASES, boundedId, diagnostic, validScope, objectFields } from "./validation-primitives.ts";

const MAX_SOURCES = 16;
const MAX_ADMISSION_RULES = 128;
type Scopes = ReservePolicy["scopes"];

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateScopes(value: Scopes, capabilities: EconomicHostCapabilities, diagnostics: EconomicDiagnostic[]): Scopes {
  const scopes = isObjectRecord(value) ? value : {};
  if (Object.keys(scopes).length > MAX_SCOPE_ALIASES) diagnostics.push(diagnostic("policy.scope_limit"));
  if (!isObjectRecord(value)) diagnostics.push(diagnostic("policy.invalid_scopes"));
  for (const [scopeRef, scope] of Object.entries(scopes)) {
    if (!boundedId(scopeRef, MAX_SCOPE_ALIASES) || !validScope(scope)) {
      diagnostics.push(diagnostic("scope.invalid", "error", { scopeRef }));
    }
    if (objectFields(scope)?.["kind"] === "account" && !capabilities.accountDispatch) {
      diagnostics.push(diagnostic("policy.unsupported_account_scope", "error", { scopeRef }));
    }
  }
  return scopes;
}

function validSourceBinding(source: EconomicSource, scopes: Scopes): boolean {
  return boundedId(source.id, MAX_SCOPE_ALIASES)
    && boundedId(source.scopeRef, MAX_SCOPE_ALIASES)
    && Object.hasOwn(scopes, source.scopeRef)
    && Object.hasOwn(AUTHORITY_RANK, source.authority);
}

function indexSources(sources: ReservePolicy["sources"], scopes: Scopes, diagnostics: EconomicDiagnostic[]) {
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES) diagnostics.push(diagnostic("policy.source_limit"));
  const sourcesById = new Map<string, EconomicSource>();
  const entries: readonly EconomicSource[] = Array.isArray(sources) ? sources : [];
  for (const source of entries) {
    if (!isObjectRecord(source)) {
      diagnostics.push(diagnostic("policy.invalid_source"));
      continue;
    }
    if (!validSourceBinding(source, scopes) || sourcesById.has(source.id)) {
      diagnostics.push(diagnostic("policy.invalid_source", "error", { sourceId: source.id, scopeRef: source.scopeRef }));
      continue;
    }
    sourcesById.set(source.id, source);
  }
  return sourcesById;
}

function validReserveRatio(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function validUnknownHandling(value: unknown): boolean {
  return value === "block" || value === "ignore";
}

function validRuleShape(rule: ReserveRule): boolean {
  return boundedId(rule.id)
    && boundedId(rule.scopeRef, MAX_SCOPE_ALIASES)
    && boundedId(rule.windowId)
    && validReserveRatio(rule.reserveRatio)
    && validUnknownHandling(rule.unknown);
}

function indexAdmissionRules(admission: ReservePolicy["admission"], scopes: Scopes, diagnostics: EconomicDiagnostic[]) {
  if (!Array.isArray(admission) || admission.length > MAX_ADMISSION_RULES) diagnostics.push(diagnostic("policy.rule_limit"));
  const rulesById = new Map<string, ReserveRule>();
  const entries: readonly ReserveRule[] = Array.isArray(admission) ? admission : [];
  for (const rule of entries) {
    if (!isObjectRecord(rule)) {
      diagnostics.push(diagnostic("policy.invalid_rule"));
      continue;
    }
    if (!validRuleShape(rule) || !Object.hasOwn(scopes, rule.scopeRef) || rulesById.has(rule.id)) {
      diagnostics.push(diagnostic("policy.invalid_rule", "error", { scopeRef: rule.scopeRef, ruleId: rule.id }));
      continue;
    }
    rulesById.set(rule.id, rule);
  }
  return rulesById;
}

function validEconomicPreference(value: unknown): value is EconomicPreference {
  if (!isObjectRecord(value)) return false;
  const preference = value;
  return Object.keys(preference).length === 1
    && Object.hasOwn(preference, "billingClass")
    && ["subscription", "metered", "free"].includes(String(preference["billingClass"]));
}

function declaredLength(value: unknown): unknown {
  return typeof value === "string" ? value.length : objectFields(value)?.["length"] ?? 0;
}

function missingLegacyPurpose(policy: ReservePolicy): boolean {
  // Keep the declared admission length even when the index rejected the container or entries.
  return policy.mode === "policy" && declaredLength(policy.admission) === 0 && !validEconomicPreference(policy.preference);
}

function validateScopeOrder(
  scopeRef: string,
  order: readonly string[],
  sourcesById: ReadonlyMap<string, EconomicSource>,
  diagnostics: EconomicDiagnostic[],
): void {
  const seen = new Set<string>();
  for (const sourceId of order) {
    const source = sourcesById.get(sourceId);
    if (!source || source.scopeRef !== scopeRef || seen.has(sourceId)) {
      diagnostics.push(diagnostic("policy.invalid_source_order", "error", { sourceId, scopeRef }));
    }
    seen.add(sourceId);
  }
}

function validateSourceOrder(
  sourceOrder: ReservePolicy["sourceOrder"],
  scopes: Scopes,
  sourcesById: ReadonlyMap<string, EconomicSource>,
  diagnostics: EconomicDiagnostic[],
): void {
  if (sourceOrder === undefined) return;
  if (!isObjectRecord(sourceOrder)) {
    diagnostics.push(diagnostic("policy.invalid_source_order"));
    return;
  }
  for (const [scopeRef, order] of Object.entries(sourceOrder)) {
    if (!Object.hasOwn(scopes, scopeRef) || !Array.isArray(order) || order.length > MAX_SOURCES) {
      diagnostics.push(diagnostic("policy.invalid_source_order", "error", { scopeRef }));
      continue;
    }
    validateScopeOrder(scopeRef, order, sourcesById, diagnostics);
  }
}

type TierOverrides = NonNullable<ReservePolicy["tierOverrides"]>[string];

function validOverrideFields(override: TierOverrides[string]): boolean {
  return (override.reserveRatio === undefined || validReserveRatio(override.reserveRatio))
    && (override.unknown === undefined || validUnknownHandling(override.unknown))
    && Object.keys(override).every((key) => key === "reserveRatio" || key === "unknown");
}

function validateTierOverrides(
  tierOverrides: ReservePolicy["tierOverrides"],
  rulesById: ReadonlyMap<string, ReserveRule>,
  diagnostics: EconomicDiagnostic[],
): void {
  if (tierOverrides === undefined) return;
  if (!isObjectRecord(tierOverrides)) {
    diagnostics.push(diagnostic("policy.invalid_tier_override"));
    return;
  }
  for (const [tier, overrides] of Object.entries(tierOverrides)) {
    if (!boundedId(tier)) diagnostics.push(diagnostic("policy.invalid_tier_override"));
    if (!isObjectRecord(overrides)) {
      diagnostics.push(diagnostic("policy.invalid_tier_override"));
      continue;
    }
    for (const [ruleId, override] of Object.entries(overrides)) {
      if (!isObjectRecord(override) || !rulesById.has(ruleId) || !validOverrideFields(override)) {
        diagnostics.push(diagnostic("policy.invalid_tier_override", "error", { ruleId }));
      }
    }
  }
}

export type EconomicEvidencePolicy = Pick<ReservePolicy, "scopes" | "sources" | "sourceOrder">;

export function validateEconomicEvidencePolicy(
  policy: EconomicEvidencePolicy,
  capabilities: EconomicHostCapabilities = { accountDispatch: false },
): EconomicValidationResult {
  const diagnostics: EconomicDiagnostic[] = [];
  const scopes = validateScopes(policy.scopes, capabilities, diagnostics);
  const sourcesById = indexSources(policy.sources, scopes, diagnostics);
  validateSourceOrder(policy.sourceOrder, scopes, sourcesById, diagnostics);
  return { valid: diagnostics.length === 0, diagnostics };
}

function validPolicyMode(value: unknown): boolean {
  const mode = objectFields(value)?.["mode"];
  return mode === "observe" || mode === "policy";
}

export function inspectEconomicPolicyStructure(
  policy: ReservePolicy,
  capabilities: EconomicHostCapabilities = { accountDispatch: false },
): { beforePurpose: EconomicDiagnostic[]; missingPurpose?: EconomicDiagnostic | undefined; afterPurpose: EconomicDiagnostic[] } {
  if (!validPolicyMode(policy)) {
    return { beforePurpose: [diagnostic("policy.invalid_mode")], afterPurpose: [] };
  }
  const beforePurpose: EconomicDiagnostic[] = [];
  const afterPurpose: EconomicDiagnostic[] = [];
  const scopes = validateScopes(policy.scopes, capabilities, beforePurpose);
  const sourcesById = indexSources(policy.sources, scopes, beforePurpose);
  const rulesById = indexAdmissionRules(policy.admission, scopes, beforePurpose);
  if (policy.preference !== undefined && !validEconomicPreference(policy.preference)) {
    beforePurpose.push(diagnostic("policy.invalid_preference"));
  }
  const missingPurpose = missingLegacyPurpose(policy) ? diagnostic("policy.empty_admission") : undefined;
  validateSourceOrder(policy.sourceOrder, scopes, sourcesById, afterPurpose);
  validateTierOverrides(policy.tierOverrides, rulesById, afterPurpose);
  return { beforePurpose, missingPurpose, afterPurpose };
}

export function validateEconomicPolicy(
  policy: ReservePolicy,
  hostCapabilities: EconomicHostCapabilities = { accountDispatch: false },
): EconomicValidationResult {
  const { beforePurpose, missingPurpose, afterPurpose } = inspectEconomicPolicyStructure(policy, hostCapabilities);
  const diagnostics = missingPurpose
    ? [...beforePurpose, missingPurpose, ...afterPurpose]
    : [...beforePurpose, ...afterPurpose];
  return { valid: diagnostics.length === 0, diagnostics };
}
