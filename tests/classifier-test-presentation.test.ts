import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildClassifierTestReport, type ClassifierTestReportInput } from "../ui/classifier-test-report.ts";
import { showBifrostResult } from "../result-viewer.ts";

const emptyMetrics = {
  version: 1 as const, model: "fixture", total: 0, outcomes: {}, tiers: {},
  confidenceBands: {}, latencyBuckets: {}, totalLatencyMs: 0, totalAttempts: 0,
};
const base = {
  classifier: { backend: "pi-native" as const, piNative: { model: "fixture/configured" } },
  before: emptyMetrics, after: emptyMetrics, mode: "context" as const, requestId: "req-1",
};

function report(result: ClassifierTestReportInput["result"], mode: "prompt" | "context" = "context") {
  return buildClassifierTestReport({ ...base, result, mode });
}

describe("classifier test presentation", () => {
  it("puts the mode and transport-only scope first for both modes", () => {
    for (const mode of ["prompt", "context"] as const) {
      const lines = report({ kind: "classified", tier: "quick", source: "classifier", judgment: { tier: "quick", backend: "pi-native", model: "fixture/observed" } }, mode);
      assert.equal(lines[0], "Accepted: quick");
      assert(lines.includes("classifier fallback: none"));
      assert.equal(lines[1], mode === "context" ? "mode: synthetic context" : "mode: synthetic prompt only");
      assert.equal(lines[2], "scope: classifier transport test only; no real Auto history or generation");
    }
  });

  it("distinguishes an unobserved model from the configured model", () => {
    const lines = report({ kind: "unclassified", diagnosticTermination: { reason: "context_denied", sends: 0 } });
    assert(lines.includes("model: unknown"));
    assert(lines.includes("configured model: fixture/configured"));
    assert(lines.includes("delegated sends: 0"));
  });

  it("does not claim a send occurred when revocation has zero or unknown sends", () => {
    for (const sends of [0, undefined, 1]) {
      const lines = report({ kind: "unclassified", diagnosticTermination: { reason: "authority_revoked", sends } });
      assert.doesNotMatch(lines[0]!, /after sending/);
      assert.match(lines[0]!, /authority changed/);
      assert(lines.includes(`delegated sends: ${sends ?? "unknown"}`));
    }
  });

  it("reports the default tier even when no direct attempt was recorded", () => {
    const lines = report({ kind: "fallback", tier: "general" }, "prompt");
    assert.equal(lines[0], "No confirmed classifier judgment — used general (default tier)");
    assert(lines.includes("final source: fallback"));
    assert(lines.includes("classifier fallback: default"));
    assert(lines.includes("delegated sends: unknown"));
  });

  it("keeps the default tier label when a correlated attempt is available", () => {
    const lines = report({
      kind: "fallback", tier: "general",
      classifierAttempt: { backend: "pi-native", outcome: "timeout", fallbackKind: "default", requestId: "req-1" },
    }, "prompt");
    assert.match(lines[0]!, /used general \(default tier\)$/);
    assert(lines.includes("classifier fallback: default"));
    assert(lines.includes("reason: timeout"));
  });

  it("rejects every foreign or uncorrelated attempt fact, not only probabilities", () => {
    for (const requestId of [undefined, "foreign"]) {
      const lines = report({
        kind: "fallback", tier: "general",
        classifierAttempt: {
          backend: "pi-native", outcome: "low_confidence", fallbackKind: "prompt",
          requestId, model: "fixture/foreign", tier: "quick", confidence: 0.6,
          traceId: "foreign-trace", delegatedSends: 2, historyObservation: "included",
          credentialSource: "unknown", rejectedProbabilities: { quick: 0.6, general: 0.4 },
        },
      });
      assert(lines.includes("proposed: unknown"));
      assert(lines.includes("confidence: unknown"));
      assert(lines.includes("model: unknown"));
      assert(lines.includes("probabilities: unknown"));
      assert(lines.includes("delegated sends: unknown"));
      assert(lines.includes("history: unknown (not observed)"));
      assert(lines.includes("reason: unknown"));
      assert.equal(lines[0], "No confirmed classifier judgment — used general (default tier)");
      assert(lines.includes("final source: fallback"));
      assert(lines.includes("classifier fallback: default"));
      assert(lines.includes("correlation: req-1"));
      assert(!lines.join("\n").includes("foreign"));
    }
  });

  it("checks authority after a resize hint, suppresses stale output once, and permits a new viewer", async () => {
    let viewer: { render(width: number): string[]; handleInput(data: string): void } | undefined;
    let current = true;
    let closed = 0;
    const ctx = { hasUI: true, mode: "tui", ui: { custom: async (factory: Function) => {
      viewer = factory({ terminal: { rows: 24 }, requestRender() {} },
        { fg: (_color: string, text: string) => text }, {}, () => { closed++; });
    } } };
    await showBifrostResult(ctx as never, "Inspection", ["report fact"], () => current);
    assert(viewer);
    assert.equal(viewer.render(1).join(""), "Resize wider");
    current = false;
    assert.deepEqual(viewer.render(40), []);
    assert.equal(closed, 1);
    current = true;
    assert.deepEqual(viewer.render(40), []);
    viewer.handleInput("\x1b");
    assert.equal(closed, 1);
    await showBifrostResult(ctx as never, "Inspection", ["fresh fact"], () => current);
    assert(viewer.render(40).some((line) => line.includes("fresh fact")));
    current = false;
    assert(viewer.render(40).some((line) => line.includes("fresh fact")));
  });
});
