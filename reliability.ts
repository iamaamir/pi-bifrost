import { unavailable, type Evidence } from "./modules/diagnostics/report.ts";
import { resolveStoragePath, readJsonFile, writeJsonFile } from "./storage.ts";
import { acquireReliabilitySourceFenceSync, releaseReliabilitySourceFence, reliabilitySourceFenceOwned, ReliabilitySourceFenceError } from "./reliability-v1-fence.ts";
import { isNormalizedFailureObservation, type FailureObservation } from "./failure-observations.ts";

export interface ReliabilityConfig {
  enabled?: boolean;
  /** Explicitly opt into the experimental receipt-owned runtime (requires schemaVersion 2). */
  stateVersion?: 1 | 2;
  /** Store only allowlisted failure categories in reliability v2. Disabled by default. */
  observations?: { enabled?: boolean };
  /** Scope usage-limit cooldowns to the provider by default, or retain the legacy model-only scope. */
  allowanceCooldownScope?: "provider" | "model";
  /** Open a cooldown immediately for a normalized allowance-exhaustion failure. */
  cooldownOnAllowanceExhausted?: boolean;
  /** Opt in to one proven side-effect-free Auto generation retry on a different configured model after allowance exhaustion. */
  retryOnAllowanceExhausted?: boolean;
  /** Allow a different model at a proven host-owned Auto retry boundary. */
  failover?: boolean;
  failureThreshold?: number;
  windowMinutes?: number;
  cooldownMinutes?: number;
  path?: string;
}

export interface ReliabilityRecord {
  failures: number[];
  openUntil?: number;
  trialActive?: boolean;
  cooldownMultiplier?: number;
  lastFailureAt?: number;
  lastFailureSource?: string;
  lastFailureReason?: string;
  lastSuccessAt?: number;
  lastSuccessSource?: string;
}

export interface ReliabilityState {
  version: 1;
  models: Record<string, ReliabilityRecord>;
}

export interface CircuitState {
  open: boolean;
  halfOpen: boolean;
  trialActive: boolean;
  openUntil?: number;
  recentFailures: number;
}

export const DEFAULT_RELIABILITY: Required<Omit<ReliabilityConfig, "path" | "stateVersion" | "observations">> = {
  enabled: true,
  cooldownOnAllowanceExhausted: true,
  allowanceCooldownScope: "provider",
  retryOnAllowanceExhausted: false,
  failover: true,
  failureThreshold: 3,
  windowMinutes: 5,
  cooldownMinutes: 60,
};

/** Native model substitution is enabled unless reliability or failover is disabled. */
export function nativeFailoverEnabled(config?: ReliabilityConfig): boolean {
  return (config?.enabled ?? DEFAULT_RELIABILITY.enabled) && (config?.failover ?? DEFAULT_RELIABILITY.failover);
}

function defineOptionalValue(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function resolveReliabilityConfig(config?: ReliabilityConfig): Required<Omit<ReliabilityConfig, "path" | "stateVersion" | "observations">> & Pick<ReliabilityConfig, "path"> {
  const resolved: Required<Omit<ReliabilityConfig, "path" | "stateVersion" | "observations">> & Pick<ReliabilityConfig, "path"> = {
    enabled: config?.enabled ?? DEFAULT_RELIABILITY.enabled,
    cooldownOnAllowanceExhausted: config?.cooldownOnAllowanceExhausted ?? DEFAULT_RELIABILITY.cooldownOnAllowanceExhausted,
    allowanceCooldownScope: config?.allowanceCooldownScope ?? DEFAULT_RELIABILITY.allowanceCooldownScope,
    retryOnAllowanceExhausted: config?.retryOnAllowanceExhausted ?? DEFAULT_RELIABILITY.retryOnAllowanceExhausted,
    failover: config?.failover ?? DEFAULT_RELIABILITY.failover,
    failureThreshold: config?.failureThreshold ?? DEFAULT_RELIABILITY.failureThreshold,
    windowMinutes: config?.windowMinutes ?? DEFAULT_RELIABILITY.windowMinutes,
    cooldownMinutes: config?.cooldownMinutes ?? DEFAULT_RELIABILITY.cooldownMinutes,
  };
  defineOptionalValue(resolved, "path", config?.path);
  return resolved;
}

/** Exact persisted, content-free marker for a still-active runtime allowance cooldown. */
export function hasActiveAllowanceCooldown(state: ReliabilityState, model: string, now: number): boolean {
  const record = state.models[model];
  return record !== undefined
    && typeof record.openUntil === "number" && Number.isFinite(record.openUntil) && record.openUntil > now
    && (record.lastFailureReason === "allowance_exhausted:structured:model-only"
      || record.lastFailureReason === "allowance_exhausted:text_heuristic:model-only"
      || record.lastFailureReason === "billing_denied:http_status:model-only"
      || record.lastFailureReason === "billing_denied:structured:model-only"
      || record.lastFailureReason === "billing_denied:text_heuristic:model-only");
}

export function emptyReliabilityState(): ReliabilityState {
  return { version: 1, models: {} };
}

function pruneFailures(failures: unknown, now: number, windowMinutes: number): number[] {
  if (!Array.isArray(failures)) return [];
  const cutoff = now - windowMinutes * 60_000;
  return failures.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts >= cutoff);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeRecord(raw: unknown): ReliabilityRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const record = raw;
  const failures = pruneFailures(record["failures"], Date.now(), Number.MAX_SAFE_INTEGER);
  const openUntil = finiteNumber(record["openUntil"]);
  const lastFailureAt = finiteNumber(record["lastFailureAt"]);
  const lastSuccessAt = finiteNumber(record["lastSuccessAt"]);
  const trialActiveRaw: unknown = record["trialActive"];
  const trialActive = typeof trialActiveRaw === "boolean" ? trialActiveRaw : undefined;
  const multiplierRaw = finiteNumber(record["cooldownMultiplier"]);
  const cooldownMultiplier = multiplierRaw !== undefined && multiplierRaw > 0 ? multiplierRaw : undefined;
  const lastFailureSource = stringValue(record["lastFailureSource"]);
  const lastFailureReason = stringValue(record["lastFailureReason"]);
  const lastSuccessSource = stringValue(record["lastSuccessSource"]);

  const entry: ReliabilityRecord = { failures };
  defineOptionalValue(entry, "openUntil", openUntil);
  defineOptionalValue(entry, "trialActive", trialActive);
  defineOptionalValue(entry, "cooldownMultiplier", cooldownMultiplier);
  defineOptionalValue(entry, "lastFailureAt", lastFailureAt);
  defineOptionalValue(entry, "lastFailureSource", lastFailureSource);
  defineOptionalValue(entry, "lastFailureReason", lastFailureReason);
  defineOptionalValue(entry, "lastSuccessAt", lastSuccessAt);
  defineOptionalValue(entry, "lastSuccessSource", lastSuccessSource);
  return entry;
}

export function getCircuitState(
  state: ReliabilityState,
  model: string,
  now: number,
  config: ReliabilityConfig | undefined,
): CircuitState {
  const resolved = resolveReliabilityConfig(config);
  const record = state.models[model];
  const failures = pruneFailures(record?.failures ?? [], now, resolved.windowMinutes);
  const openUntil = record?.openUntil;
  const circuit: CircuitState = {
    open: openUntil !== undefined && openUntil !== 0 && openUntil > now,
    halfOpen: openUntil !== undefined && openUntil !== 0 && openUntil <= now && (record === undefined || record.trialActive !== true),
    trialActive: record !== undefined && record.trialActive === true,
    recentFailures: failures.length,
  };
  defineOptionalValue(circuit, "openUntil", openUntil);
  return circuit;
}

function boundRuntimeAllowanceObservation(
  allowanceExhaustion: FailureObservation | undefined,
  model: string,
  source: string,
  now: number,
): FailureObservation | undefined {
  // A diagnostic alone is never an instruction to impose an immediate cooldown.
  const normalizedObservation = allowanceExhaustion && isNormalizedFailureObservation(allowanceExhaustion, { now })
    ? allowanceExhaustion : undefined;
  const scopeKind: unknown = normalizedObservation?.scope.kind;
  return normalizedObservation !== undefined
    && source === "agent_settled"
    && (normalizedObservation.category === "allowance_exhausted" || normalizedObservation.category === "billing_denied")
    && normalizedObservation.source === "runtime"
    && normalizedObservation.modelKey === model
    && scopeKind === "model"
    && normalizedObservation.scope.modelKey === model
    ? normalizedObservation : undefined;
}

export function recordModelFailure(
  state: ReliabilityState,
  model: string,
  config: ReliabilityConfig | undefined,
  now: number,
  source: string,
  reason: string,
  _observation?: FailureObservation,
  allowanceExhaustion?: FailureObservation,
): ReliabilityState {
  const resolved = resolveReliabilityConfig(config);
  if (!resolved.enabled) return state;

  const current = state.models[model] ?? { failures: [] };
  const boundAllowanceObservation = boundRuntimeAllowanceObservation(allowanceExhaustion, model, source, now);
  const wasTrial = current.trialActive === true;
  const multiplier = wasTrial ? (current.cooldownMultiplier ?? 1) * 2 : (current.cooldownMultiplier ?? 1);
  const cooldownMs = resolved.cooldownMinutes * 60_000 * multiplier;
  const failures = [...pruneFailures(current.failures, now, resolved.windowMinutes), now];
  const preserveActiveAllowanceMarker = hasActiveAllowanceCooldown(state, model, now);
  const allowanceCooldownUntil = boundAllowanceObservation && resolved.cooldownOnAllowanceExhausted
    ? Math.max(current.openUntil ?? 0, now + cooldownMs, trustedAllowanceRetryAt(boundAllowanceObservation, now) ?? 0)
    : undefined;
  const openUntil = allowanceCooldownUntil !== undefined
    ? allowanceCooldownUntil
    : wasTrial || failures.length >= resolved.failureThreshold
      ? preserveActiveAllowanceMarker ? Math.max(current.openUntil ?? 0, now + cooldownMs) : now + cooldownMs
      : current.openUntil;
  const storedReason = boundAllowanceObservation && allowanceCooldownUntil !== undefined
    ? `${boundAllowanceObservation.category}:${boundAllowanceObservation.categoryEvidence}:model-only`
    : preserveActiveAllowanceMarker ? current.lastFailureReason : reason;

  const entry: ReliabilityRecord = {
    ...current,
    failures,
    trialActive: false,
    lastFailureAt: now,
    lastFailureSource: source,
  };
  defineOptionalValue(entry, "openUntil", openUntil);
  defineOptionalValue(entry, "cooldownMultiplier", wasTrial ? multiplier : current.cooldownMultiplier);
  defineOptionalValue(entry, "lastFailureReason", storedReason);
  return {
    ...state,
    models: {
      ...state.models,
      [model]: entry,
    },
  };
}

const MAX_ALLOWANCE_RETRY_HINT_MS = 24 * 60 * 60 * 1000;

function trustedAllowanceRetryAt(observation: FailureObservation, now: number): number | undefined {
  const retryAt = observation.retryAt;
  if (retryAt === undefined || !Number.isSafeInteger(retryAt) || retryAt <= now
    || retryAt - now > MAX_ALLOWANCE_RETRY_HINT_MS) return undefined;
  return retryAt;
}

export function recordModelSuccess(
  state: ReliabilityState,
  model: string,
  now: number,
  source: string,
): ReliabilityState {
  const current = state.models[model];
  if (!current) {
    return {
      ...state,
      models: {
        ...state.models,
        [model]: {
          failures: [],
          lastSuccessAt: now,
          lastSuccessSource: source,
        },
      },
    };
  }

  const entry: ReliabilityRecord = {
    ...current,
    failures: [],
    trialActive: false,
    lastSuccessAt: now,
    lastSuccessSource: source,
  };
  defineOptionalValue(entry, "openUntil", undefined);
  defineOptionalValue(entry, "cooldownMultiplier", undefined);
  return {
    ...state,
    models: {
      ...state.models,
      [model]: entry,
    },
  };
}

export function beginTrial(
  state: ReliabilityState,
  model: string,
): ReliabilityState {
  const current = state.models[model];
  if (current === undefined || current.trialActive === true) return state;
  return {
    ...state,
    models: {
      ...state.models,
      [model]: {
        ...current,
        trialActive: true,
      },
    },
  };
}

/** Release a half-open trial without treating cancellation as success or failure. */
export function abandonTrial(
  state: ReliabilityState,
  model: string,
): ReliabilityState {
  const current = state.models[model];
  if (current === undefined || current.trialActive !== true) return state;
  return {
    ...state,
    models: {
      ...state.models,
      [model]: {
        ...current,
        trialActive: false,
      },
    },
  };
}

export function recordSetModelOutcome(
  state: ReliabilityState,
  modelKey: string,
  config: ReliabilityConfig | undefined,
  now: number,
  ok: boolean,
  reason: string,
): ReliabilityState {
  if (ok) return state;
  return recordModelFailure(state, modelKey, config, now, "setModel", reason);
}

export function reliabilityPath(cwd: string, configuredPath?: string): string {
  return resolveStoragePath(cwd, configuredPath, ".pi/bifrost-reliability.json");
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}

export function loadReliability(path: string): ReliabilityState {
  try {
    const parsed: unknown = readJsonFile(path);
    if (!isRecord(parsed) || parsed["version"] !== 1) {
      return emptyReliabilityState();
    }
    const modelsRaw: unknown = parsed["models"];
    if (typeof modelsRaw !== "object" || modelsRaw === null) {
      return emptyReliabilityState();
    }
    const models: Record<string, ReliabilityRecord> = {};
    for (const [key, raw] of Object.entries(modelsRaw)) {
      const normalized = normalizeRecord(raw);
      if (normalized !== undefined) models[key] = normalized;
    }
    return { version: 1, models };
  } catch (err) {
    console.error(`[bifrost] failed to load reliability state: ${errorText(err)}`);
    return emptyReliabilityState();
  }
}

export function saveReliability(path: string, state: ReliabilityState): boolean {
  let owner: ReturnType<typeof acquireReliabilitySourceFenceSync> | undefined;
  try {
    owner = acquireReliabilitySourceFenceSync(path);
    if (!reliabilitySourceFenceOwned(owner)) {
      console.error("[bifrost] reliability source lock ownership changed before save; no state was written, and the lock was left untouched.");
      return false;
    }
    writeJsonFile(path, state);
    return true;
  } catch (error) {
    console.error(error instanceof ReliabilitySourceFenceError && error.code === "contended"
      ? "[bifrost] reliability state write skipped because a source lock exists. Stop other writers; if the lock remains, follow the reliability lock recovery guide. Do not remove it based only on age or PID."
      : "[bifrost] reliability state could not be saved; check the state file and retry.");
    return false;
  } finally {
    if (owner) {
      try { releaseReliabilitySourceFence(owner); }
      catch { console.error("[bifrost] reliability source lock ownership changed; the lock was left untouched."); }
    }
  }
}

/** Presentation evidence derived by the reliability owner, not by the UI. */
export function reliabilityPolicyEvidence(enabled: boolean): Evidence {
  return { source: "reliability", status: enabled ? "available" : "disabled", facts: { enabled } };
}

export function modelV1Evidence(view: ReliabilityState, config: ReliabilityConfig | undefined, key: string, now: number): Evidence {
  if ((view.models[key]?.failures.length ?? 0) > 4096) return unavailable("model_v1", "input_limit");
  const circuit = getCircuitState(view, key, now, config);
  return { source: "model_v1", status: "available", facts: { paused: circuit.open, trialActive: circuit.trialActive, halfOpen: circuit.halfOpen, recentFailures: circuit.recentFailures,
    ...(circuit.openUntil === undefined ? {} : { openUntil: circuit.openUntil }) } };
}
