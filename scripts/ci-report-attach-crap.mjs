#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readHistory } from "./crap-history.mjs";
import { MAX_REPORT_BYTES, freshCrapRecord, safeCrapHistory } from "./ci-report.mjs";

function readInputs(reportPath, historyPath) {
  if (!existsSync(reportPath) || !existsSync(historyPath)) return null;
  if (statSync(reportPath).size > 512_000 || statSync(historyPath).size > 512_000) return null;
  try {
    return { data: JSON.parse(readFileSync(reportPath, "utf8")), records: readHistory(historyPath) };
  } catch { return null; }
}

/** Attach bounded history; only a successful, identity-matched refresh can be current. */
export function attachCrapHistory(reportPath, historyPath, result, sha, runId, attempt) {
  const inputs = readInputs(reportPath, historyPath);
  if (!inputs) return false;
  const { data } = inputs;
  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(inputs.records)) return false;
  const records = safeCrapHistory(inputs.records);
  if (inputs.records.length > 0 && records.length === 0) return false;
  if (freshCrapRecord(records, { sha, runId, attempt, result })) {
    data.crapHistory = records;
    data.crapRefresh = { sha, runId, attempt };
  } else {
    // Old default-branch publishers read crapHistory as current; keep stale rows separate.
    data.crapHistorical = records;
  }
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized) > MAX_REPORT_BYTES) return false;
  writeFileSync(reportPath, serialized);
  return true;
}

if (process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url) {
  attachCrapHistory(...process.argv.slice(2));
}
