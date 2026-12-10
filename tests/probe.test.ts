import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProbe, DEFAULT_PROBE_CONCURRENCY, probeOptionsFromConfig, readRecentCompleteProbeReport, readRecentCompleteProbeReportCacheHit, validateCompleteProbeReport } from "../probe.ts";
import { flushDebug, setupDebug } from "../debug.ts";
import { delay } from "./helpers.ts";
import { streamSimple as streamCodexSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";

describe("probe transport", () => {
  it("uses modelRegistry.streamSimple", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-"));
    const model = {
      provider: "openai-codex",
      id: "gpt-5.4-mini",
      api: "openai-codex-responses",
      cost: { input: 0.75, output: 4.5 },
      baseUrl: "https://example.invalid/v1",
    };
    const cwdBefore = process.cwd();

    try {
      const ctx = {
        modelRegistry: {
          getAvailable: () => [model],
          streamSimple: () => ({
            result: async () => ({
              role: "assistant",
              api: "openai-codex-responses",
              provider: "openai-codex",
              model: "gpt-5.4-mini",
              content: [{ type: "text", text: "2" }],
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            }),
          }),
        },
      } as never;

      process.chdir(cwd);
      const result = await runProbe(ctx, {});
      assert.equal(result.persisted, true);
      assert.equal(result.results[0]?.status, "ok");
      assert.equal(result.results[0]?.model, "gpt-5.4-mini");
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reports disabled, incomplete and failed persistence without replacing stale reports", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-persist-"));
    const previous = process.cwd();
    const model = { provider: "fixture", id: "one", api: "openai-completions", cost: { input: 0, output: 0 } };
    const ctx = { modelRegistry: { getAvailable: () => [model], streamSimple: () => { throw new Error("offline"); } } } as never;
    try {
      process.chdir(cwd);
      mkdirSync(".pi");
      writeFileSync(".pi/bifrost-probe.json", "stale");
      const disabled = await runProbe(ctx, { persist: false, sessionFallback: false });
      assert.equal(disabled.persisted, false);
      const incomplete = await runProbe(ctx, { models: [], sessionFallback: false });
      assert.equal(incomplete.persisted, false);
      assert.equal(readFileSync(".pi/bifrost-probe.json", "utf8"), "stale");
      rmSync(".pi/bifrost-probe.json");
      mkdirSync(".pi/bifrost-probe.json");
      const failed = await runProbe(ctx, { sessionFallback: false });
      assert.equal(failed.persisted, false);
      assert.equal(failed.results.length, 1);
    } finally {
      process.chdir(previous);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("falls back to minimal session when stream is empty", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-"));
    const model = {
      provider: "openai-codex",
      id: "gpt-5.4-mini",
      api: "openai-codex-responses",
      cost: { input: 0.75, output: 4.5 },
      baseUrl: "https://example.invalid/v1",
    };
    const cwdBefore = process.cwd();

    try {
      const ctx = {
        cwd,
        modelRegistry: {
          getAvailable: () => [model],
          streamSimple: () => ({
            result: async () => ({
              role: "assistant",
              api: "openai-codex-responses",
              provider: "openai-codex",
              model: "gpt-5.4-mini",
              content: [],
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            }),
          }),
        },
      } as never;

      process.chdir(cwd);
      const result = await runProbe(ctx, { promptWithSession: async () => "2" });
      assert.equal(result.results[0]?.status, "ok");
      assert.equal(result.results[0]?.model, "gpt-5.4-mini");
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  for (const scenario of ["success", "empty", "error", "timeout", "cancelled"] as const) {
    it(`measures full elapsed duration for a ${scenario} fallback`, async (t) => {
      let now = 0;
      t.mock.method(performance, "now", () => now);
      const model = { provider: "fixture", id: "duration", api: "openai-completions" };
      const controller = new AbortController();
      const ctx = {
        modelRegistry: {
          getAvailable: () => [model],
          streamSimple: () => ({
            result: async () => {
              now = 10;
              return { stopReason: "stop", content: [], usage: { totalTokens: 1 } };
            },
          }),
        },
      } as never;
      const result = await runProbe(ctx, {
        persist: false,
        signal: controller.signal,
        timeoutMs: scenario === "timeout" ? 20 : 2_000,
        promptWithSession: async (_model, _prompt, { signal }) => {
          if (scenario === "timeout") {
            await new Promise<void>((resolve) => {
              if (signal?.aborted) resolve();
              else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          now = 80;
          if (scenario === "cancelled") controller.abort();
          if (scenario === "error") throw new Error("fixture fallback failed");
          return scenario === "empty" ? undefined : "2";
        },
      });
      const expected = { success: "ok", empty: "error", error: "error", timeout: "timeout", cancelled: "skipped" } as const;
      assert.equal(result.results[0]?.status, expected[scenario]);
      assert.equal(result.results[0]?.duration_ms, 80);
    });
  }

  for (const scenario of ["success", "error", "timeout"] as const) {
    it(`measures elapsed duration for a ${scenario} primary attempt`, async (t) => {
      let now = 0;
      t.mock.method(performance, "now", () => now);
      const model = { provider: "fixture", id: "primary-duration", api: "openai-completions" };
      let fallbackCalls = 0;
      const ctx = {
        modelRegistry: {
          getAvailable: () => [model],
          streamSimple: (_model: unknown, _context: unknown, options: { signal: AbortSignal }) => ({
            result: () =>
              scenario === "timeout"
                // Registered before the race adds its own listener, so the clock
                // is advanced before the abort settles the attempt.
                ? new Promise((_resolve, reject) => {
                  options.signal.addEventListener("abort", () => {
                    now = 70;
                    reject(new DOMException("Aborted", "AbortError"));
                  }, { once: true });
                })
                : Promise.resolve().then(() => {
                  now = 70;
                  return scenario === "error"
                    ? { stopReason: "error", errorMessage: "HTTP 500: fixture", content: [], usage: { totalTokens: 1 } }
                    : { stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 2 } };
                }),
          }),
        },
      } as never;
      const result = await runProbe(ctx, {
        persist: false,
        timeoutMs: scenario === "timeout" ? 20 : 2_000,
        promptWithSession: async () => { fallbackCalls++; return "2"; },
      });
      const expected = { success: "ok", error: "error", timeout: "timeout" } as const;
      assert.equal(result.results[0]?.status, expected[scenario]);
      assert.equal(result.results[0]?.duration_ms, 70, "the primary attempt's elapsed time is reported");
      assert.equal(fallbackCalls, 0);
    });
  }

  it("measures elapsed duration for an empty primary with no session fallback", async (t) => {
    // The config-agent path passes sessionFallback: false, so an empty stream ends
    // as an error rather than a second request. Its elapsed time still has to be
    // reported instead of the initial zero.
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const model = { provider: "fixture", id: "primary-empty", api: "openai-completions" };
    let fallbackCalls = 0;
    const ctx = {
      modelRegistry: {
        getAvailable: () => [model],
        streamSimple: () => ({
          result: async () => {
            now = 60;
            return { stopReason: "stop", content: [], usage: { totalTokens: 1 } };
          },
        }),
      },
    } as never;
    const result = await runProbe(ctx, {
      persist: false,
      sessionFallback: false,
      promptWithSession: async () => { fallbackCalls++; return "2"; },
    });
    assert.equal(result.results[0]?.status, "error");
    assert.equal(result.results[0]?.error, "empty response");
    assert.equal(result.results[0]?.duration_ms, 60, "an empty primary still reports its elapsed time");
    assert.equal(fallbackCalls, 0);
  });

  it("skips dispatch entirely when the signal is already aborted", async () => {
    const model = { provider: "fixture", id: "pre-aborted", api: "openai-completions" };
    const controller = new AbortController();
    controller.abort();
    let dispatched = 0;
    const ctx = {
      modelRegistry: {
        getAvailable: () => [model],
        streamSimple: () => { dispatched++; throw new Error("must not dispatch"); },
      },
    } as never;
    const result = await runProbe(ctx, { persist: false, signal: controller.signal });
    assert.equal(dispatched, 0, "an aborted signal must not dispatch a primary attempt");
    assert.equal(result.persisted, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.results.length, 0);
  });

  it("sends exactly one primary invocation when the caller disables the session fallback", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-single-"));
    const model = { provider: "fixture", id: "quiet", api: "openai-completions", cost: { input: 0, output: 0 } };
    const cwdBefore = process.cwd();
    let fallbackCalls = 0;
    const ctx = {
      modelRegistry: {
        getAvailable: () => [model],
        streamSimple: () => ({
          result: async () => ({
            role: "assistant",
            api: "openai-completions",
            provider: model.provider,
            model: model.id,
            content: [],
            usage: { totalTokens: 0 },
            stopReason: "stop",
            timestamp: Date.now(),
          }),
        }),
      },
    } as never;

    try {
      process.chdir(cwd);
      const result = await runProbe(ctx, {
        promptWithSession: async () => { fallbackCalls++; return "2"; },
        sessionFallback: false,
      });
      assert.equal(fallbackCalls, 0, "a one-request caller must not reach the session prompt");
      assert.equal(result.results[0]?.status, "error");
      assert.equal(result.results[0]?.error, "empty response");
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not write the init cache when the caller disables persistence", async () => {
    // A candidate check asks a narrower question than `/bifrost init`, so its
    // answer must not replace the init cache for the hour the cache lives.
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-no-persist-"));
    const model = { provider: "fixture", id: "candidate", api: "openai-completions", cost: { input: 0, output: 0 } };
    const cwdBefore = process.cwd();
    const ctx = {
      modelRegistry: {
        getAvailable: () => [model],
        streamSimple: () => ({
          result: async () => ({
            role: "assistant",
            api: "openai-completions",
            provider: model.provider,
            model: model.id,
            content: [{ type: "text", text: "2" }],
            usage: { totalTokens: 1 },
            stopReason: "stop",
            timestamp: Date.now(),
          }),
        }),
      },
    } as never;

    try {
      process.chdir(cwd);
      const result = await runProbe(ctx, { promptWithSession: async () => "2", persist: false });
      assert.equal(result.results[0]?.status, "ok");
      assert.equal(existsSync(join(cwd, ".pi", "bifrost-probe.json")), false, "a candidate check must leave the init cache alone");
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not send session fallback after a provider error, even when content is empty", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-provider-error-"));
    const model = { provider: "fixture", id: "limited", api: "openai-completions", cost: { input: 0, output: 0 } };
    const cwdBefore = process.cwd();
    let content: Array<{ type: string; text?: string }> = [];
    let fallbackCalls = 0;
    const ctx = {
      modelRegistry: {
        getAvailable: () => [model],
        streamSimple: () => ({
          result: async () => ({
            role: "assistant",
            api: "openai-completions",
            provider: model.provider,
            model: model.id,
            content,
            usage: { totalTokens: 0 },
            stopReason: "error",
            errorMessage: "HTTP 402: no remaining credits",
            timestamp: Date.now(),
          }),
        }),
      },
    } as never;

    try {
      process.chdir(cwd);
      for (const errorContent of [[], [{ type: "text", text: "partial" }]]) {
        content = errorContent;
        const result = await runProbe(ctx, { promptWithSession: async () => { fallbackCalls++; return "2"; } });
        assert.equal(result.results[0]?.status, "error");
      }
      assert.equal(fallbackCalls, 0);
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("omits unsupported temperature from the native Codex health request", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-codex-temperature-"));
    const model = {
      provider: "openai-codex",
      id: "gpt-fixture",
      api: "openai-codex-responses",
      baseUrl: "https://chatgpt.com/backend-api",
      reasoning: false,
      input: ["text"],
      contextWindow: 8_192,
      maxTokens: 4_096,
      cost: { input: 0.1, output: 0.1 },
    };
    const accountClaim = Buffer.from(JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" },
    })).toString("base64url");
    const syntheticJwt = `e30.${accountClaim}.synthetic-signature`;
    const cwdBefore = process.cwd();
    let payload: Record<string, unknown> | undefined;
    let probeOptions: Record<string, unknown> | undefined;

    try {
      const ctx = {
        modelRegistry: {
          getAvailable: () => [model],
          streamSimple: (requestModel: typeof model, context: unknown, options: Record<string, unknown>) => {
            probeOptions = options;
            return streamCodexSimple(requestModel as never, context as never, {
              ...options,
              apiKey: syntheticJwt,
              transport: "sse",
              maxRetries: 0,
              onPayload: (request: unknown) => { payload = request as Record<string, unknown>; },
              fetch: async () => {
                if (payload?.temperature !== undefined) {
                  return new Response(JSON.stringify({ error: { message: "Unsupported parameter: temperature" } }), {
                    status: 400,
                    headers: { "content-type": "application/json" },
                  });
                }
                const events = [
                  {
                    type: "response.output_item.added",
                    output_index: 0,
                    item: { id: "msg_fixture", type: "message", role: "assistant", content: [] },
                  },
                  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "2" },
                  {
                    type: "response.completed",
                    response: {
                      id: "resp_fixture",
                      status: "completed",
                      output: [{ id: "msg_fixture", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "2", annotations: [] }] }],
                      usage: { input_tokens: 1, output_tokens: 1 },
                    },
                  },
                ];
                const sse = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
                return new Response(sse, {
                  headers: { "content-type": "text/event-stream" },
                });
              },
            } as never);
          },
        },
      } as never;

      process.chdir(cwd);
      const result = await runProbe(ctx, { timeoutMs: 2_000 });
      assert.ok(probeOptions, "native Codex test stream was called");
      assert.ok(payload, "native Codex request payload was built");
      assert.equal(result.results[0]?.status, "ok", result.results[0]?.error ?? "probe did not succeed");
      assert.equal(payload?.temperature, undefined);
      // The host owns Codex request serialization. Pi 1.9.0 forwards the output
      // limit the probe requests, floored at its documented minimum of 16, so the
      // assertion pins the actual forwarded bound rather than any number.
      assert.equal(payload?.max_output_tokens, 16, "the host forwards the output limit it was given");
      assert.equal(payload?.model, "gpt-fixture");
      assert.equal(probeOptions?.temperature, undefined);
      assert.equal(probeOptions?.maxTokens, 5);
      assert.equal(probeOptions?.cacheRetention, "none");
      assert.ok(probeOptions?.signal instanceof AbortSignal);
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("probe with many models and slow responses", () => {
  it("handles 500 models with mixed fast/slow responses, respects concurrency and timeout", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-500-"));
    const cwdBefore = process.cwd();
    const MODEL_COUNT = 500;
    const TIMEOUT_MS = 500;

    // Create 500 models: even indices are slow, odd are fast
    const models = Array.from({ length: MODEL_COUNT }, (_, i) => ({
      provider: "test",
      id: `model-${i}`,
      api: "openai-completions",
      cost: { input: 1, output: 2 },
      baseUrl: "http://localhost/v1",
    }));

    let activeWorkers = 0;
    let maxConcurrentWorkers = 0;
    const progressCalls: Array<{ done: number; total: number }> = [];

    try {
      const ctx = {
        modelRegistry: {
          getAvailable: () => models,
          streamSimple: (_model: typeof models[0], _messages: unknown, options: { signal: AbortSignal }) => {
            const model = _model;
            const signal = options.signal;
            const index = models.indexOf(model);
            const isSlow = index % 2 === 0;
            return {
              result: async () => {
                activeWorkers++;
                maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
                try {
                  if (isSlow) {
                    await new Promise<never>((_, reject) => {
                      const abort = () => reject(new DOMException("Aborted", "AbortError"));
                      if (signal.aborted) abort();
                      else signal.addEventListener("abort", abort, { once: true });
                    });
                  }
                  return {
                    role: "assistant",
                    api: "openai-completions",
                    provider: model.provider,
                    model: model.id,
                    content: [{ type: "text", text: "ok" }],
                    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                    stopReason: "stop",
                    timestamp: Date.now(),
                  };
                } finally {
                  activeWorkers--;
                }
              },
            };
          },
        },
      } as never;

      process.chdir(cwd);
      const result = await runProbe(ctx, {
        timeoutMs: TIMEOUT_MS,
        onProgress: (done, total, last) => {
          progressCalls.push({ done, total });
          assert.equal(total, MODEL_COUNT);
          assert.equal(last.provider, "test");
        },
      });

      // Verify results count
      assert.equal(result.results.length, MODEL_COUNT);

      // Verify all models have a result in correct order
      for (let i = 0; i < MODEL_COUNT; i++) {
        const r = result.results[i];
        assert.equal(r?.provider, "test");
        assert.equal(r?.model, `model-${i}`);
      }

      // Verify slow models timed out, fast models succeeded
      let timeoutCount = 0;
      let okCount = 0;
      for (let i = 0; i < MODEL_COUNT; i++) {
        const r = result.results[i];
        const isSlow = i % 2 === 0;
        if (isSlow) {
          assert.equal(r?.status, "timeout", `model-${i} should be timeout`);
          timeoutCount++;
        } else {
          assert.equal(r?.status, "ok", `model-${i} should be ok`);
          okCount++;
        }
      }
      assert.equal(timeoutCount, Math.ceil(MODEL_COUNT / 2));
      assert.equal(okCount, Math.floor(MODEL_COUNT / 2));

      // Verify concurrency limit (default cap)
      assert.ok(maxConcurrentWorkers <= DEFAULT_PROBE_CONCURRENCY, `max concurrent workers ${maxConcurrentWorkers} should not exceed ${DEFAULT_PROBE_CONCURRENCY}`);
      assert.ok(maxConcurrentWorkers >= DEFAULT_PROBE_CONCURRENCY || maxConcurrentWorkers === MODEL_COUNT, `should reach max concurrency of ${DEFAULT_PROBE_CONCURRENCY} or total models`);

      // Verify progress was called for each completion
      assert.equal(progressCalls.length, MODEL_COUNT);
      assert.equal(progressCalls[progressCalls.length - 1]?.done, MODEL_COUNT);

      // Verify results are written to file
      const probePath = join(cwd, ".pi", "bifrost-probe.json");
      const probeData = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(probePath, "utf-8")));
      assert.equal(probeData.length, MODEL_COUNT);
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("probe debug evidence", () => {
  it("records catalog identities, sanitized outcomes, and why an incomplete run was not cached", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-debug-"));
    const logPath = join(cwd, "probe.jsonl");
    const cwdBefore = process.cwd();
    const models = [
      { provider: "openai-codex", id: "gpt-fixture", api: "openai-codex-responses", cost: { input: 1, output: 2 } },
      { provider: "fixture", id: "limited", api: "openai-completions", cost: { input: 0, output: 0 } },
      { provider: "fixture", id: "healthy", api: "openai-completions", cost: { input: 1, output: 1 } },
      { provider: "fixture", id: "unsupported", api: "openai-completions", cost: { input: 1, output: 1 } },
      { provider: "openai-codex", id: "codex-auth", api: "openai-codex-responses" },
    ];
    const ctx = {
      modelRegistry: {
        getAvailable: () => models,
        streamSimple: (model: typeof models[number]) => ({ result: async () => model.id === "limited"
          ? ({ stopReason: "error", errorMessage: "secret=provider-token HTTP 429 quota exceeded" })
          : model.id === "unsupported"
            ? ({ stopReason: "error", errorMessage: "HTTP 400: Unsupported parameter: temperature secret=provider-token" })
            : model.id === "codex-auth"
              ? ({ stopReason: "error", errorMessage: "Failed to extract accountId from token" })
              : ({ stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 } }) }),
      },
    } as never;

    try {
      process.chdir(cwd);
      setupDebug({ enabled: true, path: logPath }, cwd);
      const result = await runProbe(ctx, { shouldProbe: (model) => model.id !== "gpt-fixture" });
      await flushDebug(1_000);
      const rows = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const outcomes = rows.filter((row) => row.event === "model_result");
      assert.equal(new Set(rows.map((row) => row.runId)).size, 1);
      assert.equal(result.results.length, 5);
      assert.deepEqual(outcomes.map(({ model, status, reason }) => [model, status, reason]).sort(), [
        ["gpt-fixture", "skipped", "not_eligible"],
        ["healthy", "ok", null],
        ["limited", "error", "rate_limited"],
        ["unsupported", "error", "unsupported_parameter"],
        ["codex-auth", "error", "authentication_or_access"],
      ].sort());
      assert.ok(rows.some((row) => row.event === "catalog" && row.modelCount === 5 && row.providerCounts["openai-codex"] === 2));
      const unsupported = outcomes.find((row) => row.model === "unsupported");
      assert.deepEqual([unsupported.reason, unsupported.httpStatus, unsupported.parameter], ["unsupported_parameter", 400, "temperature"]);
      const terminal = rows.find((row) => row.event === "complete");
      assert.equal(terminal.cache, "not_written");
      assert.equal(terminal.cacheReason, "incomplete_report");
      assert.equal(JSON.stringify(rows).includes("provider-token"), false);
      assert.equal(existsSync(join(cwd, ".pi", "bifrost-probe.json")), false);
    } finally {
      setupDebug({ enabled: false, path: logPath }, cwd);
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("records callback failures before preserving the original rejection", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-debug-callback-"));
    const logPath = join(cwd, "probe.jsonl");
    const cwdBefore = process.cwd();
    const failure = new Error("callback failure fixture");
    try {
      process.chdir(cwd);
      setupDebug({ enabled: true, path: logPath }, cwd);
      const model = { provider: "fixture", id: "one", api: "openai-completions", cost: { input: 1, output: 1 } };
      const ctx = { modelRegistry: { getAvailable: () => [model], streamSimple: () => ({ result: async () => ({
        stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 },
      }) }) } } as never;
      await assert.rejects(runProbe(ctx, { onProgress: () => { throw failure; } }), (error) => error === failure);
      await flushDebug(1_000);
      const rows = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(rows.find((row) => row.event === "complete").cacheReason, "worker_failed");
      assert.equal(rows.filter((row) => row.event === "model_result").length, 1);
    } finally {
      setupDebug({ enabled: false, path: logPath }, cwd);
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("contains sibling workers when a progress callback rejects the run", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-worker-failure-"));
    const cwdBefore = process.cwd();
    const failure = new Error("progress callback failure");
    const models = Array.from({ length: 4 }, (_, i) => ({
      provider: "fixture", id: `m${i}`, api: "openai-completions", cost: { input: 1, output: 1 },
    }));
    const response = { stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 } };
    let releaseFirst!: (value: typeof response) => void;
    let releaseSibling!: (value: typeof response) => void;
    const first = new Promise<typeof response>((resolve) => { releaseFirst = resolve; });
    const sibling = new Promise<typeof response>((resolve) => { releaseSibling = resolve; });
    const claims: string[] = [];
    const progress: string[] = [];
    const signals: AbortSignal[] = [];
    const ctx = { modelRegistry: {
      getAvailable: () => models,
      streamSimple: (model: typeof models[number], _context: unknown, options: { signal: AbortSignal }) => {
        claims.push(model.id);
        signals.push(options.signal);
        return { result: () => model.id === "m0" ? first : model.id === "m1" ? sibling : Promise.resolve(response) };
      },
    } } as never;
    const logPath = join(cwd, "probe.jsonl");
    try {
      process.chdir(cwd);
      setupDebug({ enabled: true, path: logPath }, cwd);
      const running = runProbe(ctx, {
        concurrency: 2,
        onProgress: (_done, _total, result) => {
          progress.push(result.model);
          if (result.model === "m0") throw failure;
        },
      });
      assert.deepEqual(claims, ["m0", "m1"]);
      releaseFirst(response);
      await assert.rejects(running, (error) => error === failure);
      const siblingAborted = signals[1]?.aborted;
      releaseSibling(response);
      // Drain the finite fake-response microtask chain before checking late effects.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await flushDebug(1_000);
      const rows = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(claims, ["m0", "m1"], "no new provider work after rejection");
      assert.deepEqual(progress, ["m0"], "no late progress after rejection");
      assert.equal(siblingAborted, true, "in-flight sibling received abort");
      assert.equal(rows.filter((row) => row.event === "model_result").length, 1);
      const terminal = rows.filter((row) => row.event === "complete");
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0].cacheReason, "worker_failed");
      assert.equal(rows.at(-1)?.event, "complete");
      assert.equal(existsSync(join(cwd, ".pi", "bifrost-probe.json")), false);
    } finally {
      releaseFirst(response);
      releaseSibling(response);
      setupDebug({ enabled: false, path: logPath }, cwd);
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("revokes siblings before a skipped-model callback can start another worker", async () => {
    const failure = new Error("skipped callback failed");
    const models = ["skipped", "unclaimed"].map((id) => ({ provider: "fixture", id, api: "openai-completions" }));
    const claims: string[] = [];
    const ctx = { modelRegistry: {
      getAvailable: () => models,
      streamSimple: (model: typeof models[number]) => {
        claims.push(model.id);
        return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 } }) };
      },
    } } as never;
    await assert.rejects(runProbe(ctx, {
      concurrency: 2,
      shouldProbe: (model) => model.id !== "skipped",
      onProgress: () => { throw failure; },
    }), (error) => error === failure);
    assert.deepEqual(claims, []);
  });

  it("releases local abort listeners and timeout after fallback completes", async () => {
    const model = { provider: "fixture", id: "one", api: "openai-completions" };
    let localSignal!: AbortSignal;
    const ctx = { modelRegistry: { getAvailable: () => [model], streamSimple: (_m: unknown, _c: unknown, options: { signal: AbortSignal }) => {
      localSignal = options.signal;
      return { result: async () => ({ stopReason: "stop", content: [], usage: { totalTokens: 1 } }) };
    } } } as never;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const timer = originalSetTimeout(...args); timers.add(timer); return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
      timers.delete(timer); originalClearTimeout(timer);
    }) as typeof clearTimeout;
    try {
      const result = await runProbe(ctx, { persist: false, timeoutMs: 10_000, promptWithSession: async () => "2" });
      assert.equal(result.results[0]?.status, "ok");
      assert.equal(getEventListeners(localSignal, "abort").length, 0);
      assert.equal(timers.size, 0);
    } finally { globalThis.setTimeout = originalSetTimeout; globalThis.clearTimeout = originalClearTimeout; }
  });

  for (const transport of ["primary", "fallback"] as const) {
    it(`settles when ${transport} synchronously aborts and never returns`, async () => {
      const external = new AbortController();
      const model = { provider: "fixture", id: "one", api: "openai-completions" };
      const empty = { stopReason: "stop", content: [], usage: { totalTokens: 1 } };
      const ctx = { modelRegistry: { getAvailable: () => [model], streamSimple: () => ({ result: () => {
        if (transport === "primary") { external.abort(); return new Promise<typeof empty>(() => {}); }
        return Promise.resolve(empty);
      } }) } } as never;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          runProbe(ctx, { signal: external.signal, timeoutMs: 10_000, promptWithSession: () => {
            external.abort(); return new Promise<string>(() => {});
          } }),
          new Promise<never>((_, reject) => { watchdog = setTimeout(() => reject(new Error("probe watchdog expired")), 500); }),
        ]);
        assert.equal(result.cancelled, true);
        assert.equal(result.results[0]?.status, "skipped");
      } finally { clearTimeout(watchdog); }
    });
  }

  it("drains aborted workers before terminal failure even if primary and fallback ignore abort", async () => {
    const failure = new Error("first progress failed");
    const models = ["first", "primary-pending", "fallback-pending", "unclaimed"].map((id) => ({ provider: "fixture", id, api: "openai-completions" }));
    let releaseFirst!: (value: { stopReason: string; content: { type: string; text: string }[]; usage: { totalTokens: number } }) => void;
    const first = new Promise<Parameters<typeof releaseFirst>[0]>((resolve) => { releaseFirst = resolve; });
    const response = { stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 } };
    const claims: string[] = [];
    const progress: string[] = [];
    let fallbackStarted!: () => void;
    const fallbackReady = new Promise<void>((resolve) => { fallbackStarted = resolve; });
    let releaseFallback!: (value: string) => void;
    const fallback = new Promise<string>((resolve) => { releaseFallback = resolve; });
    const ctx = { modelRegistry: {
      getAvailable: () => models,
      streamSimple: (model: typeof models[number]) => {
        claims.push(model.id);
        return { result: () => model.id === "first" ? first
          : model.id === "fallback-pending" ? Promise.resolve({ ...response, content: [] })
            : new Promise<typeof response>(() => {}) };
      },
    } } as never;
    const running = runProbe(ctx, {
      concurrency: 3, persist: false,
      promptWithSession: async () => { fallbackStarted(); return fallback; },
      onProgress: (_done, _total, result) => { progress.push(result.model); if (result.model === "first") throw failure; },
    });
    await fallbackReady;
    releaseFirst(response);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await assert.rejects(Promise.race([running, new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("worker watchdog expired")), 500);
      })]), (error) => error === failure);
    } finally { clearTimeout(watchdog); }
    assert.deepEqual(claims, ["first", "primary-pending", "fallback-pending"]);
    assert.deepEqual(progress, ["first"]);
    releaseFallback("2");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(claims, ["first", "primary-pending", "fallback-pending"]);
    assert.deepEqual(progress, ["first"]);
  });

  it("keeps the first worker error and suppresses the other callback during cancellation", async () => {
    const firstError = new Error("first failure");
    const otherError = new Error("other failure");
    const models = ["first", "other", "unclaimed"].map((id) => ({ provider: "fixture", id, api: "openai-completions" }));
    const calls: string[] = [];
    const ctx = { modelRegistry: {
      getAvailable: () => models,
      streamSimple: (model: typeof models[number]) => {
        calls.push(model.id);
        return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 } }) };
      },
    } } as never;
    await assert.rejects(runProbe(ctx, {
      concurrency: 2,
      onProgress: (_done, _total, result) => { throw result.model === "first" ? firstError : otherError; },
    }), (error) => error === firstError);
    assert.deepEqual(calls, ["first", "other"]);
  });

  it("preserves a worker failure when the caller aborts concurrently", async () => {
    const failure = new Error("progress failed before caller abort");
    const external = new AbortController();
    const models = ["first", "sibling", "unclaimed"].map((id) => ({ provider: "fixture", id, api: "openai-completions" }));
    const claims: string[] = [];
    const ctx = { modelRegistry: {
      getAvailable: () => models,
      streamSimple: (model: typeof models[number]) => {
        claims.push(model.id);
        return { result: () => model.id === "first"
          ? Promise.resolve({ stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 } })
          : new Promise(() => {}) };
      },
    } } as never;
    await assert.rejects(runProbe(ctx, {
      concurrency: 2, signal: external.signal,
      onProgress: () => { external.abort(); throw failure; },
    }), (error) => error === failure);
    assert.deepEqual(claims, ["first", "sibling"]);
  });

  for (const cancel of [false, true]) {
    it(`multi-worker barrier ${cancel ? "cancellation suppresses late effects" : "completes normally"}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "probe-barrier-"));
      const previous = process.cwd();
      const logPath = join(cwd, "probe.jsonl");
      const controller = new AbortController();
      const models = ["one", "two", "three"].map((id) => ({ provider: "fixture", id, api: "openai-completions" }));
      const response = { stopReason: "stop", content: [{ type: "text", text: "2" }], usage: { totalTokens: 1 } };
      const releases: Array<(value: typeof response) => void> = [];
      const claims: string[] = [];
      const progress: string[] = [];
      const ctx = { modelRegistry: { getAvailable: () => models, streamSimple: (model: typeof models[number]) => {
        claims.push(model.id);
        return { result: () => new Promise<typeof response>((resolve) => { releases.push(resolve); }) };
      } } } as never;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        process.chdir(cwd);
        setupDebug({ enabled: true, path: logPath }, cwd);
        const running = runProbe(ctx, { concurrency: 2, signal: controller.signal, timeoutMs: 10_000,
          onProgress: (_done, _total, result) => progress.push(result.model) });
        assert.deepEqual(claims, ["one", "two"]);
        if (cancel) controller.abort();
        else {
          releases[0](response); releases[1](response);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.deepEqual(claims, ["one", "two", "three"]);
          releases[2](response);
        }
        const result = await Promise.race([running, new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error("worker watchdog expired")), 500);
        })]);
        assert.equal(result.cancelled === true, cancel);
        assert.equal(result.persisted, !cancel);
        assert.equal(result.results.length, cancel ? 2 : 3);
        await flushDebug(1_000);
        const before = readFileSync(logPath, "utf8");
        const progressBefore = [...progress];
        if (cancel) { releases[0](response); releases[1](response); }
        await new Promise<void>((resolve) => setImmediate(resolve));
        await flushDebug(1_000);
        assert.equal(readFileSync(logPath, "utf8"), before);
        assert.deepEqual(progress, progressBefore);
        assert.equal(claims.length, cancel ? 2 : 3);
        assert.equal(existsSync(join(cwd, ".pi", "bifrost-probe.json")), !cancel);
        assert.equal(existsSync(join(cwd, ".pi", "bifrost-reliability.json")), false);
        const rows = before.trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(rows.filter((row) => row.event === "complete").length, 1);
        assert.equal(rows.at(-1)?.event, "complete");
      } finally {
        clearTimeout(watchdog);
        setupDebug({ enabled: false, path: logPath }, cwd);
        process.chdir(previous);
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  it("records cancellation as terminal and reports the partial result count", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-debug-cancel-"));
    const logPath = join(cwd, "probe.jsonl");
    const cwdBefore = process.cwd();
    const controller = new AbortController();
    const models = [{ provider: "fixture", id: "one", api: "openai-completions" }, { provider: "fixture", id: "two", api: "openai-completions" }];
    const ctx = { modelRegistry: { getAvailable: () => models, streamSimple: () => ({ result: () => new Promise(() => {}) }) } } as never;
    try {
      process.chdir(cwd);
      setupDebug({ enabled: true, path: logPath }, cwd);
      const pending = runProbe(ctx, { concurrency: 1, signal: controller.signal });
      await delay(5);
      controller.abort();
      const result = await pending;
      await flushDebug(1_000);
      const rows = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(result.cancelled, true);
      assert.equal(result.results[0]?.status, "skipped");
      assert.equal(rows.find((row) => row.event === "complete").cancelled, true);
      assert.equal(rows.find((row) => row.event === "complete").resultCount, 1);
      assert.equal(rows.find((row) => row.event === "complete").cacheReason, "cancelled");
    } finally {
      setupDebug({ enabled: false, path: logPath }, cwd);
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("probe concurrency and resilience", () => {
  const makeFastModel = (i: number) => ({
    provider: "test",
    id: `model-${i}`,
    api: "openai-completions",
    cost: { input: 1, output: 2 },
    baseUrl: "http://localhost/v1",
  });

  function makeFastCtx(models: ReturnType<typeof makeFastModel>[]) {
    return {
      modelRegistry: {
        getAvailable: () => models,
        streamSimple: () => ({
          result: async () => {
            await delay(10);
            return {
              role: "assistant",
              api: "openai-completions",
              provider: "test",
              model: "x",
              content: [{ type: "text", text: "ok" }],
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop",
              timestamp: Date.now(),
            };
          },
        }),
      },
    } as never;
  }

  it("stops claiming models and skips cache writes when cancelled", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-cancel-"));
    const cwdBefore = process.cwd();
    const controller = new AbortController();
    let calls = 0;
    const models = [makeFastModel(0), makeFastModel(1), makeFastModel(2)];
    const ctx = {
      modelRegistry: {
        getAvailable: () => models,
        streamSimple: () => {
          calls++;
          return { result: () => new Promise(() => {}) };
        },
      },
    } as never;

    try {
      process.chdir(cwd);
      const probing = runProbe(ctx, { concurrency: 1, signal: controller.signal });
      await delay(5);
      controller.abort();
      const result = await probing;
      assert.equal(result.cancelled, true);
      assert.equal(calls, 1);
      assert.equal(result.results.length, 1);
      assert.equal(existsSync(join(cwd, ".pi", "bifrost-probe.json")), false);
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("rechecks eligibility when each queued model reaches a worker", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-eligibility-"));
    const cwdBefore = process.cwd();
    const models = [makeFastModel(0), makeFastModel(1), makeFastModel(2)];
    const ctx = makeFastCtx(models) as unknown as { modelRegistry: { streamSimple: (...args: unknown[]) => unknown } };
    const streamSimple = ctx.modelRegistry.streamSimple;
    let providerCalls = 0;
    let eligible = true;
    ctx.modelRegistry.streamSimple = (...args) => {
      providerCalls++;
      return streamSimple(...args);
    };

    try {
      process.chdir(cwd);
      const result = await runProbe(ctx as never, {
        concurrency: 1,
        shouldProbe: () => eligible,
        onProgress: (done) => { if (done === 1) eligible = false; },
      });
      assert.equal(providerCalls, 1);
      assert.deepEqual(result.results.map(({ status, error }) => [status, error]), [
        ["ok", undefined],
        ["skipped", "model is no longer eligible"],
        ["skipped", "model is no longer eligible"],
      ]);
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("honors an explicit concurrency cap", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-cap-"));
    const cwdBefore = process.cwd();
    const models = Array.from({ length: 20 }, (_, i) => makeFastModel(i));
    let activeWorkers = 0;
    let maxConcurrentWorkers = 0;

    try {
      const ctx = makeFastCtx(models) as Parameters<typeof runProbe>[0];
      // Wrap streamSimple to observe in-flight workers.
      const registry = ctx.modelRegistry as unknown as {
        streamSimple: (...args: unknown[]) => { result: () => Promise<unknown> };
      };
      const innerStream = registry.streamSimple;
      registry.streamSimple = (...args: unknown[]) => {
        const stream = innerStream.apply(registry, args);
        return {
          result: async () => {
            activeWorkers++;
            maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
            try {
              return await stream.result();
            } finally {
              activeWorkers--;
            }
          },
        };
      };

      process.chdir(cwd);
      await runProbe(ctx, { concurrency: 4 });
      assert.ok(maxConcurrentWorkers <= 4, `max concurrent workers ${maxConcurrentWorkers} should not exceed 4`);
      assert.ok(maxConcurrentWorkers > 1, "should run some workers concurrently");
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("returns results even when writing the results file fails", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-iofail-"));
    const logPath = join(cwd, "probe.jsonl");
    const cwdBefore = process.cwd();

    try {
      setupDebug({ enabled: true, path: logPath }, cwd);
      // A file named ".pi" makes mkdir/write fail deterministically.
      writeFileSync(join(cwd, ".pi"), "not a directory");
      const ctx = makeFastCtx([makeFastModel(0)]) as Parameters<typeof runProbe>[0];
      process.chdir(cwd);
      const result = await runProbe(ctx, {});
      assert.equal(result.results.length, 1);
      assert.equal(result.results[0]?.status, "ok");
      await flushDebug(1_000);
      const terminal = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((row) => row.event === "complete");
      assert.equal(terminal.cache, "error");
      assert.equal(terminal.cacheError, "write_failed");
    } finally {
      setupDebug({ enabled: false, path: logPath }, cwd);
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not overwrite a symlink target when saving probe results", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-symlink-"));
    const target = join(cwd, "user-data.json");
    const cwdBefore = process.cwd();

    try {
      mkdirSync(join(cwd, ".pi"), { recursive: true });
      writeFileSync(target, "keep this file\n");
      symlinkSync(target, join(cwd, ".pi", "bifrost-probe.json"));
      const ctx = makeFastCtx([makeFastModel(0)]) as Parameters<typeof runProbe>[0];
      process.chdir(cwd);
      const result = await runProbe(ctx, {});
      assert.equal(result.results[0]?.status, "ok");
      assert.equal(readFileSync(target, "utf8"), "keep this file\n");
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("accepts only a complete, unique report for the current physical catalog", () => {
    const catalog = [{ provider: "fixture", id: "one" }, { provider: "fixture", id: "two" }];
    const first = { provider: "fixture", model: "one", status: "ok" };
    const second = { provider: "fixture", model: "two", status: "error" };
    assert.deepEqual(validateCompleteProbeReport([first, second], catalog), [first, second]);
    for (const invalid of [
      [first],
      [first, first],
      [first, { provider: "fixture", model: "other", status: "ok" }],
      [{ ...first, cost_input: Number.NaN }, second],
      [{ ...first, status: "skipped" }, second],
      [],
    ]) {
      assert.equal(validateCompleteProbeReport(invalid, catalog), undefined);
    }
  });

  it("reads probe bytes and freshness from one safe file snapshot", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-cache-"));
    const path = join(cwd, "bifrost-probe.json");
    const catalog = [{ provider: "fixture", id: "one" }];
    const report = [{ provider: "fixture", model: "one", status: "ok" }];
    try {
      writeFileSync(path, JSON.stringify(report));
      const recent = new Date(Date.now() - 60_000);
      utimesSync(path, recent, recent);
      const expectedMtimeMs = statSync(path).mtimeMs;
      const hit = readRecentCompleteProbeReportCacheHit(path, catalog);
      assert.deepEqual(hit?.results, report);
      assert.equal(hit?.mtimeMs, expectedMtimeMs);
      assert.equal(typeof hit?.ageMs, "number");
      assert.ok((hit?.ageMs ?? -1) >= 0);
      // Compatibility wrapper preserves the pre-transparency array contract.
      assert.deepEqual(readRecentCompleteProbeReport(path, catalog), report);
      const recentHit = readRecentCompleteProbeReportCacheHit(path, catalog, statSync(path).mtimeMs - 0.5);
      assert.deepEqual(recentHit?.results, report);
      assert.equal(recentHit?.mtimeMs, expectedMtimeMs);
      assert.equal(readRecentCompleteProbeReportCacheHit(path, catalog, statSync(path).mtimeMs - 1), undefined);
      const future = new Date(Date.now() + 60_000);
      utimesSync(path, future, future);
      assert.equal(readRecentCompleteProbeReportCacheHit(path, catalog), undefined);
      const stale = new Date(Date.now() - 2 * 60 * 60_000);
      utimesSync(path, stale, stale);
      assert.equal(readRecentCompleteProbeReportCacheHit(path, catalog), undefined);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not replace the canonical cache after subset or skipped probes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-subset-cache-"));
    const cwdBefore = process.cwd();
    const path = join(cwd, ".pi", "bifrost-probe.json");
    const original = "[{\"preserve\":true}]\n";
    const models = [makeFastModel(0), makeFastModel(1)];
    const ctx = makeFastCtx(models) as Parameters<typeof runProbe>[0];
    try {
      mkdirSync(join(cwd, ".pi"), { recursive: true });
      writeFileSync(path, original);
      process.chdir(cwd);
      await runProbe(ctx, { models: [models[0] as never] });
      assert.equal(readFileSync(path, "utf8"), original);
      await runProbe(ctx, { shouldProbe: (model) => model.id !== "model-1" });
      assert.equal(readFileSync(path, "utf8"), original);
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("never probes or caches virtual or classifier catalog models", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-probe-virtual-"));
    const cwdBefore = process.cwd();
    const physical = makeFastModel(0);
    const virtual = { ...makeFastModel(1), provider: "bifrost", id: "auto", api: "pi-virtual" };
    const classifier = { ...makeFastModel(2), type: "classifier" };
    let calls = 0;
    const ctx = makeFastCtx([physical, virtual, classifier] as never) as Parameters<typeof runProbe>[0];
    const registry = ctx.modelRegistry as unknown as { streamSimple: (...args: unknown[]) => unknown };
    const original = registry.streamSimple;
    registry.streamSimple = (...args) => { calls++; return original(...args); };
    try {
      process.chdir(cwd);
      const result = await runProbe(ctx, { models: [physical, virtual, classifier] as never });
      assert.equal(calls, 1);
      assert.deepEqual(result.results.map(({ provider, model }) => [provider, model]), [["test", "model-0"]]);
      const report = JSON.parse(readFileSync(join(cwd, ".pi", "bifrost-probe.json"), "utf8")) as Array<{ provider: string; model: string }>;
      assert.deepEqual(report.map(({ provider, model }) => [provider, model]), [["test", "model-0"]]);
    } finally {
      process.chdir(cwdBefore);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("probeOptionsFromConfig", () => {
  it("forwards configured values and falls back to undefined", () => {
    assert.deepEqual(probeOptionsFromConfig({ concurrency: 8, timeoutMs: 5000 }), { concurrency: 8, timeoutMs: 5000 });
    assert.deepEqual(probeOptionsFromConfig({}), { concurrency: undefined, timeoutMs: undefined });
    assert.deepEqual(probeOptionsFromConfig(undefined), { concurrency: undefined, timeoutMs: undefined });
  });
});
