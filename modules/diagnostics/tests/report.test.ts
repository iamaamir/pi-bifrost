import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnosticReport, unavailable } from "../report.ts";
import { parseRequest } from "../../pi/tools/diagnostics-request.ts";

test("diagnostics accepts only bounded exact selectors", () => {
  assert.deepEqual(parseRequest({})?.subject, "summary");
  assert.equal(parseRequest({ subject: "reliability", provider: "fake", model: "demo" })?.model, "demo");
  for (const input of [{ subject: "reliability" }, { subject: "economics", tier: "*" }, { subject: "summary", provider: "fake" }, { path: "/private" }, { subject: "reliability", provider: "x".repeat(257) }]) assert.equal(parseRequest(input), undefined);
});
test("reports unavailable source independently of observed facts", () => {
  const request = parseRequest({ subject: "reliability", provider: "fake" })!;
  const result = diagnosticReport(request, 100, 2, [{ source: "model_v1", status: "available", facts: { paused: false } }, unavailable("provider_cooldown")]);
  assert.equal(result.evidence[1]?.status, "unavailable");
  assert.equal(result.generation, 2);
});
test("rejects unbounded report records", () => {
  const request = parseRequest({})!;
  const result = diagnosticReport(request, 100, 2, Array.from({ length: 33 }, () => unavailable("source")));
  assert.equal(result.evidence[0]?.reason, "record_limit");
});

test("invalid evidence is rejected per source without discarding valid evidence", () => {
  const request = parseRequest({})!;
  const result = diagnosticReport(request, 100, 2, [
    { source: "model_v1", status: "available", facts: { paused: false } },
    unavailable("provider_cooldown", "bad reason with private data"),
    { source: "model_v1", status: "not-a-status" } as never,
    { source: "bad source with spaces", status: "available" } as never,
    { source: "reliability", status: "available", facts: { paused: true } },
  ]);
  assert.deepEqual(result.evidence.map(entry => [entry.source, entry.status, entry.reason]), [
    ["model_v1", "available", undefined],
    ["provider_cooldown", "unavailable", "invalid_record"],
    ["model_v1", "unavailable", "invalid_record"],
    ["unknown", "unavailable", "invalid_source"],
    ["reliability", "available", undefined],
  ]);
});

test("report preserves exact requested scope and rejects unsafe reason fields", () => {
  const request = parseRequest({ subject: "reliability", provider: "fake", model: "demo" })!;
  const result = diagnosticReport(request, 100, 2, [unavailable("model_v1", "bad reason with private data")]);
  assert.equal(result.provider, "fake");
  assert.equal(result.model, "demo");
  assert.equal(result.evidence[0]?.reason, "invalid_record");
});

test("generic report projects only bounded scope and declared evidence fields", () => {
  const entry = { source: "example", status: "available" as const, facts: { ready: true }, privateData: "/private/secret" };
  const result = diagnosticReport({ area: "example", target: "demo" }, 100, 2, [entry]);
  assert.equal(result.area, "example");
  assert.equal(result.evidence[0]?.facts?.ready, true);
  assert.equal(JSON.stringify(result).includes("private"), false);
  const oversized = diagnosticReport({ area: "x".repeat(17000) }, 100, 2, [entry]);
  assert.equal(oversized.evidence[0]?.reason, "scope_limit");
  assert.ok(Buffer.byteLength(JSON.stringify(oversized)) <= 16384);
});

test("rejects malformed runtime evidence without throwing or projecting invalid facts", () => {
  const request = parseRequest({})!;
  const invalidEntries = [null, 1, [], {}];
  for (const entry of invalidEntries) {
    assert.doesNotThrow(() => diagnosticReport(request, 100, 2, [entry as never]));
    assert.equal(diagnosticReport(request, 100, 2, [entry as never]).evidence[0]?.reason, "invalid_source");
  }
  const source = { source: "x", status: "available" as const };
  assert.equal(diagnosticReport(request, 100, 2, [source]).evidence[0]?.status, "available");
  for (const facts of [null, 1, [], { nested: {} }]) {
    const result = diagnosticReport(request, 100, 2, [{ ...source, facts: facts as never }]);
    assert.equal(result.evidence[0]?.reason, "invalid_record");
  }
});

test("report remains bounded when individually valid records exceed the byte limit", () => {
  const evidence = Array.from({ length: 32 }, () => ({
    source: "source", status: "available" as const,
    facts: { first: "x".repeat(256), second: "y".repeat(256) },
  }));
  const result = diagnosticReport({ area: "example" }, 100, 2, evidence);
  assert.equal(result.evidence[0]?.reason, "output_limit");
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16384);
});

test("observed classifier backend is reported only when provided by its owner", async () => {
  const { classifierEvidence } = await import("../../../runtime-state.ts");
  const effective = { enabled: true, source: "configuration" as const };
  assert.equal(classifierEvidence(true, effective).status, "partial");
  const observed = classifierEvidence(true, effective, "prompt");
  assert.equal(observed.status, "available");
  assert.equal(observed.facts?.backend, "prompt");
  assert.equal(classifierEvidence(true, effective, "private backend text").facts?.backend, undefined);
});
