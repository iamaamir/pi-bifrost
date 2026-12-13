import type { Evidence } from "./modules/diagnostics/report.ts";
/** Pure experimental reliability transitions. No filesystem or Pi runtime wiring. */

import { isNormalizedFailureObservation, type CategoryEvidence, type FailureCategory, type FailureObservation, type FailureSource } from "./failure-observations.ts";

export interface ReliabilityV2Config {
  failureThreshold: number;
  windowMs: number;
  cooldownMs: number;
  cooldownOnAllowanceExhausted?: boolean;
  leaseTtlMs: number;
  maxDispatchLifetimeMs: number;
  dedupRetentionMs: number;
  maxDedupEntries: number;
  maxDispatchReceipts: number;
}

export interface ReliabilityV2Lease {
  ownerToken: string;
  dispatchId: string;
  outcomeId: string;
  leaseId: string;
  generation: number;
  expiresAt: number;
  maxExpiresAt: number;
}

export interface ReliabilityV2Scope {
  generation: number;
  failures: number[];
  openUntil?: number;
  cooldownMultiplier?: number;
  lease?: ReliabilityV2Lease;
}

export interface ReliabilityV2ScopeReceipt {
  scopeKey: string;
  modelKey: string;
  generation: number;
  leaseId?: string;
  expiresAt?: number;
  maxExpiresAt?: number;
}

export interface ReliabilityV2DispatchReceipt {
  ownerToken: string;
  dispatchId: string;
  outcomeId: string;
  admittedAt: number;
  proofUntil: number;
  scopes: ReliabilityV2ScopeReceipt[];
  settledAt?: number;
  settledKind?: "success" | "failure" | "cancelled";
}

export interface ReliabilityV2State {
  version: 2;
  revision: number;
  scopes: Record<string, ReliabilityV2Scope>;
  dispatches: Record<string, ReliabilityV2DispatchReceipt>;
  settledOutcomes: Record<string, { expiresAt: number; observation?: ReliabilityV2ObservationSummary }>;
}

/** Content-free failure facts retained only for the existing dedup lifetime. */
export interface ReliabilityV2ObservationSummary {
  modelKey: string;
  category: FailureCategory;
  categoryEvidence: CategoryEvidence;
  observedAt: number;
  retryAt?: number;
  source: FailureSource;
}

export interface ReliabilityV2LeaseReference {
  scopeKey: string;
  generation: number;
  leaseId: string;
  expiresAt: number;
  maxExpiresAt: number;
}

export type ReliabilityV2ResultStatus =
  | "admitted"
  | "blocked"
  | "renewed"
  | "settled"
  | "abandoned"
  | "duplicate"
  | "stale"
  | "expired"
  | "capacity"
  | "invalid"
  | "overflow";

export interface ReliabilityV2Result {
  status: ReliabilityV2ResultStatus;
  reason?: string;
  state: ReliabilityV2State;
  leases?: ReliabilityV2LeaseReference[];
}

export interface ReliabilityV2Admission {
  ownerToken: string;
  dispatchId: string;
  outcomeId: string;
  modelKeys: readonly string[];
  legacyAllowanceMarkers?: readonly ReliabilityV2LegacyAllowanceMarker[];
  now: number;
}

export interface ReliabilityV2LegacyAllowanceMarker {
  modelKey: string;
  openUntil: number;
  generation: number;
  observedAt: number;
}

export interface ReliabilityV2LeaseOperation {
  ownerToken: string;
  dispatchId: string;
  outcomeId: string;
  leaseReferences: readonly ReliabilityV2LeaseReference[];
  now: number;
  ttlMs?: number;
}

export type ReliabilityV2Settlement =
  | { kind: "success" }
  | { kind: "cancelled" }
  | { kind: "failure"; observation?: FailureObservation; allowanceExhaustion?: FailureObservation };

export interface ReliabilityV2SettleRequest {
  ownerToken: string;
  dispatchId: string;
  outcomeId: string;
  settlement: ReliabilityV2Settlement;
  now: number;
}

const MAX_TIMESTAMP = 8.64e15;
const MAX_FAILURE_TIMESTAMPS = 10_000;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MODEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._:+@-]*\/[A-Za-z0-9][A-Za-z0-9._:+@/-]*$/;

type DataRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is DataRecord {
  if (typeof value !== "object" || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function plainRecord(value: unknown): DataRecord | undefined {
  return isPlainRecord(value) ? value : undefined;
}

function isMapValue<T extends object>(value: unknown): value is T {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function ownValue(record: DataRecord, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function mapValue<T extends object>(map: Record<string, T>, key: string): T | undefined {
  const record = plainRecord(map);
  if (!record) return undefined;
  const value: unknown = ownValue(record, key);
  return isMapValue<T>(value) ? value : undefined;
}

function ownKeys(record: DataRecord): string[] | undefined {
  try {
    return Object.keys(record);
  } catch {
    return undefined;
  }
}

function exactKeys(record: DataRecord, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = ownKeys(record);
  if (!keys || required.some((key) => !keys.includes(key))) return false;
  const permitted = new Set([...required, ...optional]);
  return keys.every((key) => permitted.has(key))
    && [...required, ...optional].every((key) => !keys.includes(key) || ownValue(record, key) !== undefined);
}

function safeArray(value: unknown): unknown[] | undefined {
  try {
    if (!Array.isArray(value)) return undefined;
    if (Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    if (!lengthDescriptor || !("value" in lengthDescriptor)) return undefined;
    const lengthRaw: unknown = lengthDescriptor.value;
    if (!safeInteger(lengthRaw)) return undefined;
    const length = lengthRaw;
    const result: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const key = String(index);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) return undefined;
      result.push(descriptor.value);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (key === "length") continue;
      if (typeof key !== "string") return undefined;
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) return undefined;
    }
    return result;
  } catch {
    return undefined;
  }
}

function safeInteger(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function timestamp(value: unknown): value is number {
  return safeInteger(value) && value <= MAX_TIMESTAMP;
}

function opaqueId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ID.test(value);
}

function modelKey(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && MODEL_KEY.test(value);
}

function normalizeObservationFields(value: unknown, now: number): FailureObservation | undefined {
  return isNormalizedFailureObservation(value, { now }) ? value : undefined;
}

function validObservationSummary(value: unknown, outcomeId: string, now: number): value is ReliabilityV2ObservationSummary {
  const summary = plainRecord(value);
  if (!summary || !hasOnlyKeys(summary,
    ["modelKey", "category", "categoryEvidence", "observedAt", "source"], ["retryAt"])) return false;
  const dto: DataRecord = {
    outcomeId,
    modelKey: ownValue(summary, "modelKey"),
    category: ownValue(summary, "category"),
    categoryEvidence: ownValue(summary, "categoryEvidence"),
    scope: { kind: "model", modelKey: ownValue(summary, "modelKey") },
    scopeEvidence: "model-only",
    observedAt: ownValue(summary, "observedAt"),
    source: ownValue(summary, "source"),
  };
  const retryAt = ownValue(summary, "retryAt");
  if (retryAt !== undefined) dto["retryAt"] = retryAt;
  return normalizeObservationFields(dto, now) !== undefined;
}

function sameObservationSummary(
  left: ReliabilityV2ObservationSummary | undefined,
  right: ReliabilityV2ObservationSummary | undefined,
): boolean {
  return left === undefined ? right === undefined
    : right !== undefined
      && left.modelKey === right.modelKey
      && left.category === right.category
      && left.categoryEvidence === right.categoryEvidence
      && left.observedAt === right.observedAt
      && left.retryAt === right.retryAt
      && left.source === right.source;
}

function hasOnlyKeys(record: DataRecord, required: readonly string[], optional: readonly string[] = []): boolean {
  return exactKeys(record, required, optional);
}

function isConfig(value: unknown): value is ReliabilityV2Config {
  const config = plainRecord(value);
  if (!config || !hasOnlyKeys(config, [
    "failureThreshold", "windowMs", "cooldownMs", "leaseTtlMs",
    "maxDispatchLifetimeMs", "dedupRetentionMs",
    "maxDedupEntries", "maxDispatchReceipts",
  ], ["cooldownOnAllowanceExhausted"])) return false;
  const allowanceCooldown = ownValue(config, "cooldownOnAllowanceExhausted");
  const threshold = ownValue(config, "failureThreshold");
  const window = ownValue(config, "windowMs");
  const cooldown = ownValue(config, "cooldownMs");
  const leaseTtl = ownValue(config, "leaseTtlMs");
  const lifetime = ownValue(config, "maxDispatchLifetimeMs");
  const retention = ownValue(config, "dedupRetentionMs");
  const dedupCapacity = ownValue(config, "maxDedupEntries");
  const receiptCapacity = ownValue(config, "maxDispatchReceipts");
  return safeInteger(threshold, 1) && threshold <= MAX_FAILURE_TIMESTAMPS
    && safeInteger(window, 1) && window <= MAX_TIMESTAMP
    && safeInteger(cooldown, 1) && cooldown <= MAX_TIMESTAMP
    && safeInteger(leaseTtl, 1) && leaseTtl <= MAX_TIMESTAMP
    && safeInteger(lifetime, leaseTtl) && lifetime <= MAX_TIMESTAMP
    && safeInteger(retention, lifetime) && retention <= MAX_TIMESTAMP
    && safeInteger(dedupCapacity, 1) && dedupCapacity <= 1_000_000
    && safeInteger(receiptCapacity, 1) && receiptCapacity <= 1_000_000
    && (allowanceCooldown === undefined || typeof allowanceCooldown === "boolean");
}

function nullMap<T>(): Record<string, T> {
  const map: Record<string, T> = {};
  Object.setPrototypeOf(map, null);
  return map;
}

export function emptyReliabilityV2State(): ReliabilityV2State {
  return {
    version: 2,
    revision: 0,
    scopes: nullMap<ReliabilityV2Scope>(),
    dispatches: nullMap<ReliabilityV2DispatchReceipt>(),
    settledOutcomes: nullMap<{ expiresAt: number; observation?: ReliabilityV2ObservationSummary }>(),
  };
}

export function modelScopeKey(key: string): string {
  if (!modelKey(key)) throw new Error("Invalid model key");
  return `model:${key.length}:${key}`;
}

/** Opens a content-free scope and invalidates any in-flight lease. */
export function setReliabilityV2ScopeCooldown(
  stateValue: unknown,
  key: string,
  openUntil: number,
  configValue: unknown,
  now: number,
): ReliabilityV2Result {
  const checked = validation(stateValue, configValue, now);
  if (!checked || !modelKey(key) || !timestamp(openUntil) || openUntil <= now) {
    return noChange("invalid", "invalid_scope_cooldown", checked?.state);
  }
  const scopeKey = modelScopeKey(key);
  const current = checked.state.scopes[scopeKey] ?? { generation: 0, failures: [] };
  const generation = increment(current.generation);
  if (generation === undefined) return noChange("overflow", "scope_generation_overflow", checked.state);
  const next = cloneState(checked.state);
  next.scopes[scopeKey] = {
    generation,
    failures: [...current.failures],
    openUntil: Math.max(current.openUntil ?? 0, openUntil),
    ...(current.cooldownMultiplier === undefined ? {} : { cooldownMultiplier: current.cooldownMultiplier }),
  };
  const committed = commit(next);
  return committed ? { status: "settled", state: committed } : noChange("overflow", "revision_overflow", checked.state);
}

/** Imports one active legacy allowance pause and its permanent content-free watermark atomically. */
export function importReliabilityV2ProviderAllowance(
  stateValue: unknown,
  providerKey: string,
  watermarkKey: string,
  openUntil: number,
  configValue: unknown,
  now: number,
): ReliabilityV2Result {
  const checked = validation(stateValue, configValue, now);
  if (!checked || !modelKey(providerKey) || !modelKey(watermarkKey) || !timestamp(openUntil) || openUntil <= now) {
    return noChange("invalid", "invalid_provider_allowance_import", checked?.state);
  }
  const watermarkScopeKey = modelScopeKey(watermarkKey);
  if (checked.state.scopes[watermarkScopeKey]) return noChange("settled", "already_imported", checked.state);

  const next = cloneState(checked.state);
  const pauseScopeKey = modelScopeKey(providerKey);
  const current = next.scopes[pauseScopeKey] ?? { generation: 0, failures: [] };
  const generation = increment(current.generation);
  if (generation === undefined) return noChange("overflow", "scope_generation_overflow", checked.state);
  next.scopes[pauseScopeKey] = {
    generation,
    failures: [...current.failures],
    openUntil: Math.max(current.openUntil ?? 0, openUntil),
    ...(current.cooldownMultiplier === undefined ? {} : { cooldownMultiplier: current.cooldownMultiplier }),
  };
  next.scopes[watermarkScopeKey] = { generation: 0, failures: [], openUntil: MAX_TIMESTAMP };
  const committed = commit(next);
  return committed ? { status: "settled", state: committed, reason: "imported" }
    : noChange("overflow", "revision_overflow", checked.state);
}

/** Clears a scope only when no live half-open dispatch owns it. */
export function clearReliabilityV2ScopeCooldown(
  stateValue: unknown,
  key: string,
  configValue: unknown,
  now: number,
): ReliabilityV2Result {
  const checked = validation(stateValue, configValue, now);
  if (!checked || !modelKey(key)) return noChange("invalid", "invalid_scope_reset", checked?.state);
  const scopeKey = modelScopeKey(key);
  const current = checked.state.scopes[scopeKey];
  if (!current) return noChange("settled", "already_clear", checked.state);
  if (current.lease && current.lease.expiresAt > now && current.lease.generation === current.generation) {
    return noChange("blocked", "trial_active", checked.state);
  }
  const generation = increment(current.generation);
  if (generation === undefined) return noChange("overflow", "scope_generation_overflow", checked.state);
  const next = cloneState(checked.state);
  next.scopes[scopeKey] = { generation, failures: [...current.failures] };
  const committed = commit(next);
  return committed ? { status: "settled", state: committed } : noChange("overflow", "revision_overflow", checked.state);
}

/** Clears related scopes together so reset cannot race a half-open provider trial. */
export function clearReliabilityV2ScopeCooldowns(
  stateValue: unknown,
  keys: readonly string[],
  trialKey: string,
  configValue: unknown,
  now: number,
): ReliabilityV2Result {
  const checked = validation(stateValue, configValue, now);
  if (!checked || keys.length === 0 || !keys.every(modelKey) || !modelKey(trialKey)) {
    return noChange("invalid", "invalid_scope_reset", checked?.state);
  }
  const trial = checked.state.scopes[modelScopeKey(trialKey)];
  if (trial?.lease && trial.lease.generation === trial.generation && trial.lease.expiresAt > checked.now) {
    return noChange("blocked", "trial_active", checked.state);
  }
  const next = cloneState(checked.state);
  let changed = false;
  for (const key of [...keys, trialKey]) {
    const scopeKey = modelScopeKey(key);
    const current = next.scopes[scopeKey];
    if (!current) continue;
    const generation = increment(current.generation);
    if (generation === undefined) return noChange("overflow", "scope_generation_overflow", checked.state);
    next.scopes[scopeKey] = { generation, failures: [...current.failures] };
    changed ||= current.openUntil !== undefined || current.lease !== undefined || current.failures.length > 0;
  }
  if (!changed) return noChange("settled", "already_clear", checked.state);
  const committed = commit(next);
  return committed ? { status: "settled", state: committed } : noChange("overflow", "revision_overflow", checked.state);
}

/** Settles a provider trial and clears only the unchanged expired pause generations it recovered. */
export function settleReliabilityV2ScopeTrial(
  stateValue: unknown,
  requestValue: unknown,
  recoveredScopesValue: unknown,
  configValue: unknown,
): ReliabilityV2Result {
  const request = requestRecord(requestValue, ["ownerToken", "dispatchId", "outcomeId", "settlement", "now"]);
  const recoveredScopes = safeArray(recoveredScopesValue);
  const config = isConfig(configValue) ? configValue : undefined;
  const checked = request && config ? validation(stateValue, config, ownValue(request, "now")) : undefined;
  if (!request || !checked || !recoveredScopes || !recoveredScopes.every((item) => {
    const record = plainRecord(item);
    return record !== undefined && hasOnlyKeys(record, ["modelKey", "generation"])
      && modelKey(ownValue(record, "modelKey")) && safeInteger(ownValue(record, "generation"));
  })) return noChange("invalid", "invalid_scope_trial_settlement", checked?.state);
  const settled = settleReliabilityV2Dispatch(checked.state, request, checked.config);
  if (settled.status !== "settled" && settled.status !== "duplicate") return settled;
  const next = cloneState(settled.state);
  let changed = settled.state !== checked.state;
  for (const item of recoveredScopes) {
    const record = plainRecord(item);
    if (!record) continue;
    const keyRaw: unknown = ownValue(record, "modelKey");
    const generationRaw: unknown = ownValue(record, "generation");
    if (!modelKey(keyRaw) || !safeInteger(generationRaw)) continue;
    const key = keyRaw;
    const generation = generationRaw;
    const scopeKey = modelScopeKey(key);
    const current = next.scopes[scopeKey];
    if (!current || current.generation !== generation || current.openUntil === undefined || current.openUntil > checked.now) continue;
    const nextGeneration = increment(current.generation);
    if (nextGeneration === undefined) return noChange("overflow", "scope_generation_overflow", checked.state);
    next.scopes[scopeKey] = { generation: nextGeneration, failures: [...current.failures] };
    changed = true;
  }
  if (!changed) return settled;
  const committed = commit(next);
  return committed ? { status: settled.status, state: committed, ...(settled.reason !== undefined && settled.reason.length > 0 ? { reason: settled.reason } : {}) }
    : noChange("overflow", "revision_overflow", checked.state);
}

function validLease(value: unknown): value is ReliabilityV2Lease {
  const lease = plainRecord(value);
  if (!lease || !hasOnlyKeys(lease, [
    "ownerToken", "dispatchId", "outcomeId", "leaseId", "generation", "expiresAt", "maxExpiresAt",
  ])) return false;
  const expiresAt = ownValue(lease, "expiresAt");
  const maxExpiresAt = ownValue(lease, "maxExpiresAt");
  return opaqueId(ownValue(lease, "ownerToken"))
    && opaqueId(ownValue(lease, "dispatchId"))
    && opaqueId(ownValue(lease, "outcomeId"))
    && opaqueId(ownValue(lease, "leaseId"))
    && safeInteger(ownValue(lease, "generation"))
    && timestamp(expiresAt)
    && timestamp(maxExpiresAt)
    && expiresAt <= maxExpiresAt;
}

function validScope(value: unknown): value is ReliabilityV2Scope {
  const scope = plainRecord(value);
  if (!scope || !hasOnlyKeys(scope, ["generation", "failures"], ["openUntil", "cooldownMultiplier", "lease"])) return false;
  const failures = safeArray(ownValue(scope, "failures"));
  const openUntil = ownValue(scope, "openUntil");
  const multiplier = ownValue(scope, "cooldownMultiplier");
  const lease = ownValue(scope, "lease");
  return safeInteger(ownValue(scope, "generation"))
    && failures !== undefined
    && failures.length <= MAX_FAILURE_TIMESTAMPS
    && failures.every(timestamp)
    && (openUntil === undefined || timestamp(openUntil))
    && (multiplier === undefined || safeInteger(multiplier, 1) && multiplier <= 1_000_000)
    && (lease === undefined || validLease(lease));
}

function validScopeReceipt(value: unknown): value is ReliabilityV2ScopeReceipt {
  const receipt = plainRecord(value);
  if (!receipt || !hasOnlyKeys(receipt, ["scopeKey", "modelKey", "generation"], ["leaseId", "expiresAt", "maxExpiresAt"])) return false;
  const key = ownValue(receipt, "modelKey");
  const leaseId = ownValue(receipt, "leaseId");
  const expiresAt = ownValue(receipt, "expiresAt");
  const maxExpiresAt = ownValue(receipt, "maxExpiresAt");
  const hasLease = leaseId !== undefined || expiresAt !== undefined || maxExpiresAt !== undefined;
  return modelKey(key)
    && ownValue(receipt, "scopeKey") === modelScopeKey(key)
    && safeInteger(ownValue(receipt, "generation"))
    && (!hasLease || (opaqueId(leaseId) && timestamp(expiresAt) && timestamp(maxExpiresAt) && expiresAt <= maxExpiresAt));
}

function validDispatchReceipt(value: unknown, key: string): value is ReliabilityV2DispatchReceipt {
  const receipt = plainRecord(value);
  if (!receipt || !hasOnlyKeys(receipt,
    ["ownerToken", "dispatchId", "outcomeId", "admittedAt", "proofUntil", "scopes"],
    ["settledAt", "settledKind"])) return false;
  const scopes = safeArray(ownValue(receipt, "scopes"));
  const settledAt = ownValue(receipt, "settledAt");
  const settledKind = ownValue(receipt, "settledKind");
  const dispatchId = ownValue(receipt, "dispatchId");
  return opaqueId(ownValue(receipt, "ownerToken"))
    && opaqueId(dispatchId)
    && key === dispatchId
    && opaqueId(ownValue(receipt, "outcomeId"))
    && timestamp(ownValue(receipt, "admittedAt"))
    && timestamp(ownValue(receipt, "proofUntil"))
    && scopes !== undefined
    && scopes.length > 0
    && scopes.every(validScopeReceipt)
    && new Set(scopes.map((entry) => entry.scopeKey)).size === scopes.length
    && (settledAt === undefined || timestamp(settledAt))
    && (settledKind === undefined || settledKind === "success" || settledKind === "failure" || settledKind === "cancelled")
    && ((settledAt === undefined) === (settledKind === undefined));
}

function validState(value: unknown, config: ReliabilityV2Config): value is ReliabilityV2State {
  const state = plainRecord(value);
  if (!state || !hasOnlyKeys(state, ["version", "revision", "scopes", "dispatches", "settledOutcomes"])) return false;
  if (ownValue(state, "version") !== 2 || !safeInteger(ownValue(state, "revision"))) return false;
  const scopes = plainRecord(ownValue(state, "scopes"));
  const dispatches = plainRecord(ownValue(state, "dispatches"));
  const outcomes = plainRecord(ownValue(state, "settledOutcomes"));
  if (!scopes || !dispatches || !outcomes) return false;

  const scopeKeys = ownKeys(scopes);
  const dispatchKeys = ownKeys(dispatches);
  const outcomeKeys = ownKeys(outcomes);
  if (!scopeKeys || !dispatchKeys || !outcomeKeys || dispatchKeys.length > config.maxDispatchReceipts || outcomeKeys.length > config.maxDedupEntries) return false;
  for (const key of scopeKeys) {
    const record = ownValue(scopes, key);
    const encodedModel = key.match(/^model:(\d+):(.+)$/);
    const encodedLength = encodedModel?.[1];
    const encodedValue = encodedModel?.[2];
    if (encodedLength === undefined || encodedValue === undefined || Number(encodedLength) !== encodedValue.length || !modelKey(encodedValue) || !validScope(record)) return false;
  }
  const receiptOutcomes = new Set<string>();
  for (const id of dispatchKeys) {
    const rawReceipt = ownValue(dispatches, id);
    if (!opaqueId(id) || !validDispatchReceipt(rawReceipt, id)) return false;
    const receipt = rawReceipt;
    if (receiptOutcomes.has(receipt.outcomeId)) return false;
    receiptOutcomes.add(receipt.outcomeId);
    const expectedProofUntil = safeAdd(receipt.admittedAt, config.maxDispatchLifetimeMs);
    if (expectedProofUntil === undefined || receipt.proofUntil !== expectedProofUntil) return false;
    for (const scopeReceipt of receipt.scopes) {
      const scopeRecord = ownValue(scopes, scopeReceipt.scopeKey);
      if (!scopeKeys.includes(scopeReceipt.scopeKey)
        || !validScope(scopeRecord)
        || scopeReceipt.generation > scopeRecord.generation) return false;
      if (scopeReceipt.maxExpiresAt !== undefined && scopeReceipt.maxExpiresAt > receipt.proofUntil) return false;
    }
    if (receipt.settledAt !== undefined) {
      if (receipt.settledAt > receipt.proofUntil) return false;
      const outcome = ownValue(outcomes, receipt.outcomeId);
      const record = plainRecord(outcome);
      const outcomeExpiresAt: unknown = record ? ownValue(record, "expiresAt") : undefined;
      if (!record || !timestamp(outcomeExpiresAt) || outcomeExpiresAt < receipt.proofUntil) return false;
      const observation = ownValue(record, "observation");
      if (observation !== undefined) {
        if (receipt.settledKind !== "failure" || receipt.scopes.length !== 1) return false;
        const summary = plainRecord(observation);
        const scopeReceipt = receipt.scopes[0];
        const summaryObservedAt: unknown = summary ? ownValue(summary, "observedAt") : undefined;
        if (!summary || scopeReceipt === undefined || ownValue(summary, "modelKey") !== scopeReceipt.modelKey
          || !timestamp(summaryObservedAt)
          || summaryObservedAt < receipt.admittedAt
          || summaryObservedAt > receipt.settledAt
          || !validObservationSummary(summary, receipt.outcomeId, summaryObservedAt)) return false;
      }
    } else if (ownValue(outcomes, receipt.outcomeId) !== undefined) {
      return false;
    }
  }
  for (const id of outcomeKeys) {
    const outcome = plainRecord(ownValue(outcomes, id));
    const outcomeExpiresAt: unknown = outcome ? ownValue(outcome, "expiresAt") : undefined;
    if (!opaqueId(id) || !outcome || !hasOnlyKeys(outcome, ["expiresAt"], ["observation"]) || !timestamp(outcomeExpiresAt)) return false;
    const observation = ownValue(outcome, "observation");
    if (observation !== undefined) {
      const summary = plainRecord(observation);
      const key = summary ? ownValue(summary, "modelKey") : undefined;
      const observedAt = summary ? ownValue(summary, "observedAt") : undefined;
      if (!summary || !modelKey(key) || !timestamp(observedAt)
        || observedAt > outcomeExpiresAt
        || !scopeKeys.includes(modelScopeKey(key))
        || !validObservationSummary(summary, id, observedAt)) return false;
    }
  }
  for (const key of scopeKeys) {
    const currentRaw: unknown = ownValue(scopes, key);
    if (!validScope(currentRaw)) return false;
    const current = currentRaw;
    const lease = current.lease;
    if (lease === undefined) continue;
    const receiptRaw: unknown = ownValue(dispatches, lease.dispatchId);
    const receipt = receiptRaw !== undefined && validDispatchReceipt(receiptRaw, lease.dispatchId) ? receiptRaw : undefined;
    const scopeReceipt = receipt?.scopes.find((entry) => entry.scopeKey === key);
    if (!receipt || receipt.settledAt !== undefined || !scopeReceipt
      || receipt.ownerToken !== lease.ownerToken
      || receipt.outcomeId !== lease.outcomeId
      || scopeReceipt.generation !== lease.generation
      || scopeReceipt.leaseId !== lease.leaseId
      || scopeReceipt.expiresAt !== lease.expiresAt
      || scopeReceipt.maxExpiresAt !== lease.maxExpiresAt
      || current.generation !== lease.generation) return false;
  }
  return true;
}

export function validateReliabilityV2State(value: unknown, config: unknown): value is ReliabilityV2State {
  return isConfig(config) && validState(value, config);
}

function increment(value: number): number | undefined {
  return value < Number.MAX_SAFE_INTEGER ? value + 1 : undefined;
}

function safeAdd(left: number, right: number): number | undefined {
  const value = left + right;
  return timestamp(value) ? value : undefined;
}

function cloneState(state: ReliabilityV2State): ReliabilityV2State {
  const scopes = nullMap<ReliabilityV2Scope>();
  for (const [key, scope] of Object.entries(state.scopes)) {
    scopes[key] = {
      generation: scope.generation,
      failures: [...scope.failures],
      ...(scope.openUntil === undefined ? {} : { openUntil: scope.openUntil }),
      ...(scope.cooldownMultiplier === undefined ? {} : { cooldownMultiplier: scope.cooldownMultiplier }),
      ...(scope.lease === undefined ? {} : { lease: { ...scope.lease } }),
    };
  }
  const dispatches = nullMap<ReliabilityV2DispatchReceipt>();
  for (const [id, receipt] of Object.entries(state.dispatches)) {
    dispatches[id] = {
      ...receipt,
      scopes: receipt.scopes.map((scope) => ({ ...scope })),
    };
  }
  const settledOutcomes = nullMap<{ expiresAt: number; observation?: ReliabilityV2ObservationSummary }>();
  for (const [id, outcome] of Object.entries(state.settledOutcomes)) {
    settledOutcomes[id] = {
      expiresAt: outcome.expiresAt,
      ...(outcome.observation === undefined ? {} : { observation: { ...outcome.observation } }),
    };
  }
  return { version: 2, revision: state.revision, scopes, dispatches, settledOutcomes };
}

function validation(state: unknown, config: unknown, now: unknown): { state: ReliabilityV2State; config: ReliabilityV2Config; now: number } | undefined {
  if (!isConfig(config) || !validState(state, config) || !timestamp(now)) return undefined;
  return { state, config, now };
}

function releaseExpiredReceiptLeases(state: ReliabilityV2State, receipt: ReliabilityV2DispatchReceipt, now: number): void {
  for (const scopeReceipt of receipt.scopes) {
    if (scopeReceipt.leaseId === undefined || scopeReceipt.expiresAt === undefined || scopeReceipt.maxExpiresAt === undefined) continue;
    const current = mapValue(state.scopes, scopeReceipt.scopeKey);
    const lease = current?.lease;
    const matchesReceipt: boolean = lease !== undefined && current !== undefined
      && lease.expiresAt <= now
      && lease.ownerToken === receipt.ownerToken
      && lease.dispatchId === receipt.dispatchId
      && lease.outcomeId === receipt.outcomeId
      && lease.leaseId === scopeReceipt.leaseId
      && lease.generation === scopeReceipt.generation
      && lease.generation === current.generation
      && lease.expiresAt === scopeReceipt.expiresAt
      && lease.maxExpiresAt === scopeReceipt.maxExpiresAt;
    if (matchesReceipt && current !== undefined) {
      const { lease: _lease, ...withoutLease } = current;
      state.scopes[scopeReceipt.scopeKey] = withoutLease;
    }
  }
}

function prune(state: ReliabilityV2State, now: number): boolean {
  let changed = false;
  for (const [id, receipt] of Object.entries(state.dispatches)) {
    if (receipt.proofUntil < now) {
      releaseExpiredReceiptLeases(state, receipt, now);
      delete state.dispatches[id];
      changed = true;
    }
  }
  for (const [id, outcome] of Object.entries(state.settledOutcomes)) {
    if (outcome.expiresAt < now) {
      delete state.settledOutcomes[id];
      changed = true;
    }
  }
  return changed;
}

function commit(state: ReliabilityV2State): ReliabilityV2State | undefined {
  const revision = increment(state.revision);
  if (revision === undefined) return undefined;
  state.revision = revision;
  return state;
}

function noChange(status: ReliabilityV2ResultStatus, reason?: string, state?: ReliabilityV2State): ReliabilityV2Result {
  return { status, ...(reason !== undefined && reason.length > 0 ? { reason } : {}), state: state ?? emptyReliabilityV2State() };
}

function ownDispatch(
  state: ReliabilityV2State,
  ownerToken: unknown,
  dispatchId: unknown,
  outcomeId: unknown,
): ReliabilityV2DispatchReceipt | undefined {
  if (!opaqueId(ownerToken) || !opaqueId(dispatchId) || !opaqueId(outcomeId)) return undefined;
  const receipt = mapValue(state.dispatches, dispatchId);
  if (!receipt || receipt.ownerToken !== ownerToken || receipt.outcomeId !== outcomeId) return undefined;
  return receipt;
}

function leaseReferences(receipt: ReliabilityV2DispatchReceipt): ReliabilityV2LeaseReference[] {
  const references: ReliabilityV2LeaseReference[] = [];
  for (const scope of receipt.scopes) {
    const leaseId = scope.leaseId;
    const expiresAt = scope.expiresAt;
    const maxExpiresAt = scope.maxExpiresAt;
    if (leaseId === undefined || expiresAt === undefined || maxExpiresAt === undefined) continue;
    references.push({
      scopeKey: scope.scopeKey,
      generation: scope.generation,
      leaseId,
      expiresAt,
      maxExpiresAt,
    });
  }
  return references;
}

function sameReferences(actual: readonly ReliabilityV2LeaseReference[], expected: readonly ReliabilityV2LeaseReference[]): boolean {
  if (actual.length !== expected.length) return false;
  const byKey = new Map(actual.map((reference) => [reference.scopeKey, reference]));
  if (byKey.size !== actual.length) return false;
  return expected.every((reference) => {
    const found = byKey.get(reference.scopeKey);
    return found !== undefined
      && found.generation === reference.generation
      && found.leaseId === reference.leaseId
      && found.expiresAt === reference.expiresAt
      && found.maxExpiresAt === reference.maxExpiresAt;
  });
}

function liveOwnedLease(
  scope: ReliabilityV2Scope | undefined,
  reference: ReliabilityV2LeaseReference,
  receipt: ReliabilityV2DispatchReceipt,
  now: number,
): boolean {
  const lease = scope?.lease;
  return lease !== undefined && scope !== undefined
    && lease.expiresAt > now
    && lease.generation === reference.generation
    && lease.generation === scope.generation
    && lease.leaseId === reference.leaseId
    && lease.expiresAt === reference.expiresAt
    && lease.maxExpiresAt === reference.maxExpiresAt
    && lease.ownerToken === receipt.ownerToken
    && lease.dispatchId === receipt.dispatchId
    && lease.outcomeId === receipt.outcomeId;
}

function requestRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): DataRecord | undefined {
  const record = plainRecord(value);
  return record && hasOnlyKeys(record, required, optional) ? record : undefined;
}

function cleanupCandidate(state: ReliabilityV2State, now: number): ReliabilityV2State {
  const next = cloneState(state);
  prune(next, now);
  return next;
}

/** Atomically creates an immutable receipt for every model scope and leases half-open scopes. */
export function admitReliabilityV2Dispatch(
  stateValue: unknown,
  requestValue: unknown,
  configValue: unknown,
): ReliabilityV2Result {
  const request = requestRecord(requestValue, ["ownerToken", "dispatchId", "outcomeId", "modelKeys", "now"], ["legacyAllowanceMarkers"]);
  const config = isConfig(configValue) ? configValue : undefined;
  const now = request ? ownValue(request, "now") : undefined;
  const checked = config && validation(stateValue, config, now);
  if (!request || !checked) return noChange("invalid", "invalid_state_config_or_request");
  const ownerToken = ownValue(request, "ownerToken");
  const dispatchId = ownValue(request, "dispatchId");
  const outcomeId = ownValue(request, "outcomeId");
  const models = safeArray(ownValue(request, "modelKeys"));
  const legacyMarkersValue = ownValue(request, "legacyAllowanceMarkers");
  const legacyMarkers = legacyMarkersValue === undefined ? [] : safeArray(legacyMarkersValue);
  if (!opaqueId(ownerToken) || !opaqueId(dispatchId) || !opaqueId(outcomeId) || !models || models.length === 0 || !models.every(modelKey)
    || !legacyMarkers || !legacyMarkers.every((value) => {
      const marker = plainRecord(value);
      if (!marker || !hasOnlyKeys(marker, ["modelKey", "openUntil", "generation", "observedAt"])) return false;
      const markerModel = ownValue(marker, "modelKey");
      const markerOpenUntil = ownValue(marker, "openUntil");
      const markerGeneration = ownValue(marker, "generation");
      const markerObservedAt = ownValue(marker, "observedAt");
      if (!modelKey(markerModel) || !models.includes(markerModel) || !timestamp(markerOpenUntil) || markerOpenUntil <= checked.now
        || !safeInteger(markerGeneration) || !timestamp(markerObservedAt)) return false;
      const current = checked.state.scopes[modelScopeKey(markerModel)];
      if (!current || current.generation !== markerGeneration || current.openUntil !== markerOpenUntil) return false;
      return Object.entries(checked.state.settledOutcomes).some(([id, outcome]) => outcome.expiresAt > checked.now
        && outcome.observation?.modelKey === markerModel
        && outcome.observation.observedAt === markerObservedAt
        && outcome.observation.source === "runtime"
        && (outcome.observation.category === "allowance_exhausted" || outcome.observation.category === "billing_denied")
        && validObservationSummary(outcome.observation, id, checked.now));
    })) {
    return noChange("invalid", "invalid_admission_identity_or_models", checked.state);
  }
  const ignoredSet = new Set<string>();
  for (const marker of legacyMarkers) {
    const markerRecord = plainRecord(marker);
    const markerModelKey: unknown = markerRecord ? ownValue(markerRecord, "modelKey") : undefined;
    if (modelKey(markerModelKey)) ignoredSet.add(markerModelKey);
  }
  const keys = models.map((key) => modelScopeKey(key));
  if (new Set(keys).size !== keys.length) return noChange("invalid", "duplicate_model_scope", checked.state);

  const next = cleanupCandidate(checked.state, checked.now);
  if (mapValue(next.dispatches, dispatchId)
    || mapValue(next.settledOutcomes, outcomeId)
    || Object.values(next.dispatches).some((receipt) => receipt.outcomeId === outcomeId)) {
    return noChange("duplicate", "dispatch_or_outcome_id_exists", checked.state);
  }
  if (Object.keys(next.dispatches).length >= checked.config.maxDispatchReceipts) return noChange("capacity", "dispatch_receipt_capacity", checked.state);

  const scopes: ReliabilityV2ScopeReceipt[] = [];
  const blockedModels: Array<{ key: string; reason: string }> = [];
  for (let index = 0; index < models.length; index += 1) {
    const key = keys[index];
    const model = models[index];
    if (key === undefined || model === undefined) continue;
    const current = next.scopes[key] ?? { generation: 0, failures: [] };
    const ignoredActiveCooldown = ignoredSet.has(model);
    if (!ignoredActiveCooldown && current.openUntil !== undefined && current.openUntil > checked.now) {
      blockedModels.push({ key, reason: "open" });
      continue;
    }
    const halfOpen = !ignoredActiveCooldown && current.openUntil !== undefined && current.openUntil <= checked.now;
    if (halfOpen && current.lease && current.lease.generation === current.generation && current.lease.expiresAt > checked.now) {
      blockedModels.push({ key, reason: "lease_owned" });
      continue;
    }
    const scopeReceipt: ReliabilityV2ScopeReceipt = { scopeKey: key, modelKey: model, generation: current.generation };
    if (halfOpen) {
      const maxExpiresAt = safeAdd(checked.now, checked.config.maxDispatchLifetimeMs);
      const requestedExpiry = safeAdd(checked.now, checked.config.leaseTtlMs);
      if (maxExpiresAt === undefined || requestedExpiry === undefined) return noChange("overflow", "lease_time_overflow", checked.state);
      const expiresAt = Math.min(requestedExpiry, maxExpiresAt);
      // Scope key disambiguates leases within a dispatch; reusing the opaque
      // dispatch ID avoids deriving an unbounded or caller-controlled token.
      const leaseId = dispatchId;
      const lease: ReliabilityV2Lease = {
        ownerToken, dispatchId, outcomeId, leaseId, generation: current.generation,
        expiresAt, maxExpiresAt,
      };
      next.scopes[key] = { ...current, lease };
      Object.assign(scopeReceipt, { leaseId, expiresAt, maxExpiresAt });
    } else {
      next.scopes[key] = { ...current, failures: [...current.failures] };
    }
    scopes.push(scopeReceipt);
  }
  if (blockedModels.length > 0) {
    return noChange("blocked", blockedModels.map((item) => `${item.key}:${item.reason}`).join(","), checked.state);
  }
  const maxExpiresAt = safeAdd(checked.now, checked.config.maxDispatchLifetimeMs);
  if (maxExpiresAt === undefined) return noChange("overflow", "dispatch_proof_horizon_overflow", checked.state);
  const proofUntil = maxExpiresAt;
  next.dispatches[dispatchId] = {
    ownerToken, dispatchId, outcomeId, admittedAt: checked.now, proofUntil, scopes,
  };
  const committed = commit(next);
  return committed
    ? { status: "admitted", state: committed, leases: leaseReferences(next.dispatches[dispatchId]) }
    : noChange("overflow", "revision_overflow", checked.state);
}

/** Claims a single trial only for an expired scope; healthy scopes create no receipt. */
export function claimReliabilityV2HalfOpenScope(
  stateValue: unknown,
  requestValue: unknown,
  configValue: unknown,
): ReliabilityV2Result {
  const request = requestRecord(requestValue, ["ownerToken", "dispatchId", "outcomeId", "modelKey", "now"]);
  const config = isConfig(configValue) ? configValue : undefined;
  const checked = request && config ? validation(stateValue, config, ownValue(request, "now")) : undefined;
  const key = request ? ownValue(request, "modelKey") : undefined;
  if (!request || !checked || !opaqueId(ownValue(request, "ownerToken"))
    || !opaqueId(ownValue(request, "dispatchId")) || !opaqueId(ownValue(request, "outcomeId")) || !modelKey(key)) {
    return noChange("invalid", "invalid_half_open_claim", checked?.state);
  }
  const scope = checked.state.scopes[modelScopeKey(key)];
  if (scope?.openUntil === undefined) return noChange("admitted", "healthy", checked.state);
  if (scope.openUntil > checked.now) return noChange("blocked", "scope_open", checked.state);
  return admitReliabilityV2Dispatch(checked.state, {
    ownerToken: ownValue(request, "ownerToken"),
    dispatchId: ownValue(request, "dispatchId"),
    outcomeId: ownValue(request, "outcomeId"),
    modelKeys: [key],
    now: checked.now,
  }, checked.config);
}

/** Claims the one provider-scoped trial lease after a provider cooldown expires. */
export function claimReliabilityV2ScopeTrial(
  stateValue: unknown,
  requestValue: unknown,
  configValue: unknown,
): ReliabilityV2Result {
  const request = requestRecord(requestValue, ["ownerToken", "dispatchId", "outcomeId", "modelKey", "cooldownModelKeys", "now"]);
  const config = isConfig(configValue) ? configValue : undefined;
  const checked = request && config ? validation(stateValue, config, ownValue(request, "now")) : undefined;
  const key = request ? ownValue(request, "modelKey") : undefined;
  const cooldownKeys = request ? safeArray(ownValue(request, "cooldownModelKeys")) : undefined;
  const ownerToken = request ? ownValue(request, "ownerToken") : undefined;
  const dispatchId = request ? ownValue(request, "dispatchId") : undefined;
  const outcomeId = request ? ownValue(request, "outcomeId") : undefined;
  if (!request || !checked || !opaqueId(ownerToken) || !opaqueId(dispatchId) || !opaqueId(outcomeId)
    || !modelKey(key) || !cooldownKeys || cooldownKeys.length === 0 || !cooldownKeys.every(modelKey)) {
    return noChange("invalid", "invalid_scope_trial_claim", checked?.state);
  }
  const cooldowns = cooldownKeys.map((cooldownKey) => checked.state.scopes[modelScopeKey(cooldownKey)]?.openUntil);
  if (cooldowns.some((openUntil) => openUntil !== undefined && openUntil > checked.now)) {
    return noChange("blocked", "provider_pause_active", checked.state);
  }
  if (!cooldowns.some((openUntil) => openUntil !== undefined && openUntil <= checked.now)) {
    return noChange("admitted", "healthy", checked.state);
  }
  const next = cleanupCandidate(checked.state, checked.now);
  if (mapValue(next.dispatches, dispatchId) || mapValue(next.settledOutcomes, outcomeId)
    || Object.values(next.dispatches).some((receipt) => receipt.outcomeId === outcomeId)) {
    return noChange("duplicate", "dispatch_or_outcome_id_exists", checked.state);
  }
  if (Object.keys(next.dispatches).length >= checked.config.maxDispatchReceipts) {
    return noChange("capacity", "dispatch_receipt_capacity", checked.state);
  }
  const scopeKey = modelScopeKey(key);
  const current = next.scopes[scopeKey] ?? { generation: 0, failures: [] };
  if (current.lease && current.lease.generation === current.generation && current.lease.expiresAt > checked.now) {
    return noChange("blocked", "trial_lease_owned", checked.state);
  }
  const proofUntil = safeAdd(checked.now, checked.config.maxDispatchLifetimeMs);
  if (proofUntil === undefined) return noChange("overflow", "lease_time_overflow", checked.state);
  const maxExpiresAt = proofUntil;
  const requestedExpiry = safeAdd(checked.now, checked.config.leaseTtlMs);
  if (requestedExpiry === undefined) return noChange("overflow", "lease_time_overflow", checked.state);
  const expiresAt = Math.min(requestedExpiry, maxExpiresAt);
  const lease: ReliabilityV2Lease = { ownerToken, dispatchId, outcomeId, leaseId: dispatchId,
    generation: current.generation, expiresAt, maxExpiresAt };
  next.scopes[scopeKey] = { ...current, failures: [...current.failures], lease };
  const createdDispatch: ReliabilityV2DispatchReceipt = {
    ownerToken, dispatchId, outcomeId, admittedAt: checked.now, proofUntil,
    scopes: [{ scopeKey, modelKey: key, generation: current.generation,
      leaseId: dispatchId, expiresAt, maxExpiresAt }],
  };
  next.dispatches[dispatchId] = createdDispatch;
  const committed = commit(next);
  return committed
    ? { status: "admitted", state: committed, leases: leaseReferences(createdDispatch) }
    : noChange("overflow", "revision_overflow", checked.state);
}

function validateLeaseOperation(
  stateValue: unknown,
  requestValue: unknown,
  configValue: unknown,
  required: boolean,
): { request: DataRecord; checked: NonNullable<ReturnType<typeof validation>>; receipt: ReliabilityV2DispatchReceipt; refs: ReliabilityV2LeaseReference[] } | undefined {
  const request = requestRecord(requestValue,
    ["ownerToken", "dispatchId", "outcomeId", "leaseReferences", "now"], ["ttlMs"]);
  const config = isConfig(configValue) ? configValue : undefined;
  const checked = request && config ? validation(stateValue, config, ownValue(request, "now")) : undefined;
  if (!request || !checked) return undefined;
  const receipt = ownDispatch(checked.state, ownValue(request, "ownerToken"), ownValue(request, "dispatchId"), ownValue(request, "outcomeId"));
  const inputRefs = safeArray(ownValue(request, "leaseReferences"));
  if (!receipt || !inputRefs || !inputRefs.every(validLeaseReference)) return undefined;
  const refs = inputRefs;
  const expected = leaseReferences(receipt);
  if (!sameReferences(refs, expected) || (required && expected.length === 0)) return undefined;
  return { request, checked, receipt, refs };
}

function validLeaseReference(value: unknown): value is ReliabilityV2LeaseReference {
  const reference = plainRecord(value);
  if (!reference || !hasOnlyKeys(reference, ["scopeKey", "generation", "leaseId", "expiresAt", "maxExpiresAt"])) return false;
  const scopeKey = ownValue(reference, "scopeKey");
  const expiresAt: unknown = ownValue(reference, "expiresAt");
  const maxExpiresAt: unknown = ownValue(reference, "maxExpiresAt");
  return typeof scopeKey === "string"
    && scopeKey.startsWith("model:")
    && safeInteger(ownValue(reference, "generation"))
    && opaqueId(ownValue(reference, "leaseId"))
    && timestamp(expiresAt)
    && timestamp(maxExpiresAt)
    && expiresAt <= maxExpiresAt;
}

/** Renews every lease in the admission receipt or renews none. */
export function renewReliabilityV2Leases(
  stateValue: unknown,
  requestValue: unknown,
  configValue: unknown,
): ReliabilityV2Result {
  const operation = validateLeaseOperation(stateValue, requestValue, configValue, true);
  if (!operation) return noChange("invalid", "invalid_lease_renewal");
  const { request, checked, receipt, refs } = operation;
  const now = checked.now;
  if (now > receipt.proofUntil) return noChange("expired", "dispatch_proof_horizon_expired", checked.state);
  if (now < receipt.admittedAt) return noChange("stale", "clock_before_admission", checked.state);
  if (refs.some((reference) => now >= reference.maxExpiresAt)) return noChange("expired", "maximum_dispatch_lifetime_expired", checked.state);
  const ttlValue = ownValue(request, "ttlMs");
  const ttlMs = ttlValue === undefined ? checked.config.leaseTtlMs : ttlValue;
  if (!safeInteger(ttlMs, 1) || ttlMs > checked.config.leaseTtlMs) return noChange("invalid", "invalid_lease_ttl", checked.state);
  for (const reference of refs) {
    const scope = checked.state.scopes[reference.scopeKey];
    if (!liveOwnedLease(scope, reference, receipt, now)) return noChange("stale", "lease_owner_or_generation_changed", checked.state);
  }
  const next = cleanupCandidate(checked.state, now);
  const nextReceipt = next.dispatches[receipt.dispatchId];
  if (nextReceipt === undefined) return noChange("stale", "lease_owner_or_generation_changed", checked.state);
  for (const reference of refs) {
    const scope = next.scopes[reference.scopeKey];
    const lease = scope?.lease;
    if (scope === undefined || lease === undefined) return noChange("stale", "lease_owner_or_generation_changed", checked.state);
    const requestedExpiry = safeAdd(now, ttlMs);
    if (requestedExpiry === undefined) return noChange("overflow", "lease_time_overflow", checked.state);
    const expiresAt = Math.min(requestedExpiry, lease.maxExpiresAt);
    next.scopes[reference.scopeKey] = { ...scope, lease: { ...lease, expiresAt } };
    const receiptScope = nextReceipt.scopes.find((entry) => entry.scopeKey === reference.scopeKey);
    if (receiptScope === undefined) return noChange("stale", "lease_owner_or_generation_changed", checked.state);
    receiptScope.expiresAt = expiresAt;
  }
  const committed = commit(next);
  return committed
    ? { status: "renewed", state: committed, leases: leaseReferences(nextReceipt) }
    : noChange("overflow", "revision_overflow", checked.state);
}

function validSettlement(value: unknown): value is ReliabilityV2Settlement {
  const settlement = plainRecord(value);
  if (!settlement) return false;
  const kind = ownValue(settlement, "kind");
  if (kind === "success" || kind === "cancelled") return hasOnlyKeys(settlement, ["kind"]);
  if (kind !== "failure" || !hasOnlyKeys(settlement, ["kind"], ["observation", "allowanceExhaustion"])) return false;
  const observation = ownValue(settlement, "observation");
  const allowanceExhaustion = ownValue(settlement, "allowanceExhaustion");
  const validObservation = observation === undefined || normalizeObservationFields(observation, MAX_TIMESTAMP) !== undefined;
  if (!validObservation || allowanceExhaustion === undefined) return validObservation;
  const allowance = normalizeObservationFields(allowanceExhaustion, MAX_TIMESTAMP);
  return allowance !== undefined && (allowance.category === "allowance_exhausted" || allowance.category === "billing_denied")
    && allowance.source === "runtime";
}

function observationSummaryForReceipt(
  value: unknown,
  receipt: ReliabilityV2DispatchReceipt,
  now: number,
): ReliabilityV2ObservationSummary | undefined {
  if (value === undefined) return undefined;
  if (receipt.scopes.length !== 1) return undefined;
  const observation = normalizeObservationFields(value, now);
  const scope = receipt.scopes[0];
  if (!observation || scope === undefined || observation.outcomeId !== receipt.outcomeId
    || observation.modelKey !== scope.modelKey
    || observation.observedAt < receipt.admittedAt
    || observation.observedAt > receipt.proofUntil) return undefined;
  const trustedRetryAt = trustedAllowanceRetryAt(observation, now);
  return {
    modelKey: observation.modelKey,
    category: observation.category,
    categoryEvidence: observation.categoryEvidence,
    observedAt: observation.observedAt,
    ...(observation.retryAt !== undefined && (trustedRetryAt !== undefined || observation.category !== "allowance_exhausted")
      ? { retryAt: observation.retryAt } : {}),
    source: observation.source,
  };
}

const MAX_ALLOWANCE_RETRY_HINT_MS = 24 * 60 * 60 * 1000;

function trustedAllowanceRetryAt(observation: { retryAt?: number }, now: number): number | undefined {
  const retryAt = observation.retryAt;
  if (retryAt === undefined || !timestamp(retryAt) || retryAt <= now
    || retryAt - now > MAX_ALLOWANCE_RETRY_HINT_MS) return undefined;
  return retryAt;
}

function settleDedupExpiry(receipt: ReliabilityV2DispatchReceipt, now: number, retention: number): number | undefined {
  const minimum = safeAdd(now, retention);
  if (minimum === undefined) return undefined;
  return Math.max(receipt.proofUntil, minimum);
}

function recentFailures(scope: ReliabilityV2Scope, now: number, windowMs: number): number[] {
  const cutoff = Math.max(0, now - windowMs);
  return scope.failures.filter((value) => value >= cutoff && value <= now);
}

function settledClone(
  checked: NonNullable<ReturnType<typeof validation>>,
  receipt: ReliabilityV2DispatchReceipt,
  settlement: ReliabilityV2Settlement,
  observation?: ReliabilityV2ObservationSummary,
): ReliabilityV2State | undefined {
  const next = cleanupCandidate(checked.state, checked.now);
  if (Object.keys(next.settledOutcomes).length >= checked.config.maxDedupEntries) return undefined;
  const expiry = settleDedupExpiry(receipt, checked.now, checked.config.dedupRetentionMs);
  if (expiry === undefined) return undefined;
  next.settledOutcomes[receipt.outcomeId] = {
    expiresAt: expiry,
    ...(observation === undefined ? {} : { observation }),
  };
  const nextReceipt = next.dispatches[receipt.dispatchId];
  if (nextReceipt === undefined) return undefined;
  nextReceipt.settledAt = checked.now;
  nextReceipt.settledKind = settlement.kind;
  return next;
}

function hasStaleSuccessLease(receipt: ReliabilityV2DispatchReceipt, state: ReliabilityV2State, now: number): boolean {
  for (const scopeReceipt of receipt.scopes) {
    if (scopeReceipt.leaseId === undefined) continue;
    const expiresAt = scopeReceipt.expiresAt;
    const maxExpiresAt = scopeReceipt.maxExpiresAt;
    if (expiresAt === undefined || maxExpiresAt === undefined) return true;
    const reference: ReliabilityV2LeaseReference = {
      scopeKey: scopeReceipt.scopeKey,
      generation: scopeReceipt.generation,
      leaseId: scopeReceipt.leaseId,
      expiresAt,
      maxExpiresAt,
    };
    if (!liveOwnedLease(state.scopes[scopeReceipt.scopeKey], reference, receipt, now)) return true;
  }
  return false;
}

function resetSuccessScopes(next: ReliabilityV2State, receipt: ReliabilityV2DispatchReceipt): boolean {
  for (const scopeReceipt of receipt.scopes) {
    if (scopeReceipt.leaseId === undefined) continue;
    const previous = next.scopes[scopeReceipt.scopeKey];
    if (previous === undefined) continue;
    const generation = increment(previous.generation);
    if (generation === undefined) return false;
    next.scopes[scopeReceipt.scopeKey] = { generation, failures: [] };
  }
  return true;
}

function clearCancelledScopes(next: ReliabilityV2State, receipt: ReliabilityV2DispatchReceipt): void {
  for (const scopeReceipt of receipt.scopes) {
    if (scopeReceipt.leaseId === undefined) continue;
    const scoped = next.scopes[scopeReceipt.scopeKey];
    if (scoped === undefined) continue;
    const { lease: _lease, ...withoutLease } = scoped;
    next.scopes[scopeReceipt.scopeKey] = withoutLease;
  }
}

function requireSettlementRecord(settlement: ReliabilityV2Settlement): DataRecord {
  const record = plainRecord(settlement);
  if (record === undefined) throw new Error("Invalid reliability v2 settlement");
  return record;
}

/** Settles only scopes in the immutable admission receipt; callers cannot supply scope keys. */
export function settleReliabilityV2Dispatch(
  stateValue: unknown,
  requestValue: unknown,
  configValue: unknown,
): ReliabilityV2Result {
  const request = requestRecord(requestValue, ["ownerToken", "dispatchId", "outcomeId", "settlement", "now"]);
  const config = isConfig(configValue) ? configValue : undefined;
  const checked = request && config ? validation(stateValue, config, ownValue(request, "now")) : undefined;
  if (!request || !checked) return noChange("invalid", "invalid_settlement_request");
  const ownerToken = ownValue(request, "ownerToken");
  const dispatchId = ownValue(request, "dispatchId");
  const outcomeId = ownValue(request, "outcomeId");
  const settlement = ownValue(request, "settlement");
  if (!opaqueId(ownerToken) || !opaqueId(dispatchId) || !opaqueId(outcomeId) || !validSettlement(settlement)) {
    return noChange("invalid", "invalid_settlement_identity_or_kind", checked.state);
  }
  const receipt = ownDispatch(checked.state, ownerToken, dispatchId, outcomeId);
  if (!receipt) return noChange("stale", "admission_receipt_missing_or_owner_mismatch", checked.state);
  if (checked.now > receipt.proofUntil) return noChange("expired", "dispatch_proof_horizon_expired", checked.state);
  if (checked.now < receipt.admittedAt) return noChange("stale", "clock_before_admission", checked.state);
  const settlementRecord = requireSettlementRecord(settlement);
  const suppliedObservation = ownValue(settlementRecord, "observation");
  const observation = observationSummaryForReceipt(suppliedObservation, receipt, checked.now);
  if (suppliedObservation !== undefined && (!observation || settlement.kind !== "failure")) {
    return noChange("invalid", "invalid_failure_observation_binding", checked.state);
  }
  const suppliedAllowanceExhaustion = ownValue(settlementRecord, "allowanceExhaustion");
  const allowanceEvidence = observationSummaryForReceipt(suppliedAllowanceExhaustion, receipt, checked.now);
  if (suppliedAllowanceExhaustion !== undefined && (!allowanceEvidence
    || (allowanceEvidence.category !== "allowance_exhausted" && allowanceEvidence.category !== "billing_denied")
    || allowanceEvidence.source !== "runtime"
    || settlement.kind !== "failure")) {
    return noChange("invalid", "invalid_allowance_exhaustion_binding", checked.state);
  }
  if (allowanceEvidence && observation && !sameObservationSummary(allowanceEvidence, observation)) {
    return noChange("invalid", "allowance_observation_mismatch", checked.state);
  }
  const priorOutcome = mapValue(checked.state.settledOutcomes, outcomeId);
  if (priorOutcome && priorOutcome.expiresAt >= checked.now) {
    if (!sameObservationSummary(priorOutcome.observation, observation)) {
      return noChange("invalid", "duplicate_observation_mismatch", checked.state);
    }
    return noChange("duplicate", "outcome_already_settled", checked.state);
  }
  if (receipt.settledAt !== undefined) return noChange("duplicate", "dispatch_already_settled", checked.state);
  if (Object.keys(cleanupCandidate(checked.state, checked.now).settledOutcomes).length >= checked.config.maxDedupEntries) {
    return noChange("capacity", "outcome_dedup_capacity", checked.state);
  }

  if (settlement.kind === "cancelled") {
    for (const reference of leaseReferences(receipt)) {
      if (!liveOwnedLease(checked.state.scopes[reference.scopeKey], reference, receipt, checked.now)) {
        return noChange("stale", "lease_owner_or_generation_changed", checked.state);
      }
    }
  }

  const staleSuccess = settlement.kind === "success" && hasStaleSuccessLease(receipt, checked.state, checked.now);

  const next = settledClone(checked, receipt, settlement, observation);
  if (!next) return noChange("capacity", "outcome_dedup_capacity_or_time_overflow", checked.state);
  if (staleSuccess) releaseExpiredReceiptLeases(next, receipt, checked.now);
  if (settlement.kind === "failure") {
    for (const scopeReceipt of receipt.scopes) {
      const previous = next.scopes[scopeReceipt.scopeKey] ?? { generation: scopeReceipt.generation, failures: [] };
      const generation = increment(previous.generation);
      if (generation === undefined) return noChange("overflow", "scope_generation_overflow", checked.state);
      const failures = [...recentFailures(previous, checked.now, checked.config.windowMs), checked.now]
        .slice(-checked.config.failureThreshold);
      const admittedTrial = scopeReceipt.leaseId !== undefined
        && previous.lease?.leaseId === scopeReceipt.leaseId
        && previous.lease.ownerToken === receipt.ownerToken
        && previous.lease.dispatchId === receipt.dispatchId
        && previous.lease.outcomeId === receipt.outcomeId
        && previous.lease.generation === scopeReceipt.generation
        && previous.lease.expiresAt > checked.now;
      let openUntil = previous.openUntil;
      let cooldownMultiplier = previous.cooldownMultiplier;
      // Observation persistence is independent of explicit action intent.
      const allowanceTrigger = allowanceEvidence;
      const allowanceExhausted = checked.config.cooldownOnAllowanceExhausted !== false
        && (allowanceTrigger?.category === "allowance_exhausted" || allowanceTrigger?.category === "billing_denied")
        && allowanceTrigger.source === "runtime"
        && allowanceTrigger.modelKey === scopeReceipt.modelKey;
      const allowanceRetryAt = allowanceTrigger === undefined ? undefined : trustedAllowanceRetryAt(allowanceTrigger, checked.now);
      if (admittedTrial) {
        cooldownMultiplier = Math.min((cooldownMultiplier ?? 1) * 2, 1_000_000);
        const delay = checked.config.cooldownMs * cooldownMultiplier;
        const until = safeAdd(checked.now, delay);
        if (until === undefined) return noChange("overflow", "cooldown_time_overflow", checked.state);
        openUntil = Math.max(previous.openUntil ?? 0, until,
          allowanceExhausted ? allowanceRetryAt ?? 0 : 0);
      } else if (allowanceExhausted) {
        const until = safeAdd(checked.now, checked.config.cooldownMs);
        if (until === undefined) return noChange("overflow", "cooldown_time_overflow", checked.state);
        openUntil = Math.max(previous.openUntil ?? 0, until, allowanceRetryAt ?? 0);
      } else if (failures.length >= checked.config.failureThreshold
        || previous.openUntil !== undefined && previous.openUntil <= checked.now) {
        const until = safeAdd(checked.now, checked.config.cooldownMs);
        if (until === undefined) return noChange("overflow", "cooldown_time_overflow", checked.state);
        openUntil = Math.max(previous.openUntil ?? 0, until);
      }
      next.scopes[scopeReceipt.scopeKey] = {
        generation,
        failures,
        ...(openUntil === undefined ? {} : { openUntil }),
        ...(cooldownMultiplier === undefined ? {} : { cooldownMultiplier }),
      };
    }
  } else if (settlement.kind === "success" && !staleSuccess) {
    if (!resetSuccessScopes(next, receipt)) return noChange("overflow", "scope_generation_overflow", checked.state);
  } else if (settlement.kind === "cancelled") {
    clearCancelledScopes(next, receipt);
  }

  const committed = commit(next);
  if (!committed) return noChange("overflow", "revision_overflow", checked.state);
  return {
    status: staleSuccess ? "stale" : "settled",
    ...(staleSuccess ? { reason: "success_did_not_own_current_generation" } : {}),
    state: committed,
  };
}

/** Releases all exact, unexpired leases owned by the receipt; it records cancellation dedup. */
export function abandonReliabilityV2Dispatch(
  stateValue: unknown,
  requestValue: unknown,
  configValue: unknown,
): ReliabilityV2Result {
  const operation = validateLeaseOperation(stateValue, requestValue, configValue, false);
  if (!operation) return noChange("invalid", "invalid_abandon_request");
  const { checked, receipt, refs } = operation;
  if (checked.now > receipt.proofUntil) return noChange("expired", "dispatch_proof_horizon_expired", checked.state);
  if (receipt.settledAt !== undefined) return noChange("duplicate", "dispatch_already_settled", checked.state);
  for (const reference of refs) {
    if (!liveOwnedLease(checked.state.scopes[reference.scopeKey], reference, receipt, checked.now)) {
      return noChange("stale", "lease_owner_or_generation_changed", checked.state);
    }
  }
  const cancelled = settleReliabilityV2Dispatch(checked.state, {
    ownerToken: receipt.ownerToken,
    dispatchId: receipt.dispatchId,
    outcomeId: receipt.outcomeId,
    settlement: { kind: "cancelled" },
    now: checked.now,
  }, checked.config);
  if (cancelled.status !== "settled") return cancelled;
  return { ...cancelled, status: "abandoned" };
}

/** Canonical scalar projection of one exact scope; no traversal or state mutation. */
export function inspectV2ModelScope(model: string, scope: ReliabilityV2Scope) {
  return { model, generation: scope.generation, recentFailureCount: scope.failures.length,
    ...(scope.openUntil === undefined ? {} : { openUntil: scope.openUntil }) };
}

export function modelV2Evidence(snapshot: Readonly<ReliabilityV2State>, key: string, now: number): Evidence {
  const scope = snapshot.scopes[modelScopeKey(key)];
  const observed = scope ? inspectV2ModelScope(key, scope) : undefined;
  return { source: "model_v2", status: "available", facts: { revision: snapshot.revision,
    paused: (observed?.openUntil ?? 0) > now,
    trialActive: scope !== undefined && scope.lease !== undefined && scope.lease.generation === scope.generation && scope.lease.expiresAt > now,
    ...(observed ? { generation: observed.generation, recentFailures: observed.recentFailureCount } : {}),
    ...(observed?.openUntil === undefined ? {} : { openUntil: observed.openUntil }) } };
}
