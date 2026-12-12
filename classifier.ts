import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { spawn } from "node:child_process";
import { classifierAborted } from "./classifier-semantics.ts";
import { debug } from "./debug.ts";
import { promptWithMinimalSession } from "./session-fallback.ts";
import { hasExplicit429StatusText, normalizeFailureObservation } from "./failure-observations.ts";

// ── Classifier model — union type, no type-cast lies ─────────

/** A model from pi's registry — full auth, provider support. */
interface RegistryClassifier {
  readonly kind: "registry";
  readonly model: Model<Api>;
}

/** A direct HTTP endpoint — no auth, OpenAI-compatible only. */
interface EndpointClassifier {
  readonly kind: "endpoint";
  readonly id: string;
  readonly baseUrl: string;
}

/** Union: either a registry model or a raw endpoint. */
export type ClassifierModel = RegistryClassifier | EndpointClassifier;

function classifierBaseUrl(cm: ClassifierModel): string {
  return cm.kind === "endpoint" ? cm.baseUrl : cm.model.baseUrl;
}

function classifierId(cm: ClassifierModel): string {
  return cm.kind === "registry" ? cm.model.id : cm.id;
}

function isOpenAiCompatibleEndpoint(cm: ClassifierModel): boolean {
  if (cm.kind === "endpoint") return true; // endpoint config implies OpenAI-compatible
  const api = cm.model.api;
  return (
    api === "openai-completions" ||
    api === "openai-responses" ||
    api === "openai-codex-responses" ||
    api === "azure-openai-responses" ||
    api === "mistral-conversations"
  );
}

function classifierSignal(ctx: ExtensionContext, signal?: AbortSignal): AbortSignal | undefined {
  const contextSignal = ctx.signal;
  if (!signal || !contextSignal || signal === contextSignal) return signal ?? contextSignal;
  if (typeof AbortSignal === "undefined" || !("any" in AbortSignal)) return signal;
  return AbortSignal.any([signal, contextSignal]);
}

function promptHttpSignal(ctx: ExtensionContext, signal?: AbortSignal): AbortSignal | undefined {
  const activeSignal = signal ?? ctx.signal;
  if (ctx.signal) return activeSignal;
  if (typeof AbortSignal === "undefined" || !("timeout" in AbortSignal) || !("any" in AbortSignal)) return activeSignal;
  const timeout = AbortSignal.timeout(30_000);
  return activeSignal ? AbortSignal.any([activeSignal, timeout]) : timeout;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are a routing classifier. Classify each request into exactly one tier." +
  " Respond with only the tier name. No explanation, no punctuation.";

export interface ClassifierOptions {
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  method?: "direct" | "subprocess" | "auto";
  /** Test seam for verifying that only the subprocess owned by this attempt is terminated. */
  spawnImpl?: typeof spawn;
  /** Test seam for deterministic prompt HTTP cancellation coverage. */
  fetchImpl?: typeof fetch;
  /** The status is a response hint, not terminal transport proof. Only
   * qualified terminal text is forwarded; uncorrelated retry hints are omitted. */
  onProviderHttpResponse?: (model: Model<Api>, statusHint: number, retryAfter?: string, errorMessage?: string) => void | Promise<void>;
}

export function categoryLabel(category: string): string {
  return category;
}

export function classificationPrompt(
  categories: readonly string[],
  userPrompt: string,
): string {
  return (
    `Categories: ${categories.map(categoryLabel).join(", ")}\n\n` +
    `Classify the request into exactly one category. Respond with only the category name.\n\n` +
    `Request: ${userPrompt}\n\n` +
    `Category:`
  );
}

export function extractCategory(text: string, categories: readonly string[]): string | undefined {
  // Strip punctuation and whitespace — LLM may output "frontier." or "frontier\n".
  const needle = text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+$/gu, "").replace(/^[^\p{L}\p{N}]+/gu, "");
  return categories.find((cat) => cat.toLowerCase() === needle);
}

function piCommand(): { command: string; args: string[] } {
  // Reuse the current Node binary and script path for subprocess.
  // Falls back to bare "pi" if argv[1] is unavailable (e.g. bundled executable).
  const script = process.argv[1];
  if (script !== undefined && script !== "") return { command: process.execPath, args: [script] };
  return { command: "pi", args: [] };
}

/** Pi response callbacks are not tied to the final transport attempt. A
 * subsequent network error can leave the previous HTTP response as the last
 * callback. Only the terminal error's independently qualified legacy text
 * can authorize the existing inference path; never forward its old headers.
 */
function compatibleTerminalLimit(model: Model<Api>, statusHint: number, text: string): boolean {
  const observation = normalizeFailureObservation({
    outcomeId: "classifier-terminal-response",
    modelKey: `${model.provider}/${model.id}`,
    source: "runtime",
    errorText: text,
  });
  if (statusHint === 403) return observation?.category === "billing_denied";
  if (statusHint === 402) return observation?.category === "billing_denied" || observation?.category === "allowance_exhausted";
  return statusHint === 429 && (observation?.category === "allowance_exhausted"
    || (observation?.category === "rate_limit" && hasExplicit429StatusText(text)));
}

function endpointContent(data: unknown): string | undefined {
  if (!record(data) || !Array.isArray(data["choices"])) return undefined;
  const first: unknown = data["choices"][0];
  if (!record(first) || !record(first["message"])) return undefined;
  const content = first["message"]["content"];
  return typeof content === "string" ? content.trim() : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

async function classifyRegistry(
  ctx: ExtensionContext, classifierModel: RegistryClassifier, categories: readonly string[],
  prompt: { systemPrompt: string; userPrompt: string; maxTokens: number; temperature: number },
  options: ClassifierOptions, signal?: AbortSignal, onProviderLimitResponse?: () => void,
): Promise<string | undefined> {
  const { systemPrompt, userPrompt, maxTokens, temperature } = prompt;
  let providerLimitStatus: number | undefined;
  const activeSignal = signal ?? ctx.signal;
  const stream = ctx.modelRegistry.streamSimple(
    classifierModel.model,
    {
      systemPrompt,
      messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
    },
    {
      maxTokens,
      temperature,
      ...(activeSignal === undefined ? {} : { signal: activeSignal }),
      cacheRetention: "none",
      onResponse: async (response) => {
        if (response.status === 402 || response.status === 403 || response.status === 429) {
          providerLimitStatus = response.status;
        } else {
          providerLimitStatus = undefined;
        }
      },
    },
  );
  let response: Awaited<ReturnType<typeof stream.result>> | undefined;
  try {
    response = await stream.result();
  } catch (error) {
    if (providerLimitStatus === undefined) throw error;
  }
  if (classifierAborted(signal) || classifierAborted(ctx.signal)) return undefined;
  if (providerLimitStatus !== undefined && (!response || response.stopReason === "error")) {
    const errorText = response?.errorMessage?.slice(0, 1_024);
    const qualified = errorText !== undefined && compatibleTerminalLimit(classifierModel.model, providerLimitStatus, errorText);
    if (qualified) {
      try {
        await options.onProviderHttpResponse?.(classifierModel.model, providerLimitStatus, undefined, errorText);
      } catch { /* Provider observation cannot change classification behavior. */ }
    }
    // Preserve existing fallback suppression on 402/429; uncertainty about
    // a pause is not authorization to create another provider request.
    if (qualified || providerLimitStatus !== 403) {
      onProviderLimitResponse?.();
      return undefined;
    }
  }
  if (!response) return undefined;
  const content = response.content
    .filter((c: { type: string; text?: string }): c is { type: "text"; text: string } => c.type === "text")
    .map((c: { text: string }) => c.text)
    .join("\n")
    .trim();

  if (!content) {
    if (classifierAborted(signal) || classifierAborted(ctx.signal)) return undefined;
    const fallbackText = await promptWithMinimalSession(
      classifierModel.model,
      userPrompt,
      { cwd: ctx.cwd, systemPrompt, ...(activeSignal === undefined ? {} : { signal: activeSignal }) },
    );
    if (fallbackText === undefined || fallbackText.trim() === "") {
      debug("classifier", "registry.empty_response", { model: classifierId(classifierModel) });
      return undefined;
    }
    const fallbackResult = extractCategory(fallbackText, categories);
    debug("classifier", "registry.session_done", {
      model: classifierId(classifierModel),
      outputChars: fallbackText.length,
      tier: fallbackResult,
    });
    return fallbackResult;
  }

  const result = extractCategory(content, categories);
  debug("classifier", "registry.done", {
    model: classifierId(classifierModel),
    outputChars: content.length,
    tier: result,
  });
  return result;

}

async function classifyWithDirectHttp(
  ctx: ExtensionContext,
  classifierModel: ClassifierModel,
  categories: readonly string[],
  prompt: string,
  options: ClassifierOptions = {},
  signal?: AbortSignal,
  onProviderLimitResponse?: () => void,
): Promise<string | undefined> {
  const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const maxTokens = options.maxTokens ?? 20;
  const temperature = options.temperature ?? 0;
  const userPrompt = classificationPrompt(categories, prompt);

  if (classifierModel.kind === "registry") {
    return classifyRegistry(ctx, classifierModel, categories, { systemPrompt, userPrompt, maxTokens, temperature }, options, signal, onProviderLimitResponse);
  }

  if (!isOpenAiCompatibleEndpoint(classifierModel)) {
    return undefined;
  }

  const body = {
    model: classifierId(classifierModel),
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    max_tokens: maxTokens,
    temperature: temperature,
    stream: false,
  };

  const base = classifierBaseUrl(classifierModel);
  const baseUrl = base.endsWith("/") ? base : `${base}/`;
  const url = new URL("chat/completions", baseUrl).toString();

  try {
    const activeSignal = promptHttpSignal(ctx, signal);
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      ...(activeSignal === undefined ? {} : { signal: activeSignal }),
    });

    if (!response.ok) {
      debug("classifier", "http.error", { status: response.status });
      console.error(`[bifrost] classifier HTTP request failed (status ${response.status})`);
      return undefined;
    }

    const data: unknown = await response.json();
    const content = endpointContent(data);
    if (content === undefined || content === "") {
      debug("classifier", "http.empty_response", { outputPresent: false });
      return undefined;
    }

    const result = extractCategory(content, categories);
    debug("classifier", "http.done", {
      model: classifierId(classifierModel),
      outputChars: content.length,
      tier: result,
    });
    return result;
  } catch {
    return undefined;
  }
}

async function classifyWithSubprocess(
  _ctx: ExtensionContext,
  classifierModel: ClassifierModel,
  categories: readonly string[],
  prompt: string,
  options: ClassifierOptions = {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  // Subprocess only works with registry models (needs provider/id for --model).
  if (classifierModel.kind !== "registry") return undefined;
  const model = classifierModel.model;
  debug("classifier", "subprocess.start", { model: `${model.provider}/${model.id}` });

  const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const userPrompt = classificationPrompt(categories, prompt);
  const { command, args } = piCommand();

  const piArgs = [
    ...args,
    "--no-extensions",
    "--no-tools",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-approve",
    "--no-session",
    "--print",
    "--system-prompt",
    systemPrompt,
    "-p",
    userPrompt,
    "--model",
    `${model.provider}/${model.id}`,
  ];

  return new Promise((resolve) => {
    if (classifierAborted(signal)) {
      resolve(undefined);
      return;
    }
    const child = (options.spawnImpl ?? spawn)(command, piArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderrChars = 0;
    const MAX_CHUNK = 2000;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk.slice(0, Math.max(0, MAX_CHUNK - stdout.length));
    });
    child.stderr.on("data", (chunk: string) => {
      stderrChars = Math.min(MAX_CHUNK, stderrChars + chunk.length);
    });

    let settled = false;
    let stopping = false;
    let deadlineExpired = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      deadlineExpired = true;
      console.error(`[bifrost] classifier subprocess timed out`);
      stopChild();
    }, 120_000);
    const finish = (result: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (cleanupTimer) clearTimeout(cleanupTimer);
      signal?.removeEventListener("abort", abortChild);
      resolve(result);
    };
    const stopChild = (): void => {
      if (settled || stopping) return;
      stopping = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        child.kill("SIGKILL");
        cleanupTimer = setTimeout(() => finish(undefined), 250);
      }, 250);
    };
    const abortChild = (): void => stopChild();
    signal?.addEventListener("abort", abortChild, { once: true });
    if (classifierAborted(signal)) abortChild();

    child.on("error", () => {
      if (stopping || classifierAborted(signal)) {
        finish(undefined);
        return;
      }
      debug("classifier", "subprocess.error", {
        model: `${model.provider}/${model.id}`,
        errorCategory: "process_error",
      });
      console.error("[bifrost] classifier subprocess failed");
      finish(undefined);
    });

    child.on("close", (code: number | null) => {
      if (stopping || classifierAborted(signal) || deadlineExpired) {
        finish(undefined);
        return;
      }
      if (code !== 0) {
        debug("classifier", "subprocess.error", {
          model: `${model.provider}/${model.id}`,
          exitCode: code,
          stderrPresent: stderrChars > 0,
          stderrChars,
        });
        console.error(`[bifrost] classifier subprocess exited with code ${code}`);
        finish(undefined);
        return;
      }
      const result = extractCategory(stdout, categories);
      debug("classifier", "subprocess.done", {
        model: `${model.provider}/${model.id}`,
        outputChars: stdout.trim().length,
        tier: result,
      });
      finish(result);
    });
  });
}

export async function classifyWithLLM(
  ctx: ExtensionContext,
  classifierModel: ClassifierModel,
  categories: readonly string[],
  prompt: string,
  options: ClassifierOptions = {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  const activeSignal = classifierSignal(ctx, signal);
  if (classifierAborted(activeSignal)) return undefined;
  const method = options.method ?? "auto";
  const providerLimitResponse = { received: false };

  if (method === "direct" || method === "auto") {
    const direct = await classifyWithDirectHttp(
      ctx,
      classifierModel,
      categories,
      prompt,
      options,
      activeSignal,
      () => { providerLimitResponse.received = true; },
    );
    if (classifierAborted(activeSignal)) return undefined;
    if (direct !== undefined && direct !== "") return direct;
    if (providerLimitResponse.received) return undefined;
  }

  if (classifierAborted(activeSignal)) return undefined;
  if (method === "subprocess" || method === "auto") {
    return classifyWithSubprocess(ctx, classifierModel, categories, prompt, options, activeSignal);
  }

  return undefined;
}
