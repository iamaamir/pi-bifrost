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
