import { AUTHORITY_RANK } from "./modules/economics/authority.ts";
import { validateEconomicPolicy } from "./modules/economics/policy-validation.ts";
import { MAX_ID, MAX_SCOPE_ALIASES, boundedId, canonicalModelId, diagnostic, safeDiagnosticId, validScope } from "./modules/economics/validation-primitives.ts";
import {
  type AllowanceWindow,
  type EconomicDiagnostic,
  type EconomicSignal,
  type EconomicSnapshot,
  type EconomicValidationResult,
  type EconomicWindowWatermark,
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

const MAX_SIGNALS = 256;
const MAX_WINDOWS_PER_SIGNAL = 16;
const MAX_WATERMARKS = MAX_SIGNALS * MAX_WINDOWS_PER_SIGNAL;
const MAX_CURRENCY_CODE = 3;
const MAX_DATE_EPOCH = 8.64e15;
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

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function safeEpoch(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0 && value <= MAX_DATE_EPOCH;
}

function safeRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function validateWindow(window: AllowanceWindow, detail: { sourceId: string; scopeRef: string }): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const windowDetail = { ...detail, windowId: window?.id };
  if (!boundedId(window?.id)) diagnostics.push(diagnostic("observation.invalid_window_id", "error", windowDetail, REPAIR_OBSERVATION));
  if (!boundedId(window?.period?.id) || !safeRevision(window?.period?.sequence)) {
    diagnostics.push(diagnostic("observation.invalid_period", "error", windowDetail, REPAIR_OBSERVATION));
  }
  if (!["requests", "tokens", "credits", "ratio", "currency"].includes(window?.unit)) {
    diagnostics.push(diagnostic("observation.invalid_unit", "error", windowDetail, REPAIR_OBSERVATION));
  }
  if (!finiteNonnegative(window?.remaining)) diagnostics.push(diagnostic("observation.invalid_remaining", "error", windowDetail, REPAIR_OBSERVATION));
  if (window?.limit !== undefined && (!Number.isFinite(window.limit) || window.limit <= 0 || window.remaining > window.limit)) {
    diagnostics.push(diagnostic("observation.invalid_limit", "error", windowDetail, REPAIR_OBSERVATION));
  }
  if (window?.unit === "ratio" && (window.remaining > 1 || window.limit !== undefined)) {
    diagnostics.push(diagnostic("observation.invalid_ratio", "error", windowDetail, REPAIR_OBSERVATION));
  }
  if (window?.unit === "currency") {
    if (!boundedId(window.currency, MAX_CURRENCY_CODE) || !/^[A-Z]{3}$/.test(window.currency)) {
      diagnostics.push(diagnostic("observation.invalid_currency", "error", windowDetail, REPAIR_OBSERVATION));
    }
  } else if (window?.currency !== undefined) {
    diagnostics.push(diagnostic("observation.incompatible_currency", "error", windowDetail, REPAIR_OBSERVATION));
  }
  if (window?.resetsAt !== undefined && !safeEpoch(window.resetsAt)) {
    diagnostics.push(diagnostic("observation.invalid_reset", "error", windowDetail, REPAIR_OBSERVATION));
  }
  return diagnostics;
}

function validateSignal(signal: EconomicSignal, policy: ReservePolicy): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  const detail = { sourceId: signal?.sourceId, scopeRef: signal?.scopeRef };
  const sources = Array.isArray(policy?.sources) ? policy.sources : [];
  const source = sources.find((entry) => entry?.id === signal?.sourceId);
  if (!source || source.scopeRef !== signal?.scopeRef || !Object.hasOwn(policy.scopes ?? {}, signal?.scopeRef)) {
    diagnostics.push(diagnostic("observation.unknown_source", "error", detail, REPAIR_OBSERVATION));
  }
  if (!boundedId(signal?.sourceId, MAX_SCOPE_ALIASES) || !boundedId(signal?.scopeRef, MAX_SCOPE_ALIASES)) {
    diagnostics.push(diagnostic("observation.invalid_binding", "error", detail, REPAIR_OBSERVATION));
  }
  if (!(["subscription", "metered", "free", "unknown"] as const).includes(signal?.billing)) {
    diagnostics.push(diagnostic("observation.invalid_billing", "error", detail, REPAIR_OBSERVATION));
  }
  if (!safeEpoch(signal?.observedAt) || !safeEpoch(signal?.expiresAt) || signal.expiresAt <= signal.observedAt) {
    diagnostics.push(diagnostic("observation.invalid_freshness", "error", detail, REPAIR_OBSERVATION));
  }
  if (!safeRevision(signal?.revision)) diagnostics.push(diagnostic("observation.invalid_revision", "error", detail, REPAIR_OBSERVATION));
  if (!Array.isArray(signal?.windows) || signal.windows.length > MAX_WINDOWS_PER_SIGNAL) {
    diagnostics.push(diagnostic("observation.window_limit", "error", detail, REPAIR_OBSERVATION));
  } else {
    const seen = new Set<string>();
    for (const window of signal.windows) {
      diagnostics.push(...validateWindow(window, { sourceId: signal.sourceId, scopeRef: signal.scopeRef }));
      if (window && typeof window === "object" && boundedId(window.id)) {
        if (seen.has(window.id)) diagnostics.push(diagnostic("observation.duplicate_window", "error", { ...detail, windowId: window.id }, REPAIR_OBSERVATION));
        seen.add(window.id);
      }
    }
  }
  return diagnostics;
}

function watermarkKey(value: Pick<EconomicWindowWatermark, "sourceId" | "scopeRef" | "windowId">): string {
  return JSON.stringify([value.sourceId, value.scopeRef, value.windowId]);
}

function validateSnapshotShape(snapshot: EconomicSnapshot, policy: ReservePolicy): EconomicDiagnostic[] {
  const diagnostics: EconomicDiagnostic[] = [];
  if (!policy || typeof policy !== "object") return [diagnostic("snapshot.invalid_policy")];
  if (!safeRevision(snapshot?.revision)) diagnostics.push(diagnostic("snapshot.invalid_revision"));
  if (!Array.isArray(snapshot?.signals) || snapshot.signals.length > MAX_SIGNALS) diagnostics.push(diagnostic("snapshot.signal_limit"));
  if (!Array.isArray(snapshot?.watermarks) || snapshot.watermarks.length > MAX_WATERMARKS) diagnostics.push(diagnostic("snapshot.watermark_limit"));
  const signalKeys = new Set<string>();
  for (const signal of Array.isArray(snapshot?.signals) ? snapshot.signals : []) {
    if (!signal || typeof signal !== "object" || Array.isArray(signal)) {
      diagnostics.push(diagnostic("snapshot.invalid_signal"));
      continue;
    }
    diagnostics.push(...validateSignal(signal, policy));
    const key = JSON.stringify([signal.sourceId, signal.scopeRef]);
    if (signalKeys.has(key)) diagnostics.push(diagnostic("snapshot.duplicate_signal", "error", { sourceId: signal.sourceId, scopeRef: signal.scopeRef }));
    signalKeys.add(key);
  }
  const watermarkKeys = new Set<string>();
  for (const watermark of Array.isArray(snapshot?.watermarks) ? snapshot.watermarks : []) {
    if (!watermark || typeof watermark !== "object" || Array.isArray(watermark)) {
      diagnostics.push(diagnostic("snapshot.invalid_watermark"));
      continue;
    }
    const key = watermarkKey(watermark);
    if (!safeRevision(watermark.periodSequence) || !safeRevision(watermark.revision)
      || !boundedId(watermark.sourceId, MAX_SCOPE_ALIASES)
      || !boundedId(watermark.scopeRef, MAX_SCOPE_ALIASES)
      || !boundedId(watermark.windowId)
      || !boundedId(watermark.periodId)
      || !(Array.isArray(policy.sources) ? policy.sources : []).some((source) => source?.id === watermark.sourceId && source?.scopeRef === watermark.scopeRef)) {
      diagnostics.push(diagnostic("snapshot.invalid_watermark", "error", { sourceId: watermark.sourceId, scopeRef: watermark.scopeRef, windowId: watermark.windowId }));
    }
    if (watermarkKeys.has(key)) diagnostics.push(diagnostic("snapshot.duplicate_watermark", "error", { sourceId: watermark.sourceId, scopeRef: watermark.scopeRef, windowId: watermark.windowId }));
    watermarkKeys.add(key);
  }
  const watermarkList = Array.isArray(snapshot?.watermarks) ? snapshot.watermarks : [];
  for (const signal of Array.isArray(snapshot?.signals) ? snapshot.signals : []) {
    if (!signal || typeof signal !== "object" || !Array.isArray(signal.windows)) continue;
    for (const window of signal.windows) {
      if (!window || typeof window !== "object" || !boundedId(window.id)) continue;
      const watermark = watermarkList.find((item) => item && typeof item === "object" && !Array.isArray(item)
        && watermarkKey(item) === watermarkKey({ sourceId: signal.sourceId, scopeRef: signal.scopeRef, windowId: window.id }));
      if (!watermark || !window.period || watermark.periodId !== window.period.id
        || watermark.periodSequence !== window.period.sequence || watermark.revision < signal.revision) {
        diagnostics.push(diagnostic("snapshot.watermark_missing", "error", { sourceId: signal.sourceId, scopeRef: signal.scopeRef, windowId: window.id }));
      }
    }
  }
  return diagnostics;
}

export function validateEconomicSnapshot(
  snapshot: EconomicSnapshot,
  policy: ReservePolicy,
  now: number,
): EconomicValidationResult {
  const policyResult = validateEconomicPolicy(policy, { accountDispatch: true });
  if (!policyResult.valid) return policyResult;
  const diagnostics = [...policyResult.diagnostics, ...validateSnapshotShape(snapshot, policy)];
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
  const shapeDiagnostics = validateSnapshotShape(snapshot, policy);
  const observationDiagnostics = validateSignal(observation, policy);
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
  const snapshotValidation = validateSnapshotShape(input.snapshot, input.policy);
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
