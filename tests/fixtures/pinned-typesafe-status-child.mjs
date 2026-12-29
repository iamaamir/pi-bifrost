import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";

const scratch = process.env.BIFROST_PINNED_TYPE_SAFE_SCRATCH;
assert.ok(scratch);

async function captureCommand(session, command) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  try { await session.prompt(command); } finally { console.error = original; }
  return lines.join("\n");
}

it("keeps classifier status accurate across reload", async () => {
  assertCredentialsAbsent("pinned-typesafe-status");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
    const body = JSON.parse(init.body);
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
    let status = await captureCommand(harness.session, "/bifrost classifier status");
    assert.match(status, /Model\s+jev-1\.13\.0/, "status must show configured model before reload");
    const configPath = join(harness.paths.cwd, ".pi", "bifrost.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.classifier.typesafe.model = "jev-1.16.0";
    writeFileSync(configPath, JSON.stringify(config));
    await harness.session.prompt("/bifrost reload");
    status = await captureCommand(harness.session, "/bifrost classifier status");
    assert.match(status, /Model\s+jev-1\.16\.0/, "status must update after reload");
  } finally {
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});