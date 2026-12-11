import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";
import { classifierCacheKey } from "../../classifier-semantics.ts";
import { normalize } from "../../cache.ts";

const scratch = process.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
const violations = process.env.BIFROST_TEST_NETWORK_VIOLATIONS;
const enabled = process.env.BIFROST_CONTEXT_ENABLED === "1";
assert.ok(scratch);
assert.ok(violations);
assertCredentialsAbsent("typesafe-context");

it("preserves the prompt-only TypeSafe request on native Auto turns", async () => {
  const agentDir = join(scratch, "home", ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const cachePath = join(scratch, "context-cache.jsonl");
  const config = {
    schemaVersion: 2,
    enabled: true,
    default: "quick",
    models: { quick: ["faux/fast"], general: ["faux/capable"] },
    classifier: {
      enabled: true, backend: "typesafe", fallback: "regex",
      minConfidence: 0.8, criteria: { quick: "Small task", general: "Ordinary task" },
      ...(enabled ? { context: { enabled: true } } : {}),
    },
    affinity: { mode: "off" },
    cache: { enabled, path: cachePath },
    rules: [],
  };
  writeFileSync(join(agentDir, "bifrost.json"), JSON.stringify(config));
  const seed = JSON.stringify({ normalized: normalize("continue native request"), category: "quick", lastUsed: Date.now(), hits: 0,
    semanticKey: classifierCacheKey(config, ["quick", "general"], { effectiveBackend: "typesafe", typesafeCredentialAvailable: true }) }) + "\n";
  writeFileSync(cachePath, seed);
  const originalFetch = globalThis.fetch;
  const requests = [];
  const generation = [];
  globalThis.fetch = async (input, init) => {
    if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
    requests.push({ method: init?.method, redirect: init?.redirect, body: init?.body });
    return Response.json({ model: "jev-1.13.0", answers: { tier: {
      type: "choice", choice: "general", confidence: 0.85,
      probabilities: { quick: 0.15, general: 0.85 },
    } } });
  };
  let harness;
  try {
    harness = await startFauxHarness({
      scratch,
      providers: [{ provider: "faux", models: [{ id: "fast" }, { id: "capable" }], response: "unused" }],
      startModel: "faux/fast",
    });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const auto = harness.getModel("bifrost/auto");
    assert.ok(auto);
    await harness.session.setModel(auto);
    const faux = harness.providers.get("faux");
    faux.setResponses(["first assistant canary", "second response"].map((answer) =>
      (context, _options, _state, model) => {
        generation.push({ model: model.id, messages: JSON.stringify(context.messages) });
        return fauxAssistantMessage(fauxText(answer));
      }));
    const prompts = ["prior native user canary", "continue native request"];
    for (const prompt of prompts) await harness.session.prompt(prompt);
    assert.equal(harness.session.model.id, "auto");
    assert.deepEqual(generation.map(({ model }) => model), ["capable", "capable"]);
    assert.equal(requests.length, 2, "context-enabled decisions must bypass existing prompt cache");
    assert.equal(readFileSync(cachePath, "utf8"), seed, "context-enabled decisions must not change the prompt cache");
    for (const [index, prompt] of prompts.entries()) {
      if (enabled && index === 1) {
        const body = JSON.parse(requests[index].body);
        assert.deepEqual(body.state, { prompt, previous_exchange: { user: prompts[0], assistant: "first assistant canary" } }, "settled host exchange must reach TypeSafe only on the next turn");
        assert.equal(requests[index].redirect, "error");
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
    assert.match(generation[1].messages, /prior native user canary/);
    assert.match(generation[1].messages, /first assistant canary/);
    assert.match(generation[1].messages, /continue native request/);
    assert.equal(readFileSync(violations, "utf8"), "");
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});
