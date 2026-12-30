import test from "node:test";
import assert from "node:assert/strict";
import { configAgentResultSummary, renderConfigAgentResult } from "../config-agent-renderer.ts";

test("config agent result summary is concise and operation-specific", () => {
  const inspect = configAgentResultSummary({
    operation: "inspect", status: "ok", notes: [], layers: [{}, {}], issues: [],
    routing: { enabled: true, defaultTier: "general", strategy: "cheapest" },
  });
  assert.ok(inspect);
  assert.match(inspect.join("\n"), /Configuration inspected/u);
  assert.match(inspect.join("\n"), /Default tier  general/u);
  assert.doesNotMatch(inspect.join("\n"), /\/Users\//u);

  const check = configAgentResultSummary({
    operation: "check", status: "ok", notes: ["Run check again and fix the reported errors.", "Warning: a warning from notes"], source: "project",
    writeEligible: true, nestedChanges: [{ field: "/reliability/failover" }],
    issues: [{ severity: "warning", message: "A routing warning." }],
  });
  assert.ok(check);
  assert.match(check.join("\n"), /Valid · ready to apply/u);
  assert.match(check.join("\n"), /reliability · failover/u);
  assert.match(check.join("\n"), /A routing warning/u);
  assert.match(check.join("\n"), /a warning from notes/u);
  assert.match(check.join("\n"), /Run check again and fix the reported errors/u);

  const blocked = configAgentResultSummary({
    operation: "check", status: "blocked", notes: [], source: "project", writeEligible: false,
    nestedChanges: [], issues: [{ severity: "error", message: "Candidate is invalid." }],
  });
  assert.ok(blocked);
  assert.match(blocked.join("\n"), /Check blocked/u);
  assert.match(blocked.join("\n"), /Error  Candidate is invalid/u);

  const preview = configAgentResultSummary({
    operation: "preview", status: "ok", source: "project", notes: [], issues: [],
    tiers: [{ tier: "general", requestedTier: "general", selected: "provider/model", selectedTier: "general" }],
  });
  assert.ok(preview);
  assert.match(preview.join("\n"), /Offline preview complete/u);
  assert.match(preview.join("\n"), /Network\s+Disabled · no prompts sent/u);
  assert.match(preview.join("\n"), /provider\/model/u);

  const apply = configAgentResultSummary({
    operation: "apply", status: "reload_failed", source: "project", sourcePath: "/tmp/.pi/bifrost.json",
    applied: true, reloaded: false, verified: false, changes: [], nestedChanges: [], issues: [],
    effectiveConfig: {}, routing: null,
    notes: ["The configuration is saved, but Bifrost did not activate it. Run /bifrost reload and report any errors."],
  });
  assert.ok(apply);
  assert.match(apply.join("\n"), /Saved, but not active/u);
  assert.match(apply.join("\n"), /Run \/bifrost reload/u);

  const unverifiedApply = configAgentResultSummary({
    operation: "apply", status: "ok", source: "project", notes: [],
    applied: true, reloaded: true, verified: false, nestedChanges: [], issues: [],
  });
  assert.ok(unverifiedApply);
  assert.match(unverifiedApply.join("\n"), /Saved and reloaded; activation not verified/u);
  assert.doesNotMatch(unverifiedApply.join("\n"), /Saved, but not active/u);
  assert.match(unverifiedApply.join("\n"), /Run \/bifrost inspect to verify active configuration/u);

  const staleApply = configAgentResultSummary({
    operation: "apply", status: "stale", source: "project", notes: ["Nothing was written. Run check again."],
    applied: false, reloaded: false, verified: false, nestedChanges: [], issues: [],
  });
  assert.ok(staleApply);
  assert.match(staleApply.join("\n"), /Proposal is stale · nothing was written/u);
  assert.match(staleApply.join("\n"), /Run check again/u);

  const cancelledApply = configAgentResultSummary({
    operation: "apply", status: "cancelled", source: "project", notes: ["Nothing was written."],
    applied: false, reloaded: false, verified: false, nestedChanges: [], issues: [],
  });
  assert.ok(cancelledApply);
  assert.match(cancelledApply.join("\n"), /Apply cancelled · nothing was written/u);

  const inspectedPath = configAgentResultSummary({
    operation: "inspect-path", status: "ok", path: "debug.enabled", canonicalPath: "/debug/enabled",
    state: "explicit", origin: { kind: "layer", layer: "project" }, value: { kind: "value", value: false },
    runtime: { availability: "unavailable", reason: "host has no loaded config" }, overridden: [],
    issues: [], omittedIssues: 0, notes: [],
  });
  assert.ok(inspectedPath);
  assert.match(inspectedPath.join("\n"), /Configuration path inspected/u);
  assert.match(inspectedPath.join("\n"), /debug\.enabled/u);
  assert.match(inspectedPath.join("\n"), /Explicit|explicit/u);
  assert.match(inspectedPath.join("\n"), /Layer project/u);
  assert.match(inspectedPath.join("\n"), /Runtime\s+Unavailable/u);
});

test("collapsed summaries escape embedded line breaks in warnings, paths, and tier names", () => {
  const tier = Array.from({ length: 130 }, (_, index) => `tier${index}`).join("\n");
  const escapedTier = tier.replace(/\r\n|\r|\n/g, "\\n");
  const details = [
    {
      operation: "inspect", status: "ok", notes: [], layers: [], issues: [],
      routing: { enabled: true, defaultTier: tier },
    },
    {
      operation: "check", status: "ok", notes: [`Warning: provider sign-in issue for ${tier}`, `Other note: ${tier}`],
      source: "project", writeEligible: true, nestedChanges: [{ field: `/models/${tier}` }],
      issues: [{ severity: "warning", message: `Provider sign-in issue for ${tier}` }],
    },
    {
      operation: "preview", status: "ok", source: "project", notes: [], issues: [],
      tiers: [{ tier, requestedTier: tier, selectedTier: tier, selected: "provider/model" }],
    },
    {
      operation: "inspect-path", status: "ok", path: tier, state: "unset", origin: { kind: "none" },
      value: { kind: "absent" }, runtime: { availability: "unavailable", reason: tier }, overridden: [],
      issues: [], omittedIssues: 0, notes: [],
    },
  ];

  for (const detail of details) {
    const unchanged = structuredClone(detail);
    const summary = configAgentResultSummary(detail)?.join("\n");
    assert.ok(summary);
    assert.ok(summary.includes(escapedTier));
    assert.ok(summary.split("\n").length < 20, "collapsed output stays short");
    assert.doesNotMatch(summary, /tier0\ntier1/u, "untrusted newlines do not add display rows");
    assert.deepEqual(detail, unchanged, "display formatting does not mutate structured data");
  }
});

test("config agent result summary bounds detail while reporting omissions and rejects unknown shapes", () => {
  const warnings = Array.from({ length: 5 }, (_, index) => ({ severity: "warning", message: `Warning ${index + 1}` }));
  const summary = configAgentResultSummary({
    operation: "check", status: "ok", notes: [], source: "project", writeEligible: true,
    nestedChanges: Array.from({ length: 6 }, (_, index) => ({ field: `/field/${index}` })), issues: warnings,
  });
  assert.ok(summary);
  assert.match(summary.join("\n"), /2 more; expand for details/u);
  assert.match(summary.join("\n"), /2 more warning\/error\(s\); expand for details/u);
  assert.doesNotMatch(summary.join("\n"), /Warning 4/u);
  assert.equal(configAgentResultSummary({ operation: "check", status: "ok" }), undefined);
  assert.equal(configAgentResultSummary({ operation: "unknown", status: "ok", notes: [] }), undefined);
});

test("expanded result preserves original text, truncation marker, and tool data", () => {
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const context = { keyHint: (_binding: string, description: string) => `key ${description}` };
  const result = {
    content: [{ type: "text" as const, text: "complete report\nsecond line\n7 more warning(s) omitted; inspect the structured result" }],
    details: undefined,
    isError: false,
  };
  const unchanged = structuredClone(result);
  const component = renderConfigAgentResult(
    result,
    { expanded: false, isPartial: false },
    theme as unknown as Parameters<typeof renderConfigAgentResult>[2],
    context as unknown as Parameters<typeof renderConfigAgentResult>[3],
  );
  const text = component.render(100).map((line) => line.trimEnd()).filter(Boolean).join("\n");
  assert.match(text, /complete report\nsecond line/u);
  assert.match(text, /7 more warning\(s\) omitted; inspect the structured result/u);
  assert.deepEqual(result, unchanged);
});

test("unknown details fall back to tool text and isError styles the failure heading", () => {
  const colors: string[] = [];
  const theme = {
    fg: (color: string, text: string) => { colors.push(color); return text; },
    bold: (text: string) => text,
  };
  const component = renderConfigAgentResult(
    { content: [{ type: "text", text: "original failure report" }], details: { operation: "check", status: "ok" }, isError: true },
    { expanded: false, isPartial: false },
    theme as unknown as Parameters<typeof renderConfigAgentResult>[2],
    {} as Parameters<typeof renderConfigAgentResult>[3],
  );
  const text = component.render(100).map((line) => line.trimEnd()).filter(Boolean).join("\n");
  assert.match(text, /original failure report/u);
  assert.doesNotMatch(text, /Valid · ready to apply/u);
  assert.equal(colors[0], "error");
});

test("expanded view preserves full tool report for every operation", () => {
  const details = [
    { operation: "inspect", status: "ok", notes: [], layers: [], issues: [], routing: { enabled: true } },
    {
      operation: "inspect-path", status: "ok", notes: [], path: "debug.enabled", state: "unset", origin: { kind: "none" },
      value: { kind: "absent" }, runtime: { availability: "unavailable", reason: "no host runtime" }, overridden: [],
      issues: [], omittedIssues: 0,
    },
    { operation: "check", status: "ok", notes: [], source: "project", writeEligible: true, nestedChanges: [], issues: [] },
    { operation: "preview", status: "ok", notes: [], source: "project", tiers: [], issues: [] },
    { operation: "apply", status: "ok", notes: [], applied: true, reloaded: true, verified: true, nestedChanges: [], issues: [] },
  ];
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const context = { keyHint: (_binding: string, description: string) => description };
  for (const detail of details) {
    const report = `full report for ${detail.operation}`;
    const result = { content: [{ type: "text" as const, text: report }], details: detail, isError: false };
    const unchanged = structuredClone(result);
    const view = renderConfigAgentResult(
      result,
      { expanded: true, isPartial: false },
      theme as unknown as Parameters<typeof renderConfigAgentResult>[2],
      context as unknown as Parameters<typeof renderConfigAgentResult>[3],
    );
    const rendered = view.render(100).map((line) => line.trimEnd()).filter(Boolean).join("\n");
    assert.match(rendered, new RegExp(report, "u"));
    assert.deepEqual(result, unchanged);
  }
});
