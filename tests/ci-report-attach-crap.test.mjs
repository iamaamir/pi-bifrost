import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { attachCrapHistory } from "../scripts/ci-report-attach-crap.mjs";

const sha = "a".repeat(40);
const record = { revision: sha, at: "2026-10-12T10:03:00Z", runId: "9001", attempt: "2",
  dirty: false, coverageKind: "statement", threshold: 30, functions: 2, flagged: 1, max: 30 };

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
