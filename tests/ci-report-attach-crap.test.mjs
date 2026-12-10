import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { attachCrapHistory } from "../scripts/ci-report-attach-crap.mjs";
import { MAX_REPORT_BYTES } from "../scripts/ci-report.mjs";

const sha = "a".repeat(40);
const record = { revision: sha, at: "2026-10-12T10:03:00Z", runId: "9001", attempt: "2",
  dirty: false, coverageKind: "statement", threshold: 30, functions: 2, flagged: 1, percentFlagged: 50, max: 30 };

test("attachment retains the latest 100 rows", () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-crap-bounded-"));
  try {
    const report = join(root, "report.json");
    const history = join(root, "history.jsonl");
    const rows = Array.from({ length: 101 }, (_, i) => ({ ...record, marker: i }));
    writeFileSync(report, JSON.stringify({ evidence: { cases: [] } }));
    writeFileSync(history, rows.map(JSON.stringify).join("\n") + "\n");
    assert.equal(attachCrapHistory(report, history, "success", sha, "9001", "2"), true);
    const data = JSON.parse(readFileSync(report, "utf8"));
    assert.equal(data.crapHistory.length, 100);
    assert.equal(data.crapHistory[0].marker, 1);
    assert.equal(data.crapHistory.at(-1).marker, 100);
    assert.equal(data.crapRefresh.sha, sha);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("oversized attachment preserves the original report", () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-crap-size-"));
  try {
    const report = join(root, "report.json");
    const history = join(root, "history.jsonl");
    writeFileSync(history, Array.from({ length: 100 }, () => JSON.stringify(record)).join("\n"));
    const original = JSON.stringify({ evidence: { cases: [] }, padding: "x".repeat(511_900) });
    writeFileSync(report, original);
    assert.equal(attachCrapHistory(report, history, "success", sha, "9001", "2"), false);
    assert.equal(readFileSync(report, "utf8"), original);
    assert.ok(Buffer.byteLength(original) <= MAX_REPORT_BYTES);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [name, rows] of [
  ["null earlier row", [null, record]],
  ["latest row without percent", [record, { ...record, percentFlagged: undefined }]],
]) {
  test(`rejects ${name} and preserves acceptance evidence`, () => {
    const root = mkdtempSync(join(tmpdir(), "bifrost-crap-invalid-"));
    try {
      const report = join(root, "report.json");
      const history = join(root, "history.jsonl");
      const original = JSON.stringify({ evidence: { cases: [{ id: "preserved" }] } });
      writeFileSync(report, original);
      writeFileSync(history, rows.map(JSON.stringify).join("\n"));
      assert.equal(attachCrapHistory(report, history, "success", sha, "9001", "2"), false);
      assert.equal(readFileSync(report, "utf8"), original);
      writeFileSync(history, [record, record].map(JSON.stringify).join("\n"));
      assert.equal(attachCrapHistory(report, history, "success", sha, "9001", "2"), true);
      assert.deepEqual(JSON.parse(readFileSync(report, "utf8")).crapHistory, [record, record]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("candidate attachment marks only a fresh successful same-attempt record", () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-crap-attach-"));
  try {
    const report = join(root, "report-data.json");
    const history = join(root, "history.jsonl");
    for (const [result, row, expected] of [
      ["success", record, true], ["failure", record, false], ["skipped", record, false],
      ["success", { ...record, attempt: "1" }, false],
      ["success", { ...record, revision: "b".repeat(40) }, false],
      ["success", { ...record, dirty: null }, false],
    ]) {
      writeFileSync(report, JSON.stringify({ schemaVersion: 1, evidence: { cases: [] } }));
      writeFileSync(history, JSON.stringify(row) + "\n");
      assert.equal(attachCrapHistory(report, history, result, sha, "9001", "2"), true);
      const data = JSON.parse(readFileSync(report, "utf8"));
      assert.equal("crapRefresh" in data, expected);
      assert.deepEqual(expected ? data.crapHistory : data.crapHistorical, [row]);
      assert.equal("crapHistory" in data, expected, "old trusted publishers must not label stale rows current");
    }
    writeFileSync(history, "not json\n");
    assert.equal(attachCrapHistory(report, history, "success", sha, "9001", "2"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
