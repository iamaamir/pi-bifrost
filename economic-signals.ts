import { AUTHORITY_RANK } from "./modules/economics/authority.ts";
import { validateEconomicPolicy } from "./modules/economics/policy-validation.ts";
import { validateEconomicSignal } from "./modules/economics/observation-validation.ts";
import { validateEconomicSnapshotShape, SNAPSHOT_VALIDATION_LIMITS, watermarkKey } from "./modules/economics/snapshot-validation.ts";
import { MAX_ID, boundedId, canonicalModelId, diagnostic, safeDiagnosticId, safeEpoch, validScope } from "./modules/economics/validation-primitives.ts";
import {
  type AllowanceWindow,
  type EconomicSignal,
  type EconomicSnapshot,
  type EconomicValidationResult,
  type EvaluateReservesInput,
  type PublishObservationResult,
  type ReserveEvaluation,
  type ReservePolicy,
  type ReserveRule,
  type ReserveRuleReason,
  type ReserveRuleResult,
  type UnknownHandling,
} from "./modules/economics/contracts.ts";
import { deepFreeze } from "./modules/economics/immutability.ts";
import { matchScope, type DispatchScope, type EconomicScope } from "./modules/economics/scope.ts";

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

const { maxSignals: MAX_SIGNALS, maxWatermarks: MAX_WATERMARKS } = SNAPSHOT_VALIDATION_LIMITS;
const REPAIR_OBSERVATION = "Discard this observation and request a fresh, correctly ordered source snapshot.";

export function hasHardEconomicAdmission(policy: ReservePolicy | undefined): boolean {
  return policy?.mode === "policy" && Array.isArray(policy.admission) && policy.admission.length > 0;
}

export function emptyEconomicSnapshot(): EconomicSnapshot {
  return { revision: 0, signals: [], watermarks: [] };
}

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function safeResultId(value: unknown): string {
  return safeDiagnosticId(value) ? value : "invalid";
}

function validDispatchScope(value: unknown): value is DispatchScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as DispatchScope;
  if (!canonicalModelId(candidate.model) || !boundedId(candidate.provider, MAX_ID)
    || candidate.model.slice(0, candidate.model.indexOf("/")) !== candidate.provider) return false;
  if (candidate.accountBinding === undefined) return true;
  const binding = candidate.accountBinding;
  return Boolean(binding && typeof binding === "object" && !Array.isArray(binding)
    && boundedId(binding.accountRef) && boundedId(binding.epoch));
}

function invalidEvaluation(
  mode: ReservePolicy["mode"],
  policy?: ReservePolicy,
  reason: ReserveRuleReason = "context.invalid",
): ReserveEvaluation {
  const results = (Array.isArray(policy?.admission) ? policy.admission : []).filter((rule) => rule && typeof rule === "object").map((rule): ReserveRuleResult => ({
    ruleId: safeResultId(rule.id),
    scopeRef: safeResultId(rule.scopeRef),
    windowId: safeResultId(rule.windowId),
    status: "unknown",
    reason,
    unknownHandling: rule.unknown === "ignore" ? "ignore" : "block",
  }));
  return { mode, disposition: mode === "observe" ? "observed" : "rejected", wouldReject: true, results };
}

export function validateEconomicSnapshot(
  snapshot: EconomicSnapshot,
  policy: ReservePolicy,
  now: number,
): EconomicValidationResult {
  const policyResult = validateEconomicPolicy(policy, { accountDispatch: true });
  if (!policyResult.valid) return policyResult;
  const diagnostics = [...policyResult.diagnostics, ...validateEconomicSnapshotShape(snapshot, policy)];
  if (!safeEpoch(now)) diagnostics.push(diagnostic("snapshot.invalid_clock"));
  return { valid: diagnostics.length === 0, diagnostics };
}

export function publishEconomicObservation(
  snapshot: EconomicSnapshot,
  policy: ReservePolicy,
  observation: EconomicSignal,
): PublishObservationResult {
  const validation = validateEconomicPolicy(policy, { accountDispatch: true });
  if (!validation.valid) return { accepted: false, code: "observation_invalid", snapshot, diagnostics: validation.diagnostics };
  const shapeDiagnostics = validateEconomicSnapshotShape(snapshot, policy);
  const observationDiagnostics = validateEconomicSignal(observation, policy);
  const initialDiagnostics = [...validation.diagnostics, ...shapeDiagnostics, ...observationDiagnostics];
  if (initialDiagnostics.length > 0) {
    return { accepted: false, code: "observation_invalid", snapshot, diagnostics: initialDiagnostics };
  }
  const priorSignal = snapshot.signals.find((signal) => signal.sourceId === observation.sourceId && signal.scopeRef === observation.scopeRef);
  if (priorSignal) {
    if (observation.revision < priorSignal.revision || observation.observedAt < priorSignal.observedAt) {
      return { accepted: false, code: "observation_stale", snapshot, diagnostics: [diagnostic("observation.stale_signal", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef }, REPAIR_OBSERVATION)] };
    }
    if (observation.revision === priorSignal.revision) {
      const duplicate = priorSignal.billing === observation.billing
        && priorSignal.observedAt === observation.observedAt
        && priorSignal.expiresAt === observation.expiresAt
        && stableValue(priorSignal.windows) === stableValue(observation.windows);
      return {
        accepted: false,
        code: duplicate ? "observation_duplicate" : "observation_revision_conflict",
        snapshot,
        diagnostics: [diagnostic(duplicate ? "observation.duplicate" : "observation.equal_revision_conflict", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef }, REPAIR_OBSERVATION)],
      };
    }
  }
  const existingWatermarks = new Map(snapshot.watermarks.map((watermark) => [watermarkKey(watermark), watermark]));
  for (const window of observation.windows) {
    const key = watermarkKey({ sourceId: observation.sourceId, scopeRef: observation.scopeRef, windowId: window.id });
    const previous = existingWatermarks.get(key);
    if (!previous) continue;
    if (window.period.sequence < previous.periodSequence) {
      return { accepted: false, code: "observation_stale", snapshot, diagnostics: [diagnostic("observation.stale_period", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef, windowId: window.id }, REPAIR_OBSERVATION)] };
    }
    if (window.period.sequence === previous.periodSequence && window.period.id !== previous.periodId) {
      return { accepted: false, code: "observation_period_conflict", snapshot, diagnostics: [diagnostic("observation.period_conflict", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef, windowId: window.id }, REPAIR_OBSERVATION)] };
    }
    if (window.period.sequence === previous.periodSequence) {
      if (observation.revision < previous.revision) {
        return { accepted: false, code: "observation_stale", snapshot, diagnostics: [diagnostic("observation.stale_revision", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef, windowId: window.id }, REPAIR_OBSERVATION)] };
      }
    }
  }

  const signalKey = JSON.stringify([observation.sourceId, observation.scopeRef]);
  const signals = snapshot.signals.filter((signal) => JSON.stringify([signal.sourceId, signal.scopeRef]) !== signalKey);
  if (signals.length >= MAX_SIGNALS) {
    return { accepted: false, code: "snapshot_full", snapshot, diagnostics: [diagnostic("snapshot.signal_limit", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef })] };
  }
  const watermarks = snapshot.watermarks.filter((watermark) => !(watermark.sourceId === observation.sourceId && watermark.scopeRef === observation.scopeRef && observation.windows.some((window) => window.id === watermark.windowId)));
  for (const window of observation.windows) {
    watermarks.push({
      sourceId: observation.sourceId,
      scopeRef: observation.scopeRef,
      windowId: window.id,
      periodId: window.period.id,
      periodSequence: window.period.sequence,
      revision: observation.revision,
    });
  }
  if (watermarks.length > MAX_WATERMARKS) {
    return { accepted: false, code: "snapshot_full", snapshot, diagnostics: [diagnostic("snapshot.watermark_limit", "warning", { sourceId: observation.sourceId, scopeRef: observation.scopeRef })] };
  }
  const next: EconomicSnapshot = deepFreeze({
    revision: snapshot.revision + 1,
    signals: [...signals.map(cloneSignal), cloneSignal(observation)],
    watermarks: watermarks.map((watermark) => ({ ...watermark })),
  });
  return { accepted: true, code: "observation_accepted", snapshot: next, diagnostics: [] };
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableValue(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function cloneSignal(signal: EconomicSignal): EconomicSignal {
  return {
    ...signal,
    windows: signal.windows.map((window) => ({ ...window, period: { ...window.period } })),
  };
}

function windowFresh(signal: EconomicSignal, window: AllowanceWindow, now: number): boolean {
  if (!safeEpoch(now) || now < signal.observedAt || now >= signal.expiresAt) return false;
  return window.resetsAt === undefined || now < window.resetsAt;
}

function unitCompatible(a: AllowanceWindow, b: AllowanceWindow): boolean {
  return a.unit === b.unit && a.currency === b.currency && a.limit === b.limit;
}

function sameComparableFact(a: AllowanceWindow, b: AllowanceWindow): boolean {
  return a.period.id === b.period.id
    && a.period.sequence === b.period.sequence
    && unitCompatible(a, b)
    && a.remaining === b.remaining
    && a.resetsAt === b.resetsAt;
}

type SelectedWindow = { signal: EconomicSignal; window: AllowanceWindow; reason?: ReserveRuleReason };

function selectWindowFact(
  snapshot: EconomicSnapshot,
  policy: ReservePolicy,
  scopeRef: string,
  windowId: string,
  now: number,
): SelectedWindow | ReserveRuleReason {
  const signals = snapshot.signals.filter((signal) => signal.scopeRef === scopeRef && signal.windows.some((window) => window.id === windowId));
  if (signals.length === 0) return "missing_fact";
  const sources = new Map(policy.sources.map((source) => [source.id, source]));
  const fresh = signals.filter((signal) => {
    const window = signal.windows.find((item) => item.id === windowId);
    return Boolean(window && windowFresh(signal, window, now));
  });
  if (fresh.length === 0) return signals.some((signal) => signal.windows.some((window) => window.id === windowId && window.resetsAt !== undefined && now >= window.resetsAt))
    ? "stale_fact"
    : "stale_fact";
  const usable = fresh.flatMap((signal) => {
    const window = signal.windows.find((item) => item.id === windowId);
    const source = sources.get(signal.sourceId);
    return window && source ? [{ signal, window, authority: source.authority }] : [];
  });
  if (usable.length === 0) return "invalid_fact";
  const configuredOrder = ownValue(policy.sourceOrder, scopeRef);
  if (configuredOrder) {
    for (const sourceId of configuredOrder) {
      const chosen = usable.find((entry) => entry.signal.sourceId === sourceId);
      if (chosen) return chosen;
    }
    return "missing_fact";
  }
  const highest = Math.max(...usable.map((entry) => AUTHORITY_RANK[entry.authority]));
  const top = usable.filter((entry) => AUTHORITY_RANK[entry.authority] === highest);
  const [chosen, ...rest] = top;
  if (rest.some((entry) => !sameComparableFact(chosen.window, entry.window))) {
    return chosen.window.period.id !== rest[0]?.window.period.id || chosen.window.period.sequence !== rest[0]?.window.period.sequence
      ? "period_conflict"
      : "source_conflict";
  }
  return chosen;
}

function applyTierOverride(rule: ReserveRule, tier: string, policy: ReservePolicy): ReserveRule {
  const tierOverrides = ownValue(policy.tierOverrides, tier);
  const override = ownValue(tierOverrides, rule.id);
  return override ? { ...rule, ...override } : rule;
}

function effectiveRules(input: EvaluateReservesInput): ReserveRule[] {
  const matched = input.policy.admission.filter((rule) => {
    const scope = ownValue(input.policy.scopes, rule.scopeRef);
    const match = scope && matchScope(scope, input.candidate, input.hostCapabilities);
    return match === true || match === "unsupported";
  });
  return matched.map((base) => {
    const requested = applyTierOverride(base, input.requestedTier, input.policy);
    const evaluated = applyTierOverride(base, input.evaluatedTier, input.policy);
    const reserveRatio = Math.max(requested.reserveRatio, evaluated.reserveRatio);
    const unknown: UnknownHandling = requested.unknown === "block" || evaluated.unknown === "block" ? "block" : "ignore";
    return { ...base, reserveRatio, unknown };
  });
}

function evaluateRule(
  rule: ReserveRule,
  input: EvaluateReservesInput,
): ReserveRuleResult {
  const scope = ownValue(input.policy.scopes, rule.scopeRef);
  if (!scope) return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: "invalid_fact", unknownHandling: rule.unknown };
  const matched = matchScope(scope, input.candidate, input.hostCapabilities);
  if (matched === "unsupported") return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: "unsupported_scope", unknownHandling: rule.unknown };
  if (!matched) return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "pass", reason: "above_reserve", unknownHandling: rule.unknown };
  const selected = selectWindowFact(input.snapshot, input.policy, rule.scopeRef, rule.windowId, input.now);
  if (typeof selected === "string") {
    return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: selected, unknownHandling: rule.unknown };
  }
  const { signal, window } = selected;
  const remainingRatio = window.unit === "ratio"
    ? window.remaining
    : window.limit !== undefined && window.limit > 0 ? window.remaining / window.limit : undefined;
  if (remainingRatio === undefined || !Number.isFinite(remainingRatio)) {
    return { ruleId: rule.id, scopeRef: rule.scopeRef, windowId: rule.windowId, status: "unknown", reason: "invalid_fact", unknownHandling: rule.unknown, sourceId: signal.sourceId, periodId: window.period.id };
  }
  const status = remainingRatio <= rule.reserveRatio ? "reject" : "pass";
  return {
    ruleId: rule.id,
    scopeRef: rule.scopeRef,
    windowId: rule.windowId,
    status,
    reason: status === "reject" ? "reserve_reached" : "above_reserve",
    unknownHandling: rule.unknown,
    sourceId: signal.sourceId,
    periodId: window.period.id,
    remainingRatio,
  };
}

/** Pure reserve evaluation; observation mode never changes route admission. */
export function evaluateReserves(input: EvaluateReservesInput): ReserveEvaluation {
  if (!input || typeof input !== "object" || !input.policy || typeof input.policy !== "object" || !input.snapshot) {
    const mode = input?.policy?.mode === "observe" ? "observe" : "policy";
    return invalidEvaluation(mode, input?.policy);
  }
  const mode = input.policy.mode === "observe" ? "observe" : "policy";
  if (!validDispatchScope(input.candidate)
    || !input.hostCapabilities || typeof input.hostCapabilities !== "object"
    || typeof input.hostCapabilities.accountDispatch !== "boolean"
    || !boundedId(input.requestedTier) || !boundedId(input.evaluatedTier)) return invalidEvaluation(mode, input.policy);
  // An account scope can be a valid declared policy while this host cannot
  // dispatch it. Preserve that as an explicit per-rule unknown result below.
  const policyValidation = validateEconomicPolicy(input.policy, { accountDispatch: true });
  const snapshotValidation = validateEconomicSnapshotShape(input.snapshot, input.policy);
  if (policyValidation.diagnostics.length > 0 || snapshotValidation.length > 0 || !safeEpoch(input.now)) {
    const failed = (Array.isArray(input.policy.admission) ? input.policy.admission : []).filter((rule) => rule && typeof rule === "object").map((rule): ReserveRuleResult => ({
      ruleId: safeResultId(rule.id),
      scopeRef: safeResultId(rule.scopeRef),
      windowId: safeResultId(rule.windowId),
      status: "unknown",
      reason: input.policy.scopes && typeof input.policy.scopes === "object"
        && !Array.isArray(input.policy.scopes)
        && Object.hasOwn(input.policy.scopes, rule.scopeRef)
        && !validScope(ownValue(input.policy.scopes, rule.scopeRef) as EconomicScope)
        ? "scope.invalid" : "context.invalid",
      unknownHandling: rule.unknown === "ignore" ? "ignore" : "block",
    }));
    const wouldReject = input.policy.mode === "policy" || failed.some((rule) => rule.unknownHandling === "block");
    return {
      mode: input.policy.mode,
      disposition: input.policy.mode === "observe" ? "observed" : wouldReject ? "rejected" : "unknown_ignored",
      wouldReject,
      results: failed,
    };
  }
  const rules = effectiveRules(input);
  const results = rules.map((rule) => evaluateRule(rule, input));
  const rejected = results.some((result) => result.status === "reject" || (result.status === "unknown" && result.unknownHandling === "block"));
  const ignoredUnknown = results.some((result) => result.status === "unknown" && result.unknownHandling === "ignore");
  const disposition: ReserveEvaluation["disposition"] = input.policy.mode === "observe"
    ? "observed"
    : results.length === 0 ? "no_rules"
      : rejected ? "rejected"
        : ignoredUnknown ? "unknown_ignored" : "admitted";
  return {
    mode: input.policy.mode,
    disposition,
    wouldReject: rejected,
    results,
  };
}
