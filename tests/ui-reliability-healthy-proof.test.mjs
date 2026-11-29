import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertHealthyNoCircuit, assertPendingHealthy, loadEvidence, PROMPT, MODEL } from "./fixtures/ui-reliability-healthy-proof.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const digest = (text) => createHash("sha256").update(text).digest("hex");

function evidence() {
  return {
    events: [
      { type: "start", session: "s1", run: 1, at: 10 },
      { type: "turn", session: "s1", run: 1, at: 20, entryId: "a1", provider: "fake", model: MODEL, stopReason: "stop" },
      { type: "settled", session: "s1", run: 1, at: 30, messages: [
        { role: "system", id: "sys" },
        { role: "user", id: "u1", text: PROMPT },
        { role: "assistant", id: "a1", provider: "fake", model: MODEL, stopReason: "stop" },
      ]},
    ],
    requests: [{ provider: "fake", model: MODEL, kind: "generation", userMessageDigest: digest(PROMPT), completed: true, clientClosed: false }],
    state: { version: 1, models: {} },
  };
}

test("accepts healthy completion evidence with no circuit", () => assertHealthyNoCircuit(evidence()));

test("accepts healthy completion with valid empty v1 reliability state", () => {
  const value = evidence();
  value.state = { version: 1, models: {} };
  assertHealthyNoCircuit(value);
});

test("accepts real absence of reliability state file as no circuit", () => {
  const dir = mkdtempSync(join(tmpdir(), "healthy-proof-"));
  try {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    const value = evidence();
    writeFileSync(join(dir, ".pi", "ui-run.jsonl"), value.events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    writeFileSync(join(dir, "before.json"), JSON.stringify({ stats: [] }));
    writeFileSync(join(dir, "after.json"), JSON.stringify({ stats: value.requests }));
    const loaded = loadEvidence(dir, join(dir, "before.json"), join(dir, "after.json"));
    assertHealthyNoCircuit(loaded);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects missing dispatch", () => {
  const value = evidence();
  value.events = [{ type: "start", session: "s1", run: 1, at: 10 }];
  value.requests = [];
  assert.throws(() => assertHealthyNoCircuit(value), /run boundaries|expected exactly one provider request/);
});

test("rejects held, delayed successful request before terminal proof", () => {
  const value = evidence();
  value.events = [{ type: "start", session: "s1", run: 1, at: 10 }];
  value.requests[0].completed = false;
  assertPendingHealthy(value);
  assert.throws(() => assertHealthyNoCircuit(value), /run boundaries|expected exactly one dispatched request/);
});

test("rejects permanently held request", () => {
  const value = evidence();
  value.events = [{ type: "start", session: "s1", run: 1, at: 10 }];
  value.requests[0].completed = false;
  assert.throws(() => assertHealthyNoCircuit(value), /run boundaries|expected exactly one dispatched request/);
});

test("rejects failed request", () => {
  const value = evidence();
  value.events[1].stopReason = "error";
  value.events[2].messages[2].stopReason = "error";
  assert.throws(() => assertHealthyNoCircuit(value), /native turn outcome/);
});

test("rejects abandoned request", () => {
  const value = evidence();
  value.requests[0].clientClosed = true;
  assert.throws(() => assertHealthyNoCircuit(value), /provider request identity or completion/);
});

test("rejects incomplete request marked completed false", () => {
  const value = evidence();
  value.requests[0].completed = false;
  assert.throws(() => assertHealthyNoCircuit(value), /provider request identity or completion/);
});

test("rejects stale evidence from another session", () => {
  const value = evidence();
  value.events[1].session = "other";
  assert.throws(() => assertHealthyNoCircuit(value), /mixed native sessions/);
});

test("rejects evidence attributed to wrong run", () => {
  const value = evidence();
  value.events[2].run = 2;
  assert.throws(() => assertHealthyNoCircuit(value), /wrong run attribution/);
});

test("rejects wrong request content", () => {
  const value = evidence();
  value.requests[0].userMessageDigest = digest("wrong");
  assert.throws(() => assertHealthyNoCircuit(value), /provider request identity or completion/);
});

test("rejects wrong model", () => {
  const value = evidence();
  value.events[1].model = "fast";
  value.events[2].messages[2].model = "fast";
  value.requests[0].model = "fast";
  assert.throws(() => assertHealthyNoCircuit(value), /native turn outcome|provider request identity/);
});

test("rejects open circuit despite healthy-looking request", () => {
  const value = evidence();
  value.state = { version: 1, models: { "fake/healthy": { failures: [1], openUntil: Date.now() + 60_000 } } };
  assert.throws(() => assertHealthyNoCircuit(value), /circuit opened/);
});

test("rejects active trial despite healthy-looking request", () => {
  const value = evidence();
  value.state = { version: 1, models: { "fake/healthy": { failures: [1], trialActive: true } } };
  assert.throws(() => assertHealthyNoCircuit(value), /trial active/);
});

test("rejects stale provider baseline from another scenario", () => {
  const dir = mkdtempSync(join(tmpdir(), "healthy-proof-"));
  try {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    const events = evidence().events;
    writeFileSync(join(dir, ".pi", "ui-run.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    writeFileSync(join(dir, "before.json"), JSON.stringify({ stats: [{ provider: "fake", model: "other" }] }));
    writeFileSync(join(dir, "after.json"), JSON.stringify({ stats: [{ provider: "fake", model: "different" }, { provider: "fake", model: MODEL, kind: "generation", userMessageDigest: digest(PROMPT), completed: true }] }));
    assert.throws(() => loadEvidence(dir, join(dir, "before.json"), join(dir, "after.json")), /provider baseline changed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects malformed reliability state missing version", () => {
  const value = evidence();
  value.state = { models: {} };
  assert.throws(() => assertHealthyNoCircuit(value), /invalid reliability state version/);
});

test("rejects malformed reliability state with array models", () => {
  const value = evidence();
  value.state = { version: 1, models: [] };
  assert.throws(() => assertHealthyNoCircuit(value), /invalid reliability state models/);
});

test("rejects nonnumeric openUntil in present state", () => {
  const value = evidence();
  value.state = { version: 1, models: { "fake/healthy": { openUntil: "invalid" } } };
  assert.throws(() => assertHealthyNoCircuit(value), /invalid openUntil/);
});

test("rejects invalid trialActive in present state", () => {
  const value = evidence();
  value.state = { version: 1, models: { "fake/healthy": { trialActive: "true" } } };
  assert.throws(() => assertHealthyNoCircuit(value), /invalid trialActive/);
});

test("rejects pending request that was client-closed instead of held", () => {
  const value = evidence();
  value.events = [{ type: "start", session: "s1", run: 1, at: 10 }];
  value.requests[0].completed = false;
  value.requests[0].clientClosed = true;
  assert.throws(() => assertPendingHealthy(value), /dispatched, incomplete, and not client-closed/);
});
