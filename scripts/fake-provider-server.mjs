#!/usr/bin/env node
import http from "node:http";
import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { codexSse } from "../tests/fixtures/codex-allowance-host.mjs";

const port = Number(process.env.PORT ?? 0);
const attempts = new Map();
const generationAttempts = new Map();
const stats = [];
let catalogRequests = 0;
let codexUsedPercent = 80;
let codexIncludeWeekly = false;
const codexReset = Math.floor(Date.now() / 1000) + 3600;
const heldProbeModels = new Set();
const heldProbeWaiters = new Map();
const heldGenerationModels = new Set();
const heldGenerationWaiters = new Map();
let diagnosticClassifierMode = "success";

function json(response, status, body, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

function sse(response, content = "ok") {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

function partialAllowanceSse(response) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake-partial-allowance", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "partial output before quota failure" }, finish_reason: null }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ error: { message: "The usage limit has been reached.", code: "usage_limit_reached" } })}\n\n`);
}

function toolCallSse(response) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake-tool", object: "chat.completion.chunk", choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id: "fixture-tool-call", type: "function", function: { name: "acceptance_counter", arguments: '{"marker":"synthetic"}' } }] },
    finish_reason: null,
  }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ id: "fake-tool", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
}

/**
 * Deterministic 20-model pool for the probe-consent capture. Real model ids are
 * this long, and a 20-model list is what overflows a 60x24 dialog, so the capture
 * exercises the case the wording has to survive rather than a single-model happy
 * path. `config-consent` is first so `strategy: "first"` routes the turn to the
 * model that calls the tool.
 */
const CONSENT_POOL = [
  "config-consent",
  "claude-sonnet-4-5-20250929",
  "claude-haiku-4-5-20251001",
  "gpt-5.1-codex-mini",
  "gemini-2.5-pro-preview-06-05",
  "deepseek-v3.2-exp",
  "kimi-k2-thinking-0905",
  "qwen3-coder-480b-a35b",
  "glm-4.6-air",
  "llama-4-maverick-17b",
  "mistral-large-2411",
  "grok-4-fast-reasoning",
  "sonar-pro-reasoning",
  "command-a-03-2025",
  "nova-pro-v1",
  "phi-4-reasoning-plus",
  "ernie-4.5-turbo",
  "yi-lightning",
  "minimax-m2-0905",
  "step-3-flash",
];

/**
 * A model turn that calls the shipped `bifrost_config` tool with an opt-in live
 * probe, so the real Pi consent dialog renders in a TUI screen capture.
 */
function bifrostConfigInspectSse(response) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake-config-renderer", object: "chat.completion.chunk", choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id: "fixture-renderer-call", type: "function", function: { name: "bifrost_config", arguments: JSON.stringify({ operation: "inspect" }) } }] },
    finish_reason: null,
  }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ id: "fake-config-renderer", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
}

function bifrostConfigApplyFailureSse(response) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake-config-apply-failure", object: "chat.completion.chunk", choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id: "fixture-apply-failure-call", type: "function", function: {
      name: "bifrost_config", arguments: JSON.stringify({ operation: "apply", proposalHandle: "unknown-fixture-handle" }),
    } }] },
    finish_reason: null,
  }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ id: "fake-config-apply-failure", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
}

function bifrostConfigCheckSse(response) {
  const args = {
    operation: "check",
    source: "project",
    candidate: {
      schemaVersion: 2,
      enabled: true,
      default: "general",
      // Mirror the extension layer's tier names. A candidate that drops a tier
      // leaves the inherited categoryStrategies pointing at a tier that no longer
      // exists, and the tool rejects that before any consent dialog appears.
      models: {
        quick: CONSENT_POOL.map((id) => `fake/${id}`),
        general: CONSENT_POOL.map((id) => `fake/${id}`),
        frontier: CONSENT_POOL.map((id) => `fake/${id}`),
      },
      strategy: "first",
      categoryStrategies: { quick: "first", general: "first", frontier: "first" },
      rules: [],
      classifier: { enabled: false },
    },
    probe: true,
  };
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake-config-tool", object: "chat.completion.chunk", choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id: "fixture-config-call", type: "function", function: { name: "bifrost_config", arguments: JSON.stringify(args) } }] },
    finish_reason: null,
  }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ id: "fake-config-tool", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
}

/**
 * Single-turn fixtures that only need a canned answer. Extracted so the main
 * request handler keeps a bounded branch count as fixtures accumulate.
 * Returns true when this call handled the response.
 */
const failureAuthorityFixtures = new Map([
  ["authority-500-quota", { status: 500, error: { message: "The usage limit has been reached." } }],
  ["authority-503-quota", { status: 503, error: { message: "The usage limit has been reached." } }],
  ["authority-500-rate-code", { status: 500, error: { code: "rate_limit_exceeded", message: "The usage limit has been reached." } }],
  ["authority-503-rate-code", { status: 503, error: { code: "rate_limit_exceeded", message: "The usage limit has been reached." } }],
  ["authority-500-ambiguous", { status: 500, error: { message: "Could not retrieve quota information." } }],
]);

function failureAuthorityFixture(response, model) {
  const fixture = failureAuthorityFixtures.get(model);
  if (!fixture) return false;
  json(response, fixture.status, { error: fixture.error });
  return true;
}

function nativeOverflowFixture(response, payload) {
  const context = JSON.stringify(payload.messages ?? []);
  if (context.includes("native overflow trigger") && !context.includes("synthetic overflow summary")) {
    return json(response, 400, { error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model" } });
  }
  return sse(response, "synthetic response");
}

function defaultGenerationReply(provider, prompt) {
  return provider === "fake-backup" && prompt === "native retry demonstration"
    ? "native recovery completed"
    : "healthy";
}

function defaultGenerationFixture(response, provider, prompt, model, payload) {
  if (model === "config-renderer" || model === "config-renderer-failure") {
    configRendererFixture(response, payload, model);
    return;
  }
  sse(response, defaultGenerationReply(provider, prompt));
}

function configRendererFixture(response, payload, model) {
  const hasToolResult = (payload.messages ?? []).some((message) => message.role === "tool");
  if (hasToolResult) sse(response, "Inspection complete.");
  else if (model === "config-renderer-failure") bifrostConfigApplyFailureSse(response);
  else bifrostConfigInspectSse(response);
}

function simpleFixture(response, model, payload, generationAttempt) {
  if (model === "native-provider-v1" || model === "native-provider-v2") {
    if (generationAttempt === 1) json(response, 429, { error: { message: "Too many requests" } });
    else sse(response, "provider retry succeeded");
    return true;
  }
  if (model === "native-overflow") {
    nativeOverflowFixture(response, payload);
    return true;
  }
  if (model === "native-tool-then-tpm" || model === "native-tool-then-stop") {
    // Use the actual tool result, not a shared generation counter.
    const messages = payload.messages ?? [];
    const latestUser = messages.findLastIndex(message => message.role === "user");
    const hasToolResult = messages.slice(latestUser + 1).some(message => message.role === "tool");
    if (!hasToolResult) toolCallSse(response);
    else if (model === "native-tool-then-tpm") simpleFixture(response, "tpm-request-too-large", payload);
    else sse(response, "synthetic continuation complete");
    return true;
  }
  if (model === "tpm-request-too-large") {
    json(response, 429, {
      error: {
        message: "Request too large for tpm-request-too-large on tokens per min (TPM): Limit 60000, Requested 74499. The input or output tokens must be reduced in order to run successfully.",
      },
    });
    return true;
  }
  if (failureAuthorityFixture(response, model)) return true;
  if (model === "probe-background-slow-fail") {
    setTimeout(() => sse(response, "slow-generation-done"), 4_000);
    return true;
  }
  // "slow" keeps an agent run open long enough to queue steer prompts.
  if (model === "slow") {
    setTimeout(() => sse(response, "slow-done"), 8000);
    return true;
  }
  // Drives the real bifrost_config tool so the TUI renders its probe consent
  // dialog. Every generation turn for this model returns the call again.
  if (model === "config-consent") {
    bifrostConfigCheckSse(response);
    return true;
  }
  return false;
}

// Inference stays separate from the controlled read-only allowance endpoint.
function codexAllowanceFixture(request, response) {
  const chunks = [];
  request.on("data", chunk => chunks.push(chunk));
  request.on("end", () => {
    let payload;
    try {
      const raw = Buffer.concat(chunks);
      payload = JSON.parse((request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw).toString());
      if (typeof payload?.model !== "string") throw new Error("Missing model");
    } catch {
      json(response, 400, { error: "Invalid Codex fixture request" });
      return;
    }
    const model = payload.model;
    const attempt = (attempts.get(model) ?? 0) + 1;
    attempts.set(model, attempt);
    const entry = { provider: "openai-codex", model, attempt, kind: "generation", completed: false };
    stats.push(entry);
    response.on("finish", () => { entry.completed = true; });
    response.writeHead(200, { "content-type": "text/event-stream" });
    codexSse(response, "fixture allowance answer " + attempt, "resp_" + attempt);
  });
}

function parseSystemOneRequest(body, path) {
  let payload;
  try {
    payload = JSON.parse(body);
    if (path === "/v1/run") payload = { model: payload.model, state: payload.input?.state };
    if (path === "/v1/decisions") payload = { model: payload.model, state: JSON.parse(payload.input) };
  } catch {
    return undefined;
  }
  if (typeof payload?.model !== "string" || payload.model.length === 0) return undefined;
  if (payload.model === "jev-1.13.0" && typeof payload.state === "string") payload.state = { prompt: payload.state };
  const state = payload.state;
  if (!state || typeof state !== "object" || Array.isArray(state)) return undefined;
  if (typeof state.prompt !== "string") return undefined;
  return payload;
}

function systemOneFixture(request, response) {
  response.on("error", () => {});
  request.on("error", () => {});
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const payload = parseSystemOneRequest(body, request.url);
    if (!payload) return json(response, 400, { error: "Invalid System One request" });
    const model = payload.model;
    const attempt = (attempts.get(model) ?? 0) + 1;
    attempts.set(model, attempt);
    const stat = { provider: "fixture-system", model, attempt, kind: "classifier",
      historyIncluded: Object.hasOwn(payload.state, "previous_exchange") || Object.hasOwn(payload.state, "previous_exchanges"), completed: false };
    if (payload.state.prompt === "ui history turn 4") {
      stat.syntheticHistoryMatches = JSON.stringify(payload.state.previous_exchanges) === JSON.stringify([
        { user: "ui history turn 2", assistant: "healthy" },
        { user: "ui history turn 3", assistant: "healthy" },
      ]);
    }
    if (payload.state.prompt === "physical context third") {
      const exchanges = payload.state.previous_exchanges;
      stat.syntheticHistoryCount = Array.isArray(exchanges) ? exchanges.length : Object.hasOwn(payload.state, "previous_exchange") ? 1 : 0;
      stat.syntheticHistoryMatches = JSON.stringify(payload.state.previous_exchange) === JSON.stringify({
        user: "physical context second", assistant: "healthy",
      }) || JSON.stringify(exchanges) === JSON.stringify([
        { user: "physical context first", assistant: "healthy" },
        { user: "physical context second", assistant: "healthy" },
      ]);
    }
    stats.push(stat);
    response.on("finish", () => { stat.completed = true; });
    response.on("close", () => { if (!response.writableFinished) stat.clientClosed = true; });
    if (payload.state.prompt === "d04 hold") return;
    if (model === "jev-1.13.0") return json(response, 200, { model, answers: { tier: {
      type: "choice", choice: "general", confidence: 1, probabilities: { general: 1 },
    } } });
    return nativeFixtureResponse(request, response, payload.state.prompt);
  });
}

function nativeFixtureResponse(request, response, prompt) {
  const diagnostic = prompt.startsWith("Assess this synthetic follow-up for tier selection.");
  const mode = diagnostic ? diagnosticClassifierMode : "success";
  if (mode === "timeout") return; // Receiver stays open until the bounded caller aborts.
  if (mode === "auth") return json(response, 401, { error: { message: "Unauthorized (401)" } });
  const answer = { type: "choice", choice: "general", confidence: mode === "low-confidence" ? 0.6 : 1, probabilities: { general: 1 } };
  if (request.url === "/v1/decisions") {
    if (prompt === "d05 gateway failure") {
      response.writeHead(504, { "content-type": "text/html" }).end("fixture gateway timeout");
      return;
    }
    return json(response, 200, { answers: [{ ...answer, name: "tier", probabilities: [{ value: "general", probability: 1 }] }] });
  }
  const result = { answers: { tier: answer } };
  return json(response, 200, request.url === "/v1/run" ? { success: true, result } : result);
}

function handleFixtureRequest(request, response) {
  response.on("error", () => {});
  request.on("error", () => {});
  if (request.method === "POST" && request.url?.startsWith("/_probe-gate/")) {
    const url = new URL(request.url, "http://127.0.0.1");
    const model = url.searchParams.get("model");
    if (!model) return json(response, 400, { error: "model is required" });
    if (url.pathname === "/_probe-gate/hold") heldProbeModels.add(model);
    else if (url.pathname === "/_probe-gate/release") {
      heldProbeModels.delete(model);
      for (const release of heldProbeWaiters.get(model) ?? []) release();
      heldProbeWaiters.delete(model);
    } else return json(response, 404, { error: "unknown probe gate action" });
    return json(response, 200, { model, held: heldProbeModels.has(model) });
  }
  if (request.method === "POST" && request.url?.startsWith("/_generation-gate/")) {
    const url = new URL(request.url, "http://127.0.0.1");
    const model = url.searchParams.get("model");
    if (!model) return json(response, 400, { error: "model is required" });
    if (url.pathname === "/_generation-gate/hold") heldGenerationModels.add(model);
    else if (url.pathname === "/_generation-gate/release") {
      heldGenerationModels.delete(model);
      for (const release of heldGenerationWaiters.get(model) ?? []) release();
      heldGenerationWaiters.delete(model);
    } else return json(response, 404, { error: "unknown generation gate action" });
    return json(response, 200, { model, held: heldGenerationModels.has(model) });
  }
  if (request.url === "/_stats") return json(response, 200, { attempts: Object.fromEntries(attempts), stats, catalogRequests });
  if (request.method === "GET" && request.url === "/v1/models") {
    catalogRequests++;
    return json(response, 200, {
      object: "list",
      data: ["new", "probe-slow"].map((id) => ({ id, object: "model" })),
    });
  }
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") return json(response, 404, { error: "not found" });
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const payload = JSON.parse(body || "{}");
    const model = payload.model ?? "unknown";
    const attempt = (attempts.get(model) ?? 0) + 1;
    attempts.set(model, attempt);
    const classifierRequest = JSON.stringify(payload.messages ?? [])
      .includes("Classify the request into exactly one category.");
    const probeRequest = JSON.stringify(payload.messages ?? []).includes("1+1=");
    const authorization = request.headers.authorization ?? "";
    const provider = authorization === "Bearer ui-fixture-backup-only"
      ? "fake-backup"
      : authorization === "Bearer fixture-only"
        ? "fake"
        : authorization.startsWith("Bearer fixture-")
          ? authorization.slice("Bearer fixture-".length)
          : "fake";
    const kind = classifierRequest ? "classifier" : probeRequest ? "probe" : "generation";
    const userMessages = (payload.messages ?? []).filter((message) => message.role === "user").map((message) =>
      (typeof message.content === "string" ? message.content : (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("")));
    const stat = {
      provider,
      model,
      attempt,
      kind,
      ...(kind === "generation" ? { userMessageDigest: createHash("sha256").update(userMessages.at(-1) ?? "").digest("hex") } : {}),
      completed: false,
    };
    stats.push(stat);
    response.on("finish", () => { stat.completed = true; });
    response.on("close", () => { if (!response.writableFinished) stat.clientClosed = true; });
    const generationAttempt = kind === "generation" ? (generationAttempts.get(model) ?? 0) + 1 : 0;
    if (kind === "generation") generationAttempts.set(model, generationAttempt);
    if (kind === "generation" && heldGenerationModels.has(model)) {
      const waiters = heldGenerationWaiters.get(model) ?? [];
      heldGenerationWaiters.set(model, waiters);
      waiters.push(() => {
        stat.gateReleased = true;
        if (response.destroyed) return;
        if (model === "slow-partial") {
          response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          response.write(`data: ${JSON.stringify({ id: "fake-partial", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "partial output" }, finish_reason: null }] })}\n\n`, () => response.socket.destroy());
          return;
        }
        if (model === "queue-tool-then-fail" && generationAttempt === 1) return toolCallSse(response);
        if (model === "queue-tool-then-fail" && generationAttempt > 1) return json(response, 402, { error: { message: "You have no remaining credits. Synthetic queued allowance failure." } });
        sse(response, "gate released");
      });
      return;
    }
    if (model === "partial-allowance") { stat.syntheticOutcome = "partial_output_then_usage_limit_reached"; return partialAllowanceSse(response); }
    if (["tool-then-fail", "queue-tool-then-fail"].includes(model) && generationAttempt === 1) return toolCallSse(response);
    if (["tool-then-fail", "queue-tool-then-fail"].includes(model) && generationAttempt > 1) return json(response, 402, { error: { message: "You have no remaining credits; synthetic allowance failure after tool result." } });
    if (model === "credits-exhausted") return json(response, 402, {
      error: { message: "You have no remaining credits. Purchase pre-paid credits to continue using Inference Providers. Alternatively, subscribe to PRO to get monthly included credits." },
    });
    if (model === "background-credits-exhausted" && probeRequest) return json(response, 402, {
      error: { message: "You have no remaining credits. Purchase pre-paid credits to continue using Inference Providers." },
    });
    if (model === "codex-like-temperature-rejects" && probeRequest && payload.temperature !== undefined) return json(response, 400, {
      error: { message: "Unsupported parameter: temperature" },
    });
    if (model === "subscription-required") return json(response, 403, {
      type: "error",
      error: { api_error: { message: "An active OpenCode Go subscription is required to use Go" } },
    });
    if (model === "usage-exhausted" || model === "usage-exhausted-alternate") return json(response, 429, { error: { code: "usage_limit_reached", message: "The usage limit has been reached. Please try again later." } });
    if (model === "quota") return json(response, 429, { error: { message: "quota exhausted" } }, { "retry-after": "1" });
    if (model === "rate-limit-429") return json(response, 429, { error: { code: "rate_limit_exceeded", message: "Too many requests" } }, { "retry-after": "60" });
    if (model === "rate-limit-then-ok" && generationAttempt === 1) return json(response, 429, { error: { message: "Too many requests" } });
    if (model === "spoofed-rate-limit" || model === "spoofed-rate-limit-space") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const message = model === "spoofed-rate-limit-space" ? "429 Too many requests" : "429: Too many requests";
      response.end(`data: ${JSON.stringify({ error: { message } })}\n\n`);
      return;
    }
    if (model === "fail") return json(response, 500, { error: { message: "simulated provider failure" } });
    if (model === "fail-then-ok" && attempt === 1) return json(response, 500, { error: { message: "simulated transient failure" } });
    if (model === "classifier") return sse(response, "general");
    if (model === "malformed-sse") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      return response.end("data: {malformed-json\n\n");
    }
    if (model === "partial") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      return response.write(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] })}\n\n`, () => response.socket.destroy());
    }
    if (model === "probe-slow") return setTimeout(() => sse(response, "probe-slow-done"), 32_000);
    if (model === "probe-background-slow-fail" && probeRequest) {
      return setTimeout(() => json(response, 500, { error: { message: "probe-only failure" } }), 1_000);
    }
    if (probeRequest && heldProbeModels.has(model)) {
      const waiters = heldProbeWaiters.get(model) ?? [];
      heldProbeWaiters.set(model, waiters);
      waiters.push(() => {
        stat.gateReleased = true;
        if (response.destroyed) return;
        if (model === "registered-inaccessible") return json(response, 403, {
          error: { message: "synthetic fixture model is registered but inaccessible" },
        });
        sse(response, "held-probe-released");
      });
      return;
    }
    if (model === "registered-inaccessible") return json(response, 403, {
      error: { message: "synthetic fixture model is registered but inaccessible" },
    });
    if (simpleFixture(response, model, payload, generationAttempt)) return;
    return defaultGenerationFixture(response, provider, userMessages.at(-1), model, payload);
  });
}

function configureDiagnosticMode(request, response) {
  const mode = request.url.slice("/_classifier-diagnostic/".length);
  if (!["success", "low-confidence", "timeout", "auth"].includes(mode)) return json(response, 400, { error: "Invalid diagnostic fixture mode" });
  diagnosticClassifierMode = mode;
  return json(response, 200, { mode });
}

const server = http.createServer((request, response) => {
  if (request.method === "POST" && request.url?.startsWith("/_classifier-diagnostic/")) return configureDiagnosticMode(request, response);
  if (request.method === "POST" && ["/v1/systemone", "/v1/run", "/v1/decisions"].includes(request.url)) return systemOneFixture(request, response);
  if (request.method === "POST" && request.url?.startsWith("/_allowance?")) {
    const value = new URL(request.url, "http://127.0.0.1").searchParams.get("usedPercent");
    const used = Number(value);
    if (value === null || value.trim() === "" || !Number.isFinite(used) || used < 0 || used > 100) return json(response, 400, { error: "Invalid used percent" });
    codexUsedPercent = used;
    codexIncludeWeekly = true;
    return json(response, 200, { usedPercent: codexUsedPercent });
  }
  if (request.method === "GET" && request.url === "/backend-api/wham/usage") {
    const reset = codexReset;
    return json(response, 200, { account_id: "fixture-account", rate_limit: {
      primary_window: { used_percent: codexUsedPercent, limit_window_seconds: 18000, reset_at: reset },
      ...(codexIncludeWeekly ? { secondary_window: { used_percent: codexUsedPercent, limit_window_seconds: 604800, reset_at: reset + 604800 } } : {}),
    } });
  }
  if (request.method === "POST" && ["/backend-api/codex/responses", "/codex/responses", "/responses"].includes(request.url)) return codexAllowanceFixture(request, response);
  return handleFixtureRequest(request, response);
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
