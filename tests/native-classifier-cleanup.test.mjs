import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";

it("retains native classifier scratch when the second child has unproved termination", async () => {
  const source = readFileSync(new URL("./integration/native-classifier.test.mjs", import.meta.url), "utf8");
  const start = source.indexOf("async function qualifyNativeHost");
  const end = source.indexOf("function nativeEndpoint(", start);
  assert.ok(start >= 0 && end > start, "native classifier ownership boundary must exist");
  const body = source.slice(start, end);
  const received = Array.from({ length: 19 }, () => ({ path: "/native/v1/systemone", authorization: "Bearer fixture-only", body: { model: "fixture-jev" }, state: {} }));
  received[1].state = { prompt: "continue native request", previous_exchange: { user: "prior native user canary", assistant: "first assistant canary" } };
  received[2].state = { prompt: "restore original leaf" };
  received[6].state = { prompt: "continue native request", previous_exchange: { assistant: "new" } };
  for (const [index, prompt] of [[8, "physical cache persistence witness"], [16, "establish preview and child witness"], [17, "preview scope miss"], [18, "child scope miss"]]) received[index].state = { prompt };
  const receipts = {
    "D04 agent diagnostic receipt ": { sends: 2 }, "D04 unsupported diagnostic receipt ": { calls: 2 },
    "D04 opaque adapter receipt ": { calls: 2 }, "D04 native lifecycle receipt ": { sends: 3, navigationBlockedWhileActive: true },
    "D04 model selection receipt ": { aborted: true, dispatches: 1, sends: 2 },
    "D05 scope receipt ": { api: "typesafe-system-one", witnessSends: 1, previewSends: 1, previewCacheHit: true, childSends: 1, childCacheHit: true, dispatches: ["capable", "capable", "capable"] },
  };
  const runnerState = { cleanupSafeForCaller: true };
  const effects = [];
  let handler;
  let runs = 0;
  const stubs = {
    assert, mkdtempSync: () => "mock-scratch", tmpdir: () => "/test", join: (...parts) => parts.join("/"),
    writeFileSync: () => {}, readFileSync: () => "", root: "/test", guard: "/guard", runnerState,
    createServer: (fn) => {
      handler = fn;
      return { once() {}, listen(_port, _host, callback) { callback(); }, address: () => ({ port: 1 }),
        closeAllConnections() { effects.push("close connections"); }, close(callback) { callback(); } };
    },
    nativeWireState: payload => payload.state, nativeWireAnswer: () => ({}), nativeEndpoint: () => "systemone",
    transportReceiptWithPrefix: (_output, id) => receipts[id], retainTransportReceipts: () => {},
    rmSync: () => effects.push("removed scratch"),
    runNode: async () => {
      if (++runs === 2) {
        runnerState.cleanupSafeForCaller = false;
        throw new Error("simulated unproved capped group termination");
      }
      for (const [index, entry] of received.entries()) {
        const state = index === 15 ? { prompt: "revoke native response by model selection" } : entry.state;
        const request = { url: entry.path, headers: { authorization: entry.authorization },
          async *[Symbol.asyncIterator]() { yield JSON.stringify({ ...entry.body, state }); } };
        const response = { setHeader() {}, end() {}, flushHeaders() {}, writableFinished: false, on(_event, callback) { callback(); } };
        await handler(request, response);
      }
      return { status: 0, groupTerminated: true, stdout: "D03 branch receipt", stderr: "" };
    },
  };
  const qualify = new Function(...Object.keys(stubs), `${body}\nreturn qualifyNativeHost;`)(...Object.values(stubs));
  await assert.rejects(qualify("typesafe-system-one"), /simulated unproved capped group termination/);
  assert.equal(runnerState.cleanupSafeForCaller, false);
  assert.deepEqual(effects, ["close connections"], "unproved child termination must preserve scratch");
});
