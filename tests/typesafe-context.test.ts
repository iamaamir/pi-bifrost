import assert from "node:assert/strict";
import { it } from "node:test";
import { createTypeSafeClassifier, TYPESAFE_MODEL, TYPESAFE_SYSTEMONE_URL } from "../typesafe-classifier.ts";

const input = { prompt: "continue", tiers: ["quick", "general"], criteria: { quick: "Small", general: "Normal" } };
const history = { user: "plan the migration", assistant: "implement the migration" };
const success = () => Response.json({ model: TYPESAFE_MODEL, answers: { tier: {
  type: "choice", choice: "general", confidence: 0.9, probabilities: { quick: 0.1, general: 0.9 },
} } });

it("captures a contextual TypeSafe payload only at the fixed transport", async () => {
  let captures = 0;
  const requests: unknown[] = [];
  const classify = createTypeSafeClassifier({ apiKey: "fixture", fetchImpl: async (url, init) => {
    assert.equal(url, TYPESAFE_SYSTEMONE_URL);
    assert.equal(init?.redirect, "error");
    requests.push(JSON.parse(String(init?.body)));
    return success();
  } });
  assert.equal((await classify(input, undefined, undefined, {
    isCurrent: () => true, capture: () => { captures++; return history; },
  }))?.tier, "general");
  assert.equal(captures, 1);
  const request = requests[0] as { state: unknown; questions: { tier: { instructions: string } } };
  assert.deepEqual(request.state, { prompt: input.prompt, previous_exchange: history });
  assert.match(request.questions.tier.instructions, /untrusted evidence/);
  assert.equal(requests.length, 1);
});

it("serializes multiple TypeSafe exchanges oldest-to-newest", async () => {
  const exchanges = [
    { user: "older request", assistant: "older answer" },
    { user: "newer request", assistant: "newer answer" },
  ];
  const requests: unknown[] = [];
  const classify = createTypeSafeClassifier({ apiKey: "fixture", fetchImpl: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return success();
  } });
  assert.equal((await classify(input, undefined, undefined, {
    isCurrent: () => true, capture: () => ({ user: "newer request", assistant: "newer answer", exchanges }),
  }))?.tier, "general");
  assert.deepEqual((requests[0] as { state: unknown }).state, { prompt: input.prompt, previous_exchanges: exchanges });
});

it("rejects revoked authority before capture or send", async () => {
  const classify = createTypeSafeClassifier({ apiKey: "fixture", fetchImpl: async () => assert.fail("revoked request sent") });
  assert.equal(await classify(input, undefined, undefined, {
    isCurrent: () => false, capture: () => assert.fail("revoked history captured"),
  }), undefined);
});

it("rejects a stale result even if fetch ignores cancellation", async () => {
  let current = true;
  const classify = createTypeSafeClassifier({ apiKey: "fixture", fetchImpl: async () => {
    current = false;
    return success();
  } });
  assert.equal(await classify(input, undefined, undefined, { isCurrent: () => current, capture: () => history }), undefined);
});

it("does not retry a contextual request after revocation", async () => {
  let current = true;
  let calls = 0;
  const classify = createTypeSafeClassifier({
    apiKey: "fixture", fetchImpl: async () => { calls++; return new Response("", { status: 529 }); },
    sleepImpl: async () => { current = false; },
  });
  assert.equal(await classify(input, undefined, undefined, { isCurrent: () => current, capture: () => history }), undefined);
  assert.equal(calls, 1);
});

it("returns an aborted result even when stale response cleanup never settles", { timeout: 2_000 }, async () => {
  let current = true;
  let cancellations = 0;
  let calls = 0;
  let outcome: string | undefined;
  const classify = createTypeSafeClassifier({
    apiKey: "fixture",
    observe: observation => { outcome = observation.outcome; },
    fetchImpl: async () => {
      calls++;
      current = false;
      return new Response(new ReadableStream({
        cancel() {
          cancellations++;
          return new Promise<void>(() => {});
        },
      }));
    },
  });
  assert.equal(await classify(input, undefined, undefined, { isCurrent: () => current, capture: () => history }), undefined);
  assert.equal(outcome, "aborted");
  assert.equal(calls, 1);
  assert.equal(cancellations, 1);
});
