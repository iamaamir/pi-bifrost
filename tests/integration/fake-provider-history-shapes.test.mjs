import assert from "node:assert/strict";
import { it } from "node:test";
import { startFakeProviderServer } from "../fixtures/http-pi-harness.mjs";

it("reports absent, single, and multiple history wire shapes", async () => {
  const server = await startFakeProviderServer();
  try {
    for (const state of [
      { prompt: "no history" },
      { prompt: "one history", previous_exchange: { user: "u", assistant: "a" } },
      { prompt: "multiple history", previous_exchanges: [
        { user: "u1", assistant: "a1" }, { user: "u2", assistant: "a2" },
      ] },
    ]) {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/systemone`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "fixture-model", state }),
      });
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    const stats = await fetch(`http://127.0.0.1:${server.port}/_stats`).then(response => response.json());
    assert.deepEqual(stats.stats.map(entry => entry.historyIncluded), [false, true, true]);
  } finally {
    await server.stop();
  }
});

it("verifies the synthetic direct TypeSafe history without retaining it", async () => {
  const server = await startFakeProviderServer();
  try {
    const history = [
      { user: "ui history turn 2", assistant: "healthy" },
      { user: "ui history turn 3", assistant: "healthy" },
    ];
    for (const state of ["prompt only", { prompt: "ui history turn 4", previous_exchanges: history },
      { prompt: "ui history turn 4", previous_exchanges: [...history].reverse() }]) {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/systemone`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "jev-1.13.0", state }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).model, "jev-1.13.0");
    }
    const stats = await fetch(`http://127.0.0.1:${server.port}/_stats`).then(response => response.json());
    assert.deepEqual(stats.stats.map(entry => entry.syntheticHistoryMatches), [undefined, true, false]);
    assert.doesNotMatch(JSON.stringify(stats), /ui history turn|healthy/);
  } finally {
    await server.stop();
  }
});
