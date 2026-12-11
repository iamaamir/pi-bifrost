import assert from "node:assert/strict";
import { it } from "node:test";
import { captureClassifierHistory, inspectClassifierHistory, type ContextMessage } from "../capture.ts";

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

it("excludes intermediate tool payloads and assistant reasoning", () => {
  const final = message("assistant", [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "done" }]);
  const messages = [user, message("assistant", [{ type: "toolCall", arguments: { secret: "private args" } }]),
    message("toolResult", [{ type: "text", text: "private result" }]), final, current];
  assert.deepEqual(captureClassifierHistory(messages, current, { user, assistant: final }), { user: "prior user", assistant: "done" });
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

it("does not inspect a prefix outside the bounded tail", () => {
  const messages = [user, assistant, current];
  const tail = new Proxy(messages, { get(target, property, receiver) {
    if (property === "0") throw new Error("prefix read");
    if (property === "length") return 40_003;
    if (property === "40000") return user;
    if (property === "40001") return assistant;
    if (property === "40002") return current;
    return Reflect.get(target, property, receiver);
  } });
  assert.deepEqual(captureClassifierHistory(tail, current, settled), { user: "prior user", assistant: "prior answer" });
});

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
