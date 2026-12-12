import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { getEventListeners } from "node:events";
import { ReliabilityStore } from "../../reliability-store.ts";
import { createPipelineFromCompiledRules } from "../../classification-pipeline.ts";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createPiNativeClassifier } from "../../classifier-pi-native.ts";
import { setupDebug, flushDebug } from "../../debug.ts";
import { assertNativeTraceContract } from "./classifier-trace-contract.mjs";
import { assertCredentialsAbsent } from "./faux-harness.mjs";

const scratch = process.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
const origin = process.env.BIFROST_NATIVE_RECEIVER_ORIGIN;
const wirePath = process.env.BIFROST_NATIVE_WIRE;
const scenario = process.env.BIFROST_NATIVE_TRANSPORT_CASE;
const api = process.env.BIFROST_NATIVE_TRANSPORT_API ?? "typesafe-system-one";
const providerId = { "typesafe-system-one": "typesafe", "cloudflare-workers-ai-system-one": "cloudflare-workers-ai", "openai-decisions": "openai", "pi-decision": "radius" }[api];
const endpoint = { "typesafe-system-one": "systemone", "cloudflare-workers-ai-system-one": "run", "openai-decisions": "decisions", "pi-decision": "decision" }[api];
assert.ok(endpoint);
const modelId = "fixture-jev";
const key = "classifier/pi-native/" + providerId + "/" + modelId;
assert.ok(scratch && origin && wirePath && scenario);
assertCredentialsAbsent("system-one-transport");
// The real Workers AI provider requires an account ID in addition to its key.
if (api === "cloudflare-workers-ai-system-one") process.env.CLOUDFLARE_ACCOUNT_ID = "fixture-account";
process.env.PI_OFFLINE = "1";

const promptOnly = ["off", "paired-off", "off-504"].includes(scenario);
const expectPreparedInput = !promptOnly || api === "typesafe-system-one";
const prompt = ["paired-off", "paired-on"].includes(scenario) ? "paired request" : scenario;
const expected = {
  "paired-off": { calls: 1, sends: 1, outcome: "success", claim: "success", errors: 0 },
  "paired-on": { calls: 1, sends: 1, outcome: "success", claim: "success", errors: 0 },
  "auth-rejected": { calls: 1, sends: 1, outcome: "auth", claim: "abandoned", errors: 1 },
  "off-504": { calls: 2, sends: 2, outcome: "network", claim: "failure", errors: 2 },
  "invalid-probabilities": { calls: 1, sends: 1, outcome: "invalid_response", claim: "failure", errors: 0 },
  "cloudflare-incomplete": { calls: 1, sends: 1, outcome: "http", claim: "failure", errors: 1 },
  "decisions-504": { calls: 1, sends: 1, outcome: "network", claim: "failure", errors: 1 },
  "missing-504": { calls: 1, sends: 1, outcome: "network", claim: "failure", errors: 1 },
  "503-504": { calls: 2, sends: 2, outcome: "network", claim: "failure", errors: 2 },
  "no-response": { calls: 2, sends: 2, outcome: "success", claim: "success", errors: 1 },
  "cloudflare-wrapped": { calls: 1, sends: 1, outcome: "success", claim: "success", errors: 0 },
  "cloudflare-rejected": { calls: 1, sends: 1, outcome: "http", claim: "failure", errors: 1 },
  "invalid-confidence": { calls: 1, sends: 1, outcome: "invalid_response", claim: "failure", errors: 0 },
  "low-confidence": { calls: 1, sends: 1, outcome: "low_confidence", claim: "success", errors: 0 },
  off: { calls: 1, sends: 1, outcome: "success", claim: "success", errors: 0 },
  missing: { calls: 1, sends: 1, outcome: "success", claim: "success", errors: 0 },
  "retry-success": { calls: 2, sends: 2, outcome: "success", claim: "success", errors: 1 },
  exhausted: { calls: 2, sends: 2, outcome: "network", claim: "failure", errors: 2 },
  redirect: { calls: 1, sends: 1, claim: "failure", errors: 1 },
  "auth-revoked": { calls: 1, sends: 0, outcome: "aborted", claim: "abandoned", errors: 0 },
  "retry-revoked": { calls: 1, sends: 1, outcome: "aborted", claim: "abandoned", errors: 1 },
  "late-revoked": { calls: 1, sends: 1, outcome: "aborted", claim: "abandoned", errors: 0 },
  "admission-revoked": { calls: 0, sends: 0, outcome: "aborted", errors: 0 },
  deadline: { calls: 1, sends: 1, outcome: "timeout", claim: "failure", errors: 0 },
}[scenario];
const exceptional = scenario.endsWith("-fault");
assert.ok(expected || exceptional);

async function createRuntime(authority) {
  mkdirSync(scratch, { recursive: true });
  const runtime = await ModelRuntime.create({ authPath: join(scratch, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerProvider(providerId, {
    apiKey: "fixture-only",
    baseUrl: origin + "/wrong",
    models: [{
      type: "classifier", id: modelId, name: modelId,
      api, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_768,
    }],
  });
  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = async (model, options) => {
    const resolution = await getAuth(model, options);
    if (authority.armed && authority.revokeOnAuth) authority.current = false;
    return resolution && { ...resolution, auth: { ...resolution.auth, baseUrl: origin + "/native/v1" } };
  };
  await runtime.setRuntimeApiKey(providerId, "fixture-only");
  await runtime.refresh({ allowNetwork: false });
  return runtime;
}

function receiverRecords() {
  const raw = readFileSync(wirePath, "utf8").trim();
  return raw ? raw.split("\n").map(line => JSON.parse(line)) : [];
}

function claimRecorder(events) {
  return {
    tryClaimTrial: value => {
      assert.equal(value, key);
      events.push("claim");
      return { allowed: true, claimed: true };
    },
    recordSuccess: value => { assert.equal(value, key); events.push("success"); },
    recordFailure: value => { assert.equal(value, key); events.push("failure"); },
    abandonTrial: value => { assert.equal(value, key); events.push("abandoned"); },
  };
}

function observeRegistry(runtime, authority) {
  const calls = [];
  const pending = [];
  return {
    calls, pending,
    registry: {
      getRegisteredNativeProvider: runtime.getRegisteredNativeProvider.bind(runtime),
      getRegisteredProviderConfig: runtime.getRegisteredProviderConfig.bind(runtime),
      getProvider: runtime.getProvider.bind(runtime),
      getModelOfType: runtime.getModelOfType.bind(runtime),
      getAvailableOfType: runtime.getAvailableOfType.bind(runtime),
      classify(model, context, options) {
        calls.push({ context, options });
        authority.armed = true;
        const result = runtime.classify(model, context, options).then(value => {
          if (scenario === "late-revoked") authority.current = false;
          return value;
        });
        pending.push(result);
        return result;
      },
    },
  };
}

function assertReceipt(observed, records) {
  assert.equal(observed.calls.length, expected.calls, "actual registry call count");
  assert.equal(records.length, expected.sends, "actual HTTP send count");
  for (const record of records) {
    assert.equal(record.path, "/native/v1/" + endpoint, "Pi auth override must own the actual endpoint");
    assert.equal(record.authorized, true);
    assert.equal(record.body.model, modelId);
    assertWireBody(record.body, observed.calls[0].context);
  }
  for (const { options } of observed.calls) {
    assert.equal(options.maxRetries, promptOnly ? undefined : 0);
    assert.equal(typeof options.fetch, promptOnly ? "undefined" : "function");
    if (scenario === "auth-revoked" || scenario === "deadline") assert.equal(options.signal.aborted, true);
  }
}

function assertWireBody(body, context) {
  const expectedState = promptOnly || ["missing", "missing-504"].includes(scenario)
    ? { prompt }
    : { prompt, previous_exchange: { user: "plan", assistant: "approved" } };
  if (api === "openai-decisions") {
    const question = context.questions.tier;
    assert.deepEqual(body, { model: modelId, input: JSON.stringify(expectedState),
      questions: [{ type: "choice", name: "tier", instructions: question.instructions,
        choices: Object.entries(question.criteria).map(([value, description]) => ({ value, description })) }] });
  } else if (api === "cloudflare-workers-ai-system-one") {
    assert.deepEqual(body, { model: modelId, input: { state: expectedState, questions: context.questions } });
  } else if (api === "pi-decision") {
    assert.deepEqual(body, { model: modelId, context: { state: expectedState, questions: context.questions } });
  } else {
    assert.deepEqual(body, { model: modelId, state: expectedState, questions: context.questions });
  }
}

function stateFromWire(body) {
  if (typeof body.input === "string") return JSON.parse(body.input);
  return body.input?.state ?? body.context?.state ?? body.state;
}

async function assertDebugReceipt(path, observed, records, outcome) {
  await flushDebug(1_000);
  const raw = readFileSync(path, "utf8");
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  assertNativeTraceContract(rows, origin);
  const content = rows.filter(row => row.module === "classifier" && row.event === "request_content");
  assert.equal(content.length, Number(expectPreparedInput && observed.calls.length > 0), "one prepared record per admitted decision");
  if (content.length > 0) {
    assert.equal(content[0].stage, "registry_input");
    assert.equal(content[0].backend, "pi-native");
    assert.equal(content[0].model, providerId + "/" + modelId);
    assert.deepEqual(content[0].request, observed.calls[0].context);
    for (const record of records) assert.deepEqual(content[0].request.state, stateFromWire(record.body));
  }
  const finish = rows.find(row => row.module === "pi-native" && row.event === "finish");
  assert.equal(finish.outcome, outcome);
  assert.equal(finish.delegated_sends, promptOnly ? 0 : records.length);
  if (content.length > 0) assert.equal(content[0].trace_id, finish.trace_id);
  const responses = rows.filter(row => row.module === "pi-native" && row.event === "http_response");
  const expectedStatuses = { missing: [200], "retry-success": [503, 200], exhausted: [503, 503],
    "retry-revoked": [503], "late-revoked": [200], "decisions-504": [504], "missing-504": [504],
    "503-504": [503, 504], "no-response": [200], "cloudflare-wrapped": [200], "cloudflare-rejected": [200],
    "invalid-confidence": [200], "low-confidence": [200], "invalid-probabilities": [200],
    "cloudflare-incomplete": [200], "paired-on": [200], "auth-rejected": [401] }[scenario] ?? [];
  assert.deepEqual(responses.map(row => row.status), expectedStatuses, "HTTP status must reflect actual guarded responses");
  assert.doesNotMatch(raw, /fixture-only|authorization|errorMessage/);
  const operational = rows.filter(row => !(row.module === "classifier" && row.event === "request_content"));
  assert.doesNotMatch(JSON.stringify(operational), /"previous_exchange"|"prompt"|"questions"/);
}

function faultReliability(events) {
  let now = 1000;
  const store = new ReliabilityStore({
    cwd: scratch, config: { enabled: true, failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 1 },
    now: () => now,
  });
  store.recordFailure(key, "classifier", "prior failure");
  now += 61000;
  assert.equal(store.getCircuitState(key).halfOpen, true);
  const abandon = store.abandonTrial.bind(store);
  store.abandonTrial = value => { events.push("abandoned"); abandon(value); };
  return store;
}

async function verifyExceptionalCleanup() {
  const authority = { current: true, armed: false, revokeOnAuth: false };
  const runtime = await createRuntime(authority);
  try {
    const observed = observeRegistry(runtime, authority);
    const events = [];
    const store = faultReliability(events);
    const before = store.getState().models[key].lastFailureReason;
    const outcomes = [];
    let fault = true;
    let errors = 0;
    let fallbacks = 0;
    let listenerDelta = 0;
    const readCapability = observed.registry.getRegisteredProviderConfig;
    observed.registry.getRegisteredProviderConfig = provider => {
      if (fault && scenario === "capability-fault") {
        assert.equal(store.getCircuitState(key).trialActive, true, "capability fault must occur after trial claim");
        throw new Error("synthetic capability fault");
      }
      return readCapability(provider);
    };
    const context = {
      isCurrent: () => {
        if (fault && scenario === "initial-authority-fault") throw new Error("synthetic initial authority fault");
        if (fault && authority.armed && scenario === "authority-fault") {
          assert.equal(store.getCircuitState(key).trialActive, true, "authority fault must occur after trial claim");
          throw new Error("synthetic authority fault");
        }
        return true;
      },
      capture: () => ({ user: "plan", assistant: "approved" }),
    };
    const classify = createPiNativeClassifier({
      registry: observed.registry, model: providerId + "/" + modelId,
      reliability: store, onProviderError: () => { errors++; },
    });
    const signal = new AbortController().signal;
    const pipeline = createPipelineFromCompiledRules({
      cacheLookup: () => undefined, classifierModels: [{ kind: "endpoint", id: "fallback", baseUrl: origin }],
      classifyWithLLM: async () => { fallbacks++; return "general"; },
      regexRules: [], defaultTier: "general", tiers: ["quick", "general"],
      classifyDirect: async (prompt, tiers, attemptSignal, directContext) => {
        const listeners = getEventListeners(attemptSignal, "abort").length;
        let observation;
        try {
          const judgment = await classify({ prompt, tiers, criteria: { quick: "Small task", general: "Ordinary task" } },
            attemptSignal, value => { observation = value; outcomes.push(value.outcome); }, directContext);
          return { kind: "direct-classifier-attempt", judgment, observation: { ...observation, backend: "pi-native" } };
        } finally {
          listenerDelta = getEventListeners(attemptSignal, "abort").length - listeners;
        }
      },
    }, []);
    const classifyTurn = prompt => pipeline.classify(prompt, signal, { directContext: context, cacheEligible: false });
    const result = await classifyTurn(scenario);
    await Promise.all(observed.pending);
    assert.equal(listenerDelta, 0, "native caller abort listener must be released");
    assert.equal(receiverRecords().length, 0, "exceptional authority must not delegate HTTP");
    assert.equal(result.classificationOutcome, "aborted", "local read fault must stop the pipeline");
    assert.equal(fallbacks, 0, "local read fault must not invoke prompt fallback");
    assert.deepEqual(outcomes, ["aborted"], "local read fault must publish exactly one abort observation");
    assert.equal(store.getCircuitState(key).trialActive, false, "owned half-open trial must be released");
    assert.deepEqual(events, scenario === "initial-authority-fault" ? [] : ["abandoned"], "exact exceptional trial abandonment");
    assert.equal(store.getState().models[key].lastFailureReason, before, "local defect must not fabricate provider failure");
    assert.equal(errors, 0, "local defect must not report provider failure");
    fault = false;
    authority.armed = false;
    const recovered = await classifyTurn("recovery");
    assert.equal(listenerDelta, 0, "recovered request must release its abort listener");
    assert.equal(recovered.kind, "classified");
    assert.equal(recovered.source, "classifier");
    assert.equal(receiverRecords().length, 1, "next authorized request must recover");
    assert.deepEqual(outcomes, ["aborted", "success"]);
    assert.equal(store.getCircuitState(key).trialActive, false);
    console.log("D04_TRANSPORT " + JSON.stringify({ scenario, outcome: "aborted", httpSends: 0, fallbacks, errors, events, recovered: true }));
  } finally {
    runtime.unregisterProvider(providerId);
  }
}

function assertNativeObservation(last, records, outcome) {
  assert.equal(last.delegatedSends, records.length);
  assert.equal(last.outcome, outcome);
  assert.equal(last.api, api);
  assert.equal(last.contextQualified, scenario === "admission-revoked" ? undefined : true);
  if (scenario === "auth-revoked") {
    assert.equal(last.stage, "pre_send");
    assert.equal(last.guard, "blocked");
    assert.equal(last.history, "not_observed");
  }
  if (scenario === "retry-revoked") assert.equal(last.stage, "retry_wait");
}

if (exceptional) it("contains native local read faults: " + scenario, verifyExceptionalCleanup);
else it("proves actual native System One transport: " + scenario, async () => {
  const authority = { current: true, armed: false, revokeOnAuth: scenario === "auth-revoked" };
  const runtime = await createRuntime(authority);
  const observed = observeRegistry(runtime, authority);
  const claims = [];
  const outcomes = [];
  const observations = [];
  let errors = 0;
  const debugPath = join(scratch, "trace.jsonl");
  setupDebug({ enabled: true, path: debugPath }, scratch);
  try {
    const classify = createPiNativeClassifier({
      registry: observed.registry,
      debug: true,
      model: providerId + "/" + modelId,
      maxAttempts: { redirect: 1, "503-504": 3 }[scenario] ?? 2,
      timeoutMs: scenario === "deadline" ? 1_000 : 5_000,
      reliability: claimRecorder(claims),
      observe: value => outcomes.push(value),
      onProviderSelected: async () => {
        if (scenario === "admission-revoked") authority.current = false;
        return true;
      },
      onProviderError: () => { errors++; },
      sleepImpl: async () => {
        if (scenario === "retry-revoked") authority.current = false;
      },
    });
    const context = promptOnly ? undefined : {
      isCurrent: () => authority.current,
      observeNative: value => observations.push(value),
      capture: () => ["missing", "missing-504"].includes(scenario) ? undefined : { user: "plan", assistant: "approved" },
    };
    const started = performance.now();
    const judgment = await classify({ prompt, tiers: ["quick", "general"],
      criteria: { quick: "Small task", general: "Ordinary task" } }, undefined, undefined, context);
    const elapsedMs = performance.now() - started;
    await Promise.all(observed.pending);
    const records = receiverRecords();
    assertReceipt(observed, records);
    if (context) assertNativeObservation(observations[0], records, outcomes[0].outcome);
    assert.equal(judgment?.tier, expected.outcome === "success" ? "general" : undefined);
    assert.equal(errors, expected.errors, "stale result must not record provider failure");
    assert.deepEqual(claims, expected.claim ? ["claim", expected.claim] : [], "exact trial disposition");
    assert.equal(outcomes.length, 1);
    if (expected.outcome) assert.equal(outcomes[0].outcome, expected.outcome);
    await assertDebugReceipt(debugPath, observed, records, outcomes[0].outcome);
    const receipt = {
      scenario, api, historyBearingSends: records.filter(record => Object.hasOwn(stateFromWire(record.body), "previous_exchange")).length, wireBytes: records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record.body)), 0), registryCalls: observed.calls.length, httpSends: records.length,
      outcome: outcomes[0].outcome, errors, claims: [...claims], elapsedMs,
    };
    if (scenario === "auth-revoked") {
      authority.current = true;
      authority.revokeOnAuth = false;
      const next = await classify({ prompt: "recovery", tiers: ["quick", "general"],
        criteria: { quick: "Small task", general: "Ordinary task" } }, undefined, undefined, context);
      assert.equal(next?.tier, "general", "next authorized request must recover");
      assert.equal(receiverRecords().length, 1, "only the recovered request may reach the receiver");
      assert.equal(observed.calls.length, 2);
      assert.deepEqual(claims, ["claim", "abandoned", "claim", "success"]);
      assert.equal(outcomes[1]?.outcome, "success");
      receipt.recovered = true;
    }
    console.log("D04_TRANSPORT " + JSON.stringify(receipt));
  } finally {
    await flushDebug(1_000);
    setupDebug({ enabled: false }, scratch);
    runtime.unregisterProvider(providerId);
  }
});
