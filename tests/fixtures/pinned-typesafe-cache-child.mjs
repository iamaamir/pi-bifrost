import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";

const scratch = process.env.BIFROST_PINNED_TYPE_SAFE_SCRATCH;
assert.ok(scratch);

it("does not reuse stale cached classifications when switching models", async () => {
  assertCredentialsAbsent("pinned-typesafe-cache");
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
    const body = JSON.parse(init.body);
    requests.push(body);
    return Response.json({
      model: body.model,
      answers: { tier: { type: "choice", choice: "general", confidence: 0.9, probabilities: { quick: 0.1, general: 0.9 } } },
    });
  };
  let harness;
  try {
    harness = await startFauxHarness({
      scratch,
      bifrost: {
        enabled: true,
        default: "quick",
        models: { quick: ["faux/fast"], general: ["faux/capable"] },
        classifier: {
          enabled: true,
          backend: "typesafe",
          typesafe: { model: "jev-1.13.0" },
          minConfidence: 0.8,
          criteria: { quick: "Small task", general: "Normal task" },
        },
        cache: { enabled: true },
        rules: [],
      },
      providers: [{ provider: "faux", models: [{ id: "fast", reasoning: false }, { id: "capable", reasoning: false }], response: "classified response" }],
      startModel: "faux/fast",
    });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const auto = harness.getModel("bifrost/auto");
    await harness.session.setModel(auto);
    const prompt = "cache isolation witness";
    await harness.session.prompt(prompt);
    await harness.session.prompt(prompt);
    assert.equal(requests.length, 1, "same model must reuse cached classification");
    const configPath = join(harness.paths.cwd, ".pi", "bifrost.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.classifier.typesafe.model = "jev-1.16.0";
    writeFileSync(configPath, JSON.stringify(config));
    await harness.session.prompt("/bifrost reload");
    await harness.session.prompt(prompt);
    assert.equal(requests.length, 2, "switching models must not reuse stale cache");
    assert.equal(requests[0].model, "jev-1.13.0");
    assert.equal(requests[1].model, "jev-1.16.0");
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});