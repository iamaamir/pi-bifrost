// Per-command `[bifrost-json]` consumption for RPC test harnesses.
//
// A slash command writes its machine-readable report to the child's stderr
// while the correlated RPC response arrives on stdout; the two streams race,
// so the marker can land before or after the response record. Ownership is
// therefore per command: the caller records a stderr cursor BEFORE issuing
// the command and only ever reads the slice after that cursor. Searching the
// full session stderr can select a prior command's marker (the AX504-02
// failure reproduced in #529's investigation), and a trailing fragment with
// no newline is a partial line, never a complete report. Consumption parses
// the first complete marker line in the slice and validates its shape;
// malformed or mismatched reports fail at the owning command instead of
// being skipped, retried, or replaced by a later marker.
import assert from "node:assert/strict";

/** Marker prefix every `--json` Bifrost report line carries on stderr. */
export const JSON_REPORT_PREFIX = "[bifrost-json] ";
/** Bounded wait for one command's delayed marker; unchanged from the helper it replaces. */
export const JSON_REPORT_DEADLINE_MS = 15_000;

const POLL_INTERVAL_MS = 25;

/** First complete marker line in a per-command slice, or null while it streams in. */
export function completeJsonReportLine(slice) {
  const lines = slice.split("\n").slice(0, -1);
  return lines.find((line) => line.startsWith(JSON_REPORT_PREFIX)) ?? null;
}

function parseJsonReportLine(line, label) {
  try {
    return JSON.parse(line.slice(JSON_REPORT_PREFIX.length));
  } catch (error) {
    assert.fail(`malformed JSON report for ${label}: ${error.message}\n${line}`);
  }
}

/** Inspection reports carry `kind: "inspection"` and an economics source list. */
export function isInspectionReport(report) {
  return report?.kind === "inspection" && Array.isArray(report?.economics?.sources);
}

/** Ordinary successful preview reports carry `ok`, `tier`, and `source`. */
export function isPreviewReport(report) {
  return report?.ok === true && typeof report?.tier === "string" && typeof report?.source === "string";
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Consume the one JSON report owned by a single command. `readSlice` returns
 * only that command's stderr slice (its cursor was recorded before the
 * command was issued); this never reads outside it. Resolves the validated
 * report; rejects on deadline expiry, on a malformed complete line, or on a
 * shape mismatch. The `now`/`sleep` seams let tests advance a fake clock
 * deterministically instead of depending on real timer scheduling.
 */
export async function consumeJsonReport({ label, readSlice, validate, deadlineMs = JSON_REPORT_DEADLINE_MS, now = Date.now, sleep = defaultSleep }) {
  const deadline = now() + deadlineMs;
  for (;;) {
    const slice = readSlice();
    const line = completeJsonReportLine(slice);
    if (line !== null) {
      const report = parseJsonReportLine(line, label);
      assert.ok(validate(report), `JSON report for ${label} has the wrong shape: ${JSON.stringify(report).slice(0, 400)}`);
      return report;
    }
    assert.ok(now() < deadline, `timed out waiting for JSON report for ${label}; command stderr was:\n${slice}`);
    await sleep(POLL_INTERVAL_MS);
  }
}
