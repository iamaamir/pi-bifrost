import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";

const scratch = process.env.BIFROST_PINNED_TYPE_SAFE_SCRATCH;
assert.ok(scratch);

it("opens circuit for one pinned model without blocking the other", async () => {
  assertCredentialsAbsent("pinned-typesafe-circuit");
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.model === "jev-1.13.0") {
      return new Response(JSON.stringify({ error: { message: "Service unavailable" } }), { status: 503 });
    }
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
        cache: { enabled: false },
        rules: [],
      },
      providers: [{ provider: "faux", models: [{ id: "fast", reasoning: false }, { id: "capable", reasoning: false }], response: "classified response" }],
      startModel: "faux/fast",
    });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const auto = harness.getModel("bifrost/auto");
    await harness.session.setModel(auto);
    await harness.session.prompt("open circuit for 1.13");
    const configPath = join(harness.paths.cwd, ".pi", "bifrost.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.classifier.typesafe.model = "jev-1.16.0";
    writeFileSync(configPath, JSON.stringify(config));
    await harness.session.prompt("/bifrost reload");
    const before = requests.length;
    await harness.session.prompt("use 1.16 while 1.13 circuit open");
    assert.ok(requests.length > before, "jev-1.16.0 must still be invoked");
    assert.equal(requests[requests.length - 1].model, "jev-1.16.0");
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});