// Verify a single healthy request completed before checking circuit state.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PROMPT = "ok";
export const MODEL = "healthy";
const digest = (text) => createHash("sha256").update(text).digest("hex");

function jsonl(path) {
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
}

function assertSession(events) {
  assert.ok(events.length && events[0].session, "missing native session");
  assert.ok(events.every((event) => event.session === events[0].session), "mixed native sessions");
}

function assertSingleHealthyRun(events) {
  assertSession(events);
  assert.deepEqual(events.map((event) => event.type), ["start", "turn", "settled"],
    "incorrect run boundaries or turn count");
  assert.ok(events.every((event) => event.run === 1), "wrong run attribution");
  const [turn] = events.filter((event) => event.type === "turn");
  assert.deepEqual([turn.provider, turn.model, turn.stopReason], ["fake", MODEL, "stop"],
    "incorrect native turn outcome");
  const messages = events.at(-1).messages;
  assert.equal(messages[0]?.role, "system", "missing leading system message");
  assert.deepEqual(messages.slice(1).map((message) => message.role === "user"
    ? ["user", message.text]
    : [message.role, message.provider, message.model, message.stopReason]),
  [["user", PROMPT], ["assistant", "fake", MODEL, "stop"]],
  "incorrect final branch transcript");
  assert.equal(turn.entryId, messages.at(-1).id, "turn completion is not bound to the final transcript");
  assert.equal(new Set(messages.map((message) => message.id)).size, messages.length, "duplicate message entries");
  assert.ok(messages.every((message) => typeof message.id === "string" && message.id), "missing message identity");
}

function assertHealthyRequest(requests) {
  assert.equal(requests.length, 1, "expected exactly one provider request");
  const [request] = requests;
  assert.deepEqual([request.provider, request.model, request.kind, request.userMessageDigest, request.completed, Boolean(request.clientClosed)],
    ["fake", MODEL, "generation", digest(PROMPT), true, false],
    "incorrect provider request identity or completion");
}

function assertValidState(state) {
  assert.equal(state?.version, 1, "invalid reliability state version");
  assert.ok(state.models && typeof state.models === "object" && !Array.isArray(state.models),
    "invalid reliability state models");
  for (const [model, record] of Object.entries(state.models)) {
    assert.ok(record && typeof record === "object" && !Array.isArray(record), `invalid reliability record for ${model}`);
    if (record.openUntil !== undefined) {
      assert.equal(typeof record.openUntil, "number", `invalid openUntil for ${model}`);
      assert.ok(Number.isFinite(record.openUntil), `invalid openUntil for ${model}`);
    }
    if (record.trialActive !== undefined) {
      assert.equal(typeof record.trialActive, "boolean", `invalid trialActive for ${model}`);
    }
  }
}

function assertNoCircuit(state) {
  assertValidState(state);
  for (const [model, record] of Object.entries(state.models)) {
    assert.equal(record.openUntil !== undefined && record.openUntil > 0, false,
      `circuit opened for ${model}`);
    assert.notEqual(record.trialActive, true, `trial active for ${model}`);
  }
}

export function assertHealthyNoCircuit(evidence) {
  assertSingleHealthyRun(evidence.events);
  assertHealthyRequest(evidence.requests);
  assertNoCircuit(evidence.state);
}

export function assertPendingHealthy(evidence) {
  assertSession(evidence.events);
  assert.deepEqual(evidence.events.map((event) => event.type), ["start"],
    "held healthy request must not produce a turn before release");
  assert.ok(evidence.events.every((event) => event.run === 1), "held request is in another run");
  assert.equal(evidence.requests.length, 1, "expected exactly one dispatched request");
  const [request] = evidence.requests;
  assert.deepEqual([request.provider, request.model, request.kind, request.userMessageDigest, request.completed, Boolean(request.clientClosed)],
    ["fake", MODEL, "generation", digest(PROMPT), false, false],
    "held request must be dispatched, incomplete, and not client-closed");
  assert.throws(() => assertHealthyNoCircuit(evidence), /incorrect run boundaries or turn count/,
    "an unfinished healthy request must not pass");
}

export function loadEvidence(work, beforePath, afterPath) {
  const before = JSON.parse(readFileSync(beforePath, "utf8"));
  const after = JSON.parse(readFileSync(afterPath, "utf8"));
  assert.deepEqual(after.stats.slice(0, before.stats.length), before.stats, "provider baseline changed");
  const statePath = join(work, ".pi", "bifrost-reliability.json");
  let state = { version: 1, models: {} };
  try {
    state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return {
    events: jsonl(join(work, ".pi", "ui-run.jsonl")),
    state,
    requests: after.stats.slice(before.stats.length),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, work, before, after] = process.argv.slice(2);
  const evidence = loadEvidence(work, before, after);
  if (mode === "positive") assertHealthyNoCircuit(evidence);
  else if (mode === "pending") assertPendingHealthy(evidence);
  else assert.fail("unknown mode: " + mode);
  console.log("scenario 3 " + mode + " lifecycle proof passed");
}
