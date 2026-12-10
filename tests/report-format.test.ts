import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  REPORT_NONE,
  reportFooter,
  reportHeader,
  reportIndented,
  reportRow,
  reportRows,
} from "../ui/report-format.ts";

describe("report format", () => {
  it("renders headers and footers", () => {
    assert.equal(reportHeader("benchmark"), "--- benchmark ---");
    assert.equal(reportFooter(17), "-----------------");
    assert.equal(reportFooter(3), "---");
    assert.equal(reportFooter().length, 17, "default footer is the benchmark width");
  });

  it("renders unaligned rows as label: value", () => {
    assert.equal(reportRow("prompt", "fix the build"), "prompt: fix the build");
    assert.deepEqual(reportRows([["tier", "general"], ["source", "regex"]]), ["tier: general", "source: regex"]);
  });

  it("aligns values after the longest colon-terminated label", () => {
    assert.deepEqual(
      reportRows([["  ok", "3"], ["  timeout", "0"], ["  skipped", "12"]], { align: true }),
      ["  ok:      3", "  timeout: 0", "  skipped: 12"],
    );
    assert.deepEqual(reportRows([], { align: true }), []);
  });

  it("indents by two-space levels", () => {
    assert.equal(reportIndented("x"), "  x");
    assert.equal(reportIndented("x", 2), "    x");
    assert.equal(reportIndented("x", 0), "x");
  });

  it("exposes one none placeholder", () => {
    assert.equal(REPORT_NONE, "none");
  });
});
