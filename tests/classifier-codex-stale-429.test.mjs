// Reuses the injected registry/fetch seam from issue #258 comment 7139353323
// (native @earendil-works/pi-ai Codex Responses transport + real classifyWithLLM).
// Every request uses injected fetch; no live provider or production change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { streamSimple as codex } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { classifyWithLLM } from "../classifier.ts";

const shared = {
  name: "Fixture model", reasoning: false,
  input: ["text"], contextWindow: 8192, maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const codexModel = {
  ...shared, id: "fixture-codex", provider: "openai-codex",
  api: "openai-codex-responses", baseUrl: "https://example.invalid/backend-api",
};
const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" } })).toString("base64url")}.synthetic-signature`;
const context = { messages: [{ role: "user", content: "fixture", timestamp: 0 }], tools: [] };

function failure(status, retryAfter = "0", extra = {}) {
  const code = status === 429 ? "rate_limit_exceeded" : "server_error";
  const message = status === 429 ? "Rate limit reached" : "Internal server error";
  return new Response(JSON.stringify({ error: { code, message, type: code, ...extra } }), {
    status, headers: { "content-type": "application/json", "retry-after": retryAfter, "retry-after-ms": "0" },
  });
}
function sse(events) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
function success() {
  return sse([
    { type: "response.output_item.added", output_index: 0, item: { id: "msg_fixture", type: "message", role: "assistant", content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "quick" },
    { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [{ id: "msg_fixture", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "quick", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
}
function assertRequest(input) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  assert.equal(url.hostname, "example.invalid");
}

async function classifierJourney(mode) {
  const controller = new AbortController();
  const callbacks = [], forwarded = [];
  let requests = 0, terminal;
  const model = { ...codexModel, id: `fixture-${mode}` };
  const ctx = {
    signal: controller.signal,
    modelRegistry: {
      streamSimple(requestModel, requestContext, options) {
        assert.equal(requestModel.id, model.id);
        const stream = codex(requestModel, requestContext, {
          ...options, apiKey: token, transport: "sse", maxRetries: 1, maxRetryDelayMs: 100, timeoutMs: 1000,
          onResponse: async (response, physical) => {
            callbacks.push({ status: response.status, retryAfter: response.headers["retry-after"], model: physical.id });
            await options.onResponse?.(response, physical);
            if (mode === "abort") controller.abort();
          },
          fetch: async (input) => {
            assertRequest(input);
            requests += 1;
            if (requests === 1) return failure(429, "0");
            if (mode === "success") return success();
            if (mode === "second-429") return failure(429, "1");
            if (mode === "network") throw new Error("fixture network failure");
            assert.fail(`unexpected dispatch after abort: ${requests}`);
          },
        });
        return { result: async () => { terminal = await stream.result(); return terminal; } };
      },
    },
  };
  const tier = await classifyWithLLM(ctx, { kind: "registry", model }, ["quick", "deep"], "fixture", {
    method: "direct",
    onProviderHttpResponse: async (physical, status, retryAfter, errorMessage) => {
      forwarded.push({ model: physical.id, status, retryAfter, errorMessage });
    },
  }, controller.signal);
  assert.ok(terminal, "native terminal result must be reached");
  assert.equal(terminal.model, model.id);
  return { tier, requests, callbacks, forwarded, stopReason: terminal.stopReason, errorMessage: terminal.errorMessage };
}

for (const mode of ["success", "network", "second-429", "abort"]) {
  test(`native Codex 429 then ${mode}: no stale terminal authority`, { timeout: 5000 }, async (t) => {
    const r = await classifierJourney(mode);
    assert.equal(r.requests, mode === "abort" ? 1 : 2, "exact native request count");
    assert.deepEqual(r.callbacks.map((entry) => entry.status),
      mode === "success" ? [429, 200] : mode === "second-429" ? [429, 429] : [429],
      "intermediate responses stay visible as hints");
    assert.deepEqual(r.forwarded, [], "an earlier 429 must not reach the action writer");
    if (mode === "success") {
      assert.equal(r.tier, "quick");
      assert.equal(r.stopReason, "stop");
    } else if (mode === "abort") {
      assert.equal(r.tier, undefined);
      assert.equal(r.stopReason, "aborted");
    } else {
      assert.equal(r.tier, undefined);
      assert.equal(r.stopReason, "error");
    }
    t.diagnostic(JSON.stringify(r));
  });
}

test("concurrent native Codex journeys keep identity and retry hints distinct", { timeout: 5000 }, async () => {
  const [a, b] = await Promise.all([classifierJourney("network"), classifierJourney("second-429")]);
  assert.deepEqual(a.callbacks.map((entry) => [entry.model, entry.retryAfter]), [["fixture-network", "0"]]);
  assert.deepEqual(b.callbacks.map((entry) => [entry.model, entry.retryAfter]), [["fixture-second-429", "0"], ["fixture-second-429", "1"]]);
  assert.deepEqual(a.forwarded, []);
  assert.deepEqual(b.forwarded, []);
});
