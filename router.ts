import { types as nodeTypes } from "node:util";
import { validateConfig, type BifrostConfig } from "./config.ts";
import { buildRouteDecisionSummary, createPipelineFromCompiledRules, type ClassificationResult, type RouteDecisionSummary } from "./classification-pipeline.ts";
import { compileRule, type CompiledRule, type RouteRule } from "./modules/rules/compiled.ts";
import type { ClassificationJudgment, TierCriterion } from "./classifier-backends.ts";
import { parseInlineOverride } from "./inline-override.ts";
import { emptyReliabilityState, type ReliabilityConfig, type ReliabilityState } from "./reliability.ts";
import { resolveConfiguredTier, type RoutingHostContext, type RoutingModelBase } from "./routing.ts";
import { hasHardEconomicAdmission, validateEconomicSnapshot, type EconomicSnapshot } from "./economic-signals.ts";
import { inspectEconomicComposition, type ComposedEconomicPolicy } from "./economic-composition.ts";
import { MAX_DIMOUT_ALTERNATIVES, MAX_DIMOUT_RULES, type DimoutPolicy } from "./modules/dimout/configuration.ts";
import { validateEconomicEvidenceSnapshot } from "./modules/economics/snapshot-validation.ts";
import { affinityObservationEnabled } from "./modules/affinity/mode.ts";
import { observeAffinity, type AffinityAnchor } from "./modules/affinity/observation.ts";

export interface RouterModel {
  readonly provider: string;
  readonly id: string;
  readonly cost: {
    readonly input: number;
    readonly output: number;
  };
  readonly contextWindow: number;
  /** Mark host virtual entries so this physical-model resolver can exclude them. */
  readonly virtual?: boolean;
}

export interface RouterRegistrySnapshot {
  /** Inventory used only to explain exact references that are known but unavailable. */
  readonly knownModels: readonly RouterModel[];
  /** Required availability snapshot; both exact and fuzzy routing select only these entries. */
  readonly availableModels: readonly RouterModel[];
}

export interface RouterEconomicSnapshot {
  readonly policy: ComposedEconomicPolicy;
  readonly snapshot: EconomicSnapshot;
}

export type RouterReliabilityConfig = Pick<ReliabilityConfig,
  "enabled" | "failureThreshold" | "windowMinutes" | "cooldownMinutes">;

type RouterConfigSnapshot = Omit<Pick<BifrostConfig,
  "schemaVersion" | "tierPolicies" | "default" | "strategy" | "categoryStrategies" | "models" | "rules" | "classifier" | "reliability" | "affinity" | "routingScope">,
"reliability"> & { readonly reliability?: RouterReliabilityConfig };

export interface RouterAffinitySnapshot {
  readonly targetOrigin?: string;
  readonly anchor?: AffinityAnchor;
}

export interface RouterSnapshot {
  /** Supported routing subset. Economic policy/state lives in `economic`. */
  readonly config: RouterConfigSnapshot;
  readonly registry: RouterRegistrySnapshot;
  readonly now: number;
  readonly reliabilityState?: ReliabilityState;
  readonly economic?: RouterEconomicSnapshot;
  /** Optional, caller-owned anchor/origin. Required only when affinity is configured to observe. */
  readonly affinity?: RouterAffinitySnapshot;
}

export interface RouterClassifierPort {
  /** External classification transport. It is never called without an explicit grant. */
  classify(input: {
    readonly prompt: string;
    readonly tiers: readonly string[];
    /** Only explicitly configured criteria for requested tiers; empty means none. */
    readonly criteria: Readonly<Record<string, TierCriterion>>;
  }, signal?: AbortSignal): Promise<ClassificationJudgment | undefined>;
}

export interface RouterOptions {
  /** Both this grant and a supplied classifier port are required for external calls. */
  readonly networkClassifierGrant?: true;
  readonly networkClassifier?: RouterClassifierPort;
  readonly classifierTimeoutMs?: number;
  /** Optional route-local RNG; omission preserves the routing engine's Math.random behavior. */
  readonly random?: () => number;
}

export interface RouterResolveRequest {
  readonly prompt: string;
  readonly signal?: AbortSignal;
  readonly forcedTier?: string;
  /** Per-resolution override; otherwise the factory's optional RNG is used. */
  readonly random?: () => number;
}

export type RouterResolveResult =
  | { readonly version: 1; readonly status: "aborted"; readonly asOf: number }
  | {
    readonly version: 1;
    readonly status: "completed";
    /** Snapshot time only. Recreate/revalidate before any real dispatch. */
    readonly asOf: number;
    readonly decision: RouteDecisionSummary;
    /** Exact pool references present in knownModels but absent from availableModels. */
    readonly knownUnavailableModels: readonly string[];
  };

export interface Router {
  /**
   * Advisory resolution only. Before actual dispatch, refresh registry/config/
   * reliability/economic inputs, create a new router, and resolve again.
   */
  readonly resolve: (request: RouterResolveRequest) => Promise<RouterResolveResult>;
}

const MAX_PROMPT_CHARS = 16_384;
const DEFAULT_CLASSIFIER_TIMEOUT_MS = 5_000;
const MAX_CLASSIFIER_TIMEOUT_MS = 60_000;
const MAX_ID_LENGTH = 256;
const MAX_EPOCH = 8.64e15;

interface InternalRegistry {
  readonly find: (provider: string, modelId: string) => RoutingModelBase | undefined;
  readonly getAvailable: () => RoutingModelBase[];
  readonly knownUnavailable: (decision: RouteDecisionSummary) => readonly string[];
}

function safeId(value: unknown, max = MAX_ID_LENGTH): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
  if (!isRecordValue(value)) return false;
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function nullRecord<V>(): Record<string, V> {
  const record: Record<string, V> = {};
  Object.setPrototypeOf(record, null);
  return record;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  if (signal === undefined) return false;
  return signal.aborted;
}

function isClassifyMethod(value: unknown): value is RouterClassifierPort["classify"] {
  return typeof value === "function";
}

function isRandomFunction(value: unknown): value is () => number {
  return typeof value === "function";
}

function isDataSchema(value: unknown): value is DataSchema {
  return value === null || isRecordValue(value);
}

function modelKey(model: Pick<RouterModel, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

function validModelFields(model: unknown): boolean {
  if (!isRecordValue(model)) return false;
  const provider: unknown = model["provider"];
  const id: unknown = model["id"];
  const cost: unknown = model["cost"];
  const contextWindow: unknown = model["contextWindow"];
  const virtual: unknown = model["virtual"];
  if (!isRecordValue(cost)) return false;
  const costInput: unknown = cost["input"];
  const costOutput: unknown = cost["output"];
  return safeId(provider) && !provider.includes("/")
    && safeId(id) && typeof costInput === "number" && Number.isFinite(costInput) && costInput >= 0
    && typeof costOutput === "number" && Number.isFinite(costOutput) && costOutput >= 0
    && typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0
    && (virtual === undefined || typeof virtual === "boolean");
}

function assertValidModel(model: unknown): void {
  if (!validModelFields(model)) throw new Error("Invalid router model snapshot.");
}

function internalModel(model: RouterModel): RoutingModelBase {
  // The resolver reads only these fields. The host transport model is never
  // accepted or returned by the public API.
  return {
    provider: model.provider,
    id: model.id,
    cost: { input: model.cost.input, output: model.cost.output },
    contextWindow: model.contextWindow,
  };
}

interface DataObjectSchema { readonly [key: string]: DataSchema }
type DataSchema = DataObjectSchema | { readonly array: DataSchema; readonly limit?: number }
  | { readonly map: DataSchema; readonly limit?: number } | { readonly oneOf: readonly DataSchema[] } | null;

function invalidSnapshot(): never {
  throw new Error("Invalid router snapshot data.");
}

function ownRecord(value: unknown, limit = Infinity): Record<string, unknown> {
  if (typeof value !== "object" || value === null) return invalidSnapshot();
  if (nodeTypes.isProxy(value)) return invalidSnapshot();
  if (Array.isArray(value)) return invalidSnapshot();
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return invalidSnapshot();
    const keys = Reflect.ownKeys(value);
    if (keys.length > limit) return invalidSnapshot();
    const result: Record<string, unknown> = nullRecord();
    for (const key of keys) {
      if (typeof key !== "string") return invalidSnapshot();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) return invalidSnapshot();
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return invalidSnapshot();
  }
}

function ownArray(value: unknown, limit = Infinity): unknown[] {
  if (nodeTypes.isProxy(value)) return invalidSnapshot();
  if (!Array.isArray(value)) return invalidSnapshot();
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return invalidSnapshot();
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    if (!lengthDescriptor || !("value" in lengthDescriptor)) return invalidSnapshot();
    const lengthRaw: unknown = lengthDescriptor.value;
    if (typeof lengthRaw !== "number" || !Number.isSafeInteger(lengthRaw) || lengthRaw < 0) return invalidSnapshot();
    const length = lengthRaw;
    if (length > limit) return invalidSnapshot();
    for (const key of Reflect.ownKeys(value)) {
      if (key === "length") continue;
      if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/u.test(key)) return invalidSnapshot();
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index >= length || index >= 0xffff_ffff || String(index) !== key) {
        return invalidSnapshot();
      }
    }
    const copy: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) return invalidSnapshot();
      copy.push(descriptor.value);
    }
    return copy;
  } catch {
    return invalidSnapshot();
  }
}

function normalizeData(value: unknown, schema: DataSchema): unknown {
  if (value === undefined) return undefined;
  if (schema === null) {
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    return invalidSnapshot();
  }
  const oneOfRaw: unknown = Reflect.get(schema, "oneOf");
  if (Array.isArray(oneOfRaw)) {
    for (const option of oneOfRaw) {
      if (!isDataSchema(option)) continue;
      try { return normalizeData(value, option); } catch { /* try the next declared shape */ }
    }
    return invalidSnapshot();
  }
  const limit = "limit" in schema && typeof schema.limit === "number" ? schema.limit : undefined;
  if ("array" in schema) return ownArray(value, limit).map((entry) => normalizeData(entry, schema.array));
  if ("map" in schema) {
    const source = ownRecord(value, limit);
    const result: Record<string, unknown> = nullRecord();
    for (const key of Object.keys(source)) result[key] = normalizeData(source[key], schema.map);
    return result;
  }
  const source = ownRecord(value);
  if (!isRecordValue(schema)) return invalidSnapshot();
  const allowed: Record<string, unknown> = schema;
  for (const key of Object.keys(source)) if (!Object.hasOwn(allowed, key)) return invalidSnapshot();
  const result: Record<string, unknown> = nullRecord();
  for (const key of Object.keys(source)) {
    const allowedSchema: unknown = allowed[key];
    if (!isDataSchema(allowedSchema)) return invalidSnapshot();
    result[key] = normalizeData(source[key], allowedSchema);
  }
  return result;
}

const scalar: DataSchema = null;
const stringArray: DataSchema = { array: scalar };
const modelTier: DataSchema = { oneOf: [scalar, stringArray] };
const classifierModel: DataSchema = { oneOf: [scalar, stringArray] };
const criterion: DataSchema = { oneOf: [scalar, { what: scalar, notFor: scalar, examples: stringArray }] };
const modelSnapshotSchema: DataSchema = {
  provider: scalar, id: scalar, cost: { input: scalar, output: scalar }, contextWindow: scalar, virtual: scalar,
};
const economicScopeSchema: DataSchema = {
  kind: scalar, model: scalar, provider: scalar, accountRef: scalar, epoch: scalar,
};
const economicWindowSchema: DataSchema = {
  id: scalar, period: { id: scalar, sequence: scalar }, unit: scalar, currency: scalar,
  remaining: scalar, limit: scalar, resetsAt: scalar,
};
const economicSignalSchema: DataSchema = {
  sourceId: scalar, scopeRef: scalar, billing: scalar, observedAt: scalar, expiresAt: scalar,
  revision: scalar, windows: { array: economicWindowSchema },
};
const reserveRuleSchema: DataSchema = {
  id: scalar, scopeRef: scalar, windowId: scalar, reserveRatio: scalar, unknown: scalar,
};
const routerSnapshotSchema: DataSchema = {
  config: {
    schemaVersion: scalar, tierPolicies: { map: { fallbackTiers: stringArray } }, default: scalar, strategy: scalar,
    categoryStrategies: { map: scalar }, models: { map: modelTier },
    rules: { array: { pattern: scalar, model: scalar } },
    classifier: {
      enabled: scalar, backend: scalar, totalTimeoutMs: scalar, model: classifierModel, endpoint: scalar,
      method: scalar, systemPrompt: scalar, maxTokens: scalar, temperature: scalar, fallbackToRegex: scalar,
      criteria: { map: criterion }, typesafe: {
        model: scalar, endpoint: scalar, timeoutMs: scalar, maxAttempts: scalar, debug: scalar, metrics: { enabled: scalar },
      }, piNative: { model: scalar, timeoutMs: scalar, maxAttempts: scalar, metrics: { enabled: scalar } },
      minConfidence: scalar, fallback: scalar,
    },
    reliability: {
      enabled: scalar, stateVersion: scalar, observations: { enabled: scalar }, path: scalar,
      failureThreshold: scalar, windowMinutes: scalar, cooldownMinutes: scalar,
      cooldownOnAllowanceExhausted: scalar,
      allowanceCooldownScope: scalar,
      retryOnAllowanceExhausted: scalar,
    },
    affinity: { mode: scalar, providerAdvisory: scalar },
    routingScope: {
      providers: stringArray,
      tiers: { map: { providers: stringArray } },
    },
  },
  registry: { knownModels: { array: modelSnapshotSchema }, availableModels: { array: modelSnapshotSchema } },
  now: scalar,
  reliabilityState: { version: scalar, models: { map: {
    failures: { array: scalar }, openUntil: scalar, trialActive: scalar, cooldownMultiplier: scalar,
    lastFailureAt: scalar, lastFailureSource: scalar, lastFailureReason: scalar,
    lastSuccessAt: scalar, lastSuccessSource: scalar,
  } } },
  economic: {
    policy: {
      mode: scalar, scopes: { map: economicScopeSchema },
      sources: { array: { id: scalar, scopeRef: scalar, authority: scalar } },
      sourceOrder: { map: stringArray }, admission: { array: reserveRuleSchema },
      preference: { billingClass: scalar }, tierOverrides: { map: { map: { reserveRatio: scalar, unknown: scalar } } },
      observations: { array: economicSignalSchema },
      dimout: { enabled: scalar, mode: scalar, tiers: { limit: MAX_DIMOUT_RULES, map: {
        scopeRef: scalar, windowId: scalar, alternatives: { array: scalar, limit: MAX_DIMOUT_ALTERNATIVES },
        allowSameScope: scalar,
        remainingRatioAtOrBelow: scalar, minimumAuthority: scalar, maxAgeMs: scalar,
      } } },
    },
    snapshot: {
      revision: scalar, signals: { array: economicSignalSchema },
      watermarks: { array: { sourceId: scalar, scopeRef: scalar, windowId: scalar, periodId: scalar, periodSequence: scalar, revision: scalar } },
    },
  },
  affinity: { targetOrigin: scalar, anchor: { modelKey: scalar, provider: scalar, lastSuccessfulDispatchAt: scalar } },
};

function freezeTree<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  const children: unknown[] = Object.values(value);
  for (const child of children) freezeTree(child);
  return Object.freeze(value);
}

function isRouterSnapshotShape(value: unknown): value is RouterSnapshot {
  if (!isRecordValue(value)) return false;
  const config: unknown = value["config"];
  const registry: unknown = value["registry"];
  const now: unknown = value["now"];
  if (!isRecordValue(config) || !isRecordValue(registry) || typeof now !== "number") return false;
  return Array.isArray(registry["knownModels"]) && Array.isArray(registry["availableModels"]);
}

function normalizeSnapshot(snapshot: unknown): RouterSnapshot {
  try {
    const normalized: unknown = normalizeData(snapshot, routerSnapshotSchema);
    if (!isRouterSnapshotShape(normalized)) throw new Error("Invalid router snapshot data.");
    return freezeTree(normalized);
  } catch {
    throw new Error("Invalid router snapshot data.");
  }
}

function buildRegistry(snapshot: RouterRegistrySnapshot): InternalRegistry {
  const known = new Map<string, RoutingModelBase>();
  for (const model of snapshot.knownModels) {
    assertValidModel(model);
    if (model.virtual === true) continue;
    const key = modelKey(model);
    if (known.has(key)) throw new Error("Duplicate model in router registry snapshot.");
    known.set(key, internalModel(model));
  }
  const available: RoutingModelBase[] = [];
  const availableKeys = new Set<string>();
  const availableByKey = new Map<string, RoutingModelBase>();
  for (const model of snapshot.availableModels) {
    assertValidModel(model);
    if (model.virtual === true) continue;
    const key = modelKey(model);
    const knownModel = known.get(key);
    if (!knownModel || availableKeys.has(key)) throw new Error("Inconsistent router registry snapshot.");
    if (knownModel.cost.input !== model.cost.input
      || knownModel.cost.output !== model.cost.output
      || knownModel.contextWindow !== model.contextWindow) {
      throw new Error("Inconsistent router model metadata.");
    }
    availableKeys.add(key);
    availableByKey.set(key, knownModel);
    available.push(knownModel);
  }
  return {
    find: (provider, modelId) => availableByKey.get(`${provider}/${modelId}`),
    getAvailable: () => [...available],
    knownUnavailable: (decision) => {
      const pools = decision.attempted ?? [decision.requested, decision.fallback].filter((pool) => pool !== undefined);
      const unavailable = new Set<string>();
      for (const pool of pools) {
        for (const pattern of pool.patterns) {
          if (!pattern.includes("/")) continue;
          const knownModel = known.get(pattern);
          if (knownModel && !availableKeys.has(pattern)) unavailable.add(pattern);
        }
      }
      return [...unavailable];
    },
  };
}

function validEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH;
}

function plainOwnDataRecord(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> | undefined {
  if (!isPlainRecordValue(value)) return undefined;
  const record = value;
  try {
    for (const key of Reflect.ownKeys(record)) {
      if (typeof key !== "string" || !allowedKeys.includes(key)) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (!descriptor || !("value" in descriptor)) return undefined;
    }
    return record;
  } catch {
    return undefined;
  }
}

function checkedAffinitySnapshot(value: RouterAffinitySnapshot, now: number): RouterAffinitySnapshot {
  const record = plainOwnDataRecord(value, ["targetOrigin", "anchor"]);
  if (!record) throw new Error("Invalid router affinity snapshot.");
  const targetOrigin: unknown = record["targetOrigin"];
  const origins: readonly string[] = [
    "automatic", "explicit_tier", "explicit_model", "pinned", "off", "direct", "continuation", "retry",
  ];
  if (targetOrigin !== undefined && (typeof targetOrigin !== "string" || !origins.includes(targetOrigin))) {
    throw new Error("Invalid router affinity snapshot.");
  }
  const rawAnchor: unknown = record["anchor"];
  if (rawAnchor === undefined) {
    return (targetOrigin !== undefined ? { targetOrigin } : {});
  }
  const anchor = plainOwnDataRecord(rawAnchor, ["modelKey", "provider", "lastSuccessfulDispatchAt"]);
  const anchorModelKey: unknown = anchor?.["modelKey"];
  const anchorProvider: unknown = anchor?.["provider"];
  const anchorAt: unknown = anchor?.["lastSuccessfulDispatchAt"];
  if (typeof anchorModelKey !== "string" || typeof anchorProvider !== "string"
    || !validEpoch(anchorAt)) {
    throw new Error("Invalid router affinity snapshot.");
  }
  const normalizedAnchor: AffinityAnchor = {
    modelKey: anchorModelKey,
    provider: anchorProvider,
    lastSuccessfulDispatchAt: anchorAt,
  };
  try {
    // Reuse the production validator against sanitized own data before any
    // optional classifier port can be invoked by resolve().
    observeAffinity({
      targetOrigin: "automatic",
      eligibleModelKeys: [],
      anchor: normalizedAnchor,
      snapshotAsOf: now,
    });
  } catch {
    throw new Error("Invalid router affinity snapshot.");
  }
  return {
    ...(targetOrigin !== undefined ? { targetOrigin } : {}),
    anchor: normalizedAnchor,
  };
}

function sanitizedFailureTimes(values: unknown[], now: number): number[] | undefined {
  const failures: number[] = [];
  for (const time of values) {
    if (!validEpoch(time) || time > now) return undefined;
    failures.push(time);
  }
  return failures;
}

function sanitizedReliabilityRecord(raw: unknown, now: number): ReliabilityState["models"][string] | undefined {
  if (!isPlainRecordValue(raw)) return undefined;
  const failuresRaw: unknown = raw["failures"];
  const openUntil: unknown = raw["openUntil"];
  const trialActive: unknown = raw["trialActive"];
  const cooldownMultiplier: unknown = raw["cooldownMultiplier"];
  const lastFailureAt: unknown = raw["lastFailureAt"];
  const lastSuccessAt: unknown = raw["lastSuccessAt"];
  if (!Array.isArray(failuresRaw)) return undefined;
  const failures = sanitizedFailureTimes(failuresRaw, now);
  if (failures === undefined) return undefined;
  const openUntilValue = validEpoch(openUntil) ? openUntil : undefined;
  const trialActiveValue = typeof trialActive === "boolean" ? trialActive : undefined;
  const cooldownMultiplierValue = typeof cooldownMultiplier === "number" && Number.isFinite(cooldownMultiplier) && cooldownMultiplier > 0 ? cooldownMultiplier : undefined;
  const lastFailureAtValue = validEpoch(lastFailureAt) && lastFailureAt <= now ? lastFailureAt : undefined;
  const lastSuccessAtValue = validEpoch(lastSuccessAt) && lastSuccessAt <= now ? lastSuccessAt : undefined;
  if (openUntil !== undefined && openUntilValue === undefined
    || trialActive !== undefined && trialActiveValue === undefined
    || cooldownMultiplier !== undefined && cooldownMultiplierValue === undefined
    || lastFailureAt !== undefined && lastFailureAtValue === undefined
    || lastSuccessAt !== undefined && lastSuccessAtValue === undefined) {
    return undefined;
  }
  return {
    failures,
    ...(openUntilValue !== undefined ? { openUntil: openUntilValue } : {}),
    ...(trialActiveValue !== undefined ? { trialActive: trialActiveValue } : {}),
    ...(cooldownMultiplierValue !== undefined ? { cooldownMultiplier: cooldownMultiplierValue } : {}),
    ...(lastFailureAtValue !== undefined ? { lastFailureAt: lastFailureAtValue } : {}),
    ...(lastSuccessAtValue !== undefined ? { lastSuccessAt: lastSuccessAtValue } : {}),
  };
}

function sanitizedReliabilityState(value: unknown, now: number): ReliabilityState {
  if (value === undefined) return emptyReliabilityState();
  if (!isPlainRecordValue(value) || value["version"] !== 1) {
    throw new Error("Invalid router reliability snapshot.");
  }
  const modelsRaw: unknown = value["models"];
  if (!isPlainRecordValue(modelsRaw)) {
    throw new Error("Invalid router reliability snapshot.");
  }
  const models: ReliabilityState["models"] = nullRecord();
  for (const [key, raw] of Object.entries(modelsRaw)) {
    if (!safeId(key)) throw new Error("Invalid router reliability snapshot.");
    const record = sanitizedReliabilityRecord(raw, now);
    if (record === undefined) throw new Error("Invalid router reliability snapshot.");
    models[key] = record;
  }
  return { version: 1, models };
}

function registryContext(registry: InternalRegistry): RoutingHostContext {
  return { modelRegistry: registry };
}

function isValidJudgment(value: unknown, tiers: readonly string[]): value is ClassificationJudgment {
  if (!isRecordValue(value)) return false;
  const tier: unknown = value["tier"];
  const backend: unknown = value["backend"];
  const model: unknown = value["model"];
  const confidence: unknown = value["confidence"];
  return typeof tier === "string" && tiers.includes(tier)
    && safeId(backend, 128)
    && (model === undefined || safeId(model, 256))
    && (confidence === undefined || typeof confidence === "number" && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1);
}

function classifierTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_CLASSIFIER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_CLASSIFIER_TIMEOUT_MS) {
    throw new Error("Invalid router classifier timeout.");
  }
  return timeout;
}

function classifierMethod(value: unknown): { readonly receiver: object; readonly method: RouterClassifierPort["classify"] } {
  if (typeof value !== "object" || value === null || nodeTypes.isProxy(value)) throw new Error("Invalid router options.");
  try {
    let current: object | null = value;
    while (current !== null && current !== Object.prototype) {
      if (nodeTypes.isProxy(current)) throw new Error("Invalid router options.");
      const descriptor = Object.getOwnPropertyDescriptor(current, "classify");
      if (descriptor) {
        const method: unknown = "value" in descriptor ? descriptor.value : undefined;
        if (!isClassifyMethod(method)) throw new Error("Invalid router options.");
        return { receiver: value, method };
      }
      const next: unknown = Object.getPrototypeOf(current);
      current = (typeof next === "object" && next !== null) || typeof next === "function" ? next : null;
    }
  } catch {
    throw new Error("Invalid router options.");
  }
  throw new Error("Invalid router options.");
}

function captureRouterOptions(value: unknown): Readonly<RouterOptions> {
  const input = ownRecord(value);
  const allowed = new Set(["networkClassifierGrant", "networkClassifier", "classifierTimeoutMs", "random"]);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw new Error("Invalid router options.");
  const grant: unknown = input["networkClassifierGrant"];
  const timeout: unknown = input["classifierTimeoutMs"];
  const random: unknown = input["random"];
  if (grant !== undefined && grant !== true || timeout !== undefined && typeof timeout !== "number"
    || random !== undefined && typeof random !== "function") throw new Error("Invalid router options.");
  const timeoutValue = typeof timeout === "number" ? timeout : undefined;
  const randomValue = isRandomFunction(random) ? random : undefined;
  let port: RouterClassifierPort | undefined;
  const networkClassifier: unknown = input["networkClassifier"];
  if (networkClassifier !== undefined) {
    const capability = classifierMethod(networkClassifier);
    port = Object.freeze({ classify: capability.method.bind(capability.receiver) });
  }
  return Object.freeze({
    ...(grant === true ? { networkClassifierGrant: true as const } : {}),
    ...(port ? { networkClassifier: port } : {}),
    ...(timeoutValue !== undefined ? { classifierTimeoutMs: timeoutValue } : {}),
    ...(randomValue !== undefined ? { random: randomValue } : {}),
  });
}

function criterionFromRecord(value: unknown): TierCriterion {
  if (!isPlainRecordValue(value)) {
    throw new Error("Invalid router classifier criterion.");
  }
  const record = value;
  const what: unknown = record["what"];
  const notFor: unknown = record["notFor"];
  const examples: unknown = record["examples"];
  if (Object.keys(record).some((key) => !["what", "notFor", "examples"].includes(key))
    || typeof what !== "string" || what.trim().length === 0 || what.length > 4096
    || notFor !== undefined && (typeof notFor !== "string" || notFor.length > 4096)
    || examples !== undefined && (!Array.isArray(examples) || examples.length > 16
      || !examples.every((example: unknown) => typeof example === "string" && example.length <= 2048))) {
    throw new Error("Invalid router classifier criterion.");
  }
  const exampleStrings: string[] = Array.isArray(examples)
    ? examples.filter((example: unknown): example is string => typeof example === "string")
    : [];
  return {
    what,
    ...(typeof notFor === "string" ? { notFor } : {}),
    ...(examples !== undefined ? { examples: exampleStrings } : {}),
  };
}

function configuredCriteria(config: BifrostConfig, tiers: readonly string[]): Readonly<Record<string, TierCriterion>> {
  const configured = config.classifier?.criteria;
  if (!configured || typeof configured !== "object" || Array.isArray(configured)) return Object.freeze({});
  const criteria: Record<string, TierCriterion> = {};
  for (const tier of tiers) {
    if (!Object.hasOwn(configured, tier)) continue;
    const value: unknown = configured[tier];
    if (typeof value === "string") {
      if (value.trim().length === 0 || value.length > 4096) throw new Error("Invalid router classifier criterion.");
      criteria[tier] = value;
      continue;
    }
    criteria[tier] = criterionFromRecord(value);
  }
  return Object.freeze(criteria);
}

function createClassifier(
  config: BifrostConfig,
  options: Readonly<RouterOptions>,
): ((prompt: string, tiers: readonly string[], signal?: AbortSignal) => Promise<ClassificationJudgment | undefined>) | undefined {
  const port = options.networkClassifier;
  if (!port || options.networkClassifierGrant !== true || config.classifier?.enabled !== true) return undefined;
  const timeoutMs = classifierTimeout(options.classifierTimeoutMs);
  const criteriaByTier = configuredCriteria(config, Object.keys(config.models ?? {}));
  return async (prompt, tiers, callerSignal) => {
    if (isAborted(callerSignal)) return undefined;
    const controller = new AbortController();
    let cancelPending: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<undefined>((resolve) => {
      cancelPending = () => resolve(undefined);
    });
    const onAbort = () => {
      controller.abort();
      cancelPending?.();
    };
    try {
      callerSignal?.addEventListener("abort", onAbort, { once: true });
      if (isAborted(callerSignal)) onAbort();
      const timedOut = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, timeoutMs);
      });
      const selectedCriteria: Record<string, TierCriterion> = {};
      for (const tier of tiers) {
        const criterion = criteriaByTier[tier];
        if (criterion !== undefined) selectedCriteria[tier] = criterion;
      }
      const response = port.classify({
        prompt: prompt.slice(0, MAX_PROMPT_CHARS),
        tiers,
        criteria: Object.freeze(selectedCriteria),
      }, controller.signal);
      const judgment = await Promise.race([response, timedOut, cancelled]);
      if (isAborted(callerSignal) || controller.signal.aborted || !isValidJudgment(judgment, tiers)) return undefined;
      const minConfidence = config.classifier?.minConfidence;
      if (minConfidence !== undefined && (judgment.confidence === undefined || judgment.confidence < minConfidence)) return undefined;
      return {
        tier: judgment.tier,
        backend: judgment.backend,
        ...(judgment.model !== undefined ? { model: judgment.model } : {}),
        ...(judgment.confidence !== undefined ? { confidence: judgment.confidence } : {}),
      };
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onAbort);
    }
  };
}

function checkSnapshot(snapshot: RouterSnapshot): DimoutPolicy | undefined {
  if (!Number.isSafeInteger(snapshot.now) || snapshot.now < 0 || snapshot.now > MAX_EPOCH) {
    throw new Error("Invalid router snapshot clock.");
  }
  let configIssues;
  const supportedConfigKeys = new Set([
    "schemaVersion", "tierPolicies", "default", "strategy", "categoryStrategies",
    "models", "rules", "classifier", "reliability", "affinity", "routingScope",
  ]);
  if (Object.keys(snapshot.config).some((key) => !supportedConfigKeys.has(key))) {
    throw new Error("Unsupported router config fields.");
  }
  const reliability = snapshot.config.reliability as unknown;
  if (reliability !== undefined) {
    const plain = isPlainRecordValue(reliability);
    const supportedReliabilityKeys = new Set(["enabled", "failureThreshold", "windowMinutes", "cooldownMinutes"]);
    if (!plain || Object.keys(reliability).some((key) => !supportedReliabilityKeys.has(key))) {
      throw new Error("Unsupported router reliability controls.");
    }
  }
  const minConfidence = snapshot.config.classifier?.minConfidence;
  if (minConfidence !== undefined && (typeof minConfidence !== "number"
    || !Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1)) {
    throw new Error("Invalid router classifier minimum confidence.");
  }
  try {
    configIssues = validateConfig(snapshot.config);
  } catch {
    throw new Error("Invalid router config snapshot.");
  }
  if (configIssues.some((issue) => issue.severity === "error")) {
    throw new Error("Invalid router config snapshot.");
  }
  if (snapshot.affinity !== undefined && !affinityObservationEnabled(snapshot.config.affinity?.mode)) {
    throw new Error("Router affinity input requires affinity observation mode.");
  }
  if (snapshot.affinity !== undefined) checkedAffinitySnapshot(snapshot.affinity, snapshot.now);
  return snapshot.economic ? checkEconomicSnapshot(snapshot, snapshot.economic) : undefined;
}

function checkEconomicSnapshot(snapshot: RouterSnapshot, economic: RouterEconomicSnapshot): DimoutPolicy | undefined {
  const { policy, snapshot: facts } = economic;
  if (snapshot.config.schemaVersion === 3 && Object.hasOwn(policy.dimout?.tiers ?? {}, "description")) {
    throw new Error("Invalid router economic snapshot.");
  }
  const inspection = inspectEconomicComposition(policy, snapshot.config.models ?? {});
  if (inspection.invalidDimout || inspection.diagnostics.length
    || (inspection.dimout && (snapshot.config.schemaVersion ?? 1) < 2)) throw new Error("Invalid router economic snapshot.");
  const validateFacts = inspection.dimout ? validateEconomicEvidenceSnapshot : validateEconomicSnapshot;
  if (!validateFacts(facts, policy, snapshot.now).valid) throw new Error("Invalid router economic snapshot.");
  return inspection.dimout;
}

function sdkDimoutIntent(classification: ClassificationResult, config: RouterConfigSnapshot, origin?: string) {
  return classification.kind === "classified" && classification.source !== "inline"
    && Object.hasOwn(config.models ?? {}, classification.tier) && (origin === undefined || origin === "automatic")
    ? "automatic_classified_tier" : "bypass";
}

/** Create an experimental, resolve-only router over explicit read-only snapshots.
 * Results describe only those snapshots and never authorize a later dispatch. */
export function createRouterWithRuleCompiler(
  snapshot: RouterSnapshot,
  options: RouterOptions,
  compile: (rules: readonly RouteRule[]) => readonly CompiledRule[],
): Router {
  const normalized = normalizeSnapshot(snapshot);
  const dimout = checkSnapshot(normalized);
  const capturedOptions = captureRouterOptions(options);
  const now = normalized.now;
  const config = normalized.config;
  const registry = buildRegistry(normalized.registry);
  const reliabilityState = freezeTree(sanitizedReliabilityState(normalized.reliabilityState, now));
  const economic = normalized.economic;
  const affinity = normalized.affinity ? freezeTree(checkedAffinitySnapshot(normalized.affinity, now)) : undefined;
  const classifier = createClassifier(config, capturedOptions);
  const tiers = Object.keys(config.models ?? {});
  const pipeline = createPipelineFromCompiledRules({
    instrumentation: "none",
    cacheLookup: () => undefined,
    ...(classifier ? { classifyDirect: classifier } : {}),
    ...(config.classifier?.totalTimeoutMs !== undefined
      ? { totalTimeoutMs: config.classifier.totalTimeoutMs }
      : {}),
    classifierModels: [],
    classifyWithLLM: async () => undefined,
    regexRules: config.rules ?? [],
    defaultTier: config.default,
    tiers,
  }, compile(config.rules ?? []));

  return Object.freeze({
    resolve: async (request: RouterResolveRequest | null | undefined): Promise<RouterResolveResult> => {
      if (request === null || request === undefined || typeof request.prompt !== "string") throw new Error("Invalid router resolve request.");
      const prompt = request.prompt;
      const signal = request.signal;
      const forcedTier = request.forcedTier;
      const random = request.random;
      if (isAborted(signal)) return { version: 1, status: "aborted", asOf: now };
      if (forcedTier !== undefined && !Object.hasOwn(config.models ?? {}, forcedTier)) {
        throw new Error("Forced tier is not configured.");
      }
      const inline = forcedTier === undefined
        ? parseInlineOverride(prompt, config.models)
        : { forcedTier, promptText: prompt };
      let classification: ClassificationResult = inline.forcedTier !== undefined && inline.forcedTier.length > 0
        ? { kind: "classified", tier: inline.forcedTier, source: "inline" }
        : await pipeline.classify(inline.promptText, signal);
      if (isAborted(signal)) return { version: 1, status: "aborted", asOf: now };
      if (classification.kind === "unclassified" && hasHardEconomicAdmission(economic?.policy) && config.default !== undefined && config.default.length > 0) {
        classification = { kind: "fallback", tier: config.default };
      }
      if (classification.kind === "unclassified") {
        const decision = buildRouteDecisionSummary(classification);
        return { version: 1, status: "completed", asOf: now, decision, knownUnavailableModels: [] };
      }
      const resolved = resolveConfiguredTier(
        registryContext(registry),
        classification.tier,
        config,
        reliabilityState,
        config.reliability,
        now,
        economic && dimout ? {
          ...economic, dimout,
          dimoutIntent: sdkDimoutIntent(classification, config, affinity?.targetOrigin),
        } : economic,
        random ?? capturedOptions.random,
        {
          ...(affinity?.targetOrigin !== undefined ? { targetOrigin: affinity.targetOrigin } : {}),
          ...((forcedTier !== undefined || inline.forcedTier !== undefined) ? { intrinsicOrigin: "explicit_tier" } : {}),
          ...(affinity?.anchor ? { anchor: affinity.anchor } : {}),
        },
      );
      if (isAborted(signal)) return { version: 1, status: "aborted", asOf: now };
      const decision = buildRouteDecisionSummary(classification, resolved);
      return {
        version: 1,
        status: "completed",
        asOf: now,
        decision,
        knownUnavailableModels: registry.knownUnavailable(decision),
      };
    },
  });
}

/** Resolve-only SDK. Callers own regex execution safety. */
export function createRouter(snapshot: RouterSnapshot, options: RouterOptions = {}): Router {
  return createRouterWithRuleCompiler(snapshot, options, (rules) => {
    try { return rules.map(compileRule); }
    catch { throw new Error("Invalid router config snapshot."); }
  });
}
