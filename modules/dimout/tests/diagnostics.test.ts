import assert from "node:assert/strict";
import { test } from "node:test";
import { economicsSectionEvidence } from "../diagnostics.ts";

test("reserve section disabled tracks reserve scope, not Dimout enablement", () => {
  assert.equal(economicsSectionEvidence("invalid", { enabled: true }).reason, "invalid_policy");
  assert.equal(economicsSectionEvidence("off", { enabled: true }).status, "disabled");
  assert.notEqual(economicsSectionEvidence("observe", { enabled: false }).status, "disabled");
  assert.notEqual(economicsSectionEvidence("policy", { enabled: false }).status, "disabled");
  assert.equal(economicsSectionEvidence("observe", { enabled: false }).status, "partial");
});

test("active reserve evidence replaces missing evidence when Dimout is disabled", () => {
  const dimout = { enabled: false };

  const missing = economicsSectionEvidence("policy", dimout, { sources: [], diagnostics: [] });
  assert.deepEqual(missing, {
    source: "economics",
    status: "partial",
    reason: "missing_fact",
    facts: { state: "missing_fact" },
  });

  const observed = economicsSectionEvidence("policy", dimout, {
    sources: [{ freshness: "current" }],
    diagnostics: [],
  });
  assert.deepEqual(observed, {
    source: "economics",
    status: "partial",
    reason: "current",
    facts: { state: "missing_fact" },
  });

  const sourceMissing = economicsSectionEvidence("policy", dimout, {
    sources: [{ freshness: "missing" }],
    diagnostics: [],
  });
  assert.deepEqual(sourceMissing, {
    source: "economics",
    status: "partial",
    reason: "missing_fact",
    facts: { state: "missing_fact" },
  });

  const sourceExpired = economicsSectionEvidence("policy", dimout, {
    sources: [{ freshness: "expired" }],
    diagnostics: [],
  });
  assert.equal(sourceExpired.reason, "stale_fact");

  const sourceFuture = economicsSectionEvidence("policy", dimout, {
    sources: [{ freshness: "future" }],
    diagnostics: [],
  });
  assert.equal(sourceFuture.reason, "invalid_fact");

  const diagnosed = economicsSectionEvidence("policy", dimout, {
    sources: [{ freshness: "current" }],
    diagnostics: [{ code: "allowance.metadata_unavailable" }],
  });
  assert.deepEqual(diagnosed, {
    source: "economics",
    status: "partial",
    reason: "allowance.metadata_unavailable",
    facts: { state: "missing_fact" },
  });
});

test("multi-rule reserve output selects an active rule consistently", () => {
  const result = economicsSectionEvidence("policy", { enabled: true, rules: [
    { state: "incomplete", reason: "missing_fact" },
    { state: "pressure", reason: "pressure_reached" },
  ] }, { sources: [], diagnostics: [] });

  assert.deepEqual(result, {
    source: "economics",
    status: "available",
    reason: "pressure_reached",
    facts: { state: "pressure" },
  });
});

test("invalid reserve policy is checked before reserve evidence", () => {
  const result = economicsSectionEvidence("invalid", { enabled: false }, {
    sources: [{ freshness: "current" }],
    diagnostics: [{ code: "allowance.metadata_unavailable" }],
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "invalid_policy");
});

test("disabled reserve scope is disabled regardless of reserve evidence", () => {
  const result = economicsSectionEvidence("off", { enabled: true }, {
    sources: [{ freshness: "current" }],
    diagnostics: [{ code: "allowance.metadata_unavailable" }],
  });
  assert.equal(result.status, "disabled");
});
