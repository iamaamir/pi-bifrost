import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";
import { classifierCacheKey } from "../../classifier-semantics.ts";
import { normalize } from "../../cache.ts";

const scratch = process.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
assert.ok(scratch);
assertCredentialsAbsent("classifier diagnostic isolation");
process.env.PI_OFFLINE = "1";
const endpoint = "https://api.typesafe.ai/v1/systemone";

async function command(session, input) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try { await session.prompt(input); }
  finally { console.error = original; }
  return lines.join("\n");
}

async function jsonCommand(session, input) {
  const output = await command(session, input);
  const line = output.split("\n").find(value => value.startsWith("[bifrost-json] "));
  assert.ok(line, output);
  return JSON.parse(line.slice("[bifrost-json] ".length));
}

async function lastAuto(session) {
  const report = await jsonCommand(session, "/bifrost inspect --json");
  const last = report.classifierContext.find(record => record.source === "classifier_context_last");
  assert.equal(last?.status, "available");
  return last;
}

it("isolates both diagnostic modes from a real Auto observation and cache", async () => {
  mkdirSync(scratch, { recursive: true });
  const prompt = "establish real Auto diagnostic isolation witness";
  const cachePath = join(scratch, "cache.jsonl");
  const config = {
    schemaVersion: 2, enabled: true, default: "quick",
    models: { quick: ["faux/fast"], general: ["faux/capable"] },
    classifier: { enabled: true, backend: "typesafe", model: "faux/classifier", fallback: "prompt",
      minConfidence: 0.8, criteria: { quick: "Small task", general: "Ordinary task" },
      context: { enabled: true } },
    affinity: { mode: "off" }, reliability: { enabled: false },
    debug: { enabled: true, path: join(scratch, "debug.jsonl") },
    cache: { enabled: true, path: cachePath, threshold: 1 }, rules: [],
  };
  const seed = JSON.stringify({ normalized: normalize(prompt), category: "quick", lastUsed: Date.now(), hits: 0,
    semanticKey: classifierCacheKey(config, ["quick", "general"], { effectiveBackend: "typesafe", typesafeCredentialAvailable: true }) }) + "\n";
  writeFileSync(cachePath, seed);
  // classifier.context.enabled is global-config only; write the global config
  // file (as the correction fixture does) instead of a project-layer config.
  const agentDir = join(scratch, "home", ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "bifrost.json"), JSON.stringify(config));
  const originalFetch = globalThis.fetch;
  const requests = [], fallbackInputs = [], dispatches = [];
  let harness;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== endpoint) return originalFetch(input, init);
    const state = JSON.parse(init.body).state;
    requests.push(state);
    const synthetic = (typeof state === "string" ? state : state.prompt).includes("Verification nonce");
    return Response.json({ model: "jev-1.13.0", answers: { tier: {
      type: "choice", choice: "general", confidence: synthetic ? 0.6 : 0.9,
      probabilities: { quick: synthetic ? 0.4 : 0.1, general: synthetic ? 0.6 : 0.9 },
    } } });
  };
  try {
    harness = await startFauxHarness({ scratch,
      providers: [{ provider: "faux", models: [{ id: "fast" }, { id: "capable" }, { id: "classifier" }], response: "unused" }],
      startModel: "faux/fast" });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const { session } = harness;
    harness.providers.get("faux").setResponses(Array.from({ length: 12 }, () => (context, _options, _state, model) => {
      if (model.id === "classifier") {
        fallbackInputs.push(JSON.stringify(context.messages));
        return fauxAssistantMessage(fauxText("general"));
      }
      dispatches.push(model.id);
      return fauxAssistantMessage(fauxText("settled real Auto response"));
    }));
    await session.setModel(harness.getModel("bifrost/auto"));
    const previewReport = await jsonCommand(session, "/bifrost preview --offline --json " + prompt);
    assert.equal(previewReport.source, "cache", JSON.stringify(previewReport));
    assert.equal(requests.length, 0, JSON.stringify(requests));
    await session.prompt(prompt);
    assert.deepEqual(dispatches, ["capable"]);
    assert.equal(requests.length, 1, JSON.stringify(requests));
    const before = await lastAuto(session);
    assert.equal(before.facts.classification, "classifier");
    assert.equal(before.facts.classificationBackend, "typesafe");
    assert.ok(before.facts.requestCorrelationId, JSON.stringify(before));
    const bytes = readFileSync(cachePath, "utf8");
    const promptReport = await command(session, "/bifrost classifier test");
    const afterPrompt = await lastAuto(session);
    assert.equal(requests.length, 2);
    assert.equal(fallbackInputs.length, 1, "prompt-only diagnostic retains external prompt fallback");
    assert.match(promptReport, /classifier fallback: prompt/);
    assert.equal(requests[1].previous_exchange, undefined);
    assert.equal(readFileSync(cachePath, "utf8"), bytes);
    const contextReport = await command(session, "/bifrost classifier test context");
    const afterContext = await lastAuto(session);
    assert.equal(requests.length, 3);
    assert.equal(fallbackInputs.length, 1, "context diagnostic must not send to external prompt fallback receiver");
    assert.ok(requests[2].previous_exchange, "context diagnostic must send synthetic history");
    assert.doesNotMatch(JSON.stringify(requests[2]), /settled real Auto response/);
    assert.match(contextReport, /final result: unclassified/);
    assert.match(contextReport, /classifier fallback: none/);
    assert.match(contextReport, /fallback disabled/);
    assert.deepEqual({ prompt: isDeepStrictEqual(afterPrompt, before), context: isDeepStrictEqual(afterContext, before) },
      { prompt: true, context: true }, "both diagnostic modes must preserve the last Auto observation");
    assert.equal(readFileSync(cachePath, "utf8"), bytes);
    assert.equal((await jsonCommand(session, "/bifrost preview --offline --json " + prompt)).source, "cache");
    assert.equal(requests.length, 3);
    assert.deepEqual(dispatches, ["capable"]);
    console.log("D07 diagnostic isolation receipt " + JSON.stringify({ directSends: requests.length, promptFallbackSends: fallbackInputs.length,
      autoDispatches: dispatches.length, promptObservationUnchanged: true, contextObservationUnchanged: true, cacheUnchanged: true }));
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});
