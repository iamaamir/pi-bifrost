import assert from "node:assert/strict";
import { it } from "node:test";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";

const scratch = process.env.BIFROST_PINNED_TYPE_SAFE_SCRATCH;
assert.ok(scratch, "BIFROST_PINNED_TYPE_SAFE_SCRATCH is required");
const violations = process.env.BIFROST_TEST_NETWORK_VIOLATIONS;
assert.ok(violations);

it("sends jev-1.16.0 through the actual Pi host typesafe classifier", async () => {
  assertCredentialsAbsent("pinned-typesafe");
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
          typesafe: { model: "jev-1.16.0" },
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
    assert.ok(auto, "bifrost/auto must exist after extension load");
    await harness.session.setModel(auto);
    await harness.session.prompt("pinned model host witness");
    assert.equal(requests.length, 1, "typesafe classifier must be invoked exactly once");
    assert.equal(requests[0].model, "jev-1.16.0", "configured pinned model must reach the provider");
    assert.equal(harness.session.getLastAssistantText(), "classified response");
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});