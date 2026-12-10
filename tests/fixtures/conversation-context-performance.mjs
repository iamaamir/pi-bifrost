import assert from "node:assert/strict";
import { cpus, platform, release, arch } from "node:os";
import { captureClassifierHistory } from "../../modules/conversation-context/capture.ts";
import { buildTypeSafeRequest } from "../../typesafe-classifier.ts";

const input = { prompt: "continue", tiers: ["quick", "general"], criteria: { quick: "Small", general: "Normal" } };
const SAMPLE_COUNT = 30;
const HEAP_TOLERANCE_BYTES = 1_048_576;
const P95_LIMIT_MS = 1;
const MAX_LIMIT_MS = 5;

function fixture(text, expectHistory, entries = 3, witnessOutsideTail = false) {
  const user = { role: "user", content: text };
  const assistant = { role: "assistant", content: [{ type: "text", text: "next step" }] };
  const current = { role: "user", content: input.prompt };
  // The prefix is materialized before timing; the candidate receives the same
  // already projected host array as production. The last three objects are
  // identical across the history-size workload pairs.
  const prefix = Array.from({ length: entries - 3 }, (_, index) => witnessOutsideTail
    ? { role: "toolResult", content: [] }
    : { role: index % 2 === 0 ? "user" : "assistant", content: `older history ${index}` });
  const messages = witnessOutsideTail ? [user, ...prefix, assistant, current] : [...prefix, user, assistant, current];
  return { messages, current, settled: { user, assistant }, expectHistory };
}

const workloads = {
  "200": fixture("same bounded exchange", true, 200),
  "2000": fixture("same bounded exchange", true, 2_000),
  "10000": fixture("same bounded exchange", true, 10_000),
  "10000-missing": fixture("same bounded exchange", false, 10_000, true),
  "text-2000": fixture("a".repeat(2000), true),
  "text-10000": fixture("a".repeat(10000), false),
  escaped: fixture("\\".repeat(2500), true),
  unicode: fixture("界".repeat(1999), false),
  oversize: fixture("a".repeat(16_001), false),
};

// Check the missing-witness fixture traverses all 32 tail entries, without timing the proxy.
const missing = workloads["10000-missing"];
const accessed = new Set();
const traced = new Proxy(missing.messages, { get(target, key, receiver) {
  if (typeof key === "string" && /^\d+$/.test(key)) accessed.add(Number(key));
  return Reflect.get(target, key, receiver);
} });
assert.equal(captureClassifierHistory(traced, missing.current, missing.settled), undefined);
assert.deepEqual([...accessed].sort((a, b) => a - b), Array.from({ length: 32 }, (_, i) => missing.messages.length - 32 + i));

function capture(f) {
  return captureClassifierHistory(f.messages, f.current, f.settled);
}

function baseline() {
  return JSON.stringify(buildTypeSafeRequest(input));
}

function candidate(f) {
  return JSON.stringify(buildTypeSafeRequest(input, capture(f)));
}

function elapsed(operation) {
  const start = performance.now();
  operation();
  return performance.now() - start;
}

function pair(f, index) {
  const off = () => elapsed(baseline);
  const on = () => elapsed(() => candidate(f));
  if (index % 2 === 0) return [off(), on()];
  const enabled = on();
  return [off(), enabled];
}

function summary(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

function measure(f) {
  assert.equal(Boolean(capture(f)), f.expectHistory);
  for (let index = 0; index < 100; index++) candidate(f);
  const pairs = Array.from({ length: SAMPLE_COUNT }, (_, index) => pair(f, index));
  const captureMs = Array.from({ length: SAMPLE_COUNT }, () => elapsed(() => capture(f)));
  const overhead = summary(pairs.map(([off, on]) => on - off));
  return { entries: f.messages.length, expectHistory: f.expectHistory, pairs, captureMs, overhead, withinTarget: overhead.p95 <= P95_LIMIT_MS && overhead.max <= MAX_LIMIT_MS };
}

assert.equal(typeof globalThis.gc, "function", "run with --expose-gc");
for (let index = 0; index < 100; index++) candidate(workloads["2000"]);
globalThis.gc();
const heapBefore = process.memoryUsage().heapUsed;
for (let index = 0; index < 10_000; index++) candidate(workloads["2000"]);
globalThis.gc();
const heapAfter = process.memoryUsage().heapUsed;
const results = Object.fromEntries(Object.entries(workloads).map(([name, value]) => [name, measure(value)]));
console.log("D03_CAPTURE_TIMING " + JSON.stringify({
  node: process.version, cpu: cpus()[0]?.model, platform: platform(), release: release(), arch: arch(),
  missingTailReads: accessed.size, sampleCount: SAMPLE_COUNT, p95LimitMs: P95_LIMIT_MS, maxLimitMs: MAX_LIMIT_MS,
  heapBefore, heapAfter, heapToleranceBytes: HEAP_TOLERANCE_BYTES,
  heapWithinTarget: heapAfter - heapBefore <= HEAP_TOLERANCE_BYTES, results,
}));
