import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushDebug, setupDebug } from "../debug.ts";
import {
  TYPESAFE_MODEL,
  TYPESAFE_SYSTEMONE_URL,
  createTypeSafeClassifier,
  decodeTypeSafeJudgment,
} from "../typesafe-classifier.ts";
import { ReliabilityStore } from "../reliability-store.ts";
import type { TypeSafeModel } from "../classifier-backends.ts";
import { emptyReliabilityState } from "../reliability.ts";
import type { TypeSafeObservation } from "../classifier-metrics.ts";

const criteria = {
  quick: "bounded work",
  general: "normal work",
  frontier: "complex work",
};

function payload(choice = "general", confidence = 0.9) {
  return {
    model: TYPESAFE_MODEL,
    answers: { tier: {
      type: "choice",
      choice,
      confidence,
      probabilities: { quick: choice === "quick" ? confidence : (1 - confidence) / 2, general: choice === "general" ? confidence : (1 - confidence) / 2, frontier: choice === "frontier" ? confidence : (1 - confidence) / 2 },
    } },
  };
}

describe("TypeSafe classifier", () => {
  it("posts pinned Jev request only to official endpoint", async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const classifier = createTypeSafeClassifier({
      apiKey: "secret-key",
      fetchImpl: async (url, init) => {
        request = { url: String(url), init: init! };
        return new Response(JSON.stringify(payload()), { status: 200 });
      },
    });
    const result = await classifier({ prompt: "hello", tiers: ["quick", "general", "frontier"], criteria });
    assert.equal(result?.tier, "general");
    assert.equal(request?.url, TYPESAFE_SYSTEMONE_URL);
    assert.equal((request?.init.headers as Record<string, string> | undefined)?.authorization, "Bearer secret-key");
    assert.equal(JSON.parse(String(request?.init.body)).model, TYPESAFE_MODEL);
  });

  it("uses a configured pinned model in the request and response check", async () => {
    const configuredModel: TypeSafeModel = "jev-1.16.0";
    let request: { url: string; init: RequestInit } | undefined;
    const classifier = createTypeSafeClassifier({
      apiKey: "secret-key",
      model: configuredModel,
      fetchImpl: async (url, init) => {
        request = { url: String(url), init: init! };
        return new Response(JSON.stringify({
          model: configuredModel,
          answers: { tier: {
            type: "choice",
            choice: "general",
            confidence: 0.9,
            probabilities: { quick: 0.05, general: 0.9, frontier: 0.05 },
          } },
        }), { status: 200 });
      },
    });
    const result = await classifier({ prompt: "hello", tiers: ["quick", "general", "frontier"], criteria });
    assert.equal(result?.tier, "general");
    assert.equal(JSON.parse(String(request?.init.body)).model, configuredModel);
    assert.equal(result?.model, configuredModel);

    // A response carrying a different pinned model is a classifier miss.
    const mismatched = createTypeSafeClassifier({
      apiKey: "secret-key",
      model: configuredModel,
      fetchImpl: async () => new Response(JSON.stringify({
        model: TYPESAFE_MODEL,
        answers: { tier: {
          type: "choice",
          choice: "general",
          confidence: 0.9,
          probabilities: { quick: 0.05, general: 0.9, frontier: 0.05 },
        } },
      }), { status: 200 }),
    });
    const miss = await mismatched({ prompt: "hello", tiers: ["quick", "general", "frontier"], criteria });
    assert.equal(miss, undefined);
  });

  it("defaults when omitted and rejects invalid explicit models without a provider request", async () => {
    let calls = 0;
    const omitted = createTypeSafeClassifier({
      apiKey: "key",
      fetchImpl: async () => { calls++; return new Response(JSON.stringify(payload()), { status: 200 }); },
    });
    const result = await omitted({ prompt: "hello", tiers: ["quick", "general", "frontier"], criteria });
    assert.equal(result?.tier, "general");
    assert.equal(calls, 1);

    calls = 0;
    const invalid = createTypeSafeClassifier({
      apiKey: "key",
      model: "jev-latest" as any,
      fetchImpl: async () => { calls++; return new Response(JSON.stringify(payload()), { status: 200 }); },
    });
    const miss = await invalid({ prompt: "hello", tiers: ["quick", "general", "frontier"], criteria });
    assert.equal(miss, undefined);
    assert.equal(calls, 0);

    // Decoder rejects invalid model identities.
    assert.equal(decodeTypeSafeJudgment(payload(), ["quick", "general", "frontier"], 0, "jev-latest" as any), undefined);
  });

  it("emits one content-free operational observation", async () => {
    const observations: unknown[] = [];
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      fetchImpl: async () => new Response(JSON.stringify(payload("frontier", 0.92)), { status: 200 }),
      observe: (observation) => observations.push(observation),
    });
    await classifier({ prompt: "sensitive prompt", tiers: ["quick", "general", "frontier"], criteria });
    assert.equal(observations.length, 1);
    assert.deepEqual({ ...(observations[0] as object), latencyMs: 0 }, {
      outcome: "success", attempts: 1, model: TYPESAFE_MODEL, tier: "frontier", confidence: 0.92, latencyMs: 0,
    });
    assert.doesNotMatch(JSON.stringify(observations), /sensitive|probabilit|authorization|api.?key/i);
  });

  it("emits isolated per-call observations for overlapping success and timeout calls", async () => {
    let calls = 0;
    const shared: unknown[] = [];
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      maxAttempts: 1,
      timeoutMs: 100,
      observe: (observation) => shared.push(observation),
      fetchImpl: async (_url, init) => {
        calls++;
        const body = JSON.parse(String(init?.body)) as { state: string };
        if (body.state === "slow prompt") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return new Response(JSON.stringify(payload()), { status: 200 });
      },
    });
    const slow: TypeSafeObservation[] = [];
    const fast: TypeSafeObservation[] = [];
    const [slowResult, fastResult] = await Promise.all([
      classifier({ prompt: "slow prompt", tiers: ["quick", "general", "frontier"], criteria }, undefined, (value) => slow.push(value)),
      classifier({ prompt: "fast prompt", tiers: ["quick", "general", "frontier"], criteria }, undefined, (value) => fast.push(value)),
    ]);
    assert.equal(slowResult, undefined);
    assert.equal(fastResult?.tier, "general");
    assert.equal(calls, 2);
    assert.equal(slow.length, 1);
    assert.equal(slow[0]?.outcome, "timeout");
    assert.equal(fast.length, 1);
    assert.equal(fast[0]?.outcome, "success");
    assert.deepEqual(shared.map((value) => (value as TypeSafeObservation).outcome).sort(), ["success", "timeout"]);
    assert.doesNotMatch(JSON.stringify([...slow, ...fast, ...shared]), /slow prompt|fast prompt/);
  });

  it("treats an oversized response body as an invalid response", async () => {
    // The decoder must bound how much provider body it materializes; a padded
    // payload that exceeds the budget is a decode miss, not a classification.
    const observations: TypeSafeObservation[] = [];
    let chunksLeft = 20;
    const oversized = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksLeft-- > 0) {
          controller.enqueue(new TextEncoder().encode(" ".repeat(64 * 1024)));
          return;
        }
        controller.enqueue(new TextEncoder().encode(JSON.stringify(payload())));
        controller.close();
      },
    }));
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      fetchImpl: async () => oversized,
      observe: (observation) => observations.push(observation),
    });
    const result = await classifier({ prompt: "hello", tiers: ["quick", "general", "frontier"], criteria });
    assert.equal(result, undefined);
    assert.equal(observations[0]?.outcome, "invalid_response");
  });

  it("reports circuit-open evidence per call without issuing a request", async () => {
    const key = `classifier/typesafe/${TYPESAFE_MODEL}`;
    const now = Date.now();
    const reliability = new ReliabilityStore({
      cwd: "/tmp",
      config: { enabled: true, failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 1 },
      initialState: { version: 1, models: { [key]: { failures: [now], openUntil: now + 60_000 } } },
      io: { load: emptyReliabilityState, save: () => {} },
    });
    let calls = 0;
    const metrics: TypeSafeObservation[] = [];
    const perCall: TypeSafeObservation[] = [];
    const classify = createTypeSafeClassifier({
      apiKey: "key",
      reliability,
      observe: (observation) => metrics.push(observation),
      fetchImpl: async () => { calls++; return new Response(JSON.stringify(payload()), { status: 200 }); },
    });
    assert.equal(await classify({ prompt: "hello", tiers: ["general"], criteria: { general: "normal" } }, undefined, (observation) => perCall.push(observation)), undefined);
    assert.equal(calls, 0);
    assert.equal(metrics.length, 1);
    assert.equal(perCall.length, 1);
    assert.equal(perCall[0]?.outcome, "circuit_open");
    assert.strictEqual(perCall[0], metrics[0]);
  });

  it("isolates throwing metrics and per-call observers from each other and the result", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      const metrics: TypeSafeObservation[] = [];
      const metricsThrowing = createTypeSafeClassifier({
        apiKey: "key",
        observe: () => { throw new Error("metrics failure"); },
        fetchImpl: async () => new Response(JSON.stringify(payload()), { status: 200 }),
      });
      assert.equal((await metricsThrowing({ prompt: "x", tiers: ["quick", "general", "frontier"], criteria }, undefined, (value) => metrics.push(value)))?.tier, "general");
      assert.equal(metrics[0]?.outcome, "success");

      const metricsOnly = createTypeSafeClassifier({
        apiKey: "key",
        observe: (value) => metrics.push(value),
        fetchImpl: async () => new Response(JSON.stringify(payload()), { status: 200 }),
      });
      assert.equal((await metricsOnly({ prompt: "x", tiers: ["quick", "general", "frontier"], criteria }, undefined, () => { throw new Error("request observer failure"); }))?.tier, "general");
      assert.equal(metrics.length, 2);
      assert.deepEqual(metrics.map((value) => value.outcome), ["success", "success"]);
    } finally {
      console.error = originalError;
    }
  });

  it("freezes the shared observation before either observer can alter it", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      let metricsCalls = 0;
      let requestCalls = 0;
      let fetchCalls = 0;
      const observations: TypeSafeObservation[] = [];
      const classifier = createTypeSafeClassifier({
        apiKey: "key",
        observe: (observation) => {
          metricsCalls++;
          Object.assign(observation, { outcome: "network", model: "altered/model" });
        },
        fetchImpl: async () => {
          fetchCalls++;
          return new Response(JSON.stringify(payload()), { status: 200 });
        },
      });
      const result = await classifier(
        { prompt: "x", tiers: ["quick", "general", "frontier"], criteria },
        undefined,
        (observation) => { requestCalls++; observations.push(observation); },
      );
      assert.equal(result?.tier, "general");
      assert.equal(fetchCalls, 1);
      assert.equal(metricsCalls, 1);
      assert.equal(requestCalls, 1);
      assert.equal(observations[0]?.outcome, "success");
      assert.equal(observations[0]?.model, TYPESAFE_MODEL);
      assert.equal(Object.isFrozen(observations[0]), true);
    } finally {
      console.error = originalError;
    }
  });

  it("returns miss without API key", async () => {
    let called = false;
    const classifier = createTypeSafeClassifier({ apiKey: "", fetchImpl: async () => { called = true; throw new Error("network"); } });
    assert.equal(await classifier({ prompt: "hello", tiers: ["general"], criteria: { general: "normal" } }), undefined);
    assert.equal(called, false);
  });

  it("accepts confidence at threshold and rejects lower confidence", () => {
    const accepted = decodeTypeSafeJudgment(payload("general", 0.8), ["quick", "general", "frontier"]);
    assert.equal(accepted?.tier, "general");
    assert.equal(decodeTypeSafeJudgment(payload("general", 0.79), ["quick", "general", "frontier"]), undefined);
  });

  it("treats low confidence as a valid fallback signal, not a reliability failure", async () => {
    const observations: { outcome: string }[] = [];
    const reliability = new ReliabilityStore({
      cwd: "/tmp",
      config: { enabled: true, failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 5 },
      initialState: emptyReliabilityState(),
      io: { load: emptyReliabilityState, save: () => {} },
    });
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      reliability,
      observe: (observation) => observations.push(observation),
      fetchImpl: async () => new Response(JSON.stringify(payload("general", 0.7)), { status: 200 }),
    });
    assert.equal(await classifier({ prompt: "x", tiers: ["quick", "general", "frontier"], criteria }), undefined);
    assert.equal(observations[0]?.outcome, "low_confidence");
    assert.equal(reliability.getCircuitState(`classifier/typesafe/${TYPESAFE_MODEL}`).open, false);
  });

  it("carries the validated rejected vector and acquisition source only for diagnostic calls", async () => {
    const observations: TypeSafeObservation[] = [];
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      observe: (observation) => observations.push(observation),
      fetchImpl: async () => new Response(JSON.stringify(payload("general", 0.7)), { status: 200 }),
    });
    assert.equal(await classifier({
      prompt: "x", tiers: ["quick", "general", "frontier"], criteria,
      purpose: "diagnostic-prompt", requestId: "req-1",
    }), undefined);
    assert.equal(observations[0]?.outcome, "low_confidence");
    const rejected = observations[0]?.rejectedProbabilities;
    assert.equal(rejected?.general, 0.7);
    assert.ok(Math.abs((rejected?.quick ?? 0) - 0.15) < 1e-9);
    assert.ok(Math.abs((rejected?.frontier ?? 0) - 0.15) < 1e-9);
    assert.equal(observations[0]?.credentialSource, "supplied");
    assert.equal(observations[0]?.credentialAcquisition, "bifrost");
    assert.equal(observations[0]?.requestId, "req-1");
  });

  it("omits diagnostic fields on ordinary routing calls", async () => {
    const observations: TypeSafeObservation[] = [];
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      observe: (observation) => observations.push(observation),
      fetchImpl: async () => new Response(JSON.stringify(payload("general", 0.7)), { status: 200 }),
    });
    assert.equal(await classifier({ prompt: "x", tiers: ["quick", "general", "frontier"], criteria }), undefined);
    assert.equal(observations[0]?.outcome, "low_confidence");
    assert.equal(observations[0]?.rejectedProbabilities, undefined);
    assert.equal(observations[0]?.credentialSource, undefined);
    assert.equal(observations[0]?.credentialAcquisition, undefined);
    assert.equal(observations[0]?.requestId, undefined);
    assert.equal(observations[0]?.delegatedSends, undefined);
  });

  it("uses the single admitted synthetic capture for the strict send", async () => {
    let captures = 0;
    let sent = "";
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      fetchImpl: async (_url, init) => {
        sent = String(init?.body);
        return new Response(JSON.stringify(payload()), { status: 200 });
      },
    });
    await classifier({
      prompt: "x", tiers: ["quick", "general", "frontier"], criteria,
      purpose: "diagnostic-context", requestId: "req-once",
    }, undefined, undefined, {
      isCurrent: () => true,
      capture: () => ++captures === 1 ? { user: "synthetic prior", assistant: "synthetic answer" } : undefined,
    });
    assert.equal(captures, 1);
    assert.match(sent, /synthetic prior/u);
  });

  it("denies strict context admission before any send when capture is missing", async () => {
    const observations: TypeSafeObservation[] = [];
    let fetches = 0;
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      observe: (observation) => observations.push(observation),
      fetchImpl: async () => { fetches++; return new Response(JSON.stringify(payload()), { status: 200 }); },
    });
    const result = await classifier({
      prompt: "x", tiers: ["quick", "general", "frontier"], criteria,
      purpose: "diagnostic-context", requestId: "req-deny",
    });
    assert.equal(result, undefined);
    assert.equal(fetches, 0);
    assert.equal(observations[0]?.outcome, "context_denied");
    assert.equal(observations[0]?.delegatedSends, 0);
  });

  it("rejects malformed judgment", () => {
    assert.equal(decodeTypeSafeJudgment({ ...payload(), answers: { tier: { type: "choice", choice: "nope", confidence: 1, probabilities: {} } } }, ["quick", "general", "frontier"]), undefined);
  });

  it("fails closed for extra keys, accessors, and non-plain objects", () => {
    assert.equal(decodeTypeSafeJudgment({ ...payload(), extra: true }, ["quick", "general", "frontier"]), undefined);
    const accessor = payload() as Record<string, unknown>;
    Object.defineProperty(accessor, "model", { get: () => TYPESAFE_MODEL, enumerable: true });
    assert.equal(decodeTypeSafeJudgment(accessor, ["quick", "general", "frontier"]), undefined);
    assert.equal(decodeTypeSafeJudgment(Object.create({ ...payload() }), ["quick", "general", "frontier"]), undefined);
  });

  it("aborts and cancels a stalled response body at deadline", async () => {
    let requestSignal: AbortSignal | undefined;
    let cancelled = false;
    const outcomes: string[] = [];
    const body = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      timeoutMs: 100,
      maxAttempts: 1,
      observe: ({ outcome }) => outcomes.push(outcome),
      fetchImpl: async (_url, init) => {
        requestSignal = init?.signal ?? undefined;
        return new Response(body, { status: 200 });
      },
    });
    assert.equal(await classifier({ prompt: "x", tiers: ["general"], criteria: { general: "normal" } }), undefined);
    assert.equal(requestSignal?.aborted, true);
    assert.equal(cancelled, true);
    assert.deepEqual(outcomes, ["timeout"]);
  });

  it("does not let a stuck body cancellation outlive the classification signal", async () => {
    // A custom fetchImpl can return a teed response whose other branch stays
    // open, so reader.cancel() never settles. Cleanup stays bounded by the
    // same abort signal instead of holding the classification call open.
    let requestSignal: AbortSignal | undefined;
    const outcomes: string[] = [];
    const body = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => {}),
    });
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      timeoutMs: 50,
      maxAttempts: 1,
      observe: ({ outcome }) => outcomes.push(outcome),
      fetchImpl: async (_url, init) => {
        requestSignal = init?.signal ?? undefined;
        return new Response(body, { status: 200 });
      },
    });
    const started = performance.now();
    assert.equal(await classifier({ prompt: "x", tiers: ["general"], criteria: { general: "normal" } }), undefined);
    assert.ok(performance.now() - started < 2_000, "cancellation must not outlive the aborted signal");
    assert.equal(requestSignal?.aborted, true);
    assert.deepEqual(outcomes, ["timeout"]);
  });

  it("abandons a half-open trial when caller aborts", async () => {
    const key = `classifier/typesafe/${TYPESAFE_MODEL}`;
    const now = Date.now();
    const reliability = new ReliabilityStore({
      cwd: "/tmp",
      config: { enabled: true, failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 1 },
      initialState: { version: 1, models: { [key]: { failures: [now - 120_000], openUntil: now - 1 } } },
      io: { load: emptyReliabilityState, save: () => {} },
    });
    const caller = new AbortController();
    const body = new ReadableStream<Uint8Array>();
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      timeoutMs: 500,
      reliability,
      fetchImpl: async () => {
        setTimeout(() => caller.abort(), 10);
        return new Response(body, { status: 200 });
      },
    });
    assert.equal(await classifier({ prompt: "x", tiers: ["general"], criteria: { general: "normal" } }, caller.signal), undefined);
    assert.equal(reliability.getCircuitState(key, Date.now()).trialActive, false);
    assert.equal(reliability.getCircuitState(key, Date.now()).halfOpen, true);
    assert.equal(reliability.getState().models[key]?.lastSuccessAt, undefined);
  });

  it("persists only redacted TypeSafe debug metadata", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-typesafe-debug-"));
    const path = join(cwd, "trace.jsonl");
    try {
      setupDebug({ enabled: true, path }, cwd);
      const classifier = createTypeSafeClassifier({
        apiKey: "api-key-sentinel",
        debug: true,
        maxAttempts: 1,
        fetchImpl: async () => { throw new Error("transport-error-sentinel"); },
      });
      await classifier({ prompt: "prompt-sentinel", tiers: ["general"], criteria: { general: "criteria-sentinel" } });
      await flushDebug();
      const rows = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const trace = rows.filter((row) => row.module === "typesafe");
      assert.doesNotMatch(JSON.stringify(trace), /prompt-sentinel|criteria-sentinel|api-key-sentinel|transport-error-sentinel/);
      assert.ok(trace.some((row) => row.event === "transport_error"));
      assert.ok(trace.some((row) => row.category === "network"));
    } finally {
      setupDebug({ enabled: false }, cwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("records the prepared TypeSafe request only while global debug is enabled", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-typesafe-request-content-"));
    const path = join(cwd, "trace.jsonl");
    let sentBody = "";
    const classifier = createTypeSafeClassifier({
      apiKey: "api-key-sentinel",
      debug: false,
      maxAttempts: 1,
      fetchImpl: async (_url, init) => {
        sentBody = String(init?.body);
        return new Response(JSON.stringify(payload()), { status: 200 });
      },
    });
    const context = {
      isCurrent: () => true,
      capture: () => ({ user: "history-user-sentinel", assistant: "history-assistant-sentinel" }),
    };
    try {
      setupDebug({ enabled: true, path }, cwd);
      await classifier({ prompt: "prompt-sentinel", tiers: ["general"], criteria: { general: "criteria-sentinel" } }, undefined, undefined, context);
      await flushDebug();
      const entries = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const requestContent = entries.find((entry) => entry.module === "classifier" && entry.event === "request_content");
      assert.deepEqual(requestContent?.request, JSON.parse(sentBody));
      assert.equal(requestContent?.request.state.prompt, "prompt-sentinel");
      assert.deepEqual(requestContent?.request.state.previous_exchange, context.capture());
      assert.equal(requestContent?.request.questions.tier.criteria.general, "criteria-sentinel");

      setupDebug({ enabled: false }, cwd);
      await classifier({ prompt: "not-logged-sentinel", tiers: ["general"], criteria: { general: "criteria-sentinel" } });
      await flushDebug();
      assert.doesNotMatch(readFileSync(path, "utf8"), /not-logged-sentinel/);
    } finally {
      setupDebug({ enabled: false }, cwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps detailed TypeSafe failure traces free of request and credential content", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-typesafe-debug-"));
    const path = join(cwd, "trace.jsonl");
    try {
      setupDebug({ enabled: true, path }, cwd);
      const classifier = createTypeSafeClassifier({
        apiKey: "api-key-sentinel",
        debug: true,
        maxAttempts: 1,
        fetchImpl: async () => { throw new Error("transport-error-sentinel"); },
      });
      await classifier({ prompt: "prompt-sentinel", tiers: ["general"], criteria: { general: "criteria-sentinel" } });
      await flushDebug();
      const entries = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const detailedTrace = JSON.stringify(entries.filter((entry) => entry.module === "typesafe"));
      const requestContent = entries.find((entry) => entry.module === "classifier" && entry.event === "request_content");
      assert.doesNotMatch(detailedTrace, /prompt-sentinel|criteria-sentinel|api-key-sentinel|transport-error-sentinel/);
      assert.equal(requestContent?.request.state, "prompt-sentinel");
      assert.doesNotMatch(JSON.stringify(requestContent), /api-key-sentinel|transport-error-sentinel/);
      assert.match(detailedTrace, /"event":"transport_error"/);
      assert.match(detailedTrace, /"category":"network"/);
    } finally {
      setupDebug({ enabled: false }, cwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("records a completed TypeSafe trace without request, response, or credential content", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-typesafe-success-trace-"));
    const path = join(cwd, "trace.jsonl");
    try {
      setupDebug({ enabled: true, path }, cwd);
      const classifier = createTypeSafeClassifier({
        apiKey: "api-key-sentinel",
        debug: true,
        maxAttempts: 1,
        fetchImpl: async () => new Response(JSON.stringify(payload("frontier", 0.92)), {
          status: 200,
          statusText: "response-sentinel",
        }),
      });
      const judgment = await classifier({
        prompt: "prompt-sentinel",
        tiers: ["quick", "general", "frontier"],
        criteria: { quick: "criteria-sentinel", general: "normal", frontier: "complex" },
      });
      await flushDebug();

      assert.equal(judgment?.tier, "frontier");
      const traceText = readFileSync(path, "utf8");
      const allEntries = traceText.trim().split("\n").map((line) => JSON.parse(line));
      const trace = allEntries.filter((entry) => entry.module === "typesafe");
      const events = trace.map((entry) => entry.event);
      assert.deepEqual(events, ["start", "attempt", "request", "response", "decoded", "success", "finish"]);
      assert.equal(new Set(trace.map((entry) => entry.trace_id)).size, 1);
      assert.deepEqual(trace.at(-1), {
        ...trace.at(-1),
        event: "finish",
        outcome: "success",
        attempts: 1,
        tier: "frontier",
        confidence: 0.92,
      });
      assert.equal(trace.find((entry) => entry.event === "decoded")?.valid, true);
      assert.doesNotMatch(JSON.stringify(trace), /prompt-sentinel|criteria-sentinel|api-key-sentinel|response-sentinel/);
    } finally {
      setupDebug({ enabled: false }, cwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("retries network and 429, but not auth", async () => {
    let calls = 0;
    const classifier = createTypeSafeClassifier({
      apiKey: "key",
      maxAttempts: 2,
      fetchImpl: async () => {
        calls++;
        return calls === 1 ? new Response("busy", { status: 429 }) : new Response(JSON.stringify(payload()), { status: 200 });
      },
      sleepImpl: async () => {},
    });
    assert.equal((await classifier({ prompt: "x", tiers: ["quick", "general", "frontier"], criteria }))?.tier, "general");
    assert.equal(calls, 2);

    calls = 0;
    const authClassifier = createTypeSafeClassifier({ apiKey: "key", maxAttempts: 3, fetchImpl: async () => { calls++; return new Response("no", { status: 401 }); }, sleepImpl: async () => {} });
    assert.equal(await authClassifier({ prompt: "x", tiers: ["general"], criteria: { general: "normal" } }), undefined);
    assert.equal(calls, 1);
  });
});
