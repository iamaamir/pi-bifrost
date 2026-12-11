import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";
import { classifierCacheKey } from "../../classifier-semantics.ts";
import { normalize } from "../../cache.ts";
import { flushDebug } from "../../debug.ts";

const scratch = process.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
const violations = process.env.BIFROST_TEST_NETWORK_VIOLATIONS;
assert.ok(scratch);
assert.ok(violations);
assertCredentialsAbsent("typesafe-correction");
process.env.PI_OFFLINE = "1";

const prompt = "inspect zebra cache decoy";
const canary = "synthetic-history-canary-549";
const fallback = "repair sapphire parser fallback";
const endpoint = "https://api.typesafe.ai/v1/systemone";
const revokePrompt = "hold contextual transport for revocation";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function answer() {
  return Response.json({ model: "jev-1.13.0", answers: { tier: {
    type: "choice", choice: "general", confidence: 0.9, probabilities: { quick: 0.1, general: 0.9 },
  } } });
}

async function captureOutput(session, command) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  try { await session.prompt(command); }
  finally { console.error = original; }
  return lines.join("\n");
}

function assertStatus(output, scope) {
  assert.match(output, scope, "classifier status must report effective history scope");
  assert.doesNotMatch(output, /synthetic-history-canary-549/);
}

function configFixture(cachePath, debugPath) {
  return {
    schemaVersion: 2, enabled: true, default: "quick",
    models: { quick: ["faux/fast"], general: ["faux/capable"] },
    classifier: { enabled: true, backend: "typesafe", model: "faux/classifier", fallback: "prompt",
      minConfidence: 0.8, criteria: { quick: "Small task", general: "Ordinary task" },
      context: { enabled: true }, typesafe: { debug: true } },
    debug: { enabled: true, path: debugPath },
    affinity: { mode: "off" }, reliability: { enabled: false },
    cache: { enabled: true, path: cachePath, threshold: 1 }, rules: [],
  };
}

const DEBUG_BASE_KEYS = ["ts", "module", "event", "entryType", "pattern_run_id", "_meta_error", "request_correlation_id"];
const PI_NATIVE_TRACE_KEYS = new Set([
  ...DEBUG_BASE_KEYS,
  "trace_id", "model", "tiers", "prompt_length", "timeout_ms", "max_attempts",
  "outcome", "attempts", "tier", "confidence", "elapsed_ms", "cause", "provider",
  "attempt", "remaining_ms", "valid", "min_confidence", "stop_reason", "retryable",
]);
const TYPESAFE_TRACE_KEYS = new Set([
  ...DEBUG_BASE_KEYS,
  "trace_id", "model", "tiers", "prompt_length", "timeout_ms", "max_attempts",
  "outcome", "attempts", "tier", "confidence", "elapsed_ms", "attempt",
  "remaining_ms", "endpoint", "status", "ok", "valid", "min_confidence",
  "retryable", "delay_ms", "category", "history",
]);


const SENSITIVE_KEYS = new Set([
  "prompt", "prompts", "message", "messages", "content", "response",
  "responseBody", "request", "requestBody", "body", "apiKey", "api_key",
  "authorization", "secret", "credentials", "endpoint", "url", "error",
  "errorText", "errorMessage", "stack", "criteria", "systemPrompt",
]);


const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTEXT_REASONS = {
  history_omitted: ["non_user_request", "opt_in_off", "recipient_inactive", "routing_inactive", "physical_model", "child_agent", "classifier_inactive", "boundary_unproved", "witness_missing", "witness_stale_or_unsettled", "witness_collected", "current_mismatch", "assistant_mismatch", "user_mismatch", "projection_boundary", "user_missing", "tail_limit", "block_limit", "text_unavailable_or_limit", "serialized_limit"],
  history_captured: ["bounded_exchange"],
  witness_created: ["completion_observed"],
  witness_settled: ["completion_confirmed"],
  witness_invalidated: ["next_settlement", "settlement_aborted", "settlement_changed", "classifier_override", "manual_control", "session_start", "branch_changed", "session_shutdown", "model_selection"],
  authority_revoked: ["authority_changed"],
  permission_revoked: ["activation_rejected"],
  cache_policy: ["contextual_decision", "prompt_only_policy"],
};

function assertContextTraceValues(row) {
  if (Object.hasOwn(row, "request_correlation_id") && row.request_correlation_id !== null) {
    assert.match(row.request_correlation_id, REQUEST_ID, "opaque request correlation");
  }
  if (row.module === "pipeline" && row.event === "cache") {
    assert.equal(typeof row.bypassed, "boolean");
    assert.equal(typeof row.hit, "boolean");
  }
  if (row.module === "classifier-context") {
    assert.ok(CONTEXT_REASONS[row.event]?.includes(row.reason), "declared context reason");
    if (row.event === "cache_policy") assert.equal(typeof row.eligible, "boolean");
  }
  if (row.module === "typesafe" && row.event === "request") {
    assert.ok(["included", "prompt-only"].includes(row.history), "declared history scope");
  }
}

const CONTEXT_KEYS = new Set([...DEBUG_BASE_KEYS, "run_correlation_id", "session_correlation_id", "turn_correlation_id", "reason", "eligible"]);
const CACHE_KEYS = new Set([...DEBUG_BASE_KEYS, "duration_ms", "hit", "bypassed"]);

async function checkTrace(debugPath, requests) {
  await flushDebug();
  const raw = readFileSync(debugPath, "utf8");
  const events = raw.trim().split("\n").map(line => JSON.parse(line));
  for (const row of events) {
    assertContextTraceValues(row);
    const allowed = row.module === "typesafe" ? TYPESAFE_TRACE_KEYS
      : row.module === "pi-native" ? PI_NATIVE_TRACE_KEYS
      : row.module === "classifier-context" ? CONTEXT_KEYS
      : row.module === "pipeline" && row.event === "cache" ? CACHE_KEYS : undefined;
    if (!allowed) continue;
    for (const key of Object.keys(row)) {
      assert.ok(allowed.has(key), `undeclared trace key: ${row.module}/${row.event}/${key}`);
      assert.ok(!SENSITIVE_KEYS.has(key) || (row.module === "typesafe" && key === "endpoint" && row[key] === endpoint));
    }
  }
  const records = events.filter(record => record.module === "typesafe" && record.event === "request");
  assert.deepEqual(records.map(({ endpoint, history }) => ({ endpoint, history })), requests.map(state => ({
    endpoint, history: typeof state === "string" ? "prompt-only" : "included",
  })), "actual-send trace must match the intercepted request shape");
  assert.doesNotMatch(raw, /synthetic-history-canary-549|fixture-only|inspect zebra cache decoy|repair sapphire parser fallback/);
  const contexts = events.filter(record => record.module === "classifier-context");
  assert.ok(contexts.some(record => record.event === "history_omitted" && record.reason === "witness_missing"), "missing witness reason must be visible");
  assert.ok(contexts.some(record => record.event === "history_captured" && record.reason === "bounded_exchange"));
  assert.ok(contexts.some(record => record.event === "history_omitted" && record.reason === "opt_in_off"));
  assert.ok(contexts.some(record => record.event === "cache_policy" && record.reason === "contextual_decision" && record.eligible === false));
  assert.ok(contexts.some(record => record.event === "witness_created"));
  assert.ok(contexts.some(record => record.event === "witness_settled"));
  assert.ok(contexts.some(record => record.event === "witness_invalidated" && record.reason === "classifier_override"));
  assert.ok(contexts.some(record => record.event === "permission_revoked" && record.reason === "activation_rejected"));
  for (const [index, send] of records.entries()) {
    const id = send.request_correlation_id;
    assert.equal(typeof id, "string", "TypeSafe trace must share routing request correlation");
    const joined = events.filter(record => record.request_correlation_id === id);
    assert.ok(joined.some(record => record.module === "virtual" && record.event === "request"));
    assert.ok(joined.some(record => record.module === "classifier-context" && record.event === "cache_policy"));
    assert.ok(joined.some(record => record.module === "pipeline" && record.event === "direct.attempt"));
    if (joined.some(record => record.module === "classifier-context" && record.event === "cache_policy" && record.reason === "contextual_decision")) {
      assert.ok(joined.some(record => record.module === "pipeline" && record.event === "cache" && record.bypassed === true), "context cache bypass must be visible");
    }
    const cancelled = requests[index]?.prompt === revokePrompt;
    assert.equal(joined.some(record => record.module === "virtual" && record.event === "dispatch"), !cancelled, "correlated dispatch must match request settlement");
    if (cancelled) assert.ok(joined.some(record => record.module === "classifier-context" && record.event === "authority_revoked"), "revoked authority must be correlated");
    if (send.history === "included") assert.ok(joined.some(record => record.module === "classifier-context" && record.event === "history_captured"));
  }
  return { sends: records.map(({ endpoint, history, request_correlation_id }) => ({ endpoint, history, request_correlation_id })),
    contextEvents: contexts.map(({ event, reason, request_correlation_id, turn_correlation_id }) => ({ event, reason, request_correlation_id, turn_correlation_id })),
    correlated: records.length };
}

async function checkCache(session, requests, dispatches, cachePath, seed) {
  const preview = await captureOutput(session, "/bifrost preview --offline --json " + prompt);
  const reportLine = preview.split("\n").find(line => line.startsWith("[bifrost-json] "));
  assert.ok(reportLine, preview);
  assert.equal(JSON.parse(reportLine.slice("[bifrost-json] ".length)).source, "cache", "offline preview must preserve prompt-only cache hit");
  assert.equal(requests.length, 0);
  await session.prompt(prompt);
  assert.equal(requests.length, 1, "Auto with missing witness must bypass cache lookup");
  assert.equal(requests[0], prompt);
  assert.equal(dispatches.at(-1), "capable");
  assert.equal(readFileSync(cachePath, "utf8"), seed, "Auto with missing witness must bypass cache write");
  await session.prompt(prompt);
  assert.deepEqual(requests[1], { prompt, previous_exchange: { user: prompt, assistant: canary } }, "Auto contextual decision must bypass cache lookup");
  assert.equal(readFileSync(cachePath, "utf8"), seed, "Auto contextual decision must bypass cache write");
  await session.prompt(fallback);
  assert.equal(requests.length, 3);
  assert.equal(dispatches.at(-1), "capable", "prompt fallback must dispatch its selected tier");
  assert.equal(readFileSync(cachePath, "utf8"), seed, "Auto prompt fallback must bypass cache write");
  return preview;
}

async function checkRevocation(session, configPath, config, requests, output) {
  writeFileSync(configPath, "{");
  const rejected = await captureOutput(session, "/bifrost reload");
  output.push(rejected);
  assert.match(rejected, /Classifier history disabled\. Repair the configuration and run \/bifrost reload/, "rejected activation must report revoked history");
  const revoked = await captureOutput(session, "/bifrost classifier status");
  assertStatus(revoked, /History\s+Off \(prompt only\)/);
  output.push(revoked);
  await session.prompt("distinct revoked request alpha");
  await session.prompt("distinct revoked request beta");
  assert.deepEqual(requests.slice(-2), ["distinct revoked request alpha", "distinct revoked request beta"], "rejected activation must not disclose history");
  writeFileSync(configPath, JSON.stringify(config));
  output.push(await captureOutput(session, "/bifrost reload"));
  await session.prompt("repaired fresh witness");
  assert.equal(requests.at(-1), "repaired fresh witness");
  await session.prompt("repaired contextual request");
  assert.equal(requests.at(-1).previous_exchange.assistant, canary, "repair must restore history only after fresh settlement");
}

async function checkRevokedRetry(session, configPath, config, requests, dispatches, output, held) {
  const before = [requests.length, dispatches.length];
  const pending = session.prompt(revokePrompt);
  const signal = await Promise.race([held.entered.promise, pending.then(() => { throw new Error("revocation did not reach TypeSafe"); })]);
  try {
    assert.equal(requests.at(-1).previous_exchange.assistant, canary);
    writeFileSync(configPath, "{");
    output.push(await captureOutput(session, "/bifrost reload"));
    assert.equal(signal.aborted, true, "rejected activation must abort in-flight classifier transport");
  } finally {
    held.release.resolve();
    await Promise.allSettled([pending]);
  }
  assert.deepEqual([requests.length, dispatches.length], [before[0] + 1, before[1]], "revoked retry must not send again or dispatch");
  writeFileSync(configPath, JSON.stringify(config));
  output.push(await captureOutput(session, "/bifrost reload"));
  await session.prompt("fresh after revoked transport");
  assert.equal(requests.at(-1), "fresh after revoked transport");
}

async function checkOtherScopes(session, configPath, config, requests, output) {
  // Backend override from a project cannot grant history to the new recipient.
  const project = join(process.cwd(), ".pi", "bifrost.json");
  mkdirSync(join(process.cwd(), ".pi"), { recursive: true });
  writeFileSync(project, JSON.stringify({ classifier: { backend: "prompt" } }));
  output.push(await captureOutput(session, "/bifrost reload"));
  const status = await captureOutput(session, "/bifrost classifier status");
  assertStatus(status, /History\s+Configured on; inactive/);
  output.push(status);
  const before = requests.length;
  await session.prompt("backend override isolated");
  assert.equal(requests.length, before, "backend override cannot send history to TypeSafe");
  rmSync(project);
  writeFileSync(configPath, JSON.stringify(config));
  output.push(await captureOutput(session, "/bifrost reload"));
  await session.prompt("fresh after backend override");
  assert.equal(requests.at(-1), "fresh after backend override");

  // Exercise the real host guard with the native child marker. No context
  // may be disclosed even after an otherwise eligible turn has settled.
  const beforeChild = requests.length;
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    await session.prompt("child isolated request");
    assert.ok(requests.slice(beforeChild).every(state => typeof state === "string"), "child route must never include history");
  } finally {
    delete process.env.PI_SUBAGENT_CHILD;
  }
}

async function checkSessionControls(session, requests, output) {
  output.push(await captureOutput(session, "/bifrost classifier off"));
  const inactive = await captureOutput(session, "/bifrost classifier status");
  assertStatus(inactive, /History\s+Configured on; inactive/);
  output.push(inactive);
  const before = requests.length;
  await session.prompt("session disabled distinct");
  assert.equal(requests.length, before);
  const on = await captureOutput(session, "/bifrost classifier on");
  assert.match(on, /Classifier history: On \(up to one settled exchange on Auto user turns\)/, "enable notice must report history scope");
  output.push(on);
  await session.prompt("session enabled fresh");
  assert.equal(requests.at(-1), "session enabled fresh");
  await session.prompt("session enabled followup");
  assert.equal(requests.at(-1).previous_exchange.assistant, canary);
}

it("qualifies disclosure notices, cache scope and rejected activation", async () => {
  const agentDir = join(scratch, "home", ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const configPath = join(agentDir, "bifrost.json"), cachePath = join(scratch, "cache.jsonl"), debugPath = join(scratch, "debug.jsonl");
  const config = configFixture(cachePath, debugPath);
  writeFileSync(configPath, JSON.stringify(config));
  const seed = JSON.stringify({ normalized: normalize(prompt), category: "quick", lastUsed: Date.now(), hits: 0,
    semanticKey: classifierCacheKey(config, ["quick", "general"], { effectiveBackend: "typesafe", typesafeCredentialAvailable: true }) }) + "\n";
  writeFileSync(cachePath, seed);
  const originalFetch = globalThis.fetch;
  const requests = [], dispatches = [], fallbackInputs = [], output = [];
  const held = { entered: deferred(), release: deferred() };
  globalThis.fetch = async (input, init) => {
    if (String(input) !== endpoint) return originalFetch(input, init);
    assert.equal(init.redirect, "error");
    const state = JSON.parse(init.body).state;
    requests.push(state);
    if (state?.prompt === fallback) return new Response("fixture failure", { status: 402 });
    if (state?.prompt === revokePrompt) {
      held.entered.resolve(init.signal);
      // A noncooperative provider returns a retryable response after revocation.
      await held.release.promise;
      return new Response("fixture retry", { status: 429, headers: { "retry-after": "0" } });
    }
    return answer();
  };
  let harness;
  try {
    harness = await startFauxHarness({
      scratch, providers: [{ provider: "faux", models: [{ id: "fast" }, { id: "capable" }, { id: "classifier" }], response: "unused" }],
      startModel: "faux/fast",
    });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const { session } = harness;
    const faux = harness.providers.get("faux");
    faux.setResponses(Array.from({ length: 48 }, () => (context, _options, _state, model) => {
      if (model.id === "classifier") {
        fallbackInputs.push(JSON.stringify(context.messages));
        return fauxAssistantMessage(fauxText("general"));
      }
      dispatches.push(model.id);
      return fauxAssistantMessage(fauxText(canary));
    }));
    await session.setModel(harness.getModel("bifrost/auto"));
    const status = await captureOutput(session, "/bifrost classifier status");
    assertStatus(status, /History\s+On \(up to one settled exchange on Auto user turns\)/);
    assert.match(status, /https:\/\/api.typesafe.ai\/v1\/systemone/);
    output.push(status);
    output.push(await checkCache(session, requests, dispatches, cachePath, seed));
    assert.equal(fallbackInputs.length, 1);
    assert.match(fallbackInputs[0], /repair sapphire parser fallback/);
    assert.doesNotMatch(fallbackInputs[0], /synthetic-history-canary-549/, "prompt fallback must never receive prior exchange");
    await checkSessionControls(session, requests, output);
    await checkRevocation(session, configPath, config, requests, output);
    await checkRevokedRetry(session, configPath, config, requests, dispatches, output, held);
    await checkOtherScopes(session, configPath, config, requests, output);

    // Physical routing still uses its existing cache; manual selection pins,
    // so unpin through the real command before submitting the cached prompt.
    await session.setModel(harness.getModel("faux/capable"));
    await session.prompt("/bifrost unpin");
    const beforePhysical = requests.length;
    await session.prompt(prompt);
    assert.equal(requests.length, beforePhysical, "physical routing must preserve prompt-only cache hit");
    assert.equal(dispatches.at(-1), "fast", "physical cache hit must dispatch its tier");
    assert.ok(fallbackInputs.every(input => !input.includes(canary)), "other recipient must never receive prior history");
    const trace = await checkTrace(debugPath, requests);
    assert.ok(trace.sends.some(record => record.history === "included"));
    assert.ok(trace.sends.some(record => record.history === "prompt-only"));
    assert.equal(readFileSync(violations, "utf8"), "");
    console.log("D03 correction receipt " + JSON.stringify({ requests, dispatches, output, trace, fallbackInputs: fallbackInputs.length }));
  } finally {
    held.release.resolve();
    harness?.dispose();
    globalThis.fetch = originalFetch;
  }
});
