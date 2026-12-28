import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  categoryLabel,
  classificationPrompt,
  classifyWithLLM,
  extractCategory,
} from "../classifier.ts";
import { createPipeline } from "../classification-host.ts";
import { flushDebug, setupDebug } from "../debug.ts";
import { makeModel } from "./helpers.ts";
import { MAX_CLASSIFIER_PROMPT_CHARS } from "../config.ts";

async function captureClassifierLogs(run: () => Promise<unknown>): Promise<{ result: unknown; debugText: string; stderrText: string }> {
  const directory = mkdtempSync(join(tmpdir(), "bifrost-classifier-privacy-"));
  const path = join(directory, "debug.jsonl");
  const originalError = console.error;
  const stderr: string[] = [];
  setupDebug({ enabled: true, path }, directory);
  console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(" ")); };
  try {
    const result = await run();
    await flushDebug();
    return { result, debugText: readFileSync(path, "utf8"), stderrText: stderr.join("\n") };
  } finally {
    console.error = originalError;
    setupDebug({ enabled: false, path }, directory);
    rmSync(directory, { recursive: true, force: true });
  }
}

function classifierEvents(text: string): Array<Record<string, unknown>> {
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("classifier", () => {
  describe("categoryLabel", () => {
    it("returns category name unchanged", () => {
      assert.equal(categoryLabel("frontier"), "frontier");
      assert.equal(categoryLabel("economical"), "economical");
      assert.equal(categoryLabel("local"), "local");
    });
  });

  describe("classificationPrompt", () => {
    it("lists categories by name", () => {
      const prompt = classificationPrompt(["frontier", "economical"], "hello");
      assert.ok(prompt.includes("frontier, economical"));
      assert.ok(prompt.includes("Request: hello"));
    });
  });

  it("routes registry classification through modelRegistry.streamSimple", async () => {
    let observedContext: { systemPrompt?: string; messages?: unknown[] } | undefined;
    let observedOptions: { maxTokens?: number; cacheRetention?: string } | undefined;
    const model = {
      provider: "fixture",
      id: "classifier",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      cost: { input: 0, output: 0 },
    };
    const ctx = {
      cwd: process.cwd(),
      signal: new AbortController().signal,
      modelRegistry: {
        streamSimple: (_model: unknown, context: typeof observedContext, options: typeof observedOptions) => {
          observedContext = context;
          observedOptions = options;
          return {
            result: async () => ({
              role: "assistant",
              api: "openai-completions",
              provider: "fixture",
              model: "classifier",
              content: [{ type: "text", text: "frontier" }],
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop",
              timestamp: Date.now(),
            }),
          };
        },
      },
    };

    const result = await classifyWithLLM(
      ctx as never,
      { kind: "registry", model } as never,
      ["quick", "frontier"],
      "design the architecture",
      { method: "direct" },
    );

    assert.equal(result, "frontier");
    assert.match(observedContext?.systemPrompt ?? "", /routing classifier/);
    assert.equal(observedContext?.messages?.length, 1);
    assert.equal(observedOptions?.maxTokens, 20);
    assert.equal(observedOptions?.cacheRetention, "none");
  });

  it("reports dispatch only when the registry HTTP request is initiated", async () => {
    let dispatches = 0;
    const result = await classifyWithLLM({
      cwd: process.cwd(),
      modelRegistry: {
        streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "frontier" }], stopReason: "stop" }) }),
      },
    } as never, { kind: "registry", model: makeModel("fixture", "classifier") }, ["frontier"], "request", {
      method: "direct",
      onDispatch: () => { dispatches++; },
    });
    assert.equal(result, "frontier");
    assert.equal(dispatches, 1);
  });

  it("reports endpoint dispatch only after fetch is invoked", async () => {
    const endpoint = { kind: "endpoint", id: "fixture-endpoint", baseUrl: "http://fixture.invalid/v1" } as const;
    let dispatches = 0;
    const result = await classifyWithLLM({ cwd: process.cwd() } as never, endpoint, ["frontier"], "request", {
      method: "direct",
      onDispatch: () => { dispatches++; },
      fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "frontier" } }] }) }) as Response,
    });
    assert.equal(result, "frontier");
    assert.equal(dispatches, 1);

    dispatches = 0;
    const failed = await classifyWithLLM({ cwd: process.cwd() } as never, endpoint, ["frontier"], "request", {
      method: "direct",
      onDispatch: () => { dispatches++; },
      fetchImpl: (() => { throw new Error("sync fetch failure"); }) as typeof fetch,
    });
    assert.equal(failed, undefined);
    assert.equal(dispatches, 0, "a fetch that throws synchronously never dispatched");
  });

  it("reports subprocess dispatch on spawn and stays silent when spawn fails", async () => {
    const model = { kind: "registry", model: makeModel("fixture", "classifier") } as const;
    const fakeChild = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
      return child;
    };
    let dispatches = 0;
    const spawned = fakeChild();
    const spawnedResult = await classifyWithLLM({ cwd: process.cwd() } as never, model, ["frontier"], "request", {
      method: "subprocess",
      onDispatch: () => { dispatches++; },
      spawnImpl: (() => {
        queueMicrotask(() => { spawned.emit("spawn"); spawned.stdout.write("frontier"); spawned.emit("close", 0); });
        return spawned as unknown as ChildProcess;
      }) as unknown as typeof import("node:child_process").spawn,
    });
    assert.equal(spawnedResult, "frontier");
    assert.equal(dispatches, 1);

    dispatches = 0;
    const failed = fakeChild();
    const failedResult = await classifyWithLLM({ cwd: process.cwd() } as never, model, ["frontier"], "request", {
      method: "subprocess",
      onDispatch: () => { dispatches++; },
      spawnImpl: (() => {
        queueMicrotask(() => failed.emit("error", new Error("spawn ENOENT")));
        return failed as unknown as ChildProcess;
      }) as unknown as typeof import("node:child_process").spawn,
    });
    assert.equal(failedResult, undefined);
    assert.equal(dispatches, 0, "a process that never spawned never received the prompt");
  });

  it("records registry classifier HTTP budget responses and avoids a subprocess retry", async () => {
    const model = makeModel("fixture", "classifier");
    let subprocessCalls = 0;
    const observed: Array<{ provider: string; status: number; retryAfter?: string }> = [];
    const result = await classifyWithLLM({
      cwd: process.cwd(),
      modelRegistry: {
        streamSimple: (_model: unknown, _context: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
          result: async () => {
            await options.onResponse?.({ status: 402, headers: { "retry-after": "12" } }, model);
            return { content: [], stopReason: "error", errorMessage: "402 Payment Required" };
          },
        }),
      },
    } as never, { kind: "registry", model }, ["frontier"], "request", {
      method: "auto",
      onProviderHttpResponse: (providerModel, status, retryAfter) => { observed.push({ provider: providerModel.provider, status, retryAfter }); },
      spawnImpl: (() => { subprocessCalls++; throw new Error("must not retry a 402 in a subprocess"); }) as unknown as typeof import("node:child_process").spawn,
    });
    assert.equal(result, undefined);
    assert.deepEqual(observed, [{ provider: "fixture", status: 402, retryAfter: undefined }],
      "the terminal text qualifies legacy inference but does not prove the callback retry hint");
    assert.equal(subprocessCalls, 0);
  });

  it("reports a terminal classifier 403 only when its text proves subscription denial", async () => {
    const model = makeModel("fixture", "go-classifier");
    for (const [errorMessage, expected] of [
      ["An active OpenCode Go subscription is required to use Go", true],
      ["Forbidden", false],
    ] as const) {
      const observed: Array<{ status: number; errorMessage?: string }> = [];
      const controller = new AbortController();
      await classifyWithLLM({
        cwd: process.cwd(),
        signal: controller.signal,
        modelRegistry: {
          streamSimple: (_model: unknown, _context: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
            result: async () => {
              await options.onResponse?.({ status: 403, headers: {} }, model);
              if (!expected) controller.abort();
              return { content: [], stopReason: "error", errorMessage };
            },
          }),
        },
      } as never, { kind: "registry", model }, ["frontier"], "request", {
        method: "direct",
        onProviderHttpResponse: (_providerModel, status, _retryAfter, terminalError) => { observed.push({ status, errorMessage: terminalError }); },
      });
      assert.equal(observed.length, expected ? 1 : 0, errorMessage);
      if (expected) assert.deepEqual(observed, [{ status: 403, errorMessage }]);
    }

    const observedAfterRetry: number[] = [];
    const retried = await classifyWithLLM({
      cwd: process.cwd(),
      modelRegistry: {
        streamSimple: (_model: unknown, _context: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
          result: async () => {
            await options.onResponse?.({ status: 403, headers: {} }, model);
            await options.onResponse?.({ status: 200, headers: {} }, model);
            return { content: [{ type: "text", text: "quick" }], stopReason: "stop" };
          },
        }),
      },
    } as never, { kind: "registry", model }, ["quick"], "request", {
      method: "auto",
      onProviderHttpResponse: (_providerModel, status) => { observedAfterRetry.push(status); },
    });
    assert.equal(retried, "quick");
    assert.deepEqual(observedAfterRetry, [], "a successful retry after an intermediate 403 does not report a provider pause");
  });

  it("forwards bounded terminal quota details without logging provider text", async () => {
    const model = makeModel("fixture", "classifier");
    const errorMessage = `insufficient_quota ${"x".repeat(1_100)} PRIVATE_PROVIDER_ERROR`;
    const observed: Array<{ status: number; errorMessage?: string }> = [];
    const stderr: string[] = [];
    const originalError = console.error;
    console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(" ")); };
    let result: string | undefined;
    try {
      result = await classifyWithLLM({
        cwd: process.cwd(),
        modelRegistry: {
          streamSimple: (_model: unknown, _context: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
            result: async () => {
              await options.onResponse?.({ status: 429, headers: { "retry-after": "30" } }, model);
              return { content: [], stopReason: "error", errorMessage };
            },
          }),
        },
      } as never, { kind: "registry", model }, ["frontier"], "request", {
          method: "auto",
          onProviderHttpResponse: (_providerModel, status, _retryAfter, terminalError) => { observed.push({ status, errorMessage: terminalError }); },
          spawnImpl: (() => { throw new Error("terminal quota errors must not retry in a subprocess"); }) as unknown as typeof import("node:child_process").spawn,
        });
    } finally {
      console.error = originalError;
    }

    assert.equal(result, undefined);
    assert.equal(observed[0]?.status, 429);
    assert.equal(observed[0]?.errorMessage?.length, 1_024);
    assert.match(observed[0]?.errorMessage ?? "", /^insufficient_quota/u);
    assert.doesNotMatch(stderr.join("\n"), /PRIVATE_PROVIDER_ERROR/u);
  });

  it("does not pause or discard classification for a retried 429 that succeeds", async () => {
    const model = makeModel("fixture", "classifier");
    let subprocessCalls = 0;
    const observed: number[] = [];
    const result = await classifyWithLLM({
      cwd: process.cwd(),
      modelRegistry: {
        streamSimple: (_model: unknown, _context: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
          result: async () => {
            await options.onResponse?.({ status: 429, headers: { "retry-after": "5" } }, model);
            return { content: [{ type: "text", text: "frontier" }], stopReason: "stop" };
          },
        }),
      },
    } as never, { kind: "registry", model }, ["frontier"], "request", {
      method: "auto",
      onProviderHttpResponse: (_providerModel, status) => { observed.push(status); },
      spawnImpl: (() => { subprocessCalls++; throw new Error("successful registry response should not spawn"); }) as unknown as typeof import("node:child_process").spawn,
    });
    assert.equal(result, "frontier");
    assert.deepEqual(observed, []);
    assert.equal(subprocessCalls, 0);
  });

  type TerminalResponse = { content: never[]; stopReason: "error"; errorMessage: string };
  type ReportRate = (retryAfter: string) => Promise<void>;
  const networkFailure: TerminalResponse = { content: [], stopReason: "error", errorMessage: "network error" };
  const terminalCases: {
    name: string;
    finish: (controller: AbortController, reportRate: ReportRate) => Promise<TerminalResponse>;
    expected: Array<{ status: number; retryAfter?: string }>;
  }[] = [
    { name: "network", finish: async () => networkFailure, expected: [] },
    { name: "missing", finish: async () => { throw new Error("network error"); }, expected: [] },
    { name: "cancel", finish: async (controller) => { controller.abort(); return networkFailure; }, expected: [] },
    {
      name: "new-rate",
      finish: async (_controller, reportRate) => {
        await reportRate("2");
        return { content: [], stopReason: "error", errorMessage: "429 Too Many Requests" };
      },
      expected: [{ status: 429, retryAfter: undefined }],
    },
  ];
  for (const terminal of terminalCases) {
    it(`does not reuse an earlier 429 response as terminal authority (${terminal.name})`, async () => {
      const model = makeModel("fixture", "classifier");
      const controller = new AbortController();
      const observed: Array<{ status: number; retryAfter?: string }> = [];
      const result = await classifyWithLLM({
        cwd: process.cwd(), signal: controller.signal,
        modelRegistry: {
          streamSimple: (_model: unknown, _context: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
            result: async () => {
              await options.onResponse?.({ status: 429, headers: { "retry-after": "120" } }, model);
              return terminal.finish(controller, async (retryAfter) => {
                await options.onResponse?.({ status: 429, headers: { "retry-after": retryAfter } }, model);
              });
            },
          }),
        },
      } as never, { kind: "registry", model }, ["frontier"], "request", {
        method: "auto",
        onProviderHttpResponse: (_model, status, retryAfter) => { observed.push({ status, retryAfter }); },
        spawnImpl: (() => { throw new Error("an uncertain prior rejection must not create a subprocess retry"); }) as unknown as typeof import("node:child_process").spawn,
      });
      assert.equal(result, undefined);
      assert.deepEqual(observed, terminal.expected);
    });
  }

  it("isolates parallel Codex classifier identities and their response hints", async () => {
    const first: Model<Api> = { ...makeModel("provider-a", "codex-first"), api: "openai-codex-responses" };
    const second: Model<Api> = { ...makeModel("provider-b", "codex-second"), api: "openai-codex-responses" };
    const observed: Array<{ id: string; status: number | undefined; retryAfter: string | undefined }> = [];
    const run = (model: Model<Api>, status: number, text: string) => classifyWithLLM({
      cwd: process.cwd(),
      modelRegistry: {
        streamSimple: (_m: unknown, _c: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
          result: async () => {
            await options.onResponse?.({ status, headers: { "retry-after": "120" } }, model);
            return { content: [], stopReason: "error", errorMessage: text };
          },
        }),
      },
    } as never, { kind: "registry", model }, ["frontier"], "request", {
      method: "auto",
      onProviderHttpResponse: (providerModel, s, retryAfter) => {
        observed.push({ id: providerModel.id, status: s, retryAfter });
      },
      spawnImpl: (() => { throw new Error("a qualified terminal limit must not spawn"); }) as unknown as typeof import("node:child_process").spawn,
    });
    await Promise.all([
      run(first, 429, "HTTP 429 Too Many Requests"),
      run(second, 402, "payment required"),
    ]);
    assert.deepEqual(observed.sort((a, b) => a.id.localeCompare(b.id)), [
      { id: "codex-first", status: 429, retryAfter: undefined },
      { id: "codex-second", status: 402, retryAfter: undefined },
    ]);
  });

  it("uses the final HTTP response when deciding whether a terminal failure is a rate limit", async () => {
    const model = makeModel("fixture", "classifier");
    const observed: number[] = [];
    const result = await classifyWithLLM({
      cwd: process.cwd(),
      modelRegistry: {
        streamSimple: (_model: unknown, _context: unknown, options: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: { provider: string; id: string }) => void | Promise<void> }) => ({
          result: async () => {
            await options.onResponse?.({ status: 429, headers: { "retry-after": "5" } }, model);
            await options.onResponse?.({ status: 503, headers: {} }, model);
            return { content: [{ type: "text", text: "frontier" }], stopReason: "error" };
          },
        }),
      },
    } as never, { kind: "registry", model }, ["frontier"], "request", {
      method: "direct",
      onProviderHttpResponse: (_providerModel, status) => { observed.push(status); },
    });
    assert.equal(result, "frontier");
    assert.deepEqual(observed, []);
  });

  it("keeps registry classifier output out of generic debug fields while returning the tier", async () => {
    const sentinelPrompt = "PRIVATE_PROMPT_ECHO_SENTINEL";
    const logs = await captureClassifierLogs(() => classifyWithLLM({
      cwd: process.cwd(),
      signal: new AbortController().signal,
      modelRegistry: {
        streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "frontier" }] }) }),
      },
    } as never, { kind: "registry", model: makeModel("fixture", "classifier") }, ["frontier"], sentinelPrompt, { method: "direct" }));

    assert.equal(logs.result, "frontier");
    assert.doesNotMatch(logs.debugText, /PRIVATE_PROMPT_ECHO_SENTINEL/u);
    const event = classifierEvents(logs.debugText).find((row) => row.event === "registry.done");
    assert.equal(event?.outputChars, 8);
    assert.equal(Object.hasOwn(event ?? {}, "raw"), false);
  });

  it("does not log a configured HTTP endpoint when returning a classifier tier", async () => {
    const endpointSecret = "PRIVATE_ENDPOINT_SECRET";
    const model = { kind: "endpoint" as const, id: "fixture-classifier", baseUrl: `https://example.invalid/${endpointSecret}/v1` };
    const logs = await captureClassifierLogs(() => classifyWithLLM(
      { cwd: process.cwd() } as never,
      model,
      ["frontier"],
      "request",
      { method: "direct", fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "frontier" } }] }) } as Response) },
    ));

    assert.equal(logs.result, "frontier");
    assert.doesNotMatch(logs.debugText + logs.stderrText, new RegExp(endpointSecret, "u"));
    const event = classifierEvents(logs.debugText).find((row) => row.event === "http.done");
    assert.equal(event?.outputChars, 8);
    assert.equal(Object.hasOwn(event ?? {}, "raw"), false);
  });

  it("keeps configured endpoint URLs out of empty and failed HTTP diagnostics", async () => {
    const endpointSecret = "PRIVATE_HTTP_ENDPOINT_SENTINEL";
    const model = { kind: "endpoint" as const, id: "fixture-classifier", baseUrl: `https://example.invalid/${endpointSecret}/v1` };
    const empty = await captureClassifierLogs(() => classifyWithLLM(
      { cwd: process.cwd() } as never,
      model,
      ["frontier"],
      "request",
      { method: "direct", fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "" } }] }) } as Response) },
    ));
    assert.equal(empty.result, undefined);
    assert.doesNotMatch(empty.debugText + empty.stderrText, new RegExp(endpointSecret, "u"));
    const emptyEvent = classifierEvents(empty.debugText).find((row) => row.event === "http.empty_response");
    assert.equal(emptyEvent?.outputPresent, false);

    const failed = await captureClassifierLogs(() => classifyWithLLM(
      { cwd: process.cwd() } as never,
      model,
      ["frontier"],
      "request",
      { method: "direct", fetchImpl: async () => ({ ok: false, status: 429 } as Response) },
    ));
    assert.equal(failed.result, undefined);
    assert.doesNotMatch(failed.debugText + failed.stderrText, new RegExp(endpointSecret, "u"));
    assert.match(failed.stderrText, /classifier HTTP request failed \(status 429\)/u);
    assert.equal(classifierEvents(failed.debugText).find((row) => row.event === "http.error")?.status, 429);
  });

  it("omits subprocess stderr and process error text from debug and stderr output", async () => {
    const sentinel = "PRIVATE_SUBPROCESS_STDERR_SENTINEL";
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    const logs = await captureClassifierLogs(() => classifyWithLLM(
      { cwd: process.cwd() } as never,
      { kind: "registry", model: makeModel("fixture", "classifier") },
      ["frontier"],
      "request",
      { method: "subprocess", spawnImpl: (() => {
        queueMicrotask(() => {
          child.stderr.write(sentinel);
          child.emit("close", 1);
        });
        return child as unknown as ChildProcess;
      }) as unknown as typeof import("node:child_process").spawn },
    ));

    assert.equal(logs.result, undefined);
    assert.doesNotMatch(logs.debugText + logs.stderrText, new RegExp(sentinel, "u"));
    assert.match(logs.stderrText, /classifier subprocess exited with code 1/u);
    const event = classifierEvents(logs.debugText).find((row) => row.event === "subprocess.error");
    assert.equal(event?.stderrPresent, true);
    assert.equal(event?.stderrChars, sentinel.length);
    assert.equal(Object.hasOwn(event ?? {}, "stderr"), false);
  });

  it("does not interpolate child process errors into user-visible output", async () => {
    const sentinel = "PRIVATE_PROCESS_ERROR_SENTINEL";
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    const logs = await captureClassifierLogs(() => classifyWithLLM(
      { cwd: process.cwd() } as never,
      { kind: "registry", model: makeModel("fixture", "classifier") },
      ["frontier"],
      "request",
      { method: "subprocess", spawnImpl: (() => {
        queueMicrotask(() => child.emit("error", new Error(sentinel)));
        return child as unknown as ChildProcess;
      }) as unknown as typeof import("node:child_process").spawn },
    ));

    assert.equal(logs.result, undefined);
    assert.doesNotMatch(logs.debugText + logs.stderrText, new RegExp(sentinel, "u"));
    assert.equal(logs.stderrText, "[bifrost] classifier subprocess failed");
    const event = classifierEvents(logs.debugText).find((row) => row.event === "subprocess.error");
    assert.equal(event?.errorCategory, "process_error");
  });

  it("propagates caller abort to registry classification and skips paid fallbacks", async () => {
    const controller = new AbortController();
    let registrySignal: AbortSignal | undefined;
    let subprocessCalls = 0;
    const classifierModel = { kind: "registry" as const, model: makeModel("fixture", "classifier") };
    const ctx = {
      cwd: process.cwd(),
      modelRegistry: {
        streamSimple: (_model: unknown, _context: unknown, options: { signal?: AbortSignal }) => {
          registrySignal = options.signal;
          return {
            result: () => new Promise((resolve) => {
              options.signal?.addEventListener("abort", () => resolve({ content: [] }), { once: true });
            }),
          };
        },
      },
    } as never;
    const resultPromise = classifyWithLLM(ctx, classifierModel, ["frontier"], "request", {
      method: "auto",
      spawnImpl: (() => { subprocessCalls += 1; throw new Error("must not spawn after abort"); }) as unknown as typeof import("node:child_process").spawn,
    }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    assert.equal(await resultPromise, undefined);
    assert.equal(registrySignal?.aborted, true);
    assert.equal(subprocessCalls, 0);
  });

  it("propagates caller abort to prompt HTTP fetch", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const classifierModel = { kind: "endpoint" as const, id: "fixture-classifier", baseUrl: "https://example.invalid/v1" };
    const ctx = { cwd: process.cwd() } as never;
    const resultPromise = classifyWithLLM(ctx, classifierModel, ["frontier"], "request", {
      method: "direct",
      fetchImpl: async (_input, init) => {
        requestSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason), { once: true });
        });
      },
    }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    assert.equal(await resultPromise, undefined);
    assert.equal(requestSignal?.aborted, true);
  });

  it("cancels registry classification from the active context when the pipeline supplies its own signal", async () => {
    const contextController = new AbortController();
    let registrySignal: AbortSignal | undefined;
    let subprocessCalls = 0;
    const classifierModel = { kind: "registry" as const, model: makeModel("fixture", "classifier") };
    const ctx = {
      cwd: process.cwd(),
      signal: contextController.signal,
      modelRegistry: {
        streamSimple: (_model: unknown, _context: unknown, options: { signal?: AbortSignal }) => {
          registrySignal = options.signal;
          return {
            result: () => new Promise((resolve) => {
              options.signal?.addEventListener("abort", () => resolve({ content: [] }), { once: true });
            }),
          };
        },
      },
    } as never;
    const pipeline = createPipeline({
      totalTimeoutMs: 150,
      cacheLookup: () => undefined,
      classifierModels: [classifierModel],
      classifyWithLLM: (model, text, tiers, signal) => classifyWithLLM(ctx, model, tiers, text, {
        method: "auto",
        spawnImpl: (() => { subprocessCalls += 1; throw new Error("must not spawn after context abort"); }) as unknown as typeof import("node:child_process").spawn,
      }, signal),
      regexRules: [],
      defaultTier: "general",
      tiers: ["general"],
    });

    const resultPromise = pipeline.classify("ordinary prompt");
    await new Promise((resolve) => setTimeout(resolve, 0));
    contextController.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(registrySignal?.aborted, true);
    const result = await resultPromise;

    assert.equal(subprocessCalls, 0);
    assert.equal(result.kind, "fallback");
    if (result.kind === "fallback") assert.equal(result.tier, "general");
  });

  it("terminates only its owned prompt subprocess when caller aborts", async () => {
    const controller = new AbortController();
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: (signal?: string) => boolean };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const kills: string[] = [];
    child.kill = (signal) => {
      kills.push(signal ?? "default");
      queueMicrotask(() => child.emit("close", null));
      return true;
    };
    const classifierModel = { kind: "registry" as const, model: makeModel("fixture", "classifier") };
    const ctx = { cwd: process.cwd() } as never;
    const resultPromise = classifyWithLLM(ctx, classifierModel, ["frontier"], "request", {
      method: "subprocess",
      spawnImpl: (() => child as unknown as ChildProcess) as unknown as typeof import("node:child_process").spawn,
    }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    assert.equal(await resultPromise, undefined);
    assert.deepEqual(kills, ["SIGTERM"]);
  });

  describe("extractCategory", () => {
    it("extracts exact category name", () => {
      assert.equal(extractCategory("frontier", ["frontier", "economical"]), "frontier");
    });

    it("is case-insensitive", () => {
      assert.equal(extractCategory("Frontier", ["frontier", "economical"]), "frontier");
    });

    it("handles surrounding whitespace", () => {
      assert.equal(extractCategory("  economical  ", ["frontier", "economical"]), "economical");
    });

    it("returns undefined for non-matching text", () => {
      assert.equal(extractCategory("unknown", ["frontier", "economical"]), undefined);
    });

    it("does not substring match", () => {
      // "not economical" should not match "economical"
      assert.equal(extractCategory("not economical", ["frontier", "economical"]), undefined);
    });
  });
});


describe("classifier subprocess tool boundary", () => {
  async function captureArgs(method: "subprocess" | "auto", classify = classifyWithLLM, prompt = "request"): Promise<string[]> {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
    let args: string[] = [];
    let directCalls = 0;
    const result = await classify({ cwd: process.cwd(), modelRegistry: {
      streamSimple: () => { directCalls++; return { result: async () => ({ content: [{ type: "text", text: "not-a-tier" }], stopReason: "stop" }) }; },
    } } as never, { kind: "registry", model: makeModel("fixture", "classifier") }, ["frontier"], prompt, {
      method,
      spawnImpl: ((_command: string, input: string[]) => {
        args = [...input];
        queueMicrotask(() => { child.stdout.write("frontier"); child.emit("close", 0); });
        return child as unknown as ChildProcess;
      }) as unknown as typeof import("node:child_process").spawn,
    });
    assert.equal(result, "frontier", "the classifier child must still return a category");
    assert.equal(directCalls, method === "auto" ? 1 : 0, "auto must reach fallback after its empty direct result");
    return args;
  }

  it("passes a ceiling-sized worst-case prompt as one argv element without truncation", async () => {
    // € costs 3 UTF-8 bytes per UTF-16 code unit (the maximum): at the
    // validated ceiling the formatted prompt must still fit one argv element
    // and arrive intact, with no silent extra truncation.
    const prompt = "€".repeat(MAX_CLASSIFIER_PROMPT_CHARS);
    const args = await captureArgs("subprocess", classifyWithLLM, prompt);
    const argvPrompt = args[args.indexOf("-p") + 1];
    assert.equal(argvPrompt, classificationPrompt(["frontier"], prompt));
    assert.ok(Buffer.byteLength(argvPrompt, "utf8") < 128 * 1024,
      `argv prompt must stay below the Linux per-argument limit, got ${Buffer.byteLength(argvPrompt, "utf8")} bytes`);
  });

  for (const method of ["subprocess", "auto"] as const) {
    it(`disables all Pi tools for ${method} classifier subprocesses`, async () => {
      const args = await captureArgs(method);
      assert.equal(args.includes("--no-tools"), true, "classification subprocess must disable Pi tools");
      assert.equal(args.includes("--no-extensions"), true);
      assert.equal(args.includes("--no-context-files"), true);
    });
  }

  it("the subprocess tool assertion detects a removed no-tools flag", async () => {
    const sourcePath = new URL("../classifier.ts", import.meta.url);
    const original = readFileSync(sourcePath, "utf8");
    const flag = '    "--no-tools",\n';
    assert.equal(original.split(flag).length, 2, "the fault requires one exact tool-disable flag");
    const directory = mkdtempSync(join(tmpdir(), "bifrost-classifier-tools-"));
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const load = async (text: string, phase: string) => {
      const rewritten = text.replace(/(from\s+["'])(\.\/[^"']+)(["'])/gu,
        (_match, before: string, relative: string, after: string) => `${before}${new URL(relative, sourcePath).href}${after}`);
      const path = join(directory, `${phase}.ts`);
      writeFileSync(path, rewritten);
      return (await import(pathToFileURL(path).href)).classifyWithLLM as typeof classifyWithLLM;
    };
    const assertToolsDisabled = async (classify: typeof classifyWithLLM, method: "subprocess" | "auto") => {
      assert.equal((await captureArgs(method, classify)).includes("--no-tools"), true,
        "classification subprocess must disable Pi tools");
    };
    try {
      const pristine = await load(original, "pristine");
      const mutant = await load(original.replace(flag, ""), "mutant");
      const restored = await load(original, "restored");
      for (const method of ["subprocess", "auto"] as const) {
        await assertToolsDisabled(pristine, method);
        await assert.rejects(() => assertToolsDisabled(mutant, method),
          { code: "ERR_ASSERTION", message: /classification subprocess must disable Pi tools/u });
        await assertToolsDisabled(restored, method);
      }
      assert.equal(hash(readFileSync(sourcePath, "utf8")), hash(original), "the classifier source must remain byte-identical");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
