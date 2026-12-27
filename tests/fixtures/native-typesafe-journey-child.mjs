import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";

const scratch = process.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
const violations = process.env.BIFROST_TEST_NETWORK_VIOLATIONS;
assert.ok(scratch);
assert.ok(violations);
assertCredentialsAbsent("typesafe-journey");
process.env.PI_OFFLINE = "1";

const repeat = "continue native journey";
const cancelPrompt = "cancel contextual journey";
const failurePrompt = "recover from classifier failure";
const responses = new Map([
  ["prepare small change", "small-context"],
  ["prepare consequential change", "large-context"],
  ["prepare after reload", "large-context"],
  ["resume after cancellation", "large-context"],
  [failurePrompt, "recovery-context"],
  ["prepare after re-enable", "small-context"],
]);

function judgment(choice) {
  return Response.json({ model: "jev-1.13.0", answers: { tier: {
    type: "choice", choice, confidence: 0.9,
    probabilities: choice === "quick" ? { quick: 0.9, general: 0.1 } : { quick: 0.1, general: 0.9 },
  } } });
}

function choiceFor(state) {
  // Only the actual request payload determines the answer. Identical prompts
  // cannot select different tiers via invocation order or fixture flags.
  const previous = state?.previous_exchanges?.at(-1) ?? state?.previous_exchange;
  return state?.prompt === repeat && previous?.assistant === "small-context" ? "quick" : "general";
}

function promptOf(state) {
  return typeof state === "string" ? state : state.prompt;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function observeAbort(signal) {
  if (signal.aborted) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 1_000);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(true); }, { once: true });
  });
}

it("completes the contextual native Auto user journey", async () => {
  const agentDir = join(scratch, "home", ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const configPath = join(agentDir, "bifrost.json");
  const config = {
    schemaVersion: 2, enabled: true, default: "quick",
    models: { quick: ["faux/fast"], general: ["faux/capable"] },
    classifier: { enabled: true, backend: "typesafe", fallback: "regex",
      minConfidence: 0.8, criteria: { quick: "Small task", general: "Ordinary task" } },
    affinity: { mode: "off" }, reliability: { enabled: false },
    cache: { enabled: true, path: join(scratch, "journey-cache.jsonl") }, rules: [],
  };
  function install(context, classifier = true) {
    config.classifier.enabled = classifier;
    config.classifier.context = { enabled: context };
    writeFileSync(configPath, JSON.stringify(config));
  }
  install(false);
  const requests = [], generation = [];
  const entered = deferred(), late = deferred();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
    const state = JSON.parse(init.body).state;
    requests.push({ state, redirect: init.redirect });
    if (promptOf(state) === cancelPrompt) {
      entered.resolve(init.signal);
      // Deliberately ignore abort here: the real adapter/route must discard
      // a late valid answer, not rely on a cooperative provider.
      await late.promise;
      return judgment("general");
    }
    if (promptOf(state) === failurePrompt) return new Response("fixture failure", { status: 402 });
    return judgment(choiceFor(state));
  };
  let harness;
  try {
    harness = await startFauxHarness({
      scratch, providers: [{ provider: "faux", models: [{ id: "fast", reasoning: false }, { id: "capable", reasoning: false }], response: "unused" }],
      startModel: "faux/fast",
    });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const session = harness.session;
    const auto = harness.getModel("bifrost/auto");
    assert.ok(auto);
    await session.setModel(auto);
    const faux = harness.providers.get("faux");
    faux.setResponses(Array.from({ length: 24 }, () => (context, _options, _state, model) => {
      const user = context.messages.findLast(message => message.role === "user");
      const prompt = typeof user.content === "string" ? user.content : user.content.filter(block => block.type === "text").map(block => block.text).join("");
      generation.push({ prompt, model: model.id });
      return fauxAssistantMessage(fauxText(responses.get(prompt) ?? "settled response"));
    }));
    async function turn(prompt, model, state, label, calls = 1) {
      const requestStart = requests.length, generationStart = generation.length;
      await session.prompt(prompt);
      assert.deepEqual(generation.slice(generationStart), [{ prompt, model }], label + ": physical dispatch exactly once");
      assert.equal(requests.length - requestStart, calls, label + ": classifier call count");
      if (calls) {
        assert.deepEqual(requests[requestStart].state, state, label + ": exact classifier state");
        assert.equal(requests[requestStart].redirect, "error");
      }
      assert.equal(session.model.id, "auto");
    }
    async function reload(context, classifier = true) {
      const counts = [requests.length, generation.length];
      install(context, classifier);
      await session.prompt("/bifrost reload");
      assert.deepEqual([requests.length, generation.length], counts, "reload must not classify or generate");
      assert.equal(session.model.id, "auto");
    }
    const exchange = (prompt, ...exchanges) => exchanges.length === 1
      ? { prompt, previous_exchange: exchanges[0] }
      : { prompt, previous_exchanges: exchanges };

    await turn("before opt-in", "capable", "before opt-in", "default off");
    await turn("still before opt-in", "capable", "still before opt-in", "default-off second turn");
    await reload(true);
    await turn("prepare small change", "capable", "prepare small change", "enable excludes prior disabled history");
    await turn(repeat, "fast", exchange(repeat, { user: "prepare small change", assistant: "small-context" }), "identical prompt with small context selects quick");
    await turn("prepare consequential change", "capable", exchange("prepare consequential change",
      { user: "prepare small change", assistant: "small-context" }, { user: repeat, assistant: "settled response" }), "prepare different context");
    await turn(repeat, "capable", exchange(repeat,
      { user: "prepare small change", assistant: "small-context" }, { user: repeat, assistant: "settled response" },
      { user: "prepare consequential change", assistant: "large-context" }), "identical prompt with consequential context selects general");

    // Change a real validated setting while leaving context enabled.
    config.classifier.minConfidence = 0.81;
    await reload(true);
    await turn("prepare after reload", "capable", "prepare after reload", "reload retires previous context authority");
    const beforeCancel = [requests.length, generation.length];
    const pending = session.prompt(cancelPrompt);
    const signal = await Promise.race([entered.promise, pending.then(() => { throw new Error("contextual cancellation did not enter classifier"); })]);
    let abort;
    try {
      assert.deepEqual(requests.at(-1).state, exchange(cancelPrompt,
        { user: "prepare after reload", assistant: "large-context" }), "cancelled request may use only the exact settled witness before it");
      abort = session.abort();
      assert.equal(await observeAbort(signal), true, "native cancellation must reach the classifier transport signal");
    } finally {
      late.resolve();
      await Promise.allSettled([pending, abort]);
    }
    assert.deepEqual([requests.length, generation.length], [beforeCancel[0] + 1, beforeCancel[1]], "cancelled late classifier result must not retry or dispatch");
    await turn("resume after cancellation", "capable", "resume after cancellation", "cancelled turn cannot become settled history");
    await turn(failurePrompt, "fast", exchange(failurePrompt, { user: "resume after cancellation", assistant: "large-context" }), "classifier failure keeps the proven contiguous suffix");
    await turn("continue after classifier recovery", "capable", exchange("continue after classifier recovery",
      { user: "resume after cancellation", assistant: "large-context" }, { user: failurePrompt, assistant: "recovery-context" }), "history capture carries contiguous exchanges after the gap");

    await reload(false);
    await turn("context now disabled", "capable", "context now disabled", "disable excludes old context");
    await turn("still disabled", "capable", "still disabled", "disabled second turn");
    await reload(false, false);
    await turn("classifier disabled", "fast", undefined, "classifier disabled routes default", 0);
    await reload(true, true);
    await turn("prepare after re-enable", "capable", "prepare after re-enable", "re-enable starts without old authority");
    await turn(repeat, "fast", exchange(repeat, { user: "prepare after re-enable", assistant: "small-context" }), "resumed context-sensitive route");
    assert.equal(readFileSync(violations, "utf8"), "", "journey must make zero blocked outbound attempts");
    console.log("D03 native journey " + JSON.stringify({ requests, generation, cancelled: signal.aborted }));
  } finally {
    late.resolve();
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});
