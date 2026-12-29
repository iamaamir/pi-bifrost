import assert from "node:assert/strict";
import { it } from "node:test";
import { startFakeProviderServer } from "../fixtures/http-pi-harness.mjs";

const MODELS = ["jev-1.13.0", "jev-1.16.0"];

it("fake provider accepts prompt-only requests for each pinned TypeSafe model and returns valid answers", async () => {
  const server = await startFakeProviderServer();
  try {
    for (const model of MODELS) {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/systemone`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, state: "classify this prompt" }),
      });
      assert.equal(response.status, 200, model);
      const body = await response.json();
      assert.equal(body.model, model);
      assert.equal(body.answers?.tier?.type, "choice");
      assert.equal(body.answers?.tier?.choice, "general");
      assert.equal(body.answers?.tier?.confidence, 1);
      assert.deepEqual(body.answers?.tier?.probabilities, { general: 1 });
    }
  } finally {
    await server.stop();
  }
});
