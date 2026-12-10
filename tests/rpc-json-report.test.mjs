// Deterministic regressions for the RPC test-harness marker race fixed for
// AX504-02 (#529 investigation): a `[bifrost-json]` marker can arrive after
// the stdout RPC response, a prior command's marker can sit in session
// stderr, and a marker line can stream in as a partial fragment. The fake
// clock below advances only when the consumer sleeps, so no test depends on
// real timer scheduling.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  JSON_REPORT_PREFIX,
  completeJsonReportLine,
  consumeJsonReport,
  isInspectionReport,
  isPreviewReport,
} from "./fixtures/rpc-json-report.mjs";

const marker = (value) => `${JSON_REPORT_PREFIX}${JSON.stringify(value)}\n`;
const INSPECT = { kind: "inspection", economics: { sources: [] } };
const PREVIEW = { ok: true, tier: "general", source: "fallback" };

function fakeClock(stages) {
  let polls = 0;
  let now = 0;
  return {
    now: () => now,
    sleep: async () => { polls += 1; now += 25; },
    readSlice: () => stages[Math.min(polls, stages.length - 1)],
    polls: () => polls,
  };
}

describe("rpc json report consumption", () => {
  it("waits for a delayed marker that arrives after the response", async () => {
    const clock = fakeClock(["", "[bifrost] working\n", marker(INSPECT)]);
    const report = await consumeJsonReport({
      label: "/bifrost inspect --json", readSlice: clock.readSlice, validate: isInspectionReport,
      deadlineMs: 1_000, now: clock.now, sleep: clock.sleep,
    });
    assert.deepEqual(report, INSPECT);
    assert.equal(clock.polls(), 2);
  });

  it("never selects a prior command's marker from before the cursor", async () => {
    const stale = { kind: "inspection", economics: { sources: [{ source: "stale" }] } };
    const history = marker(stale) + marker(INSPECT);
    const cursor = marker(stale).length;
    const clock = fakeClock([history.slice(cursor)]);
    const report = await consumeJsonReport({
      label: "inspect", readSlice: clock.readSlice, validate: isInspectionReport,
      deadlineMs: 1_000, now: clock.now, sleep: clock.sleep,
    });
    assert.deepEqual(report, INSPECT);
    // A fresh command whose slice is still empty times out instead of
    // falling back to the markers in earlier session stderr.
    const empty = fakeClock([""]);
    await assert.rejects(consumeJsonReport({
      label: "inspect", readSlice: () => history.slice(history.length) + empty.readSlice(),
      validate: isInspectionReport, deadlineMs: 50, now: empty.now, sleep: empty.sleep,
    }), /timed out waiting for JSON report/u);
  });

  it("treats a trailing fragment without newline as partial, not complete", async () => {
    const full = marker(INSPECT);
    const partial = full.slice(0, 20);
    assert.equal(completeJsonReportLine(partial), null);
    assert.equal(completeJsonReportLine(`${partial}\n`), partial);
    assert.equal(completeJsonReportLine(full), full.trimEnd());
    const clock = fakeClock([partial, full]);
    const report = await consumeJsonReport({
      label: "inspect", readSlice: clock.readSlice, validate: isInspectionReport,
      deadlineMs: 1_000, now: clock.now, sleep: clock.sleep,
    });
    assert.deepEqual(report, INSPECT);
    assert.equal(clock.polls(), 1);
  });

  it("fails on a malformed complete line instead of skipping to a later marker", async () => {
    const clock = fakeClock([`${JSON_REPORT_PREFIX}{not json}\n${marker(INSPECT)}`]);
    await assert.rejects(consumeJsonReport({
      label: "inspect", readSlice: clock.readSlice, validate: isInspectionReport,
      deadlineMs: 1_000, now: clock.now, sleep: clock.sleep,
    }), /malformed JSON report/u);
    assert.equal(clock.polls(), 0);
  });

  it("fails on a shape-mismatched report instead of returning it", async () => {
    const clock = fakeClock([marker(PREVIEW)]);
    await assert.rejects(consumeJsonReport({
      label: "/bifrost inspect --json", readSlice: clock.readSlice, validate: isInspectionReport,
      deadlineMs: 1_000, now: clock.now, sleep: clock.sleep,
    }), /wrong shape/u);
    assert.equal(clock.polls(), 0);
  });

  it("recognizes inspection and preview report shapes", () => {
    assert.equal(isInspectionReport(INSPECT), true);
    assert.equal(isInspectionReport(PREVIEW), false);
    assert.equal(isInspectionReport({ kind: "inspection" }), false);
    assert.equal(isPreviewReport(PREVIEW), true);
    assert.equal(isPreviewReport(INSPECT), false);
    assert.equal(isPreviewReport({ ok: false, error: "usage" }), false);
    assert.equal(isInspectionReport(undefined), false);
    assert.equal(isPreviewReport(undefined), false);
  });
});
