import assert from "node:assert/strict";
import { it } from "node:test";
import { startFakeProviderServer } from "../fixtures/http-pi-harness.mjs";

const MODELS = ["jev-1.13.0", "jev-1.16.0"];

it("fake provider accepts both pinned TypeSafe models and echoes the requested model", async () => {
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
      assert.equal(typeof body.answers?.tier?.choice, "string");
    }
  } finally {
    await server.stop();
  }
});
