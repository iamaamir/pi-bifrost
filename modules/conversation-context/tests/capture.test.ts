import assert from "node:assert/strict";
import { it } from "node:test";
import { captureClassifierHistory, inspectClassifierHistory, inspectSettledClassifierHistory, type ContextMessage } from "../capture.ts";

const message = (role: string, content: unknown): ContextMessage => ({ role, content });
const user = message("user", "prior user");
const assistant = message("assistant", [{ type: "text", text: "prior answer" }]);
const current = message("user", "continue");
const settled = { user, assistant };

it("extracts only the exact witnessed prior exchange", () => {
  assert.deepEqual(captureClassifierHistory([user, assistant, current], current, settled),
    { user: "prior user", assistant: "prior answer" });
  assert.equal(captureClassifierHistory([user, { ...assistant }, current], current, settled), undefined);
  assert.equal(captureClassifierHistory([user, assistant, { ...current }], current, settled), undefined);
  assert.equal(captureClassifierHistory([assistant, current], current, settled), undefined);
  assert.equal(captureClassifierHistory([user, message("user", "other"), assistant, current], current, settled), undefined);
});

it("captures prior-only settled exchanges without inventing a current message", () => {
  assert.deepEqual(inspectSettledClassifierHistory([user, assistant], [settled]), {
    history: { user: "prior user", assistant: "prior answer" },
  });
  assert.deepEqual(inspectSettledClassifierHistory([user, message("assistant", "changed")], [settled]), {
    reason: "assistant_mismatch",
  });
});

it("applies shared limits and identity checks to prior-only exchanges", () => {
  const olderUser = message("user", "older");
  const olderAssistant = message("assistant", "answer");
  const proofs = [{ user: olderUser, assistant: olderAssistant }, settled];
  assert.deepEqual(inspectSettledClassifierHistory([olderUser, olderAssistant, user, assistant], proofs), {
    history: { user: "prior user", assistant: "prior answer", exchanges: [
      { user: "older", assistant: "answer" }, { user: "prior user", assistant: "prior answer" },
    ] },
  });
  assert.deepEqual(inspectSettledClassifierHistory([olderUser, { ...olderAssistant }, user, assistant], proofs), { reason: "assistant_mismatch" });
  assert.deepEqual(inspectSettledClassifierHistory([user, assistant], []), { reason: "user_missing" });
  assert.deepEqual(inspectSettledClassifierHistory([user, assistant], Array(11).fill(settled)), { reason: "user_missing" });
  const large = message("user", "x".repeat(16_001));
  assert.deepEqual(inspectSettledClassifierHistory([large, assistant], [{ user: large, assistant }]), { reason: "text_unavailable_or_limit" });
});

it("captures exact settled exchanges oldest-to-newest and rejects any identity gap", () => {
  const olderUser = message("user", "older request");
  const olderAssistant = message("assistant", "older answer");
  const newerUser = message("user", "newer request");
  const newerAssistant = message("assistant", "newer answer");
  const messages = [olderUser, olderAssistant, newerUser, newerAssistant, current];
  assert.deepEqual(captureClassifierHistory(messages, current, [
    { user: olderUser, assistant: olderAssistant }, { user: newerUser, assistant: newerAssistant },
  ]), {
    user: "newer request", assistant: "newer answer",
    exchanges: [
      { user: "older request", assistant: "older answer" },
      { user: "newer request", assistant: "newer answer" },
    ],
  });
  assert.deepEqual(inspectClassifierHistory([olderUser, olderAssistant, message("user", "gap"), newerAssistant, current], current, [
    { user: olderUser, assistant: olderAssistant }, { user: newerUser, assistant: newerAssistant },
  ]), { reason: "user_mismatch" });
});

it("counts fenced source units across exchanges before redaction", () => {
  const messages: ContextMessage[] = [];
  const proofs: { user: ContextMessage; assistant: ContextMessage }[] = [];
  for (let index = 0; index < 2; index++) {
    const priorUser = message("user", "```\n" + "x".repeat(8_100) + "\n```");
    const priorAssistant = message("assistant", `answer ${index}`);
    messages.push(priorUser, priorAssistant);
    proofs.push({ user: priorUser, assistant: priorAssistant });
  }
  messages.push(current);
  assert.deepEqual(inspectClassifierHistory(messages, current, proofs), { reason: "text_unavailable_or_limit" });
});

it("accepts the ten-exchange ceiling and rejects larger requests under aggregate source bounds", () => {
  const messages: ContextMessage[] = [];
  const proofs: { user: ContextMessage; assistant: ContextMessage }[] = [];
  for (let index = 0; index < 10; index++) {
    const priorUser = message("user", `u${index}`);
    const priorAssistant = message("assistant", `a${index}`);
    messages.push(priorUser, priorAssistant);
    proofs.push({ user: priorUser, assistant: priorAssistant });
  }
  messages.push(current);
  assert.equal(captureClassifierHistory(messages, current, proofs)?.exchanges?.length, 10);
  assert.deepEqual(inspectClassifierHistory(messages, current, [...proofs, proofs[0]!]), { reason: "user_missing" });

  const longMessages: ContextMessage[] = [];
  const longProofs: { user: ContextMessage; assistant: ContextMessage }[] = [];
  for (let index = 0; index < 10; index++) {
    const priorUser = message("user", "u".repeat(1_000));
    const priorAssistant = message("assistant", "a".repeat(1_000));
    longMessages.push(priorUser, priorAssistant);
    longProofs.push({ user: priorUser, assistant: priorAssistant });
  }
  longMessages.push(current);
  assert.deepEqual(inspectClassifierHistory(longMessages, current, longProofs), { reason: "text_unavailable_or_limit" });
});

it("excludes intermediate tool payloads and assistant reasoning", () => {
  const final = message("assistant", [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "done" }]);
  const messages = [user, message("assistant", [{ type: "toolCall", arguments: { secret: "private args" } }]),
    message("toolResult", [{ type: "text", text: "private result" }]), final, current];
  assert.deepEqual(captureClassifierHistory(messages, current, { user, assistant: final }), { user: "prior user", assistant: "done" });
});

it("counts tool-result blocks without accessing their elements and rejects overflow", () => {
  const content = new Proxy([{ type: "text", text: "private" }], {
    get(target, property, receiver) {
      if (property !== "length") throw new Error("tool-result element read");
      return Reflect.get(target, property, receiver);
    },
  });
  const tool = message("toolResult", content);
  assert.deepEqual(inspectSettledClassifierHistory([user, tool, assistant], [settled]), {
    history: { user: "prior user", assistant: "prior answer" },
  });
  const oversized = message("toolResult", Array.from({ length: 31 }));
  assert.deepEqual(inspectSettledClassifierHistory([user, oversized, assistant], [settled]), { reason: "block_limit" });
});

it("rejects a missing witness outside the 32-message tail", () => {
  const intervening = Array.from({ length: 30 }, () => message("toolResult", []));
  assert.equal(captureClassifierHistory([user, ...intervening, assistant, current], current, settled), undefined);
});

it("rejects block, source and serialized-byte overflow", () => {
  for (const content of [
    Array.from({ length: 32 }, () => ({ type: "text", text: "x" })),
    "a".repeat(16_001),
    "\\".repeat(3_000),
    "界".repeat(2_000),
  ]) {
    const prior = message("user", content);
    assert.equal(captureClassifierHistory([prior, assistant, current], current, { user: prior, assistant }), undefined);
  }
});

it("does not inspect a prefix outside the bounded tail across multiple exchanges", () => {
  const olderUser = message("user", "older request");
  const olderAssistant = message("assistant", "older answer");
  const newerUser = message("user", "newer request");
  const newerAssistant = message("assistant", "newer answer");
  const entries = new Map<number, ContextMessage>([[39_971, newerUser], [40_001, newerAssistant], [40_002, current]]);
  for (let index = 39_972; index < 40_001; index++) entries.set(index, message("toolResult", []));
  assert.deepEqual(captureClassifierHistory(boundedTail(entries), current, [
    { user: olderUser, assistant: olderAssistant }, { user: newerUser, assistant: newerAssistant },
  ]), undefined);
});

function boundedTail(entries: Map<number, ContextMessage>): ContextMessage[] {
  return new Proxy([] as ContextMessage[], { get(target, property, receiver) {
    if (property === "length") return 40_003;
    if (typeof property !== "string" || !/^\d+$/u.test(property)) return Reflect.get(target, property, receiver);
    if (Number(property) < 39_971) throw new Error("prefix read");
    return entries.get(Number(property));
  } });
}

it("omits fenced code and obvious credential assignments without reading tool content", () => {
  const prior = message("user", "api_key=synthetic-canary\n```js\nconst synthetic = 1;\n```");
  assert.deepEqual(captureClassifierHistory([prior, assistant, current], current, { user: prior, assistant }), {
    user: "[credential omitted]\n[code omitted]", assistant: "prior answer",
  });
});

it("rejects a host projection which omits or replaces the prior user or assistant", () => {
  assert.equal(captureClassifierHistory([assistant, current], current, settled), undefined);
  assert.equal(captureClassifierHistory([user, current], current, settled), undefined);
  assert.equal(captureClassifierHistory([{ ...user, content: "edited" }, assistant, current], current, settled), undefined);
  assert.equal(captureClassifierHistory([user, { ...assistant, content: "edited" }, current], current, settled), undefined);
});

it("reports bounded omission reasons without returning content", () => {
  assert.deepEqual(inspectClassifierHistory([user, assistant, { ...current }], current, settled), { reason: "current_mismatch" });
  assert.deepEqual(inspectClassifierHistory([user, { ...assistant }, current], current, settled), { reason: "assistant_mismatch" });
  assert.deepEqual(inspectClassifierHistory([{ ...user }, assistant, current], current, settled), { reason: "user_mismatch" });
  assert.deepEqual(inspectClassifierHistory([assistant, current], current, settled), { reason: "user_missing" });
  assert.deepEqual(inspectClassifierHistory([user, message("system", "private"), assistant, current], current, settled), { reason: "projection_boundary" });
  const tail = Array.from({ length: 30 }, () => message("toolResult", []));
  assert.deepEqual(inspectClassifierHistory([user, ...tail, assistant, current], current, settled), { reason: "tail_limit" });
  for (const [content, reason] of [
    [Array.from({ length: 32 }, () => ({ type: "text", text: "x" })), "block_limit"],
    ["a".repeat(16_001), "text_unavailable_or_limit"],
    ["界".repeat(2_000), "serialized_limit"],
  ] as const) {
    const prior = message("user", content);
    assert.deepEqual(inspectClassifierHistory([prior, assistant, current], current, { user: prior, assistant }), { reason });
  }
  assert.deepEqual(inspectClassifierHistory([user, assistant, current], current, settled), { history: { user: "prior user", assistant: "prior answer" } });
});
