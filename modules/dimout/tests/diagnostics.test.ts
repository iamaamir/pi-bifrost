import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyEconomicSnapshot, publishEconomicEvidence } from "../../economics/publication.ts";
import type { ReservePolicy } from "../../economics/contracts.ts";
import { diagnosticReport } from "../../diagnostics/report.ts";
import { inspectDimoutConfig } from "../configuration.ts";
import { dimoutEvidence, economicsSectionEvidence } from "../diagnostics.ts";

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

test("economics diagnostics expose bounded per-window remaining ratios", () => {
  const now = 1_000;
  const sources = Array.from({ length: 9 }, (_, index) => ({ id: `manual-${index}`, scopeRef: "codex", authority: "declared" as const }));
  const policy: ReservePolicy = {
    mode: "policy", scopes: { codex: { kind: "provider", provider: "openai-codex" } },
    sources, admission: [],
  };
  const configured = inspectDimoutConfig({ tiers: { frontier: {
    scopeRef: "codex", alternatives: ["openai-codex/a"], remainingRatioAtOrBelow: 0.2,
  } } }, policy);
  assert.equal(configured.valid, true);
  const windows = [
    { id: "window-0", period: { id: "period-1", sequence: 1 }, unit: "ratio" as const, remaining: 0.1, resetsAt: 2_000 },
    ...Array.from({ length: 16 }, (_, index) => ({
      id: `window-${index + 1}`, period: { id: "period-1", sequence: 1 }, unit: "ratio" as const,
      remaining: 0.4, resetsAt: 2_000,
    })),
  ];
  const snapshot = sources.reduce((current, source, index) => {
    const published = publishEconomicEvidence(current, policy, {
      sourceId: source.id, scopeRef: "codex", billing: "unknown", observedAt: 900, expiresAt: 1_500,
      revision: 1, windows: windows.slice(index * 2, index * 2 + 2),
    });
    assert.equal(published.accepted, true, JSON.stringify(published.diagnostics));
    return published.snapshot;
  }, emptyEconomicSnapshot());
  const evidence = dimoutEvidence(configured.policy, policy, snapshot, "frontier",
    configured.policy.tiers.frontier!, now, []);
  const report = diagnosticReport({ subject: "economics", tier: "frontier" }, now, 1, evidence);
  const windowRows = report.evidence.filter((item) => item.source === "economics_window");
  assert.equal(windowRows.length, 16);
  assert.deepEqual(windowRows[0]?.facts, {
    tier: "frontier", window: "window-0", remainingRatio: 0.1, threshold: 0.2, validUntil: 1_500, resetsAt: 2_000,
  });
  assert.equal(windowRows[0]?.reason, "pressure_reached");
  assert.equal(windowRows[0]?.sourceObservedAt, 900);
  const truncation = report.evidence.at(-1)!;
  assert.equal(truncation.source, "economics_windows");
  assert.equal(truncation.status, "truncated");
  assert.equal(truncation.reason, "window_limit");
  assert.deepEqual(truncation.facts, { omitted: 1 });
});
