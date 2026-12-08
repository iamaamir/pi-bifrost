#!/usr/bin/env node
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitize } from "./acceptance.mjs";
import { digestOf, planFromEnvironment, collectScope } from "./verification-plan.mjs";

const MAX_RECEIPT_BYTES = 1024 * 1024;
const MAX_EVENT_LINES = 20_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const MAX_CASE_FILES = 200;
const MAX_CASE_BYTES = 32 * 1024 * 1024;

function parseArgs(argv) {
  const values = { outcomes: "{}" };
  const flags = { "--scope": "scope", "--receipts": "receipts", "--out": "out", "--outcomes": "outcomes" };
  for (let index = 0; index < argv.length; index += 1) {
    const key = flags[argv[index]];
    if (!key) throw new Error(`Unknown collector flag: ${argv[index]}`);
    const value = argv[++index];
    if (!value || (value.startsWith("--") && key !== "outcomes")) throw new Error(`${argv[index - 1]} requires a value`);
    values[key] = value;
  }
  if (!values.scope || !values.receipts || !values.out) throw new Error("verification-collect requires --scope, --receipts and --out");
  return values;
}

function readReceiptFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith("receipt-") && entry.name.endsWith(".json"))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

function parseEventLines(text) {
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

/** Parse the lane's event artifact and prove it matches the receipt digest. */
function readEventInventory({ receipt, lane, dir }) {
  const events = receipt.events ?? {};
  if (typeof events.file !== "string" || basename(events.file) !== events.file) throw new Error("event inventory path is not a plain file name");
  const text = readFileSync(join(dir, events.file), "utf8");
  if (text.length > MAX_EVENT_BYTES) throw new Error("event inventory exceeds its size bound");
  const parsed = parseEventLines(text);
  if (parsed.length > MAX_EVENT_LINES) throw new Error("event inventory exceeds its line bound");
  if (parsed.length !== events.count) throw new Error(`event inventory count ${parsed.length} does not match the receipt`);
  if (digestOf(parsed) !== events.digest) throw new Error("event inventory digest does not match the receipt");
  return parsed;
}

/** Transfer case artifacts without masking the collector's own failure. */
function collectCaseArtifacts(receiptsDir, outDir) {
  try { return { count: transferCaseArtifacts(receiptsDir, outDir), error: null }; }
  catch (error) { return { count: 0, error: error instanceof Error ? error.message : String(error) }; }
}

function markRejected(manifest, allErrors) {
  if (allErrors.length === 0) return;
  manifest.error = allErrors.join("; ");
  manifest.exitCode = 1;
  if (manifest.proposedMerge) manifest.proposedMerge.status = "failed";
}

function readReceipts(dir) {
  const files = readReceiptFiles(dir);
  if (files.length === 0) return { receipts: [], errors: [`no receipts were found in ${dir}`] };
  const receipts = [];
  const errors = [];
  for (const path of files.sort()) {
    try {
      const text = readFileSync(path, "utf8");
      if (text.length > MAX_RECEIPT_BYTES) throw new Error("receipt exceeds its size bound");
      const receipt = JSON.parse(text);
      if (!receipt || typeof receipt !== "object" || typeof receipt.lane !== "string") throw new Error("receipt has no lane identity");
      const testEvents = readEventInventory({ receipt, lane: receipt.lane, dir: dirname(path) });
      receipts.push({ receipt, lane: receipt.lane, digest: digestOf(receipt), testEvents });
    } catch (error) {
      errors.push(`${basename(path)} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { receipts, errors };
}

function parseOutcomes(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return { outcomes: parsed, error: null };
  } catch (error) {
    return { outcomes: {}, error: `job outcomes are invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Copy bounded, regular case artifacts without following links. */
function transferCaseArtifacts(receiptsDir, outDir) {
  const source = join(receiptsDir, "cases");
  if (!existsSync(source)) return 0;
  const files = readdirSync(source, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  if (files.length > MAX_CASE_FILES) throw new Error("case artifact inventory exceeds its file bound");
  let bytes = 0;
  for (const entry of files) {
    const from = join(entry.parentPath ?? entry.path, entry.name);
    const stats = lstatSync(from);
    bytes += stats.size;
  }
  if (bytes > MAX_CASE_BYTES) throw new Error("case artifact inventory exceeds its size bound");
  cpSync(source, join(outDir, "cases"), { recursive: true, dereference: false, force: true });
  return files.length;
}

function writeEvidence({ root, outDir, evidence }) {
  mkdirSync(join(outDir, "gates"), { recursive: true });
  for (const log of evidence.logs) writeFileSync(join(root, log.logPath), sanitize(log.text));
  const events = evidence.testEvents.slice(0, MAX_EVENT_LINES).map((event) => sanitize(JSON.stringify({
    ...event,
    file: typeof event.file === "string" && event.file.startsWith(root) ? relative(root, event.file) : event.file,
  })));
  writeFileSync(join(outDir, "gates", "node-test-events.jsonl"), `${events.join("\n")}\n`);
  const networkDir = join(outDir, "network-violations");
  mkdirSync(networkDir, { recursive: true });
  for (const violation of evidence.network) {
    writeFileSync(join(networkDir, `${violation.script.replace(/[^a-z0-9-]/gi, "-")}.log`), sanitize(violation.text));
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = resolve(root, options.out);
  mkdirSync(outDir, { recursive: true });
  const plan = planFromEnvironment({ scope: options.scope, root });
  const { receipts, errors: receiptErrors } = readReceipts(resolve(options.receipts));
  const { outcomes, error: outcomeError } = parseOutcomes(options.outcomes);
  const { manifest, errors, evidence } = collectScope({
    plan,
    receipts,
    outcomes,
    logPathFor: (gateId) => relative(root, join(outDir, "gates", `${gateId}.log`)),
  });
  const cases = collectCaseArtifacts(resolve(options.receipts), outDir);
  const allErrors = [...new Set([...receiptErrors, ...(outcomeError ? [outcomeError] : []), ...errors, ...(cases.error ? [cases.error] : [])])];
  if (cases.count > 0) manifest.distributed.caseArtifacts = cases.count;
  markRejected(manifest, allErrors);
  writeEvidence({ root, outDir, evidence });
  const manifestPath = join(outDir, "result.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`[collector] ${plan.scope}: ${manifest.exitCode === 0 ? "validated" : "rejected"} ${receipts.length} receipt(s) against plan ${plan.digest.slice(0, 12)}\n`);
  if (manifest.exitCode !== 0) {
    process.stderr.write(`${allErrors.length ? allErrors.join("\n") : "Collected evidence failed validation."}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
