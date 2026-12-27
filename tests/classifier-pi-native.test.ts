import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ClassifierContext, ClassifierModel, ClassifierApi, ClassifierResult } from "@earendil-works/pi-ai";
import { CLASSIFIER_BACKEND_IDS, type ClassifierRequest } from "../classifier-backends.ts";
import { createPiNativeClassifier, decodePiNativeJudgment, type PiClassifierRegistry } from "../classifier-pi-native.ts";
import { ReliabilityStore, type ReliabilityIo } from "../reliability-store.ts";
import { emptyReliabilityState, type ReliabilityState } from "../reliability.ts";
import type { TypeSafeObservation } from "../classifier-metrics.ts";
import type { NativeContextObservation } from "../typesafe-classifier.ts";
import { setupDebug } from "../debug.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tiers = ["quick", "general", "frontier"];
const request: ClassifierRequest = {
  prompt: "refactor this module",
  tiers,
  criteria: {
    quick: "bounded work",
    general: { what: "normal work", notFor: "trivial edits", examples: ["feature work"] },
    frontier: "complex work",
  },
};

function probabilities(choice: string): Record<string, number> {
  const base: Record<string, number> = { quick: 0.1, general: 0.1, frontier: 0.1 };
  base[choice] = 0.8;
  return base;
}

/** Fixture seam: minimal provider-shaped result. */
function answer(choice = "general", confidence = 0.8): ClassifierResult {
  return {
    api: "systemone",
    provider: "typesafe",
    model: "jev-latest",
    answers: { tier: { type: "choice", choice, confidence, probabilities: probabilities(choice) } },
    stopReason: "stop",
    timestamp: 1,
  } as unknown as ClassifierResult;
}

/** Fixture seam: minimal provider model entry. */
function model(provider = "typesafe", id = "jev-latest"): ClassifierModel<ClassifierApi> {
  return { type: "classifier", provider, id } as unknown as ClassifierModel<ClassifierApi>;
}

function harness(impl: {
  listed?: ClassifierModel<ClassifierApi>[];
  byId?: ClassifierModel<ClassifierApi>[];
  results: ClassifierResult[] | ((call: number) => ClassifierResult);
}) {
  const contexts: ClassifierContext[] = [];
  const lookups: string[] = [];
  let calls = 0;
  let listCalls = 0;
  const registry: PiClassifierRegistry = {
    getRegisteredNativeProvider: () => undefined,
    getRegisteredProviderConfig: () => undefined,
    getProvider: () => ({ classify: () => {} }),
    getModelOfType: (_type, provider, id) => {
      lookups.push(`${provider}/${id}`);
      return impl.byId?.find((entry) => entry.provider === provider && entry.id === id);
    },
    getAvailableOfType: async () => {
      listCalls += 1;
      return impl.listed ?? [];
    },
    classify: async (_model, context) => {
      contexts.push(context);
      calls += 1;
      return typeof impl.results === "function" ? impl.results(calls) : impl.results[Math.min(calls - 1, impl.results.length - 1)];
    },
  };
  return { registry, contexts, lookups, calls: () => calls, listCalls: () => listCalls };
}

async function captureErrors(fn: () => Promise<void>): Promise<string[]> {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return errors;
}

describe("pi-native classifier transport", () => {
  it("maps a choice answer to a judgment with the resolved catalog model id", async () => {
    const h = harness({ listed: [model()], results: [answer("general", 0.8)] });
    const observations: TypeSafeObservation[] = [];
    const perCall: TypeSafeObservation[] = [];
    const classify = createPiNativeClassifier({ registry: h.registry, observe: (o) => observations.push(o) });
    const judgment = await classify(request, undefined, (o) => perCall.push(o));
    assert.deepEqual(judgment, {
      tier: "general",
      confidence: 0.8,
      probabilities: probabilities("general"),
      backend: CLASSIFIER_BACKEND_IDS.piNative,
      model: "typesafe/jev-latest",
    });
    assert.equal(observations[0]?.outcome, "success");
    assert.equal(observations[0]?.model, "typesafe/jev-latest");
    assert.strictEqual(perCall[0], observations[0]);
    assert.equal(h.listCalls(), 1);
  });

  it("auto-picks the first available classifier across providers", async () => {
    const other = model("openrouter", "typesafe/jev-1.14");
    const h = harness({ listed: [other, model()], results: [{ ...answer(), provider: "openrouter", model: other.id }] });
    const registry: PiClassifierRegistry = {
      ...h.registry,
      getAvailableOfType: async (_type, provider) => provider ? [] : [other, model()],
    };
    const judgment = await createPiNativeClassifier({ registry })(request);
    assert.equal(judgment?.model, "openrouter/typesafe/jev-1.14");
  });

  it("keeps per-call outcomes isolated across overlapping Pi-native requests", async () => {
    let classifyCalls = 0;
    let discoveryCalls = 0;
    const registry: PiClassifierRegistry = {
      getModelOfType: () => model(),
      getAvailableOfType: async () => { discoveryCalls++; return [model()]; },
      classify: async (_model, context, options) => {
        classifyCalls++;
        const state = context.state as { prompt: string };
        if (state.prompt === "slow prompt") {
          return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve({ ...answer(), stopReason: "aborted" } as ClassifierResult), { once: true }));
        }
        return answer();
      },
    };
    const classifier = createPiNativeClassifier({ registry, timeoutMs: 100 });
    const slow: TypeSafeObservation[] = [];
    const fast: TypeSafeObservation[] = [];
    const [slowResult, fastResult] = await Promise.all([
      classifier({ ...request, prompt: "slow prompt" }, undefined, (value) => slow.push(value)),
      classifier({ ...request, prompt: "fast prompt" }, undefined, (value) => fast.push(value)),
    ]);
    assert.equal(slowResult, undefined);
    assert.equal(fastResult?.tier, "general");
    assert.equal(discoveryCalls, 2);
    assert.equal(classifyCalls, 2);
    assert.equal(slow.length, 1);
    assert.equal(slow[0]?.outcome, "timeout");
    assert.equal(fast.length, 1);
    assert.equal(fast[0]?.outcome, "success");
  });

  it("records resolved model id in the finish trace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bifrost-native-trace-"));
    const path = join(dir, "trace.jsonl");
    setupDebug({ enabled: true, path }, dir);
    try {
      const error = { ...answer(), answers: {}, stopReason: "error", errorMessage: "insufficient_quota secret-token" } as unknown as ClassifierResult;
      const h = harness({ listed: [model()], results: [error] });
      await createPiNativeClassifier({ registry: h.registry, debug: true })(request);
      let records: Array<{ module: string; event: string; model?: string }> = [];
      for (let i = 0; i < 100; i++) {
        if (existsSync(path)) records = readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
        if (records.some((entry) => entry.module === "pi-native" && entry.event === "finish")) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const finish = records.find((entry) => entry.module === "pi-native" && entry.event === "finish");
      assert.equal(finish?.model, "typesafe/jev-latest");
      assert.doesNotMatch(readFileSync(path, "utf8"), /secret-token/);
    } finally {
      setupDebug({ enabled: false, path }, dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pre-bounds nothing and flattens criteria into one choice question", async () => {
    const h = harness({ listed: [model()], results: [answer()] });
    const classify = createPiNativeClassifier({ registry: h.registry });
    await classify(request);
    const context = h.contexts[0];
    assert.deepEqual(context.state, { prompt: request.prompt });
    const question = context.questions.tier as { type: string; instructions: string; criteria: Record<string, string> };
    assert.equal(question.type, "choice");
    assert.ok(question.instructions.includes("tier"));
    assert.equal(question.criteria.quick, "bounded work");
    assert.equal(question.criteria.general, "normal work Not for: trivial edits Examples: feature work");
  });

  it("bounds catalog discovery by the same deadline and signals cancellation", async () => {
    const h = harness({ listed: [], results: [answer()] });
    let lookupSignal: AbortSignal | undefined;
    const registry: PiClassifierRegistry = {
      ...h.registry,
      getAvailableOfType: async (_type, _provider, options) => {
        lookupSignal = options?.signal;
        return new Promise(() => {});
      },
    };
    const observations: TypeSafeObservation[] = [];
    const perCall: TypeSafeObservation[] = [];
    const classify = createPiNativeClassifier({ registry, timeoutMs: 100, observe: (o) => observations.push(o) });
    assert.equal(await classify(request), undefined);
    assert.equal(lookupSignal?.aborted, true);
    assert.equal(observations[0]?.outcome, "timeout");
    assert.equal(h.calls(), 0);
    // A direct per-invocation callback reports the terminal reason even when debug is off.
    const second = createPiNativeClassifier({ registry, timeoutMs: 100, observe: (o) => observations.push(o) });
    assert.equal(await second(request, undefined, (o) => perCall.push(o)), undefined);
    assert.equal(perCall[0]?.outcome, "timeout");
    assert.strictEqual(perCall[0], observations[1]);
  });

  it("bounds async provider admission by the classification deadline", async () => {
    let release!: (allowed: boolean) => void;
    let classifyCalls = 0;
    const registry: PiClassifierRegistry = {
      getModelOfType: () => model(),
      getAvailableOfType: async () => [model()],
      classify: async () => { classifyCalls++; return answer(); },
    };
    const observations: TypeSafeObservation[] = [];
    const pending = createPiNativeClassifier({
      registry,
      timeoutMs: 100,
      onProviderSelected: () => new Promise((resolve) => { release = resolve; }),
      observe: (value) => observations.push(value),
    })(request);
    await new Promise((resolve) => setTimeout(resolve, 130));
    const completedBeforeRelease = await Promise.race([pending.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10))]);
    release(true);
    assert.equal(completedBeforeRelease, true, "deadline should settle while provider admission is still pending");
    assert.equal(await pending, undefined);
    assert.equal(observations[0]?.outcome, "timeout");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(classifyCalls, 0, "a late admission result must not start classifier work");
  });

  it("bounds async provider error recording and does not retry after its deadline", async () => {
    const rateLimited = { ...answer(), answers: {}, stopReason: "error", errorMessage: "429 rate limit" } as ClassifierResult;
    let rejectRecording!: (error: Error) => void;
    let classifyCalls = 0;
    const registry: PiClassifierRegistry = {
      getModelOfType: () => model(),
      getAvailableOfType: async () => [model()],
      classify: async () => { classifyCalls++; return rateLimited; },
    };
    const events: string[] = [];
    const reliability = {
      tryClaimTrial: () => ({ allowed: true, claimed: true }),
      recordFailure: (_key: string, _source: string, reason: string) => events.push(`failure:${reason}`),
      abandonTrial: () => events.push("abandoned"),
    } as unknown as ReliabilityStore;
    const observations: TypeSafeObservation[] = [];
    const pending = createPiNativeClassifier({
      registry,
      timeoutMs: 100,
      maxAttempts: 3,
      reliability,
      onProviderError: () => new Promise((_resolve, reject) => { rejectRecording = reject; }),
      sleepImpl: async () => {},
      observe: (value) => observations.push(value),
    })(request);
    await new Promise((resolve) => setTimeout(resolve, 130));
    const completedBeforeRelease = await Promise.race([pending.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10))]);
    rejectRecording(new Error("late callback rejection"));
    assert.equal(completedBeforeRelease, true, "deadline should settle while provider error recording is still pending");
    assert.equal(await pending, undefined);
    assert.equal(observations[0]?.outcome, "timeout");
    assert.deepEqual(events, ["failure:timeout"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(classifyCalls, 1, "a late callback rejection must not restart provider retries");
  });

  it("releases the classifier trial when user abort interrupts provider error recording", async () => {
    const rateLimited = { ...answer(), answers: {}, stopReason: "error", errorMessage: "429 rate limit" } as ClassifierResult;
    let rejectRecording!: (error: Error) => void;
    let classifyCalls = 0;
    const registry: PiClassifierRegistry = {
      getModelOfType: () => model(),
      getAvailableOfType: async () => [model()],
      classify: async () => { classifyCalls++; return rateLimited; },
    };
    const events: string[] = [];
    const reliability = {
      tryClaimTrial: () => ({ allowed: true, claimed: true }),
      recordFailure: (_key: string, _source: string, reason: string) => events.push(`failure:${reason}`),
      abandonTrial: () => events.push("abandoned"),
    } as unknown as ReliabilityStore;
    const observations: TypeSafeObservation[] = [];
    const controller = new AbortController();
    const pending = createPiNativeClassifier({
      registry,
      timeoutMs: 1_000,
      reliability,
      onProviderError: () => new Promise((_resolve, reject) => { rejectRecording = reject; }),
      observe: (value) => observations.push(value),
    })(request, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const completedBeforeRelease = await Promise.race([pending.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10))]);
    rejectRecording(new Error("late callback rejection"));
    assert.equal(await pending, undefined);
    assert.equal(completedBeforeRelease, true, "user abort should not wait for provider error recording");
    assert.equal(observations[0]?.outcome, "aborted");
    assert.deepEqual(events, ["abandoned"]);
    assert.equal(classifyCalls, 1);
  });

  it("preserves user abort while async provider admission is pending", async () => {
    let release!: (allowed: boolean) => void;
    let classifyCalls = 0;
    const registry: PiClassifierRegistry = {
      getModelOfType: () => model(),
      getAvailableOfType: async () => [model()],
      classify: async () => { classifyCalls++; return answer(); },
    };
    const events: string[] = [];
    const reliability = {
      tryClaimTrial: () => ({ allowed: true, claimed: true }),
      abandonTrial: () => events.push("abandoned"),
    } as unknown as ReliabilityStore;
    const observations: TypeSafeObservation[] = [];
    const controller = new AbortController();
    const pending = createPiNativeClassifier({
      registry,
      timeoutMs: 1_000,
      reliability,
      onProviderSelected: () => new Promise((resolve) => { release = resolve; }),
      observe: (value) => observations.push(value),
    })(request, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const completedBeforeRelease = await Promise.race([pending.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10))]);
    release(true);
    assert.equal(await pending, undefined);
    assert.equal(completedBeforeRelease, true, "user abort should settle while provider admission is still pending");
    assert.equal(observations[0]?.outcome, "aborted");
    assert.deepEqual(events, []);
    assert.equal(classifyCalls, 0);
  });

  it("isolates throwing metrics and per-call observers from each other and the result", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      const h = harness({ listed: [model()], results: [answer()] });
      const perCall: TypeSafeObservation[] = [];
      const metricsThrowing = createPiNativeClassifier({ registry: h.registry, observe: () => { throw new Error("metrics failure"); } });
      assert.equal((await metricsThrowing(request, undefined, (o) => perCall.push(o)))?.tier, "general");
      assert.equal(perCall[0]?.outcome, "success");

      const h2 = harness({ listed: [model()], results: [answer()] });
      const metrics: TypeSafeObservation[] = [];
      const requestObserverThrowing = createPiNativeClassifier({ registry: h2.registry, observe: (o) => metrics.push(o) });
      assert.equal((await requestObserverThrowing(request, undefined, () => { throw new Error("request observer failure"); }))?.tier, "general");
      assert.equal(metrics.length, 1);
      assert.equal(metrics[0]?.outcome, "success");
    } finally {
      console.error = originalError;
    }
  });

  it("reports rejected catalog discovery as a measured miss", async () => {
    const h = harness({ listed: [], results: [answer()] });
    const registry: PiClassifierRegistry = {
      ...h.registry,
      getAvailableOfType: async () => { throw new Error("auth refresh failed"); },
    };
    const observations: TypeSafeObservation[] = [];
    const classify = createPiNativeClassifier({ registry, observe: (o) => observations.push(o) });
    assert.equal(await classify(request), undefined);
    assert.equal(observations[0]?.outcome, "network");
    assert.equal(h.calls(), 0);
  });

  it("resolves an explicit provider/id model at the first slash without listing", async () => {
    const h = harness({ byId: [model("custom", "jev-9")], results: [answer()] });
    const classify = createPiNativeClassifier({ registry: h.registry, model: "custom/jev-9" });
    const judgment = await classify(request);
    assert.deepEqual(h.lookups, ["custom/jev-9"]);
    assert.equal(h.listCalls(), 0);
    assert.equal(judgment?.model, "custom/jev-9");
  });

  it("yields no judgment on transient network error and retries up to maxAttempts", async () => {
    const error = { ...answer(), answers: {}, stopReason: "error", errorMessage: "ECONNRESET" } as unknown as ClassifierResult;
    const h = harness({ listed: [model()], results: [error] });
    const classify = createPiNativeClassifier({ registry: h.registry, maxAttempts: 3, sleepImpl: async () => {} });
    const judgment = await classify(request);
    assert.equal(judgment, undefined);
    assert.equal(h.calls(), 3);
  });

  it("stops on auth errors without opening a circuit, so a later login can recover", async () => {
    const auth = { ...answer(), answers: {}, stopReason: "error", errorMessage: "401 Unauthorized" } as ClassifierResult;
    const h = harness({ listed: [model()], results: (call) => call === 1 ? auth : answer() });
    const events: string[] = [];
    const reliability = {
      tryClaimTrial: () => ({ allowed: true, claimed: true }),
      recordFailure: () => events.push("failure"),
      recordSuccess: () => events.push("success"),
      abandonTrial: () => events.push("abandoned"),
    } as unknown as ReliabilityStore;
    const observations: TypeSafeObservation[] = [];
    const classify = createPiNativeClassifier({ registry: h.registry, maxAttempts: 3, sleepImpl: async () => {}, reliability, observe: (o) => observations.push(o) });
    assert.equal(await classify(request), undefined);
    assert.equal(h.calls(), 1);
    assert.equal(observations[0]?.outcome, "auth");
    assert.deepEqual(events, ["abandoned"]);
    assert.equal((await classify(request))?.tier, "general");
    assert.deepEqual(events, ["abandoned", "success"]);
  });

  it("does not retry HTTP 400 or unrecognized provider errors", async () => {
    for (const message of ["400 Bad Request", "unexpected provider failure"]) {
      const error = { ...answer(), answers: {}, stopReason: "error", errorMessage: message } as ClassifierResult;
      const h = harness({ listed: [model()], results: [error] });
      const observations: TypeSafeObservation[] = [];
      const classify = createPiNativeClassifier({ registry: h.registry, maxAttempts: 3, sleepImpl: async () => {}, observe: (o) => observations.push(o) });
      assert.equal(await classify(request), undefined);
      assert.equal(h.calls(), 1, message);
      assert.equal(observations[0]?.outcome, "http", message);
    }
  });

  it("reopens a real half-open circuit on terminal non-auth errors", async () => {
    for (const message of ["400 Bad Request", "unexpected provider failure"]) {
      let now = 1_000;
      let persisted: ReliabilityState = emptyReliabilityState();
      const io: ReliabilityIo = { load: () => persisted, save: (_path, state) => { persisted = state; } };
      const reliability = new ReliabilityStore({
        cwd: "/tmp", config: { enabled: true, failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 1 },
        io, now: () => now,
      });
      const key = "classifier/pi-native/typesafe/jev-latest";
      reliability.recordFailure(key, "classifier", "prior failure");
      now += 61_000;
      assert.equal(reliability.getCircuitState(key).halfOpen, true);
      const error = { ...answer(), answers: {}, stopReason: "error", errorMessage: message } as ClassifierResult;
      const h = harness({ listed: [model()], results: [error] });
      const classify = createPiNativeClassifier({ registry: h.registry, maxAttempts: 3, reliability });
      assert.equal(await classify(request), undefined);
      assert.equal(reliability.getState().models[key]?.lastFailureReason, "http", message);
      assert.equal(reliability.getState().models[key]?.trialActive, false, message);
      assert.equal(reliability.getCircuitState(key).open, true, message);
      assert.equal(await classify(request), undefined);
      assert.equal(h.calls(), 1, message);
      assert.equal(persisted.models[key]?.lastFailureReason, "http", message);
    }
  });

  it("does not retry permanent free-tier or subscription limits even with HTTP 429", async () => {
    for (const message of ["429 FreeUsageLimitError", "429 GoUsageLimitError", "429 subscription_sharing_usage_limit_exceeded"]) {
      const error = { ...answer(), answers: {}, stopReason: "error", errorMessage: message } as ClassifierResult;
      const h = harness({ listed: [model()], results: [error] });
      const classify = createPiNativeClassifier({ registry: h.registry, maxAttempts: 3, sleepImpl: async () => {} });
      assert.equal(await classify(request), undefined);
      assert.equal(h.calls(), 1, message);
    }
  });

  it("does not retry a non-retryable quota error", async () => {
    const error = { ...answer(), answers: {}, stopReason: "error", errorMessage: "insufficient_quota: buy more" } as unknown as ClassifierResult;
    const h = harness({ listed: [model()], results: [error] });
    const classify = createPiNativeClassifier({ registry: h.registry, maxAttempts: 3, sleepImpl: async () => {} });
    const judgment = await classify(request);
    assert.equal(judgment, undefined);
    assert.equal(h.calls(), 1);
  });

  it("reports HTTP budget failures with the resolved registry provider", async () => {
    const error = { ...answer(), answers: {}, stopReason: "error", errorMessage: "HTTP 402 Payment Required" } as ClassifierResult;
    const h = harness({ listed: [model("huggingface", "deepseek-r1")], results: [error] });
    const failures: Array<{ provider: string; id: string; errorText?: string }> = [];
    await createPiNativeClassifier({
      registry: h.registry,
      onProviderError: (resolved, errorText) => { failures.push({ provider: resolved.provider, id: resolved.id, errorText }); },
    })(request);
    assert.deepEqual(failures, [{ provider: "huggingface", id: "deepseek-r1", errorText: "HTTP 402 Payment Required" }]);
  });

  it("rechecks provider admission before retrying after a rate limit", async () => {
    const limited = { ...answer(), answers: {}, stopReason: "error", errorMessage: "429 rate limit" } as ClassifierResult;
    const h = harness({ listed: [model()], results: [limited, answer()] });
    const admission: boolean[] = [];
    const delays: number[] = [];
    const failures: string[] = [];
    const classify = createPiNativeClassifier({
      registry: h.registry,
      maxAttempts: 3,
      onProviderSelected: () => {
        const allowed = admission.length === 0;
        admission.push(allowed);
        return allowed;
      },
      onProviderError: (_providerModel, errorText) => { if (errorText) failures.push(errorText); },
      sleepImpl: async (delay) => { delays.push(delay); },
    });

    assert.equal(await classify(request), undefined);
    assert.deepEqual(admission, [true, false]);
    assert.deepEqual(delays, [1_000]);
    assert.deepEqual(failures, ["429 rate limit"]);
    assert.equal(h.calls(), 1);
  });

  it("records a deadline abort as timeout and settles the claimed trial", async () => {
    const h = harness({ listed: [model()], results: [answer()] });
    const events: string[] = [];
    const reliability = {
      tryClaimTrial: () => ({ allowed: true, claimed: true }),
      recordFailure: (_key: string, _source: string, reason: string) => events.push(`failure:${reason}`),
      abandonTrial: () => events.push("abandoned"),
    } as unknown as ReliabilityStore;
    const observations: TypeSafeObservation[] = [];
    const registry: PiClassifierRegistry = {
      ...h.registry,
      classify: async (_model, _context, options) => new Promise((resolve) => {
        options?.signal?.addEventListener("abort", () => resolve({ ...answer(), stopReason: "aborted" } as ClassifierResult), { once: true });
      }),
    };
    const classify = createPiNativeClassifier({ registry, timeoutMs: 100, reliability, observe: (o) => observations.push(o) });
    assert.equal(await classify(request), undefined);
    assert.equal(observations[0]?.outcome, "timeout");
    assert.deepEqual(events, ["failure:timeout"]);
  });

  it("persists timeout failure and releases a real half-open trial", async () => {
    let now = 1_000;
    let persisted: ReliabilityState = emptyReliabilityState();
    const io: ReliabilityIo = { load: () => persisted, save: (_path, state) => { persisted = state; } };
    const reliability = new ReliabilityStore({
      cwd: "/tmp", config: { enabled: true, failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 1 },
      io, now: () => now,
    });
    const key = "classifier/pi-native/typesafe/jev-latest";
    reliability.recordFailure(key, "classifier", "prior timeout");
    now += 61_000;
    assert.equal(reliability.getCircuitState(key).halfOpen, true);
    const h = harness({ listed: [model()], results: [answer()] });
    const registry: PiClassifierRegistry = {
      ...h.registry,
      classify: async (_model, _context, options) => new Promise((resolve) => {
        assert.equal(reliability.getState().models[key]?.trialActive, true);
        options?.signal?.addEventListener("abort", () => resolve({ ...answer(), stopReason: "aborted" } as ClassifierResult), { once: true });
      }),
    };
    assert.equal(await createPiNativeClassifier({ registry, timeoutMs: 100, reliability })(request), undefined);
    assert.equal(reliability.getState().models[key]?.trialActive, false);
    assert.equal(reliability.getState().models[key]?.lastFailureReason, "timeout");
    assert.equal(reliability.getCircuitState(key).open, true);
    assert.equal(persisted.models[key]?.trialActive, false);
  });

  it("does not retry an aborted result", async () => {
    const aborted = { ...answer(), stopReason: "aborted" } as unknown as ClassifierResult;
    const h = harness({ listed: [model()], results: [aborted] });
    const classify = createPiNativeClassifier({ registry: h.registry, maxAttempts: 3, sleepImpl: async () => {} });
    const judgment = await classify(request);
    assert.equal(judgment, undefined);
    assert.equal(h.calls(), 1);
  });

  it("skips classify entirely when the signal is already aborted", async () => {
    const h = harness({ listed: [model()], results: [answer()] });
    const classify = createPiNativeClassifier({ registry: h.registry });
    const controller = new AbortController();
    controller.abort();
    const judgment = await classify(request, controller.signal);
    assert.equal(judgment, undefined);
    assert.equal(h.calls(), 0);
  });

  it("drops a judgment below minConfidence and reports low_confidence", async () => {
    const h = harness({ listed: [model()], results: [answer("general", 0.5)] });
    const observations: TypeSafeObservation[] = [];
    const classify = createPiNativeClassifier({ registry: h.registry, observe: (o) => observations.push(o) });
    const judgment = await classify(request);
    assert.equal(judgment, undefined);
    assert.equal(h.calls(), 1);
    assert.equal(observations[0]?.outcome, "low_confidence");
    assert.equal(observations[0]?.confidence, 0.5);
  });

  it("returns no judgment on hosts without classification support and never retries", async () => {
    const h = harness({ listed: [model()], results: [answer()] });
    const { classify: _omitted, ...withoutClassify } = h.registry;
    const observations: TypeSafeObservation[] = [];
    const classify = createPiNativeClassifier({ registry: withoutClassify as unknown as PiClassifierRegistry, maxAttempts: 3, observe: (o) => observations.push(o) });
    assert.equal(await classify(request), undefined);
    assert.equal(h.calls(), 0);
    assert.equal(h.listCalls(), 0);
    assert.equal(observations[0]?.outcome, "unsupported");
  });

  it("branches the empty-catalog error on credential state", async () => {
    const withoutCredential = harness({ listed: [], results: [answer()] });
    const outcomes: TypeSafeObservation[] = [];
    const missing = createPiNativeClassifier({ registry: withoutCredential.registry, credentialMissing: () => true, observe: (o) => outcomes.push(o) });
    const missingErrors = await captureErrors(async () => { await missing(request); });
    assert.ok(missingErrors.some((line) => line.includes("/login")), missingErrors.join("\n"));
    assert.equal(outcomes[0]?.outcome, "missing_key");

    const withCredential = harness({ listed: [], results: [answer()] });
    const empty = createPiNativeClassifier({ registry: withCredential.registry, credentialMissing: () => false, observe: (o) => outcomes.push(o) });
    const emptyErrors = await captureErrors(async () => { await empty(request); });
    assert.ok(emptyErrors.some((line) => line.includes("enabledModels")), emptyErrors.join("\n"));
    assert.equal(outcomes[1]?.outcome, "missing_catalog");
  });
});

describe("decodePiNativeJudgment", () => {
  it("rejects probabilities that do not cover every tier", () => {
    const partial = answer();
    (partial.answers.tier as { probabilities: Record<string, number> }).probabilities = { quick: 1 };
    assert.equal(decodePiNativeJudgment(partial, tiers), undefined);
  });

  it("rejects a choice the tiers do not contain", () => {
    assert.equal(decodePiNativeJudgment(answer("bogus"), tiers), undefined);
  });

  it("rejects a non-maximal probability winner", () => {
    const rigged = answer();
    (rigged.answers.tier as { probabilities: Record<string, number> }).probabilities = { quick: 0.5, general: 0.4, frontier: 0.1 };
    assert.equal(decodePiNativeJudgment(rigged, tiers), undefined);
  });
});

it("passes bounded history and disables native retries only on the qualified API", async () => {
  const target = { ...model(), api: "typesafe-system-one" } as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const registry: PiClassifierRegistry = {
    ...h.registry,
    classify: async (_model, context, options) => {
      assert.deepEqual(context.state, { prompt: request.prompt, previous_exchange: { user: "review", assistant: "reviewed" } });
      assert.equal(options?.maxRetries, 0);
      assert.equal(typeof options?.fetch, "function");
      return answer();
    },
  };
  const result = await createPiNativeClassifier({ registry })(request, undefined, undefined, {
    isCurrent: () => true, capture: () => ({ user: "review", assistant: "reviewed" }),
  });
  assert.equal(result?.tier, "general");
});

it("serializes multiple native history exchanges oldest-to-newest", async () => {
  const target = { ...model(), api: "typesafe-system-one" } as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const history = {
    user: "new user", assistant: "new answer",
    exchanges: [{ user: "old user", assistant: "old answer" }, { user: "new user", assistant: "new answer" }],
  };
  const registry: PiClassifierRegistry = {
    ...h.registry,
    classify: async (_model, context) => {
      assert.deepEqual(context.state, { prompt: request.prompt, previous_exchanges: history.exchanges });
      return answer();
    },
  };
  const result = await createPiNativeClassifier({ registry })(request, undefined, undefined, { isCurrent: () => true, capture: () => history });
  assert.equal(result?.tier, "general");
});

it("does not capture history for an unqualified native API", async () => {
  const target = { ...model(), api: "fixture-classify" } as unknown as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const observations: NativeContextObservation[] = [];
  const result = await createPiNativeClassifier({ registry: h.registry })(request, undefined, undefined, {
    isCurrent: () => true, capture: () => assert.fail("unsupported API captured history"),
    observeNative: observation => observations.push(observation),
  });
  assert.equal(result?.tier, "general");
  assert.deepEqual(h.contexts[0]?.state, { prompt: request.prompt });
  assert.equal(observations[0]?.api, "fixture-classify");
  assert.equal(observations[0]?.guard, "not_used");
  assert.equal(observations[0]?.history, "not_observed");
  assert.equal(observations[0]?.delegatedSends, 0);
});

it("denies strict diagnostic context before claim or capture on an unqualified API", async () => {
  const target = { ...model(), api: "fixture-classify" } as unknown as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const observations: TypeSafeObservation[] = [];
  let captures = 0;
  const result = await createPiNativeClassifier({ registry: h.registry, observe: (o) => observations.push(o) })(
    { ...request, purpose: "diagnostic-context", requestId: "req-native-deny" },
    undefined,
    undefined,
    { isCurrent: () => true, capture: () => { captures++; return { user: "u", assistant: "a" }; } },
  );
  assert.equal(result, undefined);
  assert.equal(h.calls(), 0);
  assert.equal(captures, 0);
  assert.equal(observations[0]?.outcome, "context_denied");
  assert.equal(observations[0]?.delegatedSends, 0);
  assert.equal(observations[0]?.credentialSource, "unknown");
  assert.equal(observations[0]?.credentialAcquisition, "pi");
  assert.equal(observations[0]?.requestId, "req-native-deny");
});

it("denies an unresolved strict native recipient before any registry call", async () => {
  const h = harness({ listed: [], results: [] });
  const observations: TypeSafeObservation[] = [];
  const result = await createPiNativeClassifier({ registry: h.registry, observe: (o) => observations.push(o) })(
    { ...request, purpose: "diagnostic-context", requestId: "req-unresolved" },
    undefined, undefined,
    { isCurrent: () => true, capture: () => ({ user: "u", assistant: "a" }) },
  );
  assert.equal(result, undefined);
  assert.equal(h.calls(), 0);
  assert.equal(observations[0]?.outcome, "context_denied");
  assert.equal(observations[0]?.delegatedSends, 0);
});

it("denies strict context when the provider is unavailable and the adapter is unqualified", async () => {
  const target = { ...model(), api: "fixture-classify" } as unknown as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const observations: TypeSafeObservation[] = [];
  const result = await createPiNativeClassifier({
    registry: h.registry, observe: (o) => observations.push(o), onProviderSelected: () => false,
  })(
    { ...request, purpose: "diagnostic-context", requestId: "req-unavailable-unqualified" },
    undefined, undefined,
    { isCurrent: () => true, capture: () => ({ user: "u", assistant: "a" }) },
  );
  assert.equal(result, undefined);
  assert.equal(h.calls(), 0);
  assert.equal(observations[0]?.outcome, "context_denied");
  assert.equal(observations[0]?.delegatedSends, 0);
});

it("preserves circuit_open fallback eligibility for a qualified strict call when the provider is unavailable", async () => {
  const target = { ...model(), api: "typesafe-system-one" } as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const observations: TypeSafeObservation[] = [];
  const result = await createPiNativeClassifier({
    registry: h.registry, observe: (o) => observations.push(o), onProviderSelected: () => false,
  })(
    { ...request, purpose: "diagnostic-context", requestId: "req-unavailable-qualified" },
    undefined, undefined,
    { isCurrent: () => true, capture: () => ({ user: "u", assistant: "a" }) },
  );
  assert.equal(result, undefined);
  assert.equal(h.calls(), 0);
  assert.equal(observations[0]?.outcome, "circuit_open");
});

it("carries the validated rejected vector for a qualified diagnostic native call", async () => {
  const target = { ...model(), api: "typesafe-system-one" } as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer("general", 0.34)] });
  const observations: TypeSafeObservation[] = [];
  const result = await createPiNativeClassifier({ registry: h.registry, observe: (o) => observations.push(o) })(
    { ...request, purpose: "diagnostic-context", requestId: "req-native-low" },
    undefined,
    undefined,
    { isCurrent: () => true, capture: () => ({ user: "u", assistant: "a" }) },
  );
  assert.equal(result, undefined);
  assert.equal(h.calls(), 1);
  assert.equal(observations[0]?.outcome, "low_confidence");
  assert.deepEqual(observations[0]?.rejectedProbabilities, probabilities("general"));
  assert.equal(observations[0]?.credentialSource, "unknown");
  assert.equal(observations[0]?.credentialAcquisition, "pi");
  assert.equal(observations[0]?.requestId, "req-native-low");
});

it("does not attest a send count for unguarded prompt-only native diagnostics", async () => {
  const h = harness({ listed: [model()], results: [answer()] });
  const observations: TypeSafeObservation[] = [];
  const result = await createPiNativeClassifier({ registry: h.registry, observe: (o) => observations.push(o) })(
    { ...request, purpose: "diagnostic-prompt", requestId: "req-native-prompt" },
  );
  assert.equal(result?.tier, "general");
  assert.equal(observations[0]?.outcome, "success");
  assert.equal(observations[0]?.delegatedSends, undefined);
  assert.equal(observations[0]?.historyObservation, "not_observed");
});

it("cancels a native request when authority changes before its HTTP send", async (t) => {
  const target = { ...model(), api: "typesafe-system-one" } as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const observations: TypeSafeObservation[] = [];
  const outbound = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  let current = true;
  let pending: Promise<ClassifierResult> | undefined;
  let providerErrors = 0;

  async function send(options: Parameters<PiClassifierRegistry["classify"]>[2]) {
    assert.ok(options?.fetch);
    current = false;
    await assert.rejects(options.fetch("https://fixture.invalid/systemone"), { name: "AbortError" });
    assert.equal(options.signal?.aborted, true);
    return answer();
  }

  const registry: PiClassifierRegistry = {
    ...h.registry,
    classify: (_model, _context, options) => {
      pending = send(options);
      return pending;
    },
  };
  const classify = createPiNativeClassifier({
    registry,
    observe: observation => observations.push(observation),
    onProviderError: () => { providerErrors++; },
  });
  const judgment = await classify(request, undefined, undefined, {
    isCurrent: () => current,
    capture: () => ({ user: "review", assistant: "reviewed" }),
  });

  assert.ok(pending, "native call must reach the pre-send boundary");
  await pending;
  assert.equal(outbound.mock.callCount(), 0);
  assert.equal(judgment, undefined);
  assert.equal(providerErrors, 0);
  assert.equal(observations[0]?.outcome, "aborted");
});

it("treats failed history capture as cancellation, not a provider miss", async () => {
  const target = { ...model(), api: "typesafe-system-one" } as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const observations: TypeSafeObservation[] = [];
  const classify = createPiNativeClassifier({ registry: h.registry, observe: value => observations.push(value) });
  const result = await classify(request, undefined, undefined, {
    isCurrent: () => true,
    capture: () => { throw new Error("capture failed"); },
  });
  assert.equal(result, undefined);
  assert.equal(h.calls(), 0);
  assert.equal(observations[0]?.outcome, "aborted");
});

it("does not capture history for an opaque native adapter using the System One API", async () => {
  const target = { ...model(), api: "typesafe-system-one" } as ClassifierModel<ClassifierApi>;
  const h = harness({ listed: [target], results: [answer()] });
  const registry = { ...h.registry, getRegisteredNativeProvider: () => ({}) };
  const observations: NativeContextObservation[] = [];
  const result = await createPiNativeClassifier({ registry })(request, undefined, undefined, {
    isCurrent: () => true, capture: () => assert.fail("unqualified adapter must not capture history"),
    observeNative: value => observations.push(value),
  });
  assert.equal(result?.tier, "general");
  assert.deepEqual(h.contexts[0]?.state, { prompt: request.prompt });
  assert.equal(observations[0]?.contextQualified, false);
});
