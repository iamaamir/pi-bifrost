import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnosticReport, parseRequest, unavailable } from "../report.ts";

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
