import { resolveStoragePath, readJsonFile, writeJsonFile } from "./storage.ts";
import { CLASSIFIER_BACKEND_IDS, type ClassifierBackend } from "./classifier-backends.ts";
import type { BifrostConfig } from "./config.ts";

export type TypeSafeOutcome =
  | "success"
  | "missing_key"
  | "missing_catalog"
  | "unsupported"
  | "circuit_open"
  | "aborted"
  | "timeout"
  | "network"
  | "auth"
  | "rate_limited"
  | "http"
  | "invalid_response"
  | "low_confidence";

export interface TypeSafeObservation {
  readonly outcome: TypeSafeOutcome;
  readonly latencyMs: number;
  readonly attempts: number;
  readonly tier?: string | undefined;
  readonly confidence?: number | undefined;
  /** Resolved provider/model id when available. */
  readonly model?: string | undefined;
}

/** Metrics record only for direct backends (typesafe, pi-native), per their nested metrics.enabled. */
export function classifierMetricsEnabled(config: BifrostConfig, effectiveBackend: ClassifierBackend | undefined): boolean {
  if (effectiveBackend === CLASSIFIER_BACKEND_IDS.typesafe) return config.classifier?.typesafe?.metrics?.enabled ?? true;
  if (effectiveBackend === CLASSIFIER_BACKEND_IDS.piNative) return config.classifier?.piNative?.metrics?.enabled ?? true;
  return false;
}

export interface ClassifierMetricsState {
  readonly version: 1;
  readonly model: string;
  readonly total: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly tiers: Readonly<Record<string, number>>;
  readonly confidenceBands: Readonly<Record<string, number>>;
  readonly latencyBuckets: Readonly<Record<string, number>>;
  readonly totalLatencyMs: number;
  readonly totalAttempts: number;
  readonly lastObservedAt?: number | undefined;
}

export interface ClassifierMetricsIo {
  load(path: string): ClassifierMetricsState | undefined;
  save(path: string, state: ClassifierMetricsState): void;
}

const DEFAULT_IO: ClassifierMetricsIo = {
  // readJsonFile returns unvalidated JSON; normalizeState is the owning
  // boundary check (idempotent, and Store re-normalizes on load).
  load: (path) => {
    const value = readJsonFile(path);
    return value === undefined ? undefined : normalizeState(value);
  },
  save: writeJsonFile,
};

export interface ClassifierMetricsStoreOptions {
  readonly cwd: string;
  readonly path?: string;
  readonly enabled?: boolean;
  readonly io?: ClassifierMetricsIo;
  readonly now?: () => number;
}

function nonempty(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function emptyState(): ClassifierMetricsState {
  return {
    version: 1,
    model: "jev-1.13.0",
    total: 0,
    outcomes: {},
    tiers: {},
    confidenceBands: {},
    latencyBuckets: {},
    totalLatencyMs: 0,
    totalAttempts: 0,
  };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function counts(value: unknown): Record<string, number> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: [string, unknown][] = Object.entries(value);
  return Object.fromEntries(
    entries
      .filter(([key, item]) => key.length <= 100 && count(item) > 0)
      .map(([key, item]) => [key, count(item)]),
  );
}

function stateRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function normalizeState(value: unknown): ClassifierMetricsState {
  if (!stateRecord(value) || value["version"] !== 1 || typeof value["model"] !== "string" || !value["model"] || value["model"].length > 200) return emptyState();
  return {
    version: 1,
    model: value["model"],
    total: count(value["total"]),
    outcomes: counts(value["outcomes"]),
    tiers: counts(value["tiers"]),
    confidenceBands: counts(value["confidenceBands"]),
    latencyBuckets: counts(value["latencyBuckets"]),
    totalLatencyMs: count(value["totalLatencyMs"]),
    totalAttempts: count(value["totalAttempts"]),
    lastObservedAt: count(value["lastObservedAt"]) || undefined,
  };
}

export class ClassifierMetricsStore {
  private state = emptyState();
  private enabled = true;
  private path = "";
  private readonly io: ClassifierMetricsIo;
  private readonly now: () => number;

  constructor(options: ClassifierMetricsStoreOptions) {
    this.io = options.io ?? DEFAULT_IO;
    this.now = options.now ?? Date.now;
    this.reload(options);
  }

  reload(options: Pick<ClassifierMetricsStoreOptions, "cwd" | "path" | "enabled">): void {
    this.enabled = options.enabled ?? true;
    this.path = resolveStoragePath(options.cwd, options.path, ".pi/bifrost-classifier-metrics.json");
    if (!this.enabled) {
      this.state = emptyState();
      return;
    }
    try {
      this.state = normalizeState(this.io.load(this.path));
    } catch (error) {
      console.error(`[bifrost] failed to load classifier metrics: ${String(error)}`);
      this.state = emptyState();
    }
  }

  record(observation: TypeSafeObservation): void {
    if (!this.enabled) return;
    const base = nonempty(observation.model) && observation.model.length <= 200 && observation.model !== this.state.model
      ? { ...emptyState(), model: observation.model }
      : this.state;
    const outcome = observation.outcome;
    const outcomes = { ...base.outcomes, [outcome]: (base.outcomes[outcome] ?? 0) + 1 };
    const tiers = nonempty(observation.tier)
      ? { ...base.tiers, [observation.tier]: (base.tiers[observation.tier] ?? 0) + 1 }
      : base.tiers;
    const confidenceBand = observation.confidence === undefined
      ? undefined
      : observation.confidence >= 0.9 ? "0.9-1.0" : observation.confidence >= 0.8 ? "0.8-0.9" : "<0.8";
    const confidenceBands = confidenceBand !== undefined
      ? { ...base.confidenceBands, [confidenceBand]: (base.confidenceBands[confidenceBand] ?? 0) + 1 }
      : base.confidenceBands;
    const latency = Math.max(0, Math.round(observation.latencyMs));
    const latencyBucket = latency <= 250 ? "<=250ms"
      : latency <= 500 ? "<=500ms"
      : latency <= 1000 ? "<=1000ms"
      : latency <= 3000 ? "<=3000ms"
      : latency <= 10000 ? "<=10000ms"
      : ">10000ms";
    const latencyBuckets = { ...base.latencyBuckets, [latencyBucket]: (base.latencyBuckets[latencyBucket] ?? 0) + 1 };
    this.state = {
      version: 1,
      model: base.model,
      total: base.total + 1,
      outcomes,
      tiers,
      confidenceBands,
      latencyBuckets,
      totalLatencyMs: base.totalLatencyMs + latency,
      totalAttempts: base.totalAttempts + Math.max(0, Math.floor(observation.attempts)),
      lastObservedAt: this.now(),
    };
    try {
      this.io.save(this.path, this.state);
    } catch (error) {
      console.error(`[bifrost] failed to save classifier metrics: ${String(error)}`);
    }
  }

  /** Flip enablement without a file path round-trip. Disabling resets to empty, like reload. */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.state = emptyState();
      return;
    }
    try {
      this.state = normalizeState(this.io.load(this.path));
    } catch (error) {
      console.error(`[bifrost] failed to load classifier metrics: ${String(error)}`);
      this.state = emptyState();
    }
  }

  snapshot(): Readonly<ClassifierMetricsState> {
    return this.state;
  }
}
