import assert from "node:assert/strict";

const DEBUG_BASE_KEYS = ["ts", "module", "event", "entryType", "pattern_run_id", "_meta_error", "request_correlation_id"];
export const PI_NATIVE_TRACE_KEYS = new Set([
  ...DEBUG_BASE_KEYS,
  "trace_id", "model", "tiers", "prompt_length", "timeout_ms", "max_attempts",
  "outcome", "attempts", "tier", "confidence", "elapsed_ms", "cause", "provider",
  "attempt", "remaining_ms", "valid", "min_confidence", "stop_reason", "retryable", "history",
  "native_api", "context_qualified", "stage", "guard", "delegated_sends", "status", "ok", "delay_ms",
]);
export const TYPESAFE_TRACE_KEYS = new Set([
  ...DEBUG_BASE_KEYS,
  "trace_id", "model", "tiers", "prompt_length", "timeout_ms", "max_attempts",
  "outcome", "attempts", "tier", "confidence", "elapsed_ms", "attempt",
  "remaining_ms", "endpoint", "status", "ok", "valid", "min_confidence",
  "retryable", "delay_ms", "category", "history",
]);


export const SENSITIVE_KEYS = new Set([
  "prompt", "prompts", "message", "messages", "content", "response",
  "responseBody", "request", "requestBody", "body", "apiKey", "api_key",
  "authorization", "secret", "credentials", "endpoint", "url", "error",
  "errorText", "errorMessage", "stack", "criteria", "systemPrompt",
]);


const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTEXT_REASONS = {
  history_omitted: ["non_user_request", "opt_in_off", "recipient_inactive", "routing_inactive", "physical_model", "child_agent", "classifier_inactive", "boundary_unproved", "witness_missing", "witness_stale_or_unsettled", "witness_collected", "current_mismatch", "assistant_mismatch", "user_mismatch", "projection_boundary", "user_missing", "tail_limit", "block_limit", "text_unavailable_or_limit", "serialized_limit"],
  history_captured: ["bounded_exchange", "bounded_exchanges"],
  witness_created: ["completion_observed"],
  witness_settled: ["completion_confirmed"],
  witness_invalidated: ["next_settlement", "settlement_aborted", "settlement_changed", "classifier_override", "manual_control", "session_start", "branch_changed", "session_shutdown", "model_selection"],
  authority_revoked: ["authority_changed"],
  permission_revoked: ["activation_rejected"],
  cache_policy: ["contextual_decision", "prompt_only_policy"],
};

function isHistoryRequest(row) {
  return row.event === "request" && ["typesafe", "pi-native"].includes(row.module);
}

export function assertContextTraceValues(row) {
  if (Object.hasOwn(row, "request_correlation_id") && row.request_correlation_id !== null) {
    assert.match(row.request_correlation_id, REQUEST_ID, "opaque request correlation");
  }
  if (row.module === "pipeline" && row.event === "cache") {
    assert.equal(typeof row.bypassed, "boolean");
    assert.equal(typeof row.hit, "boolean");
  }
  if (row.module === "classifier-context") {
    assert.ok(CONTEXT_REASONS[row.event]?.includes(row.reason), `undeclared context reason: ${row.event}/${row.reason}`);
    if (row.event === "cache_policy") assert.equal(typeof row.eligible, "boolean");
  }
  if (isHistoryRequest(row)) {
    assert.ok(["included", "prompt-only"].includes(row.history), "declared history scope");
  }
}

const CONTEXT_KEYS = new Set([...DEBUG_BASE_KEYS, "run_correlation_id", "session_correlation_id", "turn_correlation_id", "reason", "eligible"]);
const CACHE_KEYS = new Set([...DEBUG_BASE_KEYS, "duration_ms", "hit", "bypassed"]);


const TRACE_KEYS = new Map([
  ["typesafe", TYPESAFE_TRACE_KEYS],
  ["pi-native", PI_NATIVE_TRACE_KEYS],
  ["classifier-context", CONTEXT_KEYS],
]);

function traceKeys(row) {
  if (row.module === "pipeline" && row.event === "cache") return CACHE_KEYS;
  return TRACE_KEYS.get(row.module);
}

function assertTraceKeys(row, allowed, endpoint) {
  for (const key of Object.keys(row)) {
    assert.ok(allowed.has(key), `undeclared trace key: ${row.module}/${row.event}/${key}`);
    if (!SENSITIVE_KEYS.has(key)) continue;
    assert.equal(row.module, "typesafe");
    assert.equal(key, "endpoint");
    assert.equal(row[key], endpoint);
  }
}

export function assertNativeTraceContract(events, endpoint) {
  for (const row of events) {
    assertContextTraceValues(row);
    const allowed = traceKeys(row);
    if (allowed) assertTraceKeys(row, allowed, endpoint);
  }
}
