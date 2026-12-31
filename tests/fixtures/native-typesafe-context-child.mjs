import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { createProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";
import { classifierCacheKey } from "../../classifier-semantics.ts";
import { normalize } from "../../cache.ts";
import { flushDebug } from "../../debug.ts";
import { assertNativeTraceContract } from "./classifier-trace-contract.mjs";

const scratch = process.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
const violations = process.env.BIFROST_TEST_NETWORK_VIOLATIONS;
const enabled = process.env.BIFROST_CONTEXT_ENABLED === "1";
const physicalScenario = process.env.BIFROST_CONTEXT_PHYSICAL === "1";
const historyCountScenario = process.env.BIFROST_CONTEXT_HISTORY_COUNT;
const configuredHistoryCount = process.env.BIFROST_CONTEXT_MAX_EXCHANGES;
const branchScenario = process.env.BIFROST_CONTEXT_BRANCH === "1";
const privacyScenario = process.env.BIFROST_CONTEXT_PRIVACY === "1";
const nativeSystemOne = process.env.BIFROST_NATIVE_SYSTEM_ONE === "1";
const backend = nativeSystemOne ? "pi-native" : "typesafe";
const nativeApi = process.env.BIFROST_NATIVE_TRANSPORT_API ?? "typesafe-system-one";
const nativeProvider = { "typesafe-system-one": "typesafe", "cloudflare-workers-ai-system-one": "cloudflare-workers-ai", "openai-decisions": "openai", "pi-decision": "radius" }[nativeApi];
const nativeEndpoint = { "typesafe-system-one": "systemone", "cloudflare-workers-ai-system-one": "run", "openai-decisions": "decisions", "pi-decision": "decision" }[nativeApi];
const nativeModel = nativeProvider + "/fixture-jev";
assert.ok(nativeProvider && nativeEndpoint);
const unsupportedRequests = [];
let authGate;
let responseGate;
const receiverOrigin = process.env.BIFROST_NATIVE_RECEIVER_ORIGIN;
const nativeBaseUrl = receiverOrigin ? receiverOrigin + "/native/v1" : "https://fixture.invalid/native/v1";
const endpoint = nativeSystemOne
  ? nativeBaseUrl + "/" + nativeEndpoint
  : "https://api.typesafe.ai/v1/systemone";
const timingScenario = process.env.BIFROST_CONTEXT_TIMING === "1";
const debugTiming = process.env.BIFROST_DEBUG_TIMING === "1";
const debugEnabled = process.env.BIFROST_DEBUG_ENABLED === "1";
const timingSamples = Number(process.env.BIFROST_CONTEXT_TIMING_SAMPLES ?? "5");
const uncachedTiming = process.env.BIFROST_CONTEXT_TIMING_UNCACHED === "1";
const adapterTiming = process.env.BIFROST_CONTEXT_TIMING_SAMPLES !== undefined;
assert.ok(scratch);
assert.ok(violations);
assertCredentialsAbsent("typesafe-context");
// The real Workers AI provider requires an account ID in addition to its key.
if (nativeApi === "cloudflare-workers-ai-system-one") process.env.CLOUDFLARE_ACCOUNT_ID = "fixture-account";
// Pi captures network policy when it constructs ModelRuntime. Retain the
// deny-all fence; disable native catalog refresh rather than allow it.
process.env.PI_OFFLINE = "1";

it("preserves the prompt-only TypeSafe request on native Auto turns", async () => {
  const agentDir = join(scratch, "home", ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const cachePath = join(scratch, "context-cache.jsonl");
  const debugPath = join(scratch, "debug.jsonl");
  const seed = seedConfiguration(agentDir, cachePath, debugPath);
  const originalFetch = globalThis.fetch;
  const requests = [];
  const generation = [];
  const fallbackInputs = [];
  globalThis.fetch = fixtureClassifierFetch(originalFetch, requests);
  let harness;
  try {
    harness = await startFauxHarness({
      scratch,
      providers: fixtureProviders(),
      extensionFactories: privacyScenario ? [omitFromGeneration] : [],
      startModel: physicalScenario ? "faux/capable" : "faux/fast",
      noTools: receiverOrigin ? "builtin" : "all",
      configureRuntime: nativeSystemOne ? configureNativeSystemOne : undefined,
    });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const auto = harness.getModel("bifrost/auto");
    assert.ok(auto);
    if (!physicalScenario) await harness.session.setModel(auto);
    const faux = harness.providers.get("faux");
    const answers = timingScenario ? Array(timingSamples + 1).fill("synthetic timing response")
      : ["first assistant canary", "second response", "restored response", "new witness response", "sibling response", "original response",
        ...(historyCountScenario ? Array(10).fill("count scenario response") : [])];
    if (receiverOrigin) {
      answers.push("different history response", "fallback response", "physical miss response", "physical hit response");
      harness.providers.get("fallback").setResponses([(context) => {
        fallbackInputs.push(JSON.stringify(context.messages));
        return fauxAssistantMessage(fauxText("general"));
      }]);
    }
    faux.setResponses(answers.map((answer) =>
      (context, _options, _state, model) => {
        generation.push({ model: model.id, messages: JSON.stringify(context.messages) });
        return fauxAssistantMessage(fauxText(answer));
      }));
    if (await runSpecialScenario({ harness, requests, generation, cachePath, seed, answers, debugPath })) return;
    const prompts = ["prior native user canary", "continue native request"];
    if (receiverOrigin) {
      await verifyPinnedRecovery(harness, requests);
      await verifyUnknownRecipient(harness.session, requests);
    }
    await harness.session.prompt(prompts[0]);
    const firstLeaf = harness.session.sessionManager.getLeafId();
    await harness.session.prompt(prompts[1]);
    const secondLeaf = harness.session.sessionManager.getLeafId();
    assert.equal(harness.session.model.id, "auto");
    assert.deepEqual(generation.map(({ model }) => model), ["capable", "capable"]);
    assert.equal(requests.length, 2, "context-enabled decisions must bypass existing prompt cache");
    assert.equal(readFileSync(cachePath, "utf8"), seed, "context-enabled decisions must not change the prompt cache");
    assertWireRequests(requests, prompts);
    if (receiverOrigin) await verifyContextInspection(harness.session, requests, cachePath);
    if (!nativeSystemOne) await verifyDirectContextInspection(harness.session, requests);
    assert.match(generation[1].messages, /prior native user canary/);
    assertGenerationHistory(generation[1].messages);
    assert.match(generation[1].messages, /continue native request/);
    await verifyAdditionalScenarios({ harness, requests, generation, cachePath, seed, fallbackInputs, firstLeaf, secondLeaf });
    assert.equal(readFileSync(violations, "utf8"), "");
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});

async function runSpecialScenario({ harness, requests, generation, cachePath, seed, answers, debugPath }) {
  if (physicalScenario) {
    await verifyPhysical(harness, requests, generation, cachePath, seed);
    assert.equal(readFileSync(violations, "utf8"), "");
    return true;
  }
  if (timingScenario) {
    await measureNativeTurns(harness, requests, generation);
    if (debugTiming) await recordDebugTiming(debugPath, requests);
    assert.equal(readFileSync(violations, "utf8"), "");
    return true;
  }
  if (historyCountScenario !== undefined) {
    await verifyHistoryCount(harness, requests, answers, cachePath, seed);
    assert.equal(readFileSync(violations, "utf8"), "");
    return true;
  }
  return false;
}

async function verifyAdditionalScenarios({ harness, requests, generation, cachePath, seed, fallbackInputs, firstLeaf, secondLeaf }) {
  if (branchScenario) await verifyBranchRestoration(harness, requests, generation, firstLeaf, secondLeaf);
  if (receiverOrigin) {
    await verifyDifferentHistory(harness, requests, generation, cachePath, seed);
    await verifyFallbackAndPhysical(harness, { requests, generation, cachePath, seed, fallbackInputs });
    await verifyAgentDiagnostic(harness, requests, cachePath);
    await verifyNativeLifecycle(harness, requests, cachePath);
    await verifyModelSelectionCancellation(harness, requests, cachePath);
    await verifyUnsupportedDiagnostic(harness, requests);
    await verifyOpaqueDiagnostic(harness, requests);
    await verifyPreviewAndChild(harness, requests, cachePath);
  }
  if (privacyScenario) await verifyPersistedOmission(harness, requests, generation, secondLeaf);
}

function fixtureClassifierFetch(originalFetch, requests) {
  return async (input, init) => {
    if (String(input) !== endpoint) return originalFetch(input, init);
    if (nativeSystemOne) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-only");
    }
    requests.push({ method: init?.method, redirect: init?.redirect, body: init?.body });
    if (receiverOrigin) {
      const response = await originalFetch(input, init);
      if (responseGate && responseGate.prompt === requestState({ body: init.body }).prompt) responseGate.entered.resolve(init.signal);
      return response;
    }
    return Response.json(fixtureNativeAnswer());
  };
}

async function verifyPhysical(harness, requests, generation, cachePath, seed) {
  const prompts = ["physical prompt-only one", "physical prompt-only two"];
  for (const prompt of prompts) await harness.session.prompt(prompt);
  assert.deepEqual(requests.map(requestState), prompts, "print mode must not send history");
  assert.equal(generation.length, 2);
  assert.notEqual(readFileSync(cachePath, "utf8"), seed, "print mode keeps prompt-only cache writes");
  await harness.session.setModel(harness.getModel("faux/fast"));
  await harness.session.prompt("/bifrost unpin");
  await harness.session.prompt("physical prompt-only switch");
  assert.equal(generation.at(-1).model, "capable", "print mode keeps physical model activation");
  console.log("physical prompt-only receipt");
}

async function verifyHistoryCount(harness, requests, answers, cachePath, seed) {
  const requested = historyCountScenario === "default" ? undefined : Number(historyCountScenario);
  const prompts = historyCountPrompts(requested);
  for (const prompt of prompts) await harness.session.prompt(prompt);
  assert.equal(requests.length, prompts.length);
  assertHistoryRequest(requestState(requests.at(-1)), prompts, answers, requested);
  assert.equal(readFileSync(cachePath, "utf8"), seed, "contextual history decisions must bypass cache reads and writes");
}

function historyCountPrompts(requested) {
  return Array.from({ length: requested === 10 ? 11 : requested === undefined ? 5 : 4 }, (_, index) => `history count turn ${index + 1}`);
}

function assertHistoryRequest(finalState, prompts, answers, requested) {
  const count = Math.min(requested ?? 3, prompts.length - 1);
  const expected = Array.from({ length: count }, (_, index) => ({
    user: prompts[prompts.length - count - 1 + index],
    assistant: answers[prompts.length - count - 1 + index],
  }));
  const state = count === 1 ? { prompt: prompts.at(-1), previous_exchange: expected[0] }
    : { prompt: prompts.at(-1), previous_exchanges: expected };
  assert.deepEqual(finalState, state);
}

function fixtureProviders() {
  const providers = [{ provider: "faux", models: [{ id: "fast", reasoning: false }, { id: "capable", reasoning: false }], response: "unused" }];
  if (receiverOrigin) providers.push({ provider: "fallback", models: [{ id: "classifier", reasoning: false }], response: "general" });
  return providers;
}

function historyConfiguration() {
  if (!enabled) return {};
  return { context: { enabled: true,
    ...(historyCountScenario && historyCountScenario !== "default" ? { maxExchanges: Number(historyCountScenario) } : {}),
    ...(configuredHistoryCount ? { maxExchanges: Number(configuredHistoryCount) } : {}),
  } };
}

function seedConfiguration(agentDir, cachePath, debugPath) {
  const config = {
    schemaVersion: 2,
    ...(debugTiming ? { debug: { enabled: debugEnabled, path: debugPath } } : {}),
    enabled: true,
    default: "quick",
    models: { quick: ["faux/fast"], general: ["faux/capable"] },
    classifier: {
      enabled: true, backend, fallback: receiverOrigin ? "prompt" : "regex",
      ...(receiverOrigin ? { model: "fallback/classifier" } : {}),
      ...(nativeSystemOne ? { piNative: { model: nativeModel } } : {}),
      ...(debugTiming ? { typesafe: { debug: debugEnabled } } : {}),
      minConfidence: 0.8, criteria: { quick: "Small task", general: "Ordinary task" },
      ...historyConfiguration(),
    },
    affinity: { mode: "off" },
    reliability: { enabled: false },
    cache: { enabled: !uncachedTiming && (enabled || timingScenario), path: cachePath, ...(receiverOrigin ? { threshold: 1 } : {}) },
    rules: [],
  };
  writeFileSync(join(agentDir, "bifrost.json"), JSON.stringify(config));
  const semanticKey = classifierCacheKey(config, ["quick", "general"], {
    effectiveBackend: backend,
    typesafeCredentialAvailable: true,
    piNativeModel: config.classifier.piNative?.model,
  });
  const seed = JSON.stringify({
    normalized: normalize("continue native request"),
    category: timingScenario ? "general" : "quick",
    lastUsed: Date.now(),
    hits: 0,
    semanticKey,
  }) + "\n";
  writeFileSync(cachePath, seed);
  return seed;
}

function assertWireRequests(requests, prompts) {
  for (const [index, prompt] of prompts.entries()) {
    if (enabled && index === 1) {
      assert.deepEqual(requestState(requests[index]), { prompt, previous_exchange: { user: prompts[0], assistant: "first assistant canary" } }, "settled host exchange must reach TypeSafe only on the next turn");
      assert.equal(requests[index].redirect, "error");
      continue;
    }
    if (nativeSystemOne) {
      assert.deepEqual(requestState(requests[index]), { prompt }, "native prompt-only shape");
      if (enabled) assert.equal(requests[index].redirect, "error", "missing history still uses native guard");
      continue;
    }
    assert.deepEqual(requests[index], {
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ state: prompt, model: "jev-1.13.0", questions: { tier: {
        type: "choice",
        instructions: "Which model tier best fits this coding-agent request? Judge task complexity and consequence, not stated preference or price.",
        criteria: { quick: "Small task", general: "Ordinary task" },
      } } }),
    }, "default-off TypeSafe request must retain prompt-only bytes");
  }
}

function fixtureNativeAnswer() {
  const answer = { type: "choice", choice: "general", confidence: 0.85,
    probabilities: { quick: 0.15, general: 0.85 } };
  const result = { model: "jev-1.13.0", answers: { tier: answer } };
  if (nativeApi === "cloudflare-workers-ai-system-one") return { success: true, result };
  if (nativeApi === "openai-decisions") return { answers: [{ ...answer, name: "tier",
    probabilities: Object.entries(answer.probabilities).map(([value, probability]) => ({ value, probability })) }] };
  return result;
}

function promptState(prompt) {
  return nativeSystemOne ? { prompt } : prompt;
}

function requestState(request) {
  const body = JSON.parse(request.body);
  if (typeof body.input === "string") return JSON.parse(body.input);
  return body.input?.state ?? body.context?.state ?? body.state;
}

function lastPreviousExchange(state) {
  return state.previous_exchanges?.at(-1) ?? state.previous_exchange;
}

async function navigate(session, id) {
  assert.ok(id, "native assistant leaf must exist");
  const result = await session.navigateTree(id, { summarize: false });
  assert.equal(result.cancelled, false);
  assert.equal(session.sessionManager.getLeafId(), id);
}

async function verifyBranchRestoration(harness, requests, generation, firstLeaf, secondLeaf) {
  const session = harness.session;
  // Both branch transitions happen without generation. The restored projection
  // still contains the exact old identities, so identity alone cannot pass.
  await navigate(session, firstLeaf);
  await navigate(session, secondLeaf);
  await session.prompt("restore original leaf");
  assert.deepEqual(requestState(requests[2]), promptState("restore original leaf"), "restored branch must invalidate old settled witness");
  assert.match(generation[2].messages, /second response/, "restoration must retain the old generation history");
  await session.prompt("use new witness");
  assert.deepEqual(requestState(requests[3]), { prompt: "use new witness", previous_exchange: {
    user: "restore original leaf", assistant: "restored response",
  } }, "new successful settlement must restore eligibility");
  await navigate(session, firstLeaf);
  await session.prompt("sibling branch");
  assert.deepEqual(requestState(requests[4]), promptState("sibling branch"), "sibling branch must not disclose previous branch");
  assert.doesNotMatch(generation[4].messages, /second response|restored response/);
  await navigate(session, secondLeaf);
  await session.prompt("return from sibling");
  assert.deepEqual(requestState(requests[5]), promptState("return from sibling"), "restored original must not disclose sibling witness");
  assert.doesNotMatch(generation[5].messages, /sibling response/);
  assert.equal(requests.length, 6);
  assert.deepEqual(generation.map(({ model }) => model), Array(6).fill("capable"));
  console.log("D03 branch receipt: reliability disabled; away/back, fresh settlement, sibling, restoration; six classifier and six physical dispatches");
}

async function captureCommand(session, command) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  try {
    await session.prompt(command);
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

async function verifyPinnedRecovery(harness, requests) {
  const session = harness.session;
  await session.prompt("/bifrost pin");
  await session.prompt("/bifrost on");
  const records = await inspectContext(session);
  assert.equal(records[0].reason, "routing_inactive", "mode on must not clear pin");
  const status = await captureCommand(session, "/bifrost classifier status");
  assert.match(status, /History\s+Configured on; inactive: run \/bifrost on and \/bifrost unpin, then select Auto or use interactive physical TUI/);
  await session.prompt("/bifrost unpin");
  await session.setModel(harness.getModel("bifrost/auto"));
  assert.equal((await inspectContext(session))[0].facts.availability, "unknown");
  assert.equal(requests.length, 0, "recovery controls must not send classifier requests");
  // The existing following two-turn journey proves eligibility and delegation.
}

async function inspectContext(session) {
  const output = await captureCommand(session, "/bifrost inspect --json");
  const line = output.split("\n").find(value => value.startsWith("[bifrost-json] "));
  assert.ok(line, "inspect must produce JSON");
  return JSON.parse(line.slice("[bifrost-json] ".length)).classifierContext;
}

async function verifyDirectContextInspection(session, requests) {
  const before = requests.length;
  const records = await inspectContext(session);
  const current = records.find(record => record.source === "classifier_context").facts;
  const last = records.find(record => record.source === "classifier_context_last").facts;
  const status = await captureCommand(session, "/bifrost classifier status");
  if (enabled) {
    assert.equal(current.availability, "eligible");
    assert.equal(last.historyReason, "bounded_exchange");
    assert.equal(last.delegatedHistory, "included");
    assert.match(status, /History\s+Eligible on Auto/);
    assert.match(status, /Last decision\s+History delegated; classifier success/);
    await verifyMissingDirectCredential(session, requests);
  } else {
    assert.equal(current.availability, "off");
    assert.equal(last.historyReason, "opt_in_off");
    assert.equal(last.history, "omitted");
    assert.notEqual(last.delegatedHistory, "included");
    assert.match(status, /History\s+Off \(prompt only\)/);
  }
  assert.equal(requests.length, before);
  assert.doesNotMatch(status, /first assistant canary|prior native user canary|fixture-only/);
}

async function verifyMissingDirectCredential(session, requests) {
  const before = requests.length;
  const key = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  try {
    const records = await inspectContext(session);
    const current = records.find(record => record.source === "classifier_context");
    assert.equal(current.facts.availability, "inactive", "inspect must report missing direct credentials");
    assert.equal(current.reason, "typesafe_credential_missing");
    const status = await captureCommand(session, "/bifrost classifier status");
    assert.match(status, /History\s+Configured on; inactive: sign in to TypeSafe/);
  } finally {
    process.env.TYPESAFE_API_KEY = key;
  }
  const restored = await inspectContext(session);
  assert.equal(restored.find(record => record.source === "classifier_context").facts.availability, "eligible");
  assert.equal(requests.length, before, "availability reads must not send a classifier request");
}

async function verifyUnknownRecipient(session, requests) {
  const before = requests.length;
  const records = await inspectContext(session);
  const current = records.find(record => record.source === "classifier_context");
  assert.equal(current.facts.availability, "unknown");
  assert.equal(current.reason, "native_api_not_observed");
  const status = await captureCommand(session, "/bifrost classifier status");
  assert.match(status, /History\s+Configured on; not yet observed: complete an Auto user turn; interactive physical TUI also eligible/);
  assert.equal(requests.length, before);
}

async function verifyContextInspection(session, requests, cachePath) {
  const before = requests.length;
  const bytes = readFileSync(cachePath, "utf8");
  const records = await inspectContext(session);
  const current = records.find(record => record.source === "classifier_context");
  assert.equal(current.facts.witness, "settled");
  assert.equal(current.facts.availability, "eligible");
  const status = await captureCommand(session, "/bifrost classifier status");
  assert.match(status, /History\s+Eligible/);
  assert.ok(status.includes(`up to ${current.facts.maxExchanges} settled exchanges; last observed adapter`), "status must report the cap and observed-adapter caveat");
  assert.ok(status.includes(nativeModel + " · " + nativeApi), "status must report the observed native recipient");
  assert.match(status, /Last decision\s+History delegated; classifier success/);
  assert.doesNotMatch(status, /first assistant canary|prior native user canary|continue native request|fixture-only/);
  const last = records.find(record => record.source === "classifier_context_last").facts;
  assert.equal(last.nativeApi, nativeApi);
  assert.equal(last.historyReason, "bounded_exchange");
  assert.equal(last.delegatedHistory, "included");
  assert.equal(last.guard, "delegated");
  assert.equal(last.delegatedSends, 1);
  assert.equal(last.outcome, "success");
  assert.doesNotMatch(JSON.stringify(records), /first assistant canary|prior native user canary|continue native request|fixture-only/);
  assert.equal(requests.length, before, "diagnostics must not send a classifier request");
  assert.equal(readFileSync(cachePath, "utf8"), bytes, "diagnostics must not write cache");
}

async function verifyDifferentHistory(harness, requests, generation, cachePath, seed) {
  await harness.session.prompt("continue native request");
  assert.deepEqual(requestState(requests[6]), {
    prompt: "continue native request",
    previous_exchange: { user: "return from sibling", assistant: "original response" },
  });
  assert.equal(generation[1].model, "capable");
  assert.equal(generation[6].model, "fast", "identical prompt with different history must select a different tier");
  assert.equal(requests.length, 7);
  assert.equal(readFileSync(cachePath, "utf8"), seed, "same-prompt contextual decisions must not write the prompt cache");
}

async function verifyFallbackAndPhysical(harness, { requests, generation, cachePath, seed, fallbackInputs }) {
  const session = harness.session;
  await session.prompt("repair native fallback");
  assert.equal(lastPreviousExchange(requestState(requests[7])).assistant, "different history response");
  assert.equal(fallbackInputs.length, 1, "prompt fallback must run exactly once");
  assert.match(fallbackInputs[0], /repair native fallback/);
  assert.doesNotMatch(fallbackInputs[0], /different history response|original response/, "prompt fallback must never receive prior exchange");
  assert.doesNotMatch(fallbackInputs[0], /previous_exchange/, "prompt fallback must receive neither contextual wire shape");
  assert.equal(generation[7].model, "capable");
  assert.equal(readFileSync(cachePath, "utf8"), seed, "contextual fallback must not write the prompt cache");
  const records = await inspectContext(session);
  const last = records.find(record => record.source === "classifier_context_last").facts;
  assert.equal(last.classificationBackend, "prompt");
  const status = await captureCommand(session, "/bifrost classifier status");
  assert.match(status, /Last classification\s+classifier · prompt/);

  const configPath = join(harness.paths.agentDir, "bifrost.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, classifier: { ...config.classifier, context: { enabled: false } } }));
  await session.prompt("/bifrost reload");
  await session.setModel(harness.getModel("faux/fast"));
  await session.prompt("/bifrost unpin");
  const prompt = "physical cache persistence witness";
  await session.prompt(prompt);
  assert.deepEqual(requestState(requests[8]), { prompt }, "physical miss must classify prompt only");
  assert.equal(generation[8].model, "capable");
  const bytes = readFileSync(cachePath, "utf8");
  const entry = bytes.trim().split("\n").map(line => JSON.parse(line)).find(row => row.normalized === normalize(prompt));
  assert.ok(entry, "physical miss must persist classifier cache entry");
  assert.equal(entry.category, "general");
  assert.equal(typeof entry.semanticKey, "string");
  assert.doesNotMatch(bytes, /different history response|original response/);
  await session.prompt("/bifrost reload");
  await session.prompt(prompt);
  assert.equal(requests.length, 9, "physical persisted cache hit must not classify");
  assert.equal(generation[9].model, "capable");
  writeFileSync(configPath, JSON.stringify(config));
  await session.prompt("/bifrost reload");
  console.log("D04 host receipt " + JSON.stringify({ contextualSends: 8, physicalSends: 1, physicalCacheHit: true, fallbackCalls: 1, dispatches: generation.map(item => item.model) }));
}

async function previewSource(session, prompt, offline = "") {
  const output = await captureCommand(session, "/bifrost preview " + offline + "--json " + prompt);
  const report = output.split("\n").find(line => line.startsWith("[bifrost-json] "));
  assert.ok(report, output);
  return JSON.parse(report.slice("[bifrost-json] ".length)).source;
}

async function verifyPreviewAndChild(harness, requests, cachePath) {
  const session = harness.session;
  const path = join(harness.paths.agentDir, "bifrost.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.classifier.piNative.model = nativeModel;
  writeFileSync(path, JSON.stringify(config));
  await captureCommand(session, "/bifrost reload");
  const before = requests.length;
  const dispatches = [];
  harness.providers.get("faux").setResponses(Array.from({ length: 3 }, () =>
    (_context, _options, _state, model) => {
      dispatches.push(model.id);
      return fauxAssistantMessage(fauxText("scope witness"));
    }));
  await session.prompt("establish preview and child witness");
  assert.deepEqual(requestState(requests.at(-1)), { prompt: "establish preview and child witness" });
  assert.equal((await inspectContext(session))[0].facts.witness, "settled");
  assert.equal(await previewSource(session, "continue native request", "--offline "), "cache");
  assert.equal(requests.length, before + 1);
  assert.equal(await previewSource(session, "preview scope miss"), "classifier");
  assert.deepEqual(requestState(requests.at(-1)), { prompt: "preview scope miss" });
  assert.equal(requests.length, before + 2);
  assert.deepEqual(dispatches, ["capable"], "preview must not dispatch generation");
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    await session.prompt("child scope miss");
    assert.deepEqual(requestState(requests.at(-1)), { prompt: "child scope miss" });
    assert.equal(requests.length, before + 3);
    const bytes = readFileSync(cachePath, "utf8");
    const entry = bytes.trim().split("\n").map(line => JSON.parse(line)).find(row => row.normalized === normalize("child scope miss"));
    assert.equal(entry?.category, "general", "child prompt-only miss must persist the decision");
    await session.prompt("child scope miss");
    assert.equal(requests.length, before + 3, "child cache hit must not send");
    assert.deepEqual(dispatches, ["capable", "capable", "capable"]);
    assert.equal((await inspectContext(session))[0].reason, "child_agent");
  } finally {
    delete process.env.PI_SUBAGENT_CHILD;
  }
  console.log("D05 scope receipt " + JSON.stringify({ api: nativeApi, witnessSends: 1,
    previewSends: 1, previewCacheHit: true, childSends: 1, childCacheHit: true, dispatches }));
}

async function verifyAgentDiagnostic(harness, requests, cachePath) {
  const session = harness.session;
  await session.setModel(harness.getModel("bifrost/auto"));
  assert.ok(session.getAllTools().some(tool => tool.name === "bifrost_diagnostics"));
  session.setActiveToolsByName(["bifrost_diagnostics"]);
  assert.ok(session.getActiveToolNames().includes("bifrost_diagnostics"));
  const before = requests.length;
  const bytes = readFileSync(cachePath, "utf8");
  let diagnostic;
  harness.providers.get("faux").setResponses([
    () => fauxAssistantMessage(fauxText("diagnostic synthetic witness")),
    () => fauxAssistantMessage([fauxToolCall("bifrost_diagnostics", { subject: "classifier" })], { stopReason: "toolUse" }),
    context => {
      const result = context.messages.findLast(message => message.role === "toolResult" && message.toolName === "bifrost_diagnostics");
      assert.ok(result, "native agent must consume the registered diagnostic tool result");
      assert.equal(result.isError, false);
      diagnostic = JSON.parse(result.content.find(part => part.type === "text").text);
      return fauxAssistantMessage(fauxText("diagnostic verified"));
    },
  ]);
  await session.prompt("establish diagnostic witness");
  await session.prompt("check context with the agent tool");
  assert.equal(session.getLastAssistantText(), "diagnostic verified");
  assert.ok(diagnostic);
  const last = diagnostic.evidence.find(record => record.source === "classifier_context_last").facts;
  assert.equal(last.nativeApi, nativeApi);
  assert.equal(last.delegatedHistory, "included");
  assert.equal(last.guard, "delegated");
  assert.equal(last.outcome, "success");
  assert.equal(requests.length, before + 2, "agent diagnostics must not send an extra classifier request");
  assert.equal(readFileSync(cachePath, "utf8"), bytes, "agent diagnostics must not write prompt cache");
  assert.doesNotMatch(JSON.stringify(diagnostic), /diagnostic synthetic witness|establish diagnostic witness|check context with the agent tool|fixture-only/);
  console.log("D04 agent diagnostic receipt " + JSON.stringify({ evidence: diagnostic.evidence, sends: requests.length - before }));
}

function holdNativeAuth(prompt) {
  assert.equal(authGate, undefined);
  const gate = {
    prompt, entered: Promise.withResolvers(), release: Promise.withResolvers(),
    settled: Promise.withResolvers(), armed: false, enteredAuth: false,
  };
  authGate = gate;
  return gate;
}

async function atPendingAuth(session, prompt, action) {
  const gate = holdNativeAuth(prompt);
  const pending = session.prompt(prompt);
  // Attach the rejection handler before waiting for auth admission.
  const settled = Promise.allSettled([pending]);
  try {
    await Promise.race([
      gate.entered.promise,
      settled.then(() => { throw new Error("prompt ended before request-time native auth"); }),
    ]);
    await action(settled);
  } finally {
    gate.release.resolve();
    await settled;
    if (gate.armed) await gate.settled.promise;
    authGate = undefined;
  }
  assert.equal(gate.enteredAuth, true);
  assert.equal(gate.armed, true);
}

async function verifyModelSelectionCancellation(harness, requests, cachePath) {
  const session = harness.session;
  const bytes = readFileSync(cachePath, "utf8");
  const before = requests.length;
  let dispatches = 0;
  harness.providers.get("faux").setResponses([() => {
    dispatches++;
    return fauxAssistantMessage(fauxText("model selection recovery"));
  }]);
  const gate = { prompt: "revoke native response by model selection", entered: Promise.withResolvers() };
  responseGate = gate;
  const settled = Promise.allSettled([session.prompt(gate.prompt)]);
  try {
    const signal = await Promise.race([gate.entered.promise, settled.then(() => {
      throw new Error("native response was not held");
    })]);
    assert.ok(signal && !signal.aborted);
    await session.setModel(harness.getModel("faux/fast"));
    assert.equal(signal.aborted, true, "model selection must abort the pending native response");
    await settled;
    assert.equal(dispatches, 0, "revoked response must not dispatch generation");
    const last = (await inspectContext(session)).find(record => record.source === "classifier_context_last").facts;
    assert.equal(last.outcome, "aborted");
    assert.equal(last.delegatedSends, 1);
    await session.setModel(harness.getModel("bifrost/auto"));
    await session.prompt("recover after model selection");
    assert.deepEqual(requestState(requests.at(-1)), { prompt: "recover after model selection" });
    assert.equal(dispatches, 1);
    assert.equal(requests.length, before + 2);
    assert.equal(readFileSync(cachePath, "utf8"), bytes);
    console.log("D04 model selection receipt " + JSON.stringify({ aborted: true, dispatches, sends: 2 }));
  } finally {
    responseGate = undefined;
    await session.abort();
    await settled;
  }
}

async function verifyNativeLifecycle(harness, requests, cachePath) {
  const session = harness.session;
  const configPath = join(harness.paths.agentDir, "bifrost.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const bytes = readFileSync(cachePath, "utf8");
  const dispatches = [];
  const faux = harness.providers.get("faux");
  faux.setResponses(["lifecycle witness", "recovered configuration", "recovered branch"].map(answer =>
    (_context, _options, _state, model) => {
      dispatches.push(model.id);
      return fauxAssistantMessage(fauxText(answer));
    }));
  const before = requests.length;
  await session.prompt("establish native lifecycle witness");
  const leaf = session.sessionManager.getLeafId();
  await atPendingAuth(session, "revoke native auth by reload", async settled => {
    writeFileSync(configPath, JSON.stringify({
      ...config, classifier: { ...config.classifier, context: { enabled: false } },
    }));
    await captureCommand(session, "/bifrost reload");
    await settled;
  });
  assert.equal(requests.length, before + 1, "reload during auth must prevent native HTTP send");
  assert.equal(dispatches.length, 1, "revoked route must not dispatch or fall back");
  const afterReload = await inspectContext(session);
  assert.equal(afterReload.find(record => record.source === "classifier_context").facts.availability, "off");
  const reloadLast = afterReload.find(record => record.source === "classifier_context_last").facts;
  assert.equal(reloadLast.freshness, "previous_configuration");
  assert.equal(reloadLast.delegatedSends, 0);
  assert.equal(reloadLast.outcome, "aborted");
  writeFileSync(configPath, JSON.stringify(config));
  await captureCommand(session, "/bifrost reload");
  await session.prompt("recover after native reload");
  assert.deepEqual(requestState(requests.at(-1)), { prompt: "recover after native reload" });
  assert.equal(dispatches.length, 2);

  await atPendingAuth(session, "cancel native auth before branch", async settled => {
    // Pi owns navigation admission: it does not allow an active run to change branches.
    await assert.rejects(session.navigateTree(leaf, { summarize: false }), /Wait for the current response to finish/);
    await session.abort();
    await settled;
    await navigate(session, leaf);
  });
  assert.equal(requests.length, before + 2, "aborted auth must not send after tree navigation");
  assert.equal(dispatches.length, 2, "aborted branch route must not dispatch");
  const afterBranch = await inspectContext(session);
  const branchLast = afterBranch.find(record => record.source === "classifier_context_last").facts;
  assert.equal(branchLast.freshness, "branch_changed");
  assert.equal(branchLast.delegatedSends, 0);
  assert.equal(branchLast.outcome, "aborted");
  assert.equal(afterBranch.find(record => record.source === "classifier_context").facts.witness, "missing");
  await session.prompt("recover on selected branch");
  assert.deepEqual(requestState(requests.at(-1)), { prompt: "recover on selected branch" });
  assert.equal(requests.length, before + 3);
  assert.deepEqual(dispatches, ["capable", "capable", "capable"]);
  assert.equal(readFileSync(cachePath, "utf8"), bytes, "revocation and recovery must not change prompt cache");
  console.log("D04 native lifecycle receipt " + JSON.stringify({
    reload: reloadLast, branch: branchLast, sends: requests.length - before, dispatches,
    navigationBlockedWhileActive: true,
  }));
}

async function verifyUnsupportedDiagnostic(harness, requests) {
  const session = harness.session;
  const configPath = join(harness.paths.agentDir, "bifrost.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.classifier.piNative.model = "fixture-other/fixture-other";
  writeFileSync(configPath, JSON.stringify(config));
  await session.prompt("/bifrost reload");
  const before = requests.length;
  harness.providers.get("faux").setResponses([
    () => fauxAssistantMessage(fauxText("unsupported synthetic witness")),
    () => fauxAssistantMessage(fauxText("unsupported prompt-only response")),
  ]);
  await session.prompt("establish unsupported witness");
  await session.prompt("verify unsupported native api");
  assert.deepEqual(unsupportedRequests, [
    { prompt: "establish unsupported witness" },
    { prompt: "verify unsupported native api" },
  ], "unsupported native API must receive prompt only");
  const records = await inspectContext(session);
  const last = records.find(record => record.source === "classifier_context_last").facts;
  assert.equal(last.nativeApi, "fixture-classify");
  assert.equal(last.systemOneApi, false);
  assert.equal(last.contextApiSupported, false);
  assert.equal(last.historyReason, "native_api_unsupported");
  assert.equal(records.find(record => record.source === "classifier_context").facts.availability, "inactive");
  const status = await captureCommand(session, "/bifrost classifier status");
  assert.match(status, /History\s+Configured on; inactive: select a supported native classifier/);
  assert.match(status, /Last decision\s+History omitted; send unobserved; classifier success/);
  assert.equal(last.guard, "not_used");
  assert.equal(last.delegatedHistory, "not_observed");
  assert.equal(last.outcome, "success");
  assert.equal(requests.length, before, "unsupported API must not call the contextual receiver");
  assert.doesNotMatch(JSON.stringify(records), /unsupported synthetic witness|verify unsupported native api/);
  console.log("D04 unsupported diagnostic receipt " + JSON.stringify({ evidence: records, calls: unsupportedRequests.length }));
}

function omitFromGeneration(pi) {
  pi.on("context", (event) => ({
    messages: event.messages.filter((message) => !isGenerationCanary(message)),
  }));
}

function isGenerationCanary(message) {
  return message.role === "assistant" && JSON.stringify(message.content).includes("first assistant canary");
}

function assertGenerationHistory(messages) {
  if (privacyScenario) assert.doesNotMatch(messages, /first assistant canary/, "later Pi transform must remove canary from generation");
  else assert.match(messages, /first assistant canary/);
}

async function verifyPersistedOmission(harness, requests, generation, secondLeaf) {
  assert.ok(secondLeaf);
  // Native persisted context edit, not a mocked projection. The next route
  // must not reconstruct the omitted source entry from raw session history.
  harness.session.sessionManager.appendContextEdit(secondLeaf, null);
  await harness.session.prompt("continue after persistent omission");
  assert.deepEqual(requestState(requests[2]), promptState("continue after persistent omission"), "persistently omitted history must never reach classifier");
  assert.doesNotMatch(generation[2].messages, /second response/);
  assert.equal(requests.length, 3);
  console.log("D03 privacy receipt: routing-time canary observed only before later transform; persistent omission excluded at both boundaries");
}

async function measureNativeTurns(harness, requests, generation) {
  const prompt = "continue native request";
  await harness.session.prompt(prompt);
  const samplesMs = [];
  const heapDeltas = [];
  if (adapterTiming) globalThis.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  for (let index = 0; index < timingSamples; index++) {
    const heapStart = process.memoryUsage().heapUsed;
    const start = performance.now();
    await harness.session.prompt(prompt);
    samplesMs.push(performance.now() - start);
    heapDeltas.push(process.memoryUsage().heapUsed - heapStart);
  }
  if (adapterTiming) globalThis.gc();
  const heapAfter = process.memoryUsage().heapUsed;
  assert.equal(generation.length, timingSamples + 1);
  assert.ok(generation.every(({ model }) => model === "capable"));
  assert.equal(requests.length, enabled || uncachedTiming ? timingSamples + 1 : 0, "native timing must measure real classifier cache bypass");
  if (enabled) {
    const withHistory = requests.filter(request => Object.hasOwn(requestState(request), "previous_exchange") || Object.hasOwn(requestState(request), "previous_exchanges"));
    assert.equal(withHistory.length, timingSamples, "each timed context-enabled turn must send the previous exchange");
  }
  console.log("D03_NATIVE_TIMING " + JSON.stringify({ enabled, debugEnabled, samplesMs, classifierCalls: requests.length, generationCalls: generation.length }));
  if (adapterTiming) {
    const historySends = requests.filter(request => Object.hasOwn(requestState(request), "previous_exchange") || Object.hasOwn(requestState(request), "previous_exchanges")).length;
    assert.equal(historySends, enabled ? timingSamples : 0);
    console.log("D05_ADAPTER_TIMING " + JSON.stringify({ api: nativeApi, enabled, uncachedTiming, samplesMs,
      heapDeltas, retainedHeapDelta: heapAfter - heapBefore, sends: requests.length, historySends,
      wireBytes: requests.map(request => Buffer.byteLength(request.body)), usage: "unavailable" }));
  }
}

async function recordDebugTiming(path, requests) {
  const start = performance.now();
  await flushDebug(1_000);
  const drainMs = performance.now() - start;
  if (!debugEnabled) {
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
    console.log("D03_DEBUG_TIMING " + JSON.stringify({ debugEnabled, drainMs, bytes: 0, events: 0 }));
    return;
  }
  const raw = readFileSync(path, "utf8");
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  assertNativeTraceContract(rows, endpoint);
  assertPreparedRequestTraces(rows, requests);
  assert.ok(rows.some(row => row.module === "classifier-context" && row.event === "history_captured"));
  assert.ok(rows.some(row => row.module === backend && row.event === "request" && row.history === "included"));
  assert.ok(rows.some(row => row.module === "pipeline" && row.event === "cache" && row.bypassed === true));
  console.log("D03_DEBUG_TIMING " + JSON.stringify({ debugEnabled, drainMs, bytes: Buffer.byteLength(raw), events: rows.length }));
}

function assertPreparedRequestTraces(rows, requests) {
  const prepared = rows.filter(row => row.module === "classifier" && row.event === "request_content");
  assert.equal(prepared.length, requests.length, "global debug records each prepared classifier decision");
  for (const [index, row] of prepared.entries()) {
    assert.equal(row.backend, backend);
    assert.ok(row.request_correlation_id, "prepared input must correlate with the Auto decision");
    assert.deepEqual(row.request.state, requestState(requests[index]));
    const finish = rows.find(event => event.module === backend && event.event === "finish" && event.trace_id === row.trace_id);
    assert.equal(finish?.request_correlation_id, row.request_correlation_id);
  }
  assert.doesNotMatch(JSON.stringify(rows), /fixture-only/);
  const operational = rows.filter(row => !(row.module === "classifier" && row.event === "request_content"));
  assert.doesNotMatch(JSON.stringify(operational), /synthetic timing response|continue native request/);
}

async function verifyOpaqueDiagnostic(harness, requests) {
  const session = harness.session;
  const configPath = join(harness.paths.agentDir, "bifrost.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.classifier.piNative.model = "fixture-opaque/fixture-jev";
  writeFileSync(configPath, JSON.stringify(config));
  await session.prompt("/bifrost reload");
  const before = requests.length;
  harness.providers.get("faux").setResponses([
    () => fauxAssistantMessage(fauxText("opaque witness")),
    () => fauxAssistantMessage(fauxText("opaque response")),
  ]);
  await session.prompt("establish opaque witness");
  await session.prompt("verify opaque adapter");
  assert.deepEqual(unsupportedRequests.slice(-2), [
    { prompt: "establish opaque witness" }, { prompt: "verify opaque adapter" },
  ], "opaque same-API adapter must never receive history");
  const records = await inspectContext(session);
  const last = records.find(record => record.source === "classifier_context_last").facts;
  assert.equal(last.nativeApi, nativeApi);
  assert.equal(last.systemOneApi, ["typesafe-system-one", "cloudflare-workers-ai-system-one"].includes(nativeApi));
  assert.equal(last.contextApiSupported, true);
  assert.equal(last.contextQualified, false);
  assert.equal(last.historyReason, "native_adapter_unqualified");
  assert.equal(records[0].facts.availability, "inactive");
  assert.equal(requests.length, before);
  assert.match(await captureCommand(session, "/bifrost classifier status"), /History\s+Configured on; inactive: select a qualified native adapter/);
  console.log("D04 opaque adapter receipt " + JSON.stringify({ evidence: records, calls: 2 }));
}

async function promptOnlyFixtureClassifier(model, context, options) {
  unsupportedRequests.push(context.state);
  assert.equal(options.fetch, undefined);
  assert.equal(options.maxRetries, undefined);
  return {
    api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    answers: { tier: { type: "choice", choice: "general", confidence: 0.85,
      probabilities: { quick: 0.15, general: 0.85 } } },
    stopReason: "stop",
  };
}

async function configureNativeSystemOne(runtime) {
  const otherModel = {
    type: "classifier", provider: "fixture-other", id: "fixture-other", name: "Fixture other",
    api: "fixture-classify", baseUrl: "https://fixture.invalid/unused/v1", input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64_000,
  };
  runtime.registerProvider(nativeProvider, {
    apiKey: "fixture-only", baseUrl: "https://fixture.invalid/unused/v1",
    models: [{
      type: "classifier", id: "fixture-jev", name: "Fixture Jev",
      api: nativeApi, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64_000,
    }],
  });
  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = async (model, options) => {
    const result = await getAuth(model, options);
    if (typeof model === "string" || model.provider !== nativeProvider) return result;
    const gate = authGate;
    if (gate?.armed && !gate.enteredAuth) {
      gate.enteredAuth = true;
      gate.entered.resolve();
      await gate.release.promise;
    }
    return result && { ...result, auth: { ...result.auth, baseUrl: nativeBaseUrl } };
  };
  await runtime.setRuntimeApiKey(nativeProvider, "fixture-only");
  if (receiverOrigin) {
    runtime.registerNativeProvider(createProvider({
      id: "fixture-other",
      auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
      models: [otherModel],
      classifiers: { "fixture-classify": { classify: promptOnlyFixtureClassifier } },
    }));
    await runtime.setRuntimeApiKey("fixture-other", "fixture-only");
    runtime.registerNativeProvider(createProvider({
      id: "fixture-opaque",
      auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
      models: [{ ...otherModel, provider: "fixture-opaque", id: "fixture-jev", api: nativeApi }],
      classifiers: { [nativeApi]: { classify: promptOnlyFixtureClassifier } },
    }));
    await runtime.setRuntimeApiKey("fixture-opaque", "fixture-only");
    const original = runtime.classify.bind(runtime);
    runtime.classify = async (model, context, options) => {
      const gate = authGate;
      if (gate?.prompt !== context.state?.prompt) return original(model, context, options);
      gate.armed = true;
      try {
        assert.ok(context.state.previous_exchange, "held native auth must carry a settled witness");
        return await original(model, context, options);
      } finally {
        gate.settled.resolve();
      }
    };
  }
}
