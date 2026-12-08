#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitize } from "./acceptance.mjs";
import { digestOf, planFromEnvironment, reportedFile, collectScope } from "./verification-plan.mjs";
import { sourceHash, workingTreeClean } from "./verify-release.mjs";

const MAX_RECEIPT_BYTES = 1024 * 1024;
const MAX_EVENT_LINES = 20_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const MAX_CASE_FILES = 200;
const MAX_CASE_BYTES = 32 * 1024 * 1024;
const LANE_ARTIFACT = /^(?:head|merge)-receipt-(.+)$/u;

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

function receiptFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith("receipt-") && entry.name.endsWith(".json"))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

/** The artifact directory name is the lane identity; it is not read from the receipt. */
function artifactLane(dir, path) {
  return relative(dir, path).split(/[\\/]/u).map((part) => LANE_ARTIFACT.exec(part)?.[1]).find(Boolean) ?? null;
}

function parseEventLines(text) {
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

function fileDigest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Parse the lane's event artifact and prove it matches the receipt digest. */
function readEventInventory({ receipt, lane, dir }) {
  const events = receipt.events ?? {};
  if (typeof events.file !== "string" || basename(events.file) !== events.file) throw new Error("event inventory path is not a plain file name");
  const path = join(dir, events.file);
  if (statSync(path).size > MAX_EVENT_BYTES) throw new Error("event inventory exceeds its size bound");
  const text = readFileSync(path, "utf8");
  const parsed = parseEventLines(text);
  if (parsed.length > MAX_EVENT_LINES) throw new Error("event inventory exceeds its line bound");
  if (parsed.length !== events.count) throw new Error(`event inventory count ${parsed.length} does not match the receipt`);
  if (digestOf(parsed) !== events.digest) throw new Error("event inventory digest does not match the receipt");
  return parsed;
}

function readOneReceipt(dir, path, lanes) {
  const lane = artifactLane(dir, path);
  if (!lane) throw new Error("receipt is not inside a lane artifact directory");
  if (lanes.has(lane)) throw new Error(`duplicate lane artifact ${lane}`);
  if (statSync(path).size > MAX_RECEIPT_BYTES) throw new Error("receipt exceeds its size bound");
  const receipt = JSON.parse(readFileSync(path, "utf8"));
  if (!receipt || typeof receipt !== "object" || typeof receipt.lane !== "string") throw new Error("receipt has no lane identity");
  if (receipt.lane !== lane) throw new Error(`receipt lane ${receipt.lane} does not match artifact ${lane}`);
  lanes.add(lane);
  const testEvents = readEventInventory({ receipt, lane, dir: dirname(path) });
  return { receipt, lane, digest: digestOf(receipt), testEvents, path };
}

function readReceipts(dir) {
  const files = receiptFiles(dir);
  if (files.length === 0) return { receipts: [], errors: [`no receipts were found in ${dir}`] };
  const receipts = [];
  const errors = [];
  const lanes = new Set();
  for (const path of files.sort()) {
    try { receipts.push(readOneReceipt(dir, path, lanes)); }
    catch (error) {
      errors.push(`${basename(dirname(path))}/${basename(path)} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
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

function markRejected(manifest, allErrors) {
  if (allErrors.length === 0) return;
  manifest.error = allErrors.join("; ");
  manifest.exitCode = 1;
  if (manifest.proposedMerge) manifest.proposedMerge.status = "failed";
}

/** Every file a receipt declares must exist beside it with the declared digest. */
function plainName(name) {
  return typeof name === "string" && !name.includes("..") && !name.startsWith("/");
}

function declaredEntryErrors({ dir, field, entry, seen, lane }) {
  if (!plainName(entry.name)) return [`${lane}: ${field} entry is not a plain relative path`];
  const path = join(dir, entry.name);
  if (!existsSync(path) || !lstatSync(path).isFile()) return [`${lane}: declared ${field} file is missing: ${entry.name}`];
  const previous = seen.get(entry.name);
  const errors = [];
  if (fileDigest(path) !== entry.digest) errors.push(`${lane}: declared ${field} digest does not match: ${entry.name}`);
  if (previous !== undefined && previous !== entry.digest) errors.push(`${field} ${entry.name} is claimed by more than one producer with different content`);
  seen.set(entry.name, entry.digest);
  return errors;
}

function inventoryErrors(receipts, field, dirFor) {
  const errors = [];
  const seen = new Map();
  for (const { receipt, lane } of receipts) {
    const dir = join(dirFor(lane), field);
    for (const entry of receipt[field] ?? []) errors.push(...declaredEntryErrors({ dir, field, entry, seen, lane }));
  }
  return errors;
}

/** Copy bounded declared inventories, refusing links and silent overwrites. */
function transferInventory({ receipts, laneDir, outDir, field }) {
  const target = join(outDir, field);
  let copied = 0;
  for (const { receipt, lane } of receipts) {
    for (const entry of receipt[field] ?? []) {
      mkdirSync(target, { recursive: true });
      const destination = join(target, entry.name);
      mkdirSync(dirname(destination), { recursive: true });
      cpSync(join(laneDir(lane), field, entry.name), destination, { dereference: false, force: false, errorOnExist: true });
      copied += 1;
    }
  }
  return copied;
}

function boundedCaseFiles(receipts, laneDir) {
  let files = 0;
  let bytes = 0;
  for (const { receipt, lane } of receipts) {
    for (const entry of receipt.cases ?? []) {
      files += 1;
      bytes += statSync(join(laneDir(lane), "cases", entry.name)).size;
    }
  }
  if (files > MAX_CASE_FILES) throw new Error("case artifact inventory exceeds its file bound");
  if (bytes > MAX_CASE_BYTES) throw new Error("case artifact inventory exceeds its size bound");
}

/** Network evidence goes where acceptance reads it, per gate. */
function writeNetworkEvidence({ root, outDir, receipts }) {
  for (const { receipt, lane } of receipts) {
    for (const gate of receipt.gates ?? []) {
      if (typeof gate.networkViolations !== "string" || gate.networkViolations.length === 0) continue;
      const slug = gate.script.replace(/[^a-z0-9-]/gi, "-");
      const target = join(outDir, "gates", slug, "network-violations.log");
      mkdirSync(dirname(target), { recursive: true });
      const previous = existsSync(target) ? readFileSync(target, "utf8") : "";
      writeFileSync(target, sanitize(`${previous}===== lane ${lane} =====\n${gate.networkViolations}\n`));
    }
  }
}

function writeEvidence({ root, outDir, evidence }) {
  mkdirSync(join(outDir, "gates"), { recursive: true });
  for (const log of evidence.logs) writeFileSync(join(root, log.logPath), sanitize(log.text));
  const normalized = evidence.testEvents.map((event) => ({ ...event, file: reportedFile(event.file, root) }));
  const lines = normalized.map((event) => sanitize(JSON.stringify(event)));
  writeFileSync(join(outDir, "gates", "node-test-events.jsonl"), `${lines.join("\n")}\n`);
  return normalized;
}

function observedState(root) {
  return {
    sourceHash: sourceHash(root),
    node: process.version,
    lockfile: fileDigest(join(root, "package-lock.json")),
    clean: workingTreeClean(root),
  };
}

/** Reporter paths may be absolute on another runner; match them to planned files. */
function observedPlannedFiles(testEvents, planned) {
  const observed = new Set();
  for (const event of testEvents) {
    const file = event?.file;
    if (typeof file !== "string") continue;
    const match = planned.find((entry) => file === entry || file.endsWith(`/${entry}`));
    if (match) observed.add(match);
  }
  return [...observed].sort();
}

function eventInventoryErrors(receipts) {
  const errors = [];
  for (const { receipt, lane, testEvents } of receipts) {
    const partition = (receipt.gates ?? []).find((gate) => Array.isArray(gate.observedFiles));
    if (!partition) continue;
    const observed = observedPlannedFiles(testEvents, partition.files);
    const expected = new Set(partition.observedFiles);
    if (observed.length !== expected.size || !observed.every((file) => expected.has(file))) {
      errors.push(`${lane}: observed test events do not match the receipt inventory`);
    }
  }
  return errors;
}

function copyArtifacts({ receipts, laneDir, outDir, manifest }) {
  try {
    boundedCaseFiles(receipts, laneDir);
    const cases = transferInventory({ receipts, laneDir, outDir, field: "cases" });
    const captures = transferInventory({ receipts, laneDir, outDir, field: "captures" });
    if (cases > 0) manifest.distributed.caseArtifacts = cases;
    if (captures > 0) manifest.distributed.captures = captures;
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const receiptsRoot = resolve(options.receipts);
  const outDir = resolve(root, options.out);
  mkdirSync(outDir, { recursive: true });
  const plan = planFromEnvironment({ scope: options.scope, root });
  const { receipts, errors: receiptErrors } = readReceipts(receiptsRoot);
  const { outcomes, error: outcomeError } = parseOutcomes(options.outcomes);
  const laneDir = (lane) => dirname(receipts.find((candidate) => candidate.lane === lane).path);
  const { manifest, errors, evidence } = collectScope({
    plan,
    receipts,
    outcomes,
    observed: observedState(root),
    logPathFor: (gateId) => relative(root, join(outDir, "gates", `${gateId}.log`)),
  });
  const allErrors = [...new Set([
    ...receiptErrors,
    ...(outcomeError ? [outcomeError] : []),
    ...errors,
    ...eventInventoryErrors(receipts),
    ...inventoryErrors(receipts, "cases", laneDir),
    ...inventoryErrors(receipts, "captures", laneDir),
  ])];
  if (evidence.testEvents.length > MAX_EVENT_LINES) allErrors.push("combined Node test-event inventory exceeds its line bound");
  if (Buffer.byteLength(evidence.testEvents.map((event) => JSON.stringify(event)).join("\n")) > MAX_EVENT_BYTES) allErrors.push("combined Node test-event inventory exceeds its size bound");
  allErrors.push(...copyArtifacts({ receipts, laneDir, outDir, manifest }));
  markRejected(manifest, allErrors);
  const writtenEvents = writeEvidence({ root, outDir, evidence });
  manifest.distributed.collector.eventDigest = digestOf(writtenEvents);
  writeNetworkEvidence({ root, outDir, receipts });
  writeFileSync(join(outDir, "result.json"), `${JSON.stringify(manifest, null, 2)}\n`);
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
