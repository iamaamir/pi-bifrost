// ── Model probe: availability testing ────────────────────────────
// Sends a tiny prompt to every available model and records results.
// Used by /bifrost probe to surface real-world model health.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promptWithMinimalSession } from "./session-fallback.ts";
import { writeJsonFile } from "./storage.ts";
import { isGenerativeModel } from "./virtual-model.ts";
import { debug } from "./debug.ts";
import { PROBE_MAX_TOKENS } from "./probe-workload.ts";

export interface ProbeResult {
  provider: string;
  model: string;
  cost_input: number;
  cost_output: number;
  status: "ok" | "error" | "timeout" | "skipped";
  duration_ms: number;
  transport?: "streamSimple" | "session";
  error?: string;
  tokens?: number;
}

const PROBE_PROMPT = "1+1=";
export const PROBE_PROMPT_TEXT = PROBE_PROMPT;
export const PROBE_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_PROBE_CACHE_BYTES = 10_000_000;
const PROBE_TIMEOUT_MS = 10_000;
/** Bound provider error text retained by the probe. */
export const MAX_PROBE_ERROR_CHARS = 200;

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function hasHttpStatus(value: number | undefined): value is number {
  return value !== undefined && value !== 0;
}

function startsWithText(value: string | undefined, prefix: string): boolean {
  return value !== undefined && value.startsWith(prefix);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  if (signal === undefined) return false;
  return signal.aborted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function defineValue(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function costValue(model: Model<Api>, key: "input" | "output"): number | undefined {
  const cost: unknown = model.cost;
  if (typeof cost !== "object" || cost === null) return undefined;
  const value: unknown = Reflect.get(cost, key);
  return typeof value === "number" ? value : undefined;
}

function boundProbeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length <= MAX_PROBE_ERROR_CHARS ? message : `${message.slice(0, MAX_PROBE_ERROR_CHARS - 1)}…`;
}
/** Default worker count. Override via config `probe.concurrency` —
 * lower it if a provider rate-limits burst traffic. */
export const DEFAULT_PROBE_CONCURRENCY = 50;

function assistantText(message: { content: Array<{ type: string; text?: string }> }): string {
  return message.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

type MinimalSessionPrompt = (
  model: Model<Api>,
  prompt: string,
  options: { cwd?: string; systemPrompt?: string; signal?: AbortSignal },
) => Promise<string | undefined>;

export interface RunProbeOptions {
  onProgress?: (done: number, total: number, last: ProbeResult) => void;
  models?: readonly Model<Api>[];
  shouldProbe?: (model: Model<Api>) => boolean;
  promptWithSession?: MinimalSessionPrompt;
  /** Allow a second, session-backed request when the streaming attempt returns
   * no text. Callers that authorize only the primary probe pass `false`. */
  sessionFallback?: boolean;
  /** Write the results to the `.pi/bifrost-probe.json` cache that `/bifrost init`
   * reads. A one-off candidate check passes `false`: its narrow transport would
   * otherwise replace the init answer for the whole TTL. */
  persist?: boolean;
  timeoutMs?: number;
  concurrency?: number;
  signal?: AbortSignal;
}

export type ProbeCatalogModel = Pick<Model<Api>, "provider" | "id">;

export interface ProbeReportCacheHit {
  /** Validated complete report outcomes for the current catalog. */
  results: ProbeResult[];
  /** Report-file age in milliseconds at read time (`now - mtimeMs`). */
  ageMs: number;
  /** Report-file modification time in milliseconds. */
  mtimeMs: number;
}

export function formatProbeReportAge(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  if (safeMs < 60_000) return `${Math.max(1, Math.round(safeMs / 1000))}s`;
  if (safeMs < 3_600_000) return `${Math.round(safeMs / 60_000)}m`;
  const hours = safeMs / 3_600_000;
  return hours < 10 ? `${hours.toFixed(1)}h` : `${Math.round(hours)}h`;
}

export function describeProbeReportCacheAge(hit: ProbeReportCacheHit): string {
  return formatProbeReportAge(hit.ageMs);
}

export function describeProbeReuseReason(forced: boolean): string {
  return forced ? "forced by -f" : "no reusable probe report";
}

function probeResultFromRow(
  row: Record<string, unknown>,
  provider: string,
  model: string,
  status: "ok" | "error" | "timeout",
): ProbeResult | undefined {
  for (const field of ["cost_input", "cost_output", "duration_ms"] as const) {
    const fieldValue: unknown = row[field];
    if (fieldValue !== undefined && (typeof fieldValue !== "number" || !Number.isFinite(fieldValue))) return undefined;
  }
  const errorValue: unknown = row["error"];
  if (errorValue !== undefined && typeof errorValue !== "string") return undefined;
  // Preserve the existing cache contract; missing numeric fields and optional metadata are not validated here.
  const result: ProbeResult = { provider, model, cost_input: 0, cost_output: 0, status, duration_ms: 0 };
  for (const [fieldKey, fieldVal] of Object.entries(row)) defineValue(result, fieldKey, fieldVal);
  for (const field of ["cost_input", "cost_output", "duration_ms"] as const) {
    if (!Object.hasOwn(row, field)) Reflect.deleteProperty(result, field);
  }
  return result;
}

/** Accept only reports that contain one actual outcome for every physical model. */
export function validateCompleteProbeReport(
  value: unknown,
  catalog: readonly ProbeCatalogModel[],
): ProbeResult[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const expected = new Set<string>();
  for (const model of catalog) {
    const key = JSON.stringify([model.provider, model.id]);
    if (expected.has(key)) return undefined;
    expected.add(key);
  }
  if (value.length !== expected.size) return undefined;

  const seen = new Set<string>();
  const results: ProbeResult[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const row = entry;
    const provider: unknown = row["provider"];
    const model: unknown = row["model"];
    const status: unknown = row["status"];
    if (typeof provider !== "string" || typeof model !== "string"
      || (status !== "ok" && status !== "error" && status !== "timeout")) return undefined;
    const key = JSON.stringify([provider, model]);
    if (!expected.has(key) || seen.has(key)) return undefined;
    seen.add(key);
    const result = probeResultFromRow(row, provider, model, status);
    if (result === undefined) return undefined;
    results.push(result);
  }
  return seen.size === expected.size ? results : undefined;
}

/** Read a recent, complete cache from one no-follow file descriptor snapshot. */
export function readRecentCompleteProbeReportCacheHit(
  path: string,
  catalog: readonly ProbeCatalogModel[],
  now = Date.now(),
): ProbeReportCacheHit | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > MAX_PROBE_CACHE_BYTES) return undefined;
    const ageMs = now - before.mtimeMs;
    // File timestamps can have sub-millisecond precision while Date.now() does not.
    if (ageMs <= -1 || ageMs >= PROBE_CACHE_TTL_MS) return undefined;
    const text = readFileSync(fd, "utf8");
    const after = fstatSync(fd);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      || Buffer.byteLength(text) !== before.size) return undefined;
    const results = validateCompleteProbeReport(JSON.parse(text) as unknown, catalog);
    return results ? { results, ageMs, mtimeMs: before.mtimeMs } : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Compatibility wrapper: returns the validated report array, preserving the
 * pre-transparency return contract. New callers that need report age/mtime
 * should use readRecentCompleteProbeReportCacheHit().
 */
export function readRecentCompleteProbeReport(
  path: string,
  catalog: readonly ProbeCatalogModel[],
  now = Date.now(),
): ProbeResult[] | undefined {
  return readRecentCompleteProbeReportCacheHit(path, catalog, now)?.results;
}

/** RunProbe options derived from config (`probe.concurrency`/`probe.timeoutMs`).
 * Undefined fields fall back to runProbe defaults. */
export function probeOptionsFromConfig(config?: {
  concurrency?: number;
  timeoutMs?: number;
}): Pick<RunProbeOptions, "concurrency" | "timeoutMs"> {
  const options: Pick<RunProbeOptions, "concurrency" | "timeoutMs"> = {};
  defineValue(options, "concurrency", config?.concurrency);
  defineValue(options, "timeoutMs", config?.timeoutMs);
  return options;
}

function probeDebug(runId: string, event: string, meta: Record<string, unknown>) {
  try { debug("probe", event, { runId, ...meta }); } catch { /* diagnostics must not affect probing */ }
}

const SAFE_PARAMETER_NAMES = new Set(["temperature", "max_tokens", "max_output_tokens", "max_completion_tokens", "reasoning", "service_tier"]);

function failureDetails(result: ProbeResult): { reason: string; httpStatus?: number; parameter?: string } | undefined {
  if (result.status === "ok") return undefined;
  if (result.error === "model is no longer eligible") return { reason: "not_eligible" };
  if (startsWithText(result.error, "unsupported api:")) return { reason: "unsupported_api" };
  if (result.error === "empty response") return { reason: "empty_response" };
  if (result.status === "timeout") return { reason: "timeout" };
  if (result.status === "skipped" && !hasText(result.error)) return { reason: "cancelled" };
  const error = result.error?.toLowerCase() ?? "";
  const status = /\bHTTP(?:\/\d(?:\.\d)?)?\s+(\d{3})\b/i.exec(result.error ?? "")
    ?? /\bstatus\s*[:=]\s*(\d{3})\b/i.exec(result.error ?? "");
  const httpStatus = status ? Number(status[1]) : undefined;
  const hasStatus = hasHttpStatus(httpStatus);
  if (httpStatus === 401 || httpStatus === 403 || /unauthorized|forbidden|authentication failed|no api key|failed to extract accountid from token|no account id in token/.test(error)) {
    return { reason: "authentication_or_access", ...(hasStatus ? { httpStatus } : {}) };
  }
  if (/\b429\b|rate[ -]?limit/.test(error)) return { reason: "rate_limited", ...(hasStatus ? { httpStatus } : {}) };
  if (/\b402\b|quota|credit|billing|usage limit/.test(error)) return { reason: "allowance_exhausted", ...(hasStatus ? { httpStatus } : {}) };
  const unsupported = /(?:unsupported|unknown|unrecognized|not supported)[^\n]{0,100}?\b(temperature|max_tokens|max_output_tokens|max_completion_tokens|reasoning|service_tier)\b/i.exec(result.error ?? "")?.[1]?.toLowerCase();
  if (hasText(unsupported) && SAFE_PARAMETER_NAMES.has(unsupported)) {
    return { reason: "unsupported_parameter", parameter: unsupported, ...(hasStatus ? { httpStatus } : {}) };
  }
  return { reason: hasStatus ? "http_error" : "provider_error", ...(hasStatus ? { httpStatus } : {}) };
}

function reportProbeResult(runId: string, result: ProbeResult) {
  probeDebug(runId, "model_result", {
    provider: result.provider,
    model: result.model,
    status: result.status,
    duration_ms: result.duration_ms,
    transport: result.transport ?? null,
    ...(failureDetails(result) ?? { reason: null }),
  });
}

function reportProbeCompletion(
  runId: string,
  results: readonly ProbeResult[],
  catalogCount: number,
  outcome: { cache: "written" } | { cache: "not_written"; cacheReason: string } | { cache: "error"; cacheError: string },
  cancelled = false,
) {
  const counts = { ok: 0, error: 0, timeout: 0, skipped: 0 };
  for (const result of results) counts[result.status]++;
  probeDebug(runId, "complete", {
    catalogCount,
    resultCount: results.length,
    ...counts,
    cancelled,
    ...outcome,
  });
}

export async function runProbe(
  ctx: ExtensionContext,
  options: RunProbeOptions = {},
): Promise<{ results: ProbeResult[]; path: string; persisted: boolean; cancelled?: true }> {
  const runId = randomUUID();
  const outputPath = join(process.cwd(), ".pi", "bifrost-probe.json");
  const catalog = ctx.modelRegistry.getAvailable().filter(isGenerativeModel);
  const available = (options.models ?? catalog).filter(isGenerativeModel);
  const total = available.length;
  const results: Array<ProbeResult | undefined> = Array.from({ length: total });
  const providerCounts: Record<string, number> = {};
  Object.setPrototypeOf(providerCounts, null);
  let inputPricedModels = 0;
  let outputPricedModels = 0;
  for (const model of catalog) {
    providerCounts[model.provider] = (providerCounts[model.provider] ?? 0) + 1;
    if (Number.isFinite(costValue(model, "input"))) inputPricedModels++;
    if (Number.isFinite(costValue(model, "output"))) outputPricedModels++;
  }
  probeDebug(runId, "catalog", {
    modelCount: catalog.length,
    providerCounts,
    inputPricedModels,
    outputPricedModels,
  });
  let cursor = 0;
  let completed = 0;

  const { onProgress, promptWithSession = promptWithMinimalSession, sessionFallback = true, persist = true, timeoutMs = PROBE_TIMEOUT_MS, concurrency = DEFAULT_PROBE_CONCURRENCY, signal, shouldProbe } = options;

  const failureController = new AbortController();
  const workerSignal = signal
    ? AbortSignal.any([signal, failureController.signal])
    : failureController.signal;

  async function worker() {
    while (cursor < total && !workerSignal.aborted) {
      const i = cursor++;
      const model = available[i];
      if (model === undefined) continue;
      let eligible = true;
      try { eligible = shouldProbe?.(model) ?? true; }
      catch { eligible = false; }
      const result: ProbeResult = eligible
        ? await probeOne(ctx, model, promptWithSession, timeoutMs, workerSignal, sessionFallback)
        : { provider: model.provider, model: model.id, cost_input: costValue(model, "input") ?? 0, cost_output: costValue(model, "output") ?? 0, status: "skipped", duration_ms: 0, error: "model is no longer eligible" };
      // Failed runs no longer own progress, even if a transport settles late.
      if (failureController.signal.aborted) return;
      results[i] = result;
      completed++;
      reportProbeResult(runId, result);
      try { onProgress?.(completed, total, result); }
      catch (error) {
        // A synchronous callback failure must revoke authority before another worker starts.
        if (!isAborted(failureController.signal)) failureController.abort(error);
        throw error;
      }
    }
  }

  // Use minimum of requested concurrency and total models, but at least 1
  const effectiveConcurrency = Math.max(1, Math.min(concurrency, total));
  const workers = Array.from({ length: effectiveConcurrency }, () => worker());
  try {
    await Promise.all(workers);
  } catch (error) {
    // Abort races the provider response, so workers finish locally even if transport ignores abort.
    await Promise.allSettled(workers);
    const partial = results.filter((result): result is ProbeResult => result !== undefined);
    reportProbeCompletion(runId, partial, catalog.length, { cache: "not_written", cacheReason: "worker_failed" });
    throw error;
  }

  const settledResults = results.filter((result): result is ProbeResult => result !== undefined);
  if (isAborted(signal)) {
    reportProbeCompletion(runId, settledResults, catalog.length, { cache: "not_written", cacheReason: "cancelled" }, true);
    return { results: settledResults, path: outputPath, persisted: false, cancelled: true };
  }
  if (!validateCompleteProbeReport(results, catalog)) {
    reportProbeCompletion(runId, settledResults, catalog.length, { cache: "not_written", cacheReason: "incomplete_report" });
    return { results: settledResults, path: outputPath, persisted: false };
  }
  if (!persist) {
    reportProbeCompletion(runId, settledResults, catalog.length, { cache: "not_written", cacheReason: "persistence_disabled" });
    return { results: settledResults, path: outputPath, persisted: false };
  }
  try {
    writeJsonFile(outputPath, settledResults);
  } catch {
    // Persistence is best-effort: a completed probe must still return its
    // results so callers record reliability outcomes and render the report.
    console.error("[bifrost] failed to write probe results");
    reportProbeCompletion(runId, settledResults, catalog.length, { cache: "error", cacheError: "write_failed" });
    return { results: settledResults, path: outputPath, persisted: false };
  }
  reportProbeCompletion(runId, settledResults, catalog.length, { cache: "written" });
  return { results: settledResults, path: outputPath, persisted: true };
}

async function probeOne(
  ctx: ExtensionContext,
  model: Model<Api>,
  promptWithSession: MinimalSessionPrompt,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  sessionFallback: boolean,
): Promise<ProbeResult> {
  const base: ProbeResult = {
    provider: model.provider,
    model: model.id,
    cost_input: costValue(model, "input") ?? 0,
    cost_output: costValue(model, "output") ?? 0,
    status: "skipped",
    duration_ms: 0,
  };

  const api = model.api as string | undefined;
  if (api === undefined || api.length === 0) {
    base.error = "unsupported api: undefined";
    return base;
  }

  const start = performance.now();
  if (isAborted(signal)) return base;
  try {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const rejectOnAbort = (reject: (error: DOMException) => void) => {
      const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
      if (controller.signal.aborted) { onAbort(); return () => {}; }
      controller.signal.addEventListener("abort", onAbort, { once: true });
      return () => controller.signal.removeEventListener("abort", onAbort);
    };
    let removeAbortListener = () => {};
    try {
      const stream = ctx.modelRegistry.streamSimple(
        model,
        {
          messages: [{ role: "user", content: PROBE_PROMPT, timestamp: Date.now() }],
        },
        {
          maxTokens: PROBE_MAX_TOKENS,
          signal: controller.signal,
          cacheRetention: "none",
        },
      );
      const response = await Promise.race([
        stream.result(),
        new Promise<never>((_, reject) => { removeAbortListener = rejectOnAbort(reject); }),
      ]);
      if (controller.signal.aborted) {
        base.status = isAborted(signal) ? "skipped" : "timeout";
        return base;
      }
      if (response.stopReason === "error") {
        base.status = "error";
        base.error = boundProbeError(response.errorMessage ?? "model error");
        return base;
      }
      const text = assistantText(response).trim();
      if (!text && !sessionFallback) {
        base.status = "error";
        base.error = "empty response";
        return base;
      }
      if (!text) {
        removeAbortListener();
        // An uncooperative session may outlive this probe; its owner disposes it after prompt settlement.
        const fallbackText = await Promise.race([
          promptWithSession(model, PROBE_PROMPT, {
            cwd: ctx.cwd,
            systemPrompt: "You are a model probe. Reply with only the result.",
            signal: controller.signal,
          }),
          new Promise<never>((_, reject) => { removeAbortListener = rejectOnAbort(reject); }),
        ]);
        if (isAborted(controller.signal)) {
          base.status = isAborted(signal) ? "skipped" : "timeout";
          return base;
        }
        const trimmedFallback = fallbackText?.trim();
        if (trimmedFallback === undefined || trimmedFallback.length === 0) {
          base.status = "error";
          base.error = "empty response";
          return base;
        }
        base.status = "ok";
        base.transport = "session";
        return base;
      }
      base.transport = "streamSimple";
      base.status = "ok";
      base.tokens = response.usage.totalTokens;
    } finally {
      clearTimeout(timer);
      removeAbortListener();
      signal?.removeEventListener("abort", abort);
    }
  } catch (err) {
    if (isAborted(signal)) {
      base.status = "skipped";
      return base;
    }
    base.status = err instanceof DOMException && err.name === "AbortError"
      ? "timeout"
      : "error";
    base.error = boundProbeError(err);
  } finally {
    base.duration_ms = +(performance.now() - start).toFixed(1);
  }

  return base;
}
