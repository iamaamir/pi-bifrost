// Pure configuration policy: defaults, validation, and layer merging.
// Host-boundary config loading (agent-dir paths, bounded file reads) lives in
// config-load.ts so the resolve-only router graph stays Pi-independent.

import type { RouteRule } from "./modules/rules/compiled.ts";
import { findCandidates, modelKey, type RoutingStrategy } from "./routing.ts";
import type { CacheOptions } from "./cache.ts";
import type { DebugConfig } from "./debug.ts";
import type { ReliabilityConfig } from "./reliability.ts";
import { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_ENDPOINT, TYPE_SAFE_MODEL, type ClassifierBackend, type TierCriterion } from "./classifier-backends.ts";
import { emptyEconomicSnapshot, publishEconomicObservation, type EconomicSignal, type ReservePolicy } from "./economic-signals.ts";
import { inspectEconomicComposition, type ComposedEconomicConfig } from "./economic-composition.ts";
import { publishEconomicEvidence } from "./modules/economics/publication.ts";
import { matchScope, type EconomicScope } from "./modules/economics/scope.ts";
import { allowsAlternativeScope } from "./modules/dimout/projection.ts";
import { SUPPORTED_SCHEMA_VERSIONS, schemaVersionAtLeast } from "./schema-version.ts";
import { mergeRoutingScope, routingScopeConflicts, type RoutingScope } from "./routing-scope.ts";
import { ALL_STRATEGIES } from "./modules/strategies/selection.ts";
import { isAffinityMode, type AffinityMode } from "./modules/affinity/mode.ts";

export { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_ENDPOINT, TYPE_SAFE_MODEL } from "./classifier-backends.ts";
export type { ClassifierBackend, TierCriterion } from "./classifier-backends.ts";
export type { RoutingScope, RoutingScopeTier } from "./routing-scope.ts";
// Compatibility boundary: the canonical economic policy type lives in modules/economics.
export type { EconomicConfig } from "./modules/economics/contracts.ts";

export const MAX_CONFIG_SOURCE_BYTES = 10_000_000;

type ClassifierMethod = "direct" | "subprocess" | "auto";

/** Conservative defaults used when users opt into TypeSafe through init or the picker. */
export const DEFAULT_CLASSIFIER_CRITERIA: Record<string, TierCriterion> = {
  quick: "Bounded, reversible, obvious work such as formatting, lookup, or a small mechanical edit. Not complex debugging, architecture, or security analysis.",
  general: "Normal implementation, tests, API changes, or moderate reasoning with clear scope. Not purely mechanical or unusually ambiguous and consequential work.",
  frontier: "Complex debugging, architecture, security, concurrency, high ambiguity, or high-consequence work. Not routine bounded edits.",
};

/**
 * Public scalar settings with one owner: runtime defaults and init defaults both
 * derive from this object, so the bundled bifrost.json is only a template.
 * Category strategies and model tiers are deliberately absent: they describe
 * user-configured routing, not baseline policy.
 */
export const DEFAULT_RUNTIME_SETTINGS: Readonly<Required<Pick<BifrostConfig,
  "enabled" | "default" | "strategy" | "classifier" | "cache" | "reliability" | "debug">>> = Object.freeze({
  enabled: true,
  default: "general",
  strategy: "first",
  classifier: Object.freeze({ enabled: true, method: "auto", maxTokens: 20, temperature: 0, fallbackToRegex: true }),
  cache: Object.freeze({ enabled: true, maxEntries: 500, threshold: 1 }),
  reliability: Object.freeze({
    enabled: true,
    cooldownOnAllowanceExhausted: true,
    failureThreshold: 3,
    windowMinutes: 5,
    cooldownMinutes: 60,
  }),
  debug: Object.freeze({ enabled: false }),
});

/** Public settings advertised by `/bifrost init`; private classifier templates are intentionally absent. */
export const BUNDLED_PUBLIC_INIT_DEFAULTS: Readonly<Record<string, unknown>> = Object.freeze({
  ...DEFAULT_RUNTIME_SETTINGS,
  categoryStrategies: Object.freeze({ quick: "random", general: "first", frontier: "first" }),
});

export interface ProbeConfig {
  /** Max concurrent model probes. Default 50. Lower this if providers rate-limit. */
  concurrency?: number;
  /** Per-model probe timeout in milliseconds. Default 10000. */
  timeoutMs?: number;
}

export interface TierPolicy {
  fallbackTiers: string[];
}

export interface AffinityConfig {
  mode: AffinityMode;
  /** Report same-provider candidate availability as advisory evidence. */
  providerAdvisory?: boolean;
}

export interface TypeSafeConfig {
  model?: string;
  endpoint?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Detailed request/response trace requires this and global debug.enabled. Never logs credentials; may log prompt/response data. */
  debug?: boolean;
  /** Content-free local aggregate observation. Enabled by default when TypeSafe is active. */
  metrics?: {
    enabled?: boolean;
  };
}

export interface PiNativeConfig {
  /** Catalog id in "provider/id" form. Absent resolves the first available classifier entry. */
  model?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Content-free local aggregate observation. Enabled by default when pi-native is active. */
  metrics?: {
    enabled?: boolean;
  };
}

export interface ClassifierConfig {
  enabled?: boolean;
  backend?: ClassifierBackend;
  /** Global opt-in for bounded history on supported direct classifiers. */
  context?: { enabled?: boolean; maxExchanges?: number };
  /** Optional total external classification budget. Absent preserves backend-specific timeouts. */
  totalTimeoutMs?: number;
  /** Max prompt chars sent to the classifier. Generation always receives the full prompt. */
  maxPromptChars?: number;
  /** Existing prompt classifier model. Also used for explicit TypeSafe prompt fallback. */
  model?: string | string[];
  endpoint?: string;
  method?: ClassifierMethod;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  fallbackToRegex?: boolean;
  criteria?: Record<string, TierCriterion>;
  typesafe?: TypeSafeConfig;
  piNative?: PiNativeConfig;
  minConfidence?: number;
  fallback?: "prompt" | "regex";
}

export interface BifrostConfig {
  schemaVersion?: number;
  tierPolicies?: Record<string, TierPolicy>;
  economics?: ComposedEconomicConfig;
  /** Pi-only presentation control; observation and evaluation are unchanged. */
  dimoutWidget?: boolean;
  affinity?: AffinityConfig;
  requirements?: { mode?: "advisory" | "enforce" };
  /** Hard provider allowlists for Bifrost-controlled routing. */
  routingScope?: RoutingScope;
  /** Resolve provider sign-in before selection and exclude a dead credential. */
  signInEligibility?: "off" | "exclude";
  enabled?: boolean;
  default?: string;
  strategy?: RoutingStrategy;
  categoryStrategies?: Record<string, RoutingStrategy>;
  models?: Record<string, string | string[]>;
  rules?: RouteRule[];
  classifier?: ClassifierConfig;
  cache?: CacheOptions;
  debug?: DebugConfig;
  reliability?: ReliabilityConfig;
  probe?: ProbeConfig;
}

export const DEFAULT_RULES: RouteRule[] = [
  {
    pattern:
      "(^|\\s)\\/?commit(?:\\s|$)|\\b(commit message|conventional commit|git commit message)\\b",
    model: "quick",
  },
  {
    pattern:
      "(^|\\s)\\/?format(?:\\s|$)|\\b(prettify|reformat|format this json|format this yaml|format this code)\\b",
    model: "quick",
  },
  {
    pattern:
      "\\b(json to yaml|yaml to json|csv to json|json to csv|convert this data)\\b",
    model: "quick",
  },
  {
    pattern:
      "\\b(fix lint|lint errors?|eslint errors?|prettier errors?|stylelint errors?)\\b",
    model: "quick",
  },
  {
    pattern:
      "\\b(generate mock data|create mock data|sample json|dummy data|fixture data)\\b",
    model: "quick",
  },
  {
    pattern:
      "\\b(translate this|proofread this|fix grammar|grammar check|rewrite this sentence)\\b",
    model: "quick",
  },
  {
    pattern:
      "\\b(classify these|extract fields?|extract values?|extract entities|parse this text)\\b",
    model: "quick",
  },
  {
    pattern:
      "(^|\\s)\\/?test(?:\\s|$)|\\b(unit tests?|integration tests?|e2e tests?|test cases?|write tests?|generate tests?|test coverage|test fixtures?)\\b",
    model: "general",
  },
  {
    pattern:
      "(^|\\s)\\/?review(?:\\s|$)|\\b(review this code|review this diff|review this pull request|review this pr|code review|audit this code|security review of this code)\\b",
    model: "frontier",
  },
  {
    pattern:
      "(^|\\s)\\/?debug(?:\\s|$)|\\b(debug|diagnose|fix bug|stack trace|runtime error|compile error|build error|failing build|exception|crash|incorrect output|unexpected behaviou?r|flaky test)\\b",
    model: "frontier",
  },
  {
    pattern:
      "(^|\\s)\\/?arch(?:\\s|$)|\\b(system architecture|software architecture|architect this|architect a|distributed system design|microservices architecture|database architecture|database design|schema design|api design|migration architecture|scalability plan|capacity planning|repository-wide refactor|major refactor)\\b",
    model: "frontier",
  },
  {
    pattern:
      "\\b(race condition|deadlock|memory leak|segmentation fault|heisenbug|concurrency bug|production incident|root cause analysis|performance regression)\\b",
    model: "frontier",
  },
  {
    pattern:
      "\\b(security audit|threat model|vulnerability analysis|authentication flaw|authorization flaw|sql injection|cross-site scripting|\\bxss\\b|\\bcsrf\\b|remote code execution|privilege escalation)\\b",
    model: "frontier",
  },
  {
    pattern:
      "\\b(mathematical proof|prove that|formal proof|complex reasoning|logical puzzle|derive the equation|algorithmic proof)\\b",
    model: "frontier",
  },
  {
    pattern:
      "\\b(maximum quality|highest quality|best available model|strongest model|ignore cost|cost does not matter|cost isn't important|spare no expense)\\b",
    model: "frontier",
  },
  {
    pattern:
      "\\b(use a free model|free model only|no paid model|zero cost|spend nothing|do not spend)\\b",
    model: "quick",
  },
];

// The canonical list lives in the strategies capability. #355 keeps this
// re-export: `pi-bifrost/config.ts` is a published subpath, so removal could
// break installed callers that the packed consumer does not cover. New code
// should import the list from the capability. Keep its order unchanged.
export { ALL_STRATEGIES };

// The schema-version primitives live in a leaf module so routing.ts can use the
// gate without creating a config.ts <-> routing.ts import cycle. They are
// re-exported here because config.ts is the module configuration callers import.
export { SUPPORTED_SCHEMA_VERSIONS, schemaVersionAtLeast };

/** Dynamically keyed configuration maps. In schemaVersion 3 their `description`
 * key is reserved inline metadata; in versions 1 and 2 it keeps its original
 * meaning as a user-defined key. This list is the single definition: the
 * structural validator and the metadata strip in config-schema.ts import it
 * from here, so a new map cannot drift between the two.
 *
 * Paths use dots; each entry addresses the map itself. Schema.json names the
 * same maps, which is the one copy a test cannot import. */
export const DYNAMIC_CONFIG_MAP_PATHS: readonly string[] = Object.freeze([
  "models",
  "categoryStrategies",
  "tierPolicies",
  "routingScope.tiers",
  "classifier.criteria",
  "economics.scopes",
  "economics.tierOverrides",
  "economics.sourceOrder",
  "economics.dimout.tiers",
]);

/** The value one dynamically keyed map holds in a merged configuration. */
function dynamicConfigMap(config: BifrostConfig, path: string): unknown {
  const economics = (config.economics ?? {}) as unknown as Record<string, unknown>;
  switch (path) {
    case "models": return config.models;
    case "categoryStrategies": return config.categoryStrategies;
    case "tierPolicies": return config.tierPolicies;
    case "routingScope.tiers": return config.routingScope?.tiers;
    case "classifier.criteria": return config.classifier?.criteria;
    case "economics.scopes": return economics.scopes;
    case "economics.tierOverrides": return economics.tierOverrides;
    case "economics.sourceOrder": return economics.sourceOrder;
    case "economics.dimout.tiers": return config.economics?.dimout?.tiers;
    default: return undefined;
  }
}

export interface ConfigIssue {
  readonly severity: "error" | "warning";
  readonly message: string;
  /** Stable content-free identifier for supported structured diagnostics. */
  readonly code?: string;
  /** Static config path; dynamic tier and field names are replaced with placeholders. */
  readonly path?: string;
}

export function classifierTotalTimeoutIssue(config: BifrostConfig): ConfigIssue | undefined {
  const timeout = (config.classifier as unknown as Record<string, unknown> | undefined)?.totalTimeoutMs;
  if (timeout === undefined) return undefined;
  if (typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout >= 1 && timeout <= 60_000) return undefined;
  return {
    severity: "error",
    code: "config.classifier_total_timeout_invalid",
    path: "classifier.totalTimeoutMs",
    message: "Classifier totalTimeoutMs must be a safe integer between 1 and 60000.",
  };
}

/**
 * Default cap on classifier prompt length, in UTF-16 code units (JavaScript
 * string length), not tokens. Omitting `classifier.maxPromptChars`
 * preserves the pre-existing fixed bound.
 */
export const CLASSIFIER_PROMPT_MAX_CHARS = 16_000;

/**
 * Largest accepted configured cap, in UTF-16 code units. One unit encodes
 * to at most 3 UTF-8 bytes, and the prompt fallback can carry the formatted
 * prompt as a single subprocess argument, so the ceiling keeps the whole
 * argument below Linux's ~128 KiB per-argument limit (plus the formatting
 * wrapper) on every supported transport. Larger values are rejected
 * rather than silently clamped or allowed to fail in transit.
 */
export const MAX_CLASSIFIER_PROMPT_CHARS = 32_768;

export function classifierMaxPromptCharsIssue(config: BifrostConfig): ConfigIssue | undefined {
  const maxPromptChars = (config.classifier as unknown as Record<string, unknown> | undefined)?.maxPromptChars;
  if (maxPromptChars === undefined) return undefined;
  if (typeof maxPromptChars === "number" && Number.isSafeInteger(maxPromptChars) && maxPromptChars >= 1 && maxPromptChars <= MAX_CLASSIFIER_PROMPT_CHARS) {
    return undefined;
  }
  return {
    severity: "error",
    code: "config.classifier_max_prompt_chars_invalid",
    path: "classifier.maxPromptChars",
    message: `Classifier maxPromptChars must be a safe integer between 1 and ${MAX_CLASSIFIER_PROMPT_CHARS}.`,
  };
}

export const PROMPT_ONLY_FIELDS = [
  "endpoint",
  "method",
  "systemPrompt",
  "maxTokens",
  "temperature",
  "fallbackToRegex",
] as const;

/** True when no configured tier lists a model — nothing to route. */
export function configHasNoPools(config: BifrostConfig): boolean {
  // Unvalidated JSON: treat non-string entries as blank instead of throwing.
  const blank = (entry: unknown): boolean => typeof entry !== "string" || entry.trim() === "";
  return Object.values(config.models ?? {}).every((pool) => (Array.isArray(pool) ? pool.every(blank) : blank(pool)));
}

export function hasExplicitTierPolicy(config: BifrostConfig, tier: string): boolean {
  return schemaVersionAtLeast(config.schemaVersion, 2)
    && Object.hasOwn(config.tierPolicies ?? {}, tier)
    && Array.isArray(config.tierPolicies?.[tier]?.fallbackTiers);
}

export function hasExplicitTierPolicies(config: BifrostConfig): boolean {
  return schemaVersionAtLeast(config.schemaVersion, 2)
    && Object.values(config.tierPolicies ?? {}).some((policy) => Array.isArray(policy?.fallbackTiers));
}

export function classifierConfigErrors(
  config: BifrostConfig,
  effectiveBackend?: ClassifierBackend,
  classifierEnabled = config.classifier?.enabled !== false,
): string[] {
  return validateConfig(config, { effectiveClassifierBackend: effectiveBackend, classifierEnabled })
    .filter((issue) => issue.severity === "error" && /classifier/i.test(issue.message))
    .map((issue) => issue.message);
}

export function hasClassifierConfigErrors(
  config: BifrostConfig,
  effectiveBackend?: ClassifierBackend,
  classifierEnabled = config.classifier?.enabled !== false,
): boolean {
  return classifierConfigErrors(config, effectiveBackend, classifierEnabled).length > 0;
}

export function validateTierPolicyConfigInternal(config: BifrostConfig, maxIssues = Number.POSITIVE_INFINITY): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const policyIssue = (code: string, path: string, message: string): void => {
    if (issues.length < maxIssues) issues.push({ severity: "error", code, path, message });
  };
  const modelKeys = Object.keys(config.models ?? {});
  const modelKeySet = new Set(modelKeys);
  const schemaVersion = config.schemaVersion;
  if (schemaVersion !== undefined && !SUPPORTED_SCHEMA_VERSIONS.includes(schemaVersion as 1 | 2 | 3)) {
    policyIssue("config.schema_version_unsupported", "schemaVersion", `Unsupported schemaVersion "${String(schemaVersion)}"; supported versions are 1, 2, and 3.`);
  }
  const tierPolicies = config.tierPolicies as Record<string, unknown> | undefined;
  if (tierPolicies !== undefined && !schemaVersionAtLeast(schemaVersion, 2)) {
    policyIssue("config.tier_policies_requires_v2", "tierPolicies", "tierPolicies requires schemaVersion 2 or later.");
  }
  if (tierPolicies !== undefined && (!tierPolicies || typeof tierPolicies !== "object" || Array.isArray(tierPolicies))) {
    policyIssue("config.tier_policies_invalid", "tierPolicies", "tierPolicies must be an object keyed by configured tier.");
  }
  const edges = new Map<string, string[]>();
  if (tierPolicies && typeof tierPolicies === "object" && !Array.isArray(tierPolicies)) {
    for (const [tier, rawPolicy] of Object.entries(tierPolicies)) {
      if (issues.length >= maxIssues) break;
      if (!modelKeySet.has(tier)) {
        policyIssue("config.tier_policy_unknown_tier", "tierPolicies.*", `tierPolicies.${tier} references a tier not found in models [${modelKeys.join(", ")}].`);
      }
      if (!criterionObject(rawPolicy)) {
        policyIssue("config.tier_policy_invalid", "tierPolicies.*", `tierPolicies.${tier} must be an object with fallbackTiers.`);
        continue;
      }
      for (const key of Object.keys(rawPolicy)) {
        if (issues.length >= maxIssues) break;
        if (key !== "fallbackTiers") {
          policyIssue("config.tier_policy_unknown_field", "tierPolicies.*", `Unknown field "${key}" in tierPolicies.${tier}.`);
        }
      }
      const fallbackTiers = rawPolicy.fallbackTiers;
      if (!Array.isArray(fallbackTiers) || fallbackTiers.some((fallback) => typeof fallback !== "string")) {
        policyIssue("config.tier_policy_fallback_invalid", "tierPolicies.*.fallbackTiers", `tierPolicies.${tier}.fallbackTiers must be an array of tier names.`);
        continue;
      }
      const seenFallbacks = new Set<string>();
      for (const fallback of fallbackTiers) {
        if (issues.length >= maxIssues) break;
        if (!modelKeySet.has(fallback)) {
          policyIssue("config.tier_policy_unknown_fallback", "tierPolicies.*.fallbackTiers", `Fallback tier "${fallback}" in tierPolicies.${tier} was not found in models.`);
        }
        if (fallback === tier) {
          policyIssue("config.tier_policy_self_fallback", "tierPolicies.*.fallbackTiers", `tierPolicies.${tier} cannot fall back to itself.`);
        }
        if (seenFallbacks.has(fallback)) {
          policyIssue("config.tier_policy_duplicate_fallback", "tierPolicies.*.fallbackTiers", `Duplicate fallback tier "${fallback}" in tierPolicies.${tier}.`);
        }
        seenFallbacks.add(fallback);
      }
      edges.set(tier, fallbackTiers);
    }
  }
  const color = new Map<string, 1 | 2>();
  let cycleReported = false;
  for (const root of edges.keys()) {
    if (issues.length >= maxIssues) break;
    if (color.has(root)) continue;
    const stack: Array<{ tier: string; next: number }> = [{ tier: root, next: 0 }];
    color.set(root, 1);
    while (stack.length) {
      if (issues.length >= maxIssues) break;
      const frame = stack[stack.length - 1]!;
      const fallbacks = edges.get(frame.tier) ?? [];
      if (frame.next >= fallbacks.length) {
        color.set(frame.tier, 2);
        stack.pop();
        continue;
      }
      const fallback = fallbacks[frame.next++]!;
      if (!edges.has(fallback) || color.get(fallback) === 2) continue;
      if (color.get(fallback) === 1) {
        if (!cycleReported) {
          policyIssue("config.tier_policy_cycle", "tierPolicies.*.fallbackTiers", "tierPolicies contains a fallback cycle.");
          cycleReported = true;
        }
        continue;
      }
      color.set(fallback, 1);
      stack.push({ tier: fallback, next: 0 });
    }
  }
  issues.push(...validateEconomicConfig(config));
  issues.push(...validateRoutingScopeConfig(config));
  issues.push(...validateSignInEligibilityConfig(config));
  return issues;
}

export function validateTierPolicyConfig(config: BifrostConfig): ConfigIssue[] {
  return validateTierPolicyConfigInternal(config);
}

export function validateEconomicConfig(config: BifrostConfig, boundary: "effective" | "source" = "effective"): ConfigIssue[] {
  const raw = (config as unknown as Record<string, unknown>).economics;
  if (raw === undefined) return [];
  const issues: ConfigIssue[] = [];
  const add = (code: string, path: string, message: string): void => {
    issues.push({ severity: "error", code, path, message });
  };
  if (!schemaVersionAtLeast(config.schemaVersion, 2)) {
    add("config.economics_requires_v2", "economics", "economics requires schemaVersion 2 or later.");
  }
  if (!criterionObject(raw)) {
    add("config.economics_invalid", "economics", "economics must be an object.");
    return issues;
  }
  const allowedFields = new Set(["mode", "scopes", "sources", "sourceOrder", "admission", "preference", "tierOverrides", "observations", "dimout"]);
  for (const key of Object.keys(raw)) {
    if (!allowedFields.has(key)) add("config.economics_unknown_field", "economics.*", "economics contains an unsupported field.");
  }
  const { observations, ...policyValue } = raw;
  const checkUnknownFields = (value: unknown, allowed: readonly string[], path: string): void => {
    if (!criterionObject(value)) return;
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) add("config.economics_unknown_field", path, "economics contains an unsupported field.");
    }
  };
  if (criterionObject(policyValue.scopes)) {
    for (const scope of Object.values(policyValue.scopes)) {
      checkUnknownFields(scope, scope && typeof scope === "object" && (scope as { kind?: unknown }).kind === "model"
        ? ["kind", "model"] : ["kind", "provider"], "economics.scopes.*");
    }
  }
  if (Array.isArray(policyValue.sources)) {
    for (const source of policyValue.sources) {
      checkUnknownFields(source, ["id", "scopeRef", "authority"], "economics.sources[]");
      if (criterionObject(source) && source.authority === "authoritative") {
        add("config.economics_authority_forbidden", "economics.sources[].authority", "Config-declared economic sources cannot claim authoritative status.");
      }
    }
  }
  if (Array.isArray(policyValue.admission)) {
    for (const rule of policyValue.admission) {
      checkUnknownFields(rule, ["id", "scopeRef", "windowId", "reserveRatio", "unknown"], "economics.admission[]");
    }
  }
  if (policyValue.preference !== undefined) {
    checkUnknownFields(policyValue.preference, ["billingClass"], "economics.preference");
    if (!criterionObject(policyValue.preference)
      || !["subscription", "metered", "free"].includes(String(policyValue.preference.billingClass))) {
      add("config.economics_preference_invalid", "economics.preference.billingClass", "economics.preference.billingClass must name an explicit billing class.");
    }
  }
  if (criterionObject(policyValue.tierOverrides)) {
    for (const overrides of Object.values(policyValue.tierOverrides)) {
      if (!criterionObject(overrides)) continue;
      for (const override of Object.values(overrides)) {
        checkUnknownFields(override, ["reserveRatio", "unknown"], "economics.tierOverrides.*.*");
      }
    }
  }
  // SAFETY: Composition checks the untrusted policy before evidence publication or installation.
  const policy = policyValue as unknown as ReservePolicy;
  const validation = inspectEconomicComposition(policy, boundary === "effective" ? config.models ?? {} : undefined);
  if (validation.invalidDimout) add("config.dimout_invalid", "economics.dimout", `Check economics.dimout.${validation.invalidDimoutField ?? "enabled/tiers"}: mode may only be observe; use configured tier and scope names, one window, and 1–64 unique provider/model alternatives. Threshold must be 0–1; authority must be estimated, declared or authoritative; maxAgeMs must be a positive safe integer.`);
  for (const issue of validation.diagnostics) {
    if (issue.code === "policy.invalid_preference") continue;
    const code = issue.code === "policy.unsupported_account_scope" ? "config.economics_account_scope_unsupported" : `config.economics_${issue.code.replaceAll(".", "_")}`;
    const path = issue.code === "policy.empty_admission" && policyValue.preference !== undefined
      ? "economics.admission"
      : issue.scopeRef ? "economics.scopes.*" : issue.sourceId ? "economics.sources[]" : issue.ruleId ? "economics.admission[]" : "economics";
    add(code, path, "The configured economic policy is invalid or unsupported.");
  }
  if (observations !== undefined && !Array.isArray(observations)) {
    add("config.economics_observations_invalid", "economics.observations", "economics.observations must be an array of static signals.");
  } else if (Array.isArray(observations)) {
    if (observations.length > 64) add("config.economics_observation_limit", "economics.observations", "economics.observations exceeds the configured observation limit.");
    let snapshot = emptyEconomicSnapshot();
    for (const observation of observations) {
      checkUnknownFields(observation, ["sourceId", "scopeRef", "billing", "observedAt", "expiresAt", "revision", "windows"], "economics.observations[]");
      if (criterionObject(observation) && Array.isArray(observation.windows)) {
        for (const window of observation.windows) {
          checkUnknownFields(window, ["id", "period", "unit", "currency", "remaining", "limit", "resetsAt"], "economics.observations[].windows[]");
          if (criterionObject(window)) checkUnknownFields(window.period, ["id", "sequence"], "economics.observations[].windows[].period");
        }
      }
      const publish = validation.dimout && !validation.diagnostics.length ? publishEconomicEvidence : publishEconomicObservation;
      const result = publish(snapshot, policy, observation as EconomicSignal);
      if (!result.accepted) {
        add("config.economics_observation_invalid", "economics.observations[]", "A configured static economic observation is invalid or stale.");
      } else {
        snapshot = result.snapshot;
      }
    }
  }
  return issues.concat(dimoutConfigWarnings(boundary, issues, validation.dimout, config.models, policy.scopes));
}

// Effective Pi advisories only. Source-local validation and the portable
// economic composition contract must not depend on these warnings.
function dimoutConfigWarnings(
  boundary: "effective" | "source",
  issues: readonly ConfigIssue[],
  dimout: ReturnType<typeof inspectEconomicComposition>["dimout"],
  models: BifrostConfig["models"],
  scopes: ReservePolicy["scopes"],
): ConfigIssue[] {
  if (boundary !== "effective" || issues.length > 0 || !dimout?.enabled) return [];
  const warnings: ConfigIssue[] = [];
  if (Object.values(dimout.tiers).some((rule) => rule.minimumAuthority === "authoritative")) {
    warnings.push({
      severity: "warning",
      code: "config.dimout_authority_unsupported",
      path: "economics.dimout.tiers.*.minimumAuthority",
      message: "A Dimout rule requires authoritative allowance facts. Pi cannot supply them from configuration. Use declared for user-supplied facts.",
    });
  }
  if (Object.entries(dimout.tiers).some(([tier, rule]) =>
    !hasPossibleDimoutAlternative(models?.[tier], rule.alternatives, scopes[rule.scopeRef], rule.allowSameScope))) {
    warnings.push({
      severity: "warning",
      code: "config.dimout_no_structural_alternative",
      path: "economics.dimout.tiers.*.alternatives",
      message: "A Dimout rule has no usable alternative in its tier. Check the tier's models and allowance scope; set allowSameScope only for an intended same-scope preference.",
    });
  }
  return warnings;
}

function hasPossibleDimoutAlternative(pool: unknown, alternatives: readonly string[], scope: EconomicScope | undefined, allowSameScope?: boolean): boolean {
  // Unknown or malformed inputs are not proof of impossibility.
  if (!scope || scope.kind === "account") return true;
  if (typeof pool !== "string" && (!Array.isArray(pool) || ![...pool].every((entry) => typeof entry === "string"))) return true;

  // Identity witnesses only: this registry does not represent availability.
  // Reuse the actual tier matcher (including literal substring semantics).
  const models = alternatives.map((key) => {
    const separator = key.indexOf("/");
    return { provider: key.slice(0, separator), id: key.slice(separator + 1), cost: { input: 0, output: 0 }, contextWindow: 0 };
  });
  const candidates = findCandidates({
    modelRegistry: {
      getAvailable: () => models,
      find: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
    },
  }, pool);
  return candidates.some((model) => allowsAlternativeScope(matchScope(scope, { model: modelKey(model), provider: model.provider }, { accountDispatch: false }), allowSameScope));
}

/**
 * Validate the opt-in sign-in eligibility filter. The value is a closed set on
 * purpose: a typo must not read as "off" and silently keep dispatching to a
 * provider whose credential cannot be resolved.
 */
export function validateSignInEligibilityConfig(config: BifrostConfig): ConfigIssue[] {
  const raw = (config as unknown as Record<string, unknown>).signInEligibility;
  if (raw === undefined) return [];
  const issues: ConfigIssue[] = [];
  if (!schemaVersionAtLeast(config.schemaVersion, 2)) {
    issues.push({ severity: "error", code: "config.sign_in_eligibility_requires_v2", path: "signInEligibility", message: "signInEligibility requires schemaVersion 2 or 3." });
  }
  if (raw !== "off" && raw !== "exclude") {
    issues.push({ severity: "error", code: "config.sign_in_eligibility_invalid", path: "signInEligibility", message: 'signInEligibility must be "off" or "exclude".' });
  }
  return issues;
}

/**
 * Validate the hard provider allowlists. Restriction membership uses exact
 * configured provider ids; an empty array is a deliberate deny-all.
 */
export function validateRoutingScopeConfig(config: BifrostConfig): ConfigIssue[] {
  const raw = (config as unknown as Record<string, unknown>).routingScope;
  if (raw === undefined) return [];
  const issues: ConfigIssue[] = [];
  const add = (code: string, path: string, message: string): void => {
    issues.push({ severity: "error", code, path, message });
  };
  if (!schemaVersionAtLeast(config.schemaVersion, 2)) {
    add("config.routing_scope_requires_v2", "routingScope", "routingScope requires schemaVersion 2 or 3.");
  }
  if (!criterionObject(raw)) {
    add("config.routing_scope_invalid", "routingScope", "routingScope must be an object with optional providers and tiers.");
    return issues;
  }
  for (const key of Object.keys(raw)) {
    if (key !== "providers" && key !== "tiers") {
      add("config.routing_scope_unknown_field", "routingScope", `Unknown field "${key}" in routingScope.`);
    }
  }
  checkProviderAllowlist(raw.providers, "routingScope.providers", "routingScope.providers", add);
  const tiers = raw.tiers;
  if (tiers !== undefined) {
    if (!criterionObject(tiers)) {
      add("config.routing_scope_tier_invalid", "routingScope.tiers", "routingScope.tiers must be an object keyed by configured tier.");
    } else {
      const modelKeys = Object.keys(config.models ?? {});
      const modelKeySet = new Set(modelKeys);
      for (const [tier, entry] of Object.entries(tiers)) {
        if (!modelKeySet.has(tier)) {
          add("config.routing_scope_unknown_tier", "routingScope.tiers.*", `routingScope.tiers.${tier} references a tier not found in models [${modelKeys.join(", ")}].`);
        }
        if (!criterionObject(entry)) {
          add("config.routing_scope_tier_invalid", "routingScope.tiers.*", `routingScope.tiers.${tier} must be an object with a providers array.`);
          continue;
        }
        for (const key of Object.keys(entry)) {
          if (key !== "providers") {
            add("config.routing_scope_unknown_field", "routingScope.tiers.*", `Unknown field "${key}" in routingScope.tiers.${tier}.`);
          }
        }
        checkProviderAllowlist(entry.providers, "routingScope.tiers.*.providers", `routingScope.tiers.${tier}.providers`, add);
      }
    }
  }
  for (const conflict of routingScopeConflicts(raw as RoutingScope)) {
    add("config.routing_scope_conflict", "routingScope", conflict);
  }
  return issues;
}

/** Restriction arrays accept exact provider ids only — no patterns, no folding. */
function checkProviderAllowlist(
  value: unknown,
  path: string,
  label: string,
  add: (code: string, path: string, message: string) => void,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    add("config.routing_scope_providers_invalid", path, `${label} must be an array of provider ids.`);
    return;
  }
  const seen = new Set<string>();
  let malformed = false;
  let duplicate = false;
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.trim() !== entry || entry.includes("/")) {
      malformed = true;
      continue;
    }
    if (seen.has(entry)) {
      duplicate = true;
      continue;
    }
    seen.add(entry);
  }
  if (malformed) {
    add("config.routing_scope_provider_invalid", path, `${label} must list exact provider ids without surrounding whitespace or "/".`);
  }
  if (duplicate) {
    add("config.routing_scope_duplicate_provider", path, `${label} lists the same provider id more than once.`);
  }
}

/**
 * Validate a resolved BifrostConfig. Returns issues (errors stop
 * the extension from starting, warnings are logged only).
 */
export interface ValidateConfigOptions {
  readonly effectiveClassifierBackend?: ClassifierBackend;
  readonly classifierEnabled?: boolean;
}

export function validateConfig(
  config: BifrostConfig,
  options: ValidateConfigOptions = {},
): ConfigIssue[] {
  const issues: ConfigIssue[] = validateTierPolicyConfig(config);
  const requirementsRaw: unknown = config.requirements;
  const requirements = criterionObject(requirementsRaw) ? requirementsRaw : undefined;
  if (requirementsRaw !== undefined && (!requirements
    || Object.keys(requirements).some((key) => key !== "mode")
    || (requirements.mode !== undefined && requirements.mode !== "advisory"))) {
    issues.push({ severity: "error", code: "config.requirements_unsupported", path: "requirements", message: "Capability requirements are advisory-only in this release; remove unsupported fields and do not set mode to enforce." });
  }
  const modelKeys = Object.keys(config.models ?? {});
  const rawClassifier = config.classifier;
  let classifier = rawClassifier;
  if (options.effectiveClassifierBackend && rawClassifier?.backend === undefined) {
    const resolved = { ...rawClassifier, backend: options.effectiveClassifierBackend } as ClassifierConfig & Record<string, unknown>;
    if (options.effectiveClassifierBackend !== CLASSIFIER_BACKEND_IDS.prompt) {
      for (const field of PROMPT_ONLY_FIELDS) delete resolved[field];
    }
    classifier = resolved;
  }
  const classifierEnabled = options.classifierEnabled ?? classifier?.enabled !== false;
  const directBackend = classifier?.backend === CLASSIFIER_BACKEND_IDS.typesafe || classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative;
  const directLabel = classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative ? "PiNative" : "TypeSafe";
  const directKey = classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative ? "piNative" : "typesafe";
  if (classifierEnabled) {
    const totalTimeoutIssue = classifierTotalTimeoutIssue(config);
    if (totalTimeoutIssue) issues.push(totalTimeoutIssue);
    if (classifier?.backend && !Object.values(CLASSIFIER_BACKEND_IDS).includes(classifier.backend)) {
      issues.push({ severity: "error", message: `Unknown classifier backend "${classifier.backend}".` });
    }
    if (classifier?.backend === CLASSIFIER_BACKEND_IDS.typesafe) {
      if (classifier.typesafe?.model !== undefined && classifier.typesafe.model !== TYPE_SAFE_MODEL) {
        issues.push({ severity: "error", message: `TypeSafe classifier model must be exactly "${TYPE_SAFE_MODEL}".` });
      }
      if (classifier.typesafe?.endpoint !== undefined && classifier.typesafe.endpoint !== TYPE_SAFE_ENDPOINT) {
        issues.push({ severity: "error", message: `TypeSafe classifier endpoint must be "${TYPE_SAFE_ENDPOINT}".` });
      }
      if (classifier.typesafe?.timeoutMs !== undefined && (!Number.isInteger(classifier.typesafe.timeoutMs) || classifier.typesafe.timeoutMs < 100 || classifier.typesafe.timeoutMs > 60_000)) {
        issues.push({ severity: "error", message: `TypeSafe classifier timeoutMs must be an integer between 100 and 60000, got ${classifier.typesafe.timeoutMs}.` });
      }
      if (classifier.typesafe?.maxAttempts !== undefined && (!Number.isInteger(classifier.typesafe.maxAttempts) || classifier.typesafe.maxAttempts < 1 || classifier.typesafe.maxAttempts > 3)) {
        issues.push({ severity: "error", message: `TypeSafe classifier maxAttempts must be an integer between 1 and 3, got ${classifier.typesafe.maxAttempts}.` });
      }
    }
    if (classifier?.backend === CLASSIFIER_BACKEND_IDS.piNative) {
      if (classifier.piNative?.timeoutMs !== undefined && (!Number.isInteger(classifier.piNative.timeoutMs) || classifier.piNative.timeoutMs < 100 || classifier.piNative.timeoutMs > 60_000)) {
        issues.push({ severity: "error", message: `PiNative classifier timeoutMs must be an integer between 100 and 60000, got ${classifier.piNative.timeoutMs}.` });
      }
      if (classifier.piNative?.maxAttempts !== undefined && (!Number.isInteger(classifier.piNative.maxAttempts) || classifier.piNative.maxAttempts < 1 || classifier.piNative.maxAttempts > 3)) {
        issues.push({ severity: "error", message: `PiNative classifier maxAttempts must be an integer between 1 and 3, got ${classifier.piNative.maxAttempts}.` });
      }
    }
    if (directBackend && classifier) {
      if (classifier.endpoint !== undefined || classifier.method !== undefined || classifier.systemPrompt !== undefined || classifier.maxTokens !== undefined || classifier.temperature !== undefined || classifier.fallbackToRegex !== undefined) {
        issues.push({ severity: "error", message: `${directLabel} classifier does not support endpoint, method, systemPrompt, maxTokens, temperature, or fallbackToRegex; use nested ${directKey} transport settings.` });
      }
      if (classifier.minConfidence !== undefined && (!Number.isFinite(classifier.minConfidence) || classifier.minConfidence < 0 || classifier.minConfidence > 1)) {
        issues.push({ severity: "error", message: `${directLabel} classifier minConfidence must be between 0 and 1, got ${classifier.minConfidence}.` });
      }
      if (classifier.fallback !== undefined && classifier.fallback !== "prompt" && classifier.fallback !== "regex") {
        issues.push({ severity: "error", message: `${directLabel} classifier fallback must be "prompt" or "regex", got ${classifier.fallback}.` });
      }
      const criteria = criterionObject(classifier.criteria) ? classifier.criteria : {};
      for (const tier of modelKeys) {
        if (criteria[tier] === undefined && DEFAULT_CLASSIFIER_CRITERIA[tier] === undefined) issues.push({ severity: "error", message: `${directLabel} classifier criteria missing for tier "${tier}".` });
      }
    }
  }
  // The prompt cap is a persisted-config contract: reject invalid values
  // even when classification is off, so a later enable cannot inherit them.
  issues.push(...[classifierMaxPromptCharsIssue(config)].filter((issue): issue is ConfigIssue => issue !== undefined));
  issues.push(...classifierContextIssues(classifier?.context));
  const criteriaValue: unknown = classifier?.criteria;
  if (criteriaValue !== undefined && !criterionObject(criteriaValue)) {
    issues.push({ severity: "error", message: "Classifier criteria must be an object keyed by tier." });
  } else if (criterionObject(criteriaValue)) {
    for (const [tier, criterion] of Object.entries(criteriaValue)) {
      if (typeof criterion === "string") {
        if (!criterion.trim()) issues.push({ severity: "error", message: `Classifier criterion for tier "${tier}" must not be empty.` });
      } else if (!criterionObject(criterion) || typeof criterion.what !== "string" || !criterion.what.trim()) {
        issues.push({ severity: "error", message: `Classifier criterion for tier "${tier}" requires a non-empty "what" string.` });
      } else if (criterion.notFor !== undefined && typeof criterion.notFor !== "string") {
        issues.push({ severity: "error", message: `Classifier criterion notFor for tier "${tier}" must be a string.` });
      } else if (criterion.examples !== undefined && (!Array.isArray(criterion.examples) || criterion.examples.some((example) => typeof example !== "string"))) {
        issues.push({ severity: "error", message: `Classifier criterion examples for tier "${tier}" must be strings.` });
      }
    }
  }

  if (modelKeys.length === 0) {
    issues.push({
      severity: "error",
      message:
        'No tiers configured in "models". Add at least one tier to .pi/bifrost.json.',
    });
  }

  if (config.default && !modelKeys.includes(config.default)) {
    issues.push({
      severity: "error",
      message: `Default tier "${config.default}" not found in models [${modelKeys.join(", ")}].`,
    });
  }

  if (config.categoryStrategies) {
    for (const tier of Object.keys(config.categoryStrategies)) {
      if (!modelKeys.includes(tier)) {
        issues.push({
          severity: "error",
          message: `Category strategy for tier "${tier}" — tier not found in models [${modelKeys.join(", ")}].`,
        });
      }
    }
  }

  const strat = config.strategy;
  if (strat && !ALL_STRATEGIES.includes(strat as RoutingStrategy)) {
    issues.push({
      severity: "warning",
      message: `Unknown strategy "${strat}" — falling back to "first".`,
    });
  }

  if (config.cache?.threshold !== undefined && (config.cache.threshold < 0 || config.cache.threshold > 1)) {
    issues.push({
      severity: "error",
      message: `Cache threshold must be between 0 and 1, got ${config.cache.threshold}.`,
    });
  }

  if (config.cache?.ttlHours !== undefined && (!Number.isFinite(config.cache.ttlHours) || config.cache.ttlHours < 1)) {
    issues.push({
      severity: "error",
      message: `Cache ttlHours must be a finite number >= 1, got ${config.cache.ttlHours}.`,
    });
  }

  if (config.cache?.maxEntries !== undefined && config.cache.maxEntries < 1) {
    issues.push({
      severity: "warning",
      message: `Cache maxEntries is ${config.cache.maxEntries}, should be > 0.`,
    });
  }

  const reliability = config.reliability;
  const affinityRaw = (config as unknown as Record<string, unknown>).affinity;
  if (affinityRaw !== undefined) {
    if (!criterionObject(affinityRaw)
      || Object.keys(affinityRaw).some((key) => key !== "mode" && key !== "providerAdvisory")
      || !isAffinityMode(affinityRaw.mode)
      || (affinityRaw.providerAdvisory !== undefined && typeof affinityRaw.providerAdvisory !== "boolean")) {
      issues.push({ severity: "error", code: "config.affinity_invalid", path: "affinity", message: "affinity must contain a supported mode and optional boolean providerAdvisory." });
    }
    if (!schemaVersionAtLeast(config.schemaVersion, 2)) {
      issues.push({ severity: "error", code: "config.affinity_requires_schema_v2", path: "affinity", message: "affinity requires schemaVersion 2 or later." });
    }
  }
  const reliabilityProblem = (code: string, path: string, message: string): void => {
    issues.push({ severity: "error", code, path, message });
  };
  const reliabilityRaw = (config as unknown as Record<string, unknown>).reliability;
  const reliabilityRecord = criterionObject(reliabilityRaw) ? reliabilityRaw : undefined;
  if (reliabilityRaw !== undefined && !reliabilityRecord) {
    issues.push({ severity: "error", code: "config.reliability_invalid", path: "reliability", message: "reliability must be an object." });
  }
  if (reliabilityRecord) {
    const stateVersion = reliabilityRecord.stateVersion;
    if (stateVersion !== undefined && stateVersion !== 1 && stateVersion !== 2) {
      issues.push({ severity: "error", code: "config.reliability_state_version_unsupported", path: "reliability.stateVersion", message: "reliability.stateVersion must be 1 or 2." });
    }
    if (stateVersion === 2 && !schemaVersionAtLeast(config.schemaVersion, 2)) {
      issues.push({ severity: "error", code: "config.reliability_state_v2_requires_schema_v2", path: "reliability.stateVersion", message: "reliability.stateVersion 2 requires schemaVersion 2 or later." });
    }
    const observations = reliabilityRecord.observations;
    if (observations !== undefined) {
      if (stateVersion !== 2 || !criterionObject(observations)) {
        issues.push({ severity: "error", code: "config.reliability_observations_invalid", path: "reliability.observations", message: "reliability.observations requires stateVersion 2 and must be an object." });
      } else if (Object.keys(observations).some((key) => key !== "enabled") || (observations.enabled !== undefined && typeof observations.enabled !== "boolean")) {
        issues.push({ severity: "error", code: "config.reliability_observations_invalid", path: "reliability.observations", message: "reliability.observations supports only a boolean enabled field." });
      }
    }
    for (const [field, code] of [
      ["cooldownOnAllowanceExhausted", "config.reliability_allowance_cooldown_invalid"],
      ["retryOnAllowanceExhausted", "config.reliability_allowance_retry_invalid"],
      ["failover", "config.reliability_failover_invalid"],
    ] as const) {
      if (reliabilityRecord[field] !== undefined && typeof reliabilityRecord[field] !== "boolean") {
        reliabilityProblem(code, `reliability.${field}`, `reliability.${field} must be a boolean.`);
      }
    }
    if (reliabilityRecord.allowanceCooldownScope !== undefined
      && reliabilityRecord.allowanceCooldownScope !== "provider" && reliabilityRecord.allowanceCooldownScope !== "model") {
      reliabilityProblem("config.reliability_allowance_scope_invalid", "reliability.allowanceCooldownScope", "reliability.allowanceCooldownScope must be provider or model.");
    }
    const known = new Set(["enabled", "failureThreshold", "windowMinutes", "cooldownMinutes", "path", "stateVersion", "observations", "cooldownOnAllowanceExhausted", "allowanceCooldownScope", "retryOnAllowanceExhausted", "failover"]);
    if (Object.keys(reliabilityRecord).some((key) => !known.has(key))) {
      issues.push({ severity: "error", code: "config.reliability_unknown_field", path: "reliability", message: "reliability contains an unsupported field." });
    }
  }
  if (reliability?.failureThreshold !== undefined && (!Number.isInteger(reliability.failureThreshold) || reliability.failureThreshold < 1)) {
    reliabilityProblem("config.reliability_threshold_invalid", "reliability.failureThreshold", "Reliability failureThreshold must be an integer >= 1.");
  }

  if (reliability?.windowMinutes !== undefined && (!Number.isInteger(reliability.windowMinutes) || reliability.windowMinutes < 1)) {
    reliabilityProblem("config.reliability_window_invalid", "reliability.windowMinutes", "Reliability windowMinutes must be an integer >= 1.");
  }

  if (reliability?.cooldownMinutes !== undefined && (!Number.isInteger(reliability.cooldownMinutes) || reliability.cooldownMinutes < 1)) {
    reliabilityProblem("config.reliability_cooldown_invalid", "reliability.cooldownMinutes", "Reliability cooldownMinutes must be an integer >= 1.");
  }
  if (reliability?.stateVersion === 2) {
    const threshold = reliability.failureThreshold ?? 3;
    const windowMinutes = reliability.windowMinutes ?? 5;
    const cooldownMinutes = reliability.cooldownMinutes ?? 60;
    if (!Number.isSafeInteger(threshold) || threshold > 10_000) {
      reliabilityProblem("config.reliability_v2_bounds_invalid", "reliability.failureThreshold", "Reliability v2 failureThreshold must be a safe integer from 1 to 10000.");
    }
    if (!Number.isSafeInteger(windowMinutes) || windowMinutes > 1_000_000
      || !Number.isSafeInteger(cooldownMinutes) || cooldownMinutes > 1_000_000) {
      reliabilityProblem("config.reliability_v2_bounds_invalid", "reliability", "Reliability v2 window and cooldown must be safe whole-minute values no greater than 1000000.");
    }
  }

  // schemaVersion 3 reserves `description` inside dynamically keyed maps as
  // inline metadata. A non-string value cannot be metadata, so it is a
  // user-defined key that cannot survive the version bump: reject it with a
  // precise diagnostic instead of reinterpreting or renaming it.
  if (config.schemaVersion === 3) {
    for (const mapPath of DYNAMIC_CONFIG_MAP_PATHS) {
      const map = dynamicConfigMap(config, mapPath);
      if (criterionObject(map) && Object.hasOwn(map, "description") && typeof map.description !== "string") {
        issues.push({
          severity: "error",
          code: "config.v3_reserved_description",
          path: `${mapPath}.description`,
          message: `schemaVersion 3 reserves ${mapPath}.description as inline metadata; rename the user-defined key or keep schemaVersion 2.`,
        });
      }
    }
  }

  const probe = config.probe;
  if (probe?.concurrency !== undefined && (!Number.isInteger(probe.concurrency) || probe.concurrency < 1)) {
    issues.push({
      severity: "error",
      message: `Probe concurrency must be an integer >= 1, got ${probe.concurrency}.`,
    });
  }

  if (probe?.timeoutMs !== undefined && (!Number.isInteger(probe.timeoutMs) || probe.timeoutMs < 1)) {
    issues.push({
      severity: "error",
      message: `Probe timeoutMs must be an integer >= 1, got ${probe.timeoutMs}.`,
    });
  }

  if (config.rules) {
    for (let i = 0; i < config.rules.length; i++) {
      const rule = config.rules[i];
      if (!rule || typeof rule.pattern !== "string") {
        issues.push({ severity: "error", message: `Rule #${i} must be an object with a pattern string.` });
        continue;
      }
      try {
        new RegExp(rule.pattern, "i");
      } catch {
        issues.push({
          severity: "error",
          message: `Invalid regex in rule #${i}: "${rule.pattern}".`,
        });
      }
    }
  }

  return issues;
}

/**
 * Shallow-merge a nested object field only when at least one side defines it.
 * Keeps `undefined` when both sides are undefined (preserves "not set" vs "{}").
 */
function mergeObj<T extends object>(
  base: T | undefined,
  override: T | undefined,
): T | undefined {
  if (base === undefined && override === undefined) return undefined;
  return { ...base, ...override } as T;
}

function classifierContextIssues(value: unknown): ConfigIssue[] {
  if (value === undefined || validClassifierContext(value)) return [];
  return [{ severity: "error", message: "Classifier context must contain only an optional boolean enabled field and maxExchanges integer from 1 to 10." }];
}

export function validClassifierContext(value: unknown): boolean {
  return criterionObject(value) && Object.keys(value).every(key => key === "enabled" || key === "maxExchanges")
    && (value.enabled === undefined || typeof value.enabled === "boolean")
    && (value.maxExchanges === undefined || (typeof value.maxExchanges === "number" && Number.isSafeInteger(value.maxExchanges) && value.maxExchanges >= 1 && value.maxExchanges <= 10));
}

function criterionObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function mergeCriteria(
  base: Record<string, TierCriterion> | undefined,
  override: Record<string, TierCriterion> | undefined,
): Record<string, TierCriterion> | undefined {
  if (base === undefined && override === undefined) return undefined;
  const result: Record<string, TierCriterion> = { ...base };
  const rawOverride = override as Record<string, TierCriterion | null> | undefined;
  for (const [tier, value] of Object.entries(rawOverride ?? {})) {
    if (value === null) {
      delete result[tier];
    } else if (criterionObject(result[tier]) && criterionObject(value)) {
      result[tier] = { ...result[tier], ...value } as TierCriterion;
    } else {
      result[tier] = value;
    }
  }
  return result;
}

/**
 * Merge two BifrostConfig layers. Later layers win for primitives and
 * arrays; nested objects (models, classifier, cache, debug, strategies)
 * are shallow-merged key-by-key so per-tier overrides layer correctly.
 */
export function mergeConfig(
  base: BifrostConfig,
  override: BifrostConfig,
): BifrostConfig {
  const merged: BifrostConfig = { ...base, ...override };
  merged.categoryStrategies = mergeObj(
    base.categoryStrategies,
    override.categoryStrategies,
  );
  merged.models = mergeObj(base.models, override.models);
  merged.tierPolicies = mergeTierPolicies(base.tierPolicies, override.tierPolicies);
  merged.classifier = mergeObj(base.classifier, override.classifier);
  if (merged.classifier) {
    merged.classifier.criteria = mergeCriteria(base.classifier?.criteria, override.classifier?.criteria);
    merged.classifier.typesafe = mergeObj(base.classifier?.typesafe, override.classifier?.typesafe);
    merged.classifier.piNative = mergeObj(base.classifier?.piNative, override.classifier?.piNative);
    if (merged.classifier.backend === CLASSIFIER_BACKEND_IDS.typesafe || merged.classifier.backend === CLASSIFIER_BACKEND_IDS.piNative) {
      const mergedClassifier = merged.classifier as Record<string, unknown>;
      const overrideClassifier = override.classifier as Record<string, unknown> | undefined;
      for (const field of PROMPT_ONLY_FIELDS) {
        if (overrideClassifier?.[field] === undefined) delete mergedClassifier[field];
      }
    }
    if (merged.classifier.typesafe) {
      merged.classifier.typesafe.metrics = mergeObj(
        base.classifier?.typesafe?.metrics,
        override.classifier?.typesafe?.metrics,
      );
    }
    if (merged.classifier.piNative) {
      merged.classifier.piNative.metrics = mergeObj(
        base.classifier?.piNative?.metrics,
        override.classifier?.piNative?.metrics,
      );
    }
  }
  merged.cache = mergeObj(base.cache, override.cache);
  merged.debug = mergeObj(base.debug, override.debug);
  merged.reliability = mergeObj(base.reliability, override.reliability);
  merged.probe = mergeObj(base.probe, override.probe);
  // Hard provider allowlists intersect across layers so a later source can
  // only narrow an earlier restriction, never widen it.
  const mergedScope = mergeRoutingScope(base.routingScope, override.routingScope);
  if (mergedScope === undefined) delete merged.routingScope;
  else merged.routingScope = mergedScope;
  return merged;
}

function mergeTierPolicies(
  base: unknown,
  override: unknown,
): BifrostConfig["tierPolicies"] {
  if (override === undefined) return base as BifrostConfig["tierPolicies"];
  if (!criterionObject(override)) return override as BifrostConfig["tierPolicies"];
  const merged = criterionObject(base) ? { ...base } : {};
  for (const [tier, policy] of Object.entries(override)) {
    const previous = merged[tier];
    merged[tier] = criterionObject(previous) && criterionObject(policy)
      ? { ...previous, ...policy } as unknown as TierPolicy
      : policy as TierPolicy;
  }
  return merged as BifrostConfig["tierPolicies"];
}
