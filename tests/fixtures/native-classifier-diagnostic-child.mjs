import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";
import { classifierCacheKey } from "../../classifier-semantics.ts";
import { lookupCache, normalize } from "../../cache.ts";

// The native mutation runner installs a read-only probe in its isolated source copy.
const memoryProbe = { lookups: 0 };
globalThis[Symbol.for("bifrost.test.diagnostic-cache")] = memoryProbe;
const requireMemoryProbe = process.env.BIFROST_DIAGNOSTIC_MEMORY_PROBE === "1";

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
    affinity: { mode: "off" }, reliability: { enabled: true, stateVersion: 1, failureThreshold: 1, cooldownMinutes: 60, path: join(scratch, "reliability.json") },
    debug: { enabled: true, path: join(scratch, "debug.jsonl") },
    cache: { enabled: true, path: cachePath, threshold: 0.5, maxEntries: 3 }, rules: [],
  };
  const semanticKey = classifierCacheKey(config, ["quick", "general"], { effectiveBackend: "typesafe", typesafeCredentialAvailable: true });
  const entries = [prompt, "Assess this small bounded request for tier selection. Verification nonce",
    "Assess this synthetic follow-up for tier selection. Verification nonce"].map((value, index) => ({
    normalized: normalize(value), category: "quick", lastUsed: Date.now(), hits: index + 1, seq: index + 1, semanticKey,
  }));
  writeFileSync(cachePath, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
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
    const requestPrompt = typeof state === "string" ? state : state.prompt;
    if (requestPrompt === "open classifier circuit fixture") return new Response("fixture auth rejection", { status: 401 });
    const synthetic = requestPrompt.includes("Verification nonce");
    return Response.json({ model: "jev-1.13.0", answers: { tier: {
      type: "choice", choice: "general", confidence: synthetic ? 0.6 : 0.9,
      probabilities: { quick: synthetic ? 0.4 : 0.1, general: synthetic ? 0.6 : 0.9 },
    } } });
  };
  try {
    harness = await startFauxHarness({ scratch, freshSession: true,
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
    if (requireMemoryProbe) assert.equal(typeof memoryProbe.snapshot, "function", "isolated native cache snapshot probe must be installed");
    const memory = memoryProbe.snapshot?.();
    if (requireMemoryProbe) {
      // The ordinary offline preview is a positive cache-touch control.
      // Only that matched entry may change before the diagnostic baseline.
      const touched = memory.entries[0];
      assert.ok(touched.lastUsed >= entries[0].lastUsed && touched.lastUsed <= Date.now());
      assert.deepEqual(memory.entries, [{ ...entries[0], hits: entries[0].hits + 1, lastUsed: touched.lastUsed }, ...entries.slice(1)],
        "preloaded cache must retain every entry with exactly one ordinary preview touch");
    }
    const promptReport = await command(session, "/bifrost classifier test");
    if (requireMemoryProbe) assert.deepEqual(memoryProbe.snapshot(), memory, "prompt diagnostic must preserve full in-memory cache and lookup count");
    const afterPrompt = await lastAuto(session);
    assert.equal(requests.length, 2);
    assert.equal(fallbackInputs.length, 1, "prompt-only diagnostic retains external prompt fallback");
    assert.match(promptReport, /classifier fallback: prompt/);
    assert.equal(requests[1].previous_exchange, undefined);
    assert.equal(readFileSync(cachePath, "utf8"), bytes);
    const contextReport = await command(session, "/bifrost classifier test context");
    if (requireMemoryProbe) {
      assert.deepEqual(memoryProbe.snapshot(), memory, "context diagnostic must preserve full in-memory cache and lookup count");
      for (const request of requests.slice(1)) {
        const requestPrompt = typeof request === "string" ? request : request.prompt;
        assert.equal(lookupCache(memory.entries, requestPrompt, config.cache.threshold, semanticKey)?.category, "quick",
          "actual synthetic diagnostic input must match a preloaded entry despite its nonce");
      }
    }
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
      autoDispatches: dispatches.length, promptObservationUnchanged: true, contextObservationUnchanged: true, cacheUnchanged: true,
      memoryCompared: requireMemoryProbe, memoryEntries: memory?.entries.length }));

    // Open the real classifier circuit using one actual rejected request.
    // Its settled generation supplies a positive context witness for the next Auto turn.
    await session.prompt("open classifier circuit fixture");
    assert.equal(requests.length, 4);
    const admitted = await lastAuto(session);
    assert.equal(admitted.facts.history, "captured", "admitted Auto must capture its settled exchange");
    assert.equal(admitted.facts.outcome, "auth");
    assert.equal(admitted.facts.delegatedSends, 1);
    await session.prompt("ordinary Auto while classifier circuit is open");
    const blocked = await lastAuto(session);
    assert.notEqual(blocked.facts.requestCorrelationId, admitted.facts.requestCorrelationId);
    assert.equal(requests.length, 4, "open classifier circuit must not send another direct request");
    assert.equal(blocked.facts.outcome, "circuit_open");
    assert.equal(blocked.facts.delegatedSends, 0);
    assert.equal(blocked.facts.history, "not_observed", "ordinary open-circuit Auto must not capture history before trial admission");
    assert.equal(blocked.facts.historyReason, undefined);
    assert.equal(fallbackInputs.length, 3, "ordinary Auto prompt fallback must remain available");
    assert.deepEqual(dispatches, ["capable", "capable", "capable"]);
    console.log("D07 open circuit receipt " + JSON.stringify({ admitted: admitted.facts, blocked: blocked.facts,
      directSends: requests.length, promptFallbackSends: fallbackInputs.length }));
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});
