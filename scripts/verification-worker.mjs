#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { executeVerificationGate, registerTerminationHandlers, sanitize, sanitizeJsonEvent } from "./acceptance.mjs";
import { git, preflight, sourceHash, workingTreeClean } from "./verify-release.mjs";
import { digestOf, executedFiles, laneByName, MAX_CASE_BYTES, MAX_CASE_FILES, planFromEnvironment, RECEIPT_KIND, RECEIPT_VERSION, reportedFile } from "./verification-plan.mjs";

const MAX_RECEIPT_BYTES = 1024 * 1024;
const MAX_TEST_EVENTS = 20_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const CAPTURE = /\.(?:png|txt|ansi\.log)$/u;

function parseArgs(argv) {
  const values = {};
  const flags = { "--lane": "lane", "--out": "out" };
  for (let index = 0; index < argv.length; index += 1) {
    const key = flags[argv[index]];
    if (!key) throw new Error(`Unknown worker flag: ${argv[index]}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`${argv[index - 1]} requires a value`);
    values[key] = value;
  }
  if (!values.lane || !values.out) throw new Error("verification-worker requires --lane and --out");
  return values;
}

function fileDigest(path, maxBytes = Infinity) {
  const stats = lstatSync(path);
  if (!stats.isFile()) throw new Error(`artifact is not a regular file: ${path}`);
  if (stats.size > maxBytes) throw new Error(`artifact exceeds its size bound: ${path}`);
  const bytes = readFileSync(path);
  if (bytes.length > maxBytes) throw new Error(`artifact exceeds its size bound: ${path}`);
  return createHash("sha256").update(bytes).digest("hex");
}

function toolchainState(root) {
  return { node: process.version, lockfile: fileDigest(join(root, "package-lock.json")) };
}

function checkoutState(root) {
  return {
    sha: git(root, ["rev-parse", "HEAD"]),
    parents: git(root, ["show", "-s", "--format=%P", "HEAD"]).split(" ").filter(Boolean),
    sourceHashStart: sourceHash(root),
    workingTreeCleanAtStart: workingTreeClean(root),
  };
}

/** Admission runs before any gate on this worker, using repository truth. */
function admissionErrors(root, plan, lane, checkout) {
  const errors = [];
  if (checkout.sha !== plan.eventSha) errors.push("checkout does not match the planned revision");
  if (plan.scope === "merge" && !(checkout.parents.length === 2 && checkout.parents[0] === plan.baseSha && checkout.parents[1] === plan.headSha)) {
    errors.push("checkout parents do not match the event base and head");
  }
  if (!checkout.workingTreeCleanAtStart) errors.push("working tree is not clean before execution");
  let scripts = {};
  try { scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {}; }
  catch { errors.push("required package scripts are unreadable"); }
  const missing = lane.gates.map((gate) => gate.script).filter((script) => !scripts[script]);
  if (missing.length) errors.push(`required verification scripts are missing: ${missing.join(", ")}`);
  return errors;
}

function boundedEvents(events) {
  const normalizedEvents = events.map((event) => sanitizeJsonEvent(event));
  const encoded = normalizedEvents.map((event) => JSON.stringify(event));
  const bytes = encoded.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
  return { events: normalizedEvents, overflow: events.length > MAX_TEST_EVENTS || bytes > MAX_EVENT_BYTES };
}

function readViolations(path) {
  if (typeof path !== "string") return "";
  try { return sanitize(readFileSync(path, "utf8")).slice(0, 64 * 1024); }
  catch { return ""; }
}

function gateNotes(events, networkViolations) {
  const notes = [];
  if (events.overflow) notes.push("Structured test-event capture exceeded its bound; the inventory is incomplete.");
  if (networkViolations) notes.push("Outbound network guard recorded a blocked request.");
  return notes;
}

function gateLog(outcome, notes) {
  const stderr = outcome.stderr ? `\n[stderr]\n${outcome.stderr}` : "";
  const suffix = notes.length ? `\n${notes.join("\n")}` : "";
  return sanitize(`${outcome.stdout ?? ""}${stderr}${suffix}`);
}

/** Only completed reporter events establish which files actually ran. */
function observedInventoryFailure(observed) {
  return [
    ...(observed.missing.length ? [`Observed test events are missing planned files: ${observed.missing.join(", ")}`] : []),
    ...(observed.unexpected.length ? [`Observed test events include unexpected files: ${observed.unexpected.join(", ")}`] : []),
  ].join("; ") || null;
}

function observedInventory(gate, events, root) {
  const observed = executedFiles(events, root);
  const planned = Array.isArray(gate.files) ? gate.files : null;
  const missing = planned ? planned.filter((file) => !observed.includes(file)) : [];
  const unexpected = planned ? observed.filter((file) => !planned.includes(file)) : [];
  return { observed, missing, unexpected };
}

/** Structured case artifacts belong to the run that produced them; move them
 *  with the receipt so the collector can hand them to acceptance intact. */
function bundleCaseArtifacts(artifactDir, outDir) {
  const source = join(artifactDir, "cases");
  if (!existsSync(source)) return;
  cpSync(source, join(outDir, "cases"), { recursive: true, dereference: false, force: false, errorOnExist: true });
}

function checkFileBounds(files, sourceRoot, label) {
  if (files.length > MAX_CASE_FILES) throw new Error(`${label} exceeds its file bound`);
  let bytes = 0;
  for (const { name, path } of files) {
    if (!realContainedFile(sourceRoot, name)) throw new Error(`${label} escapes its artifact directory: ${name}`);
    const stats = lstatSync(path);
    if (!stats.isFile()) throw new Error(`${label} is not a regular file: ${name}`);
    bytes += stats.size;
    if (stats.size > MAX_CASE_BYTES) throw new Error(`${label} file exceeds its size bound: ${name}`);
  }
  if (bytes > MAX_CASE_BYTES) throw new Error(`${label} exceeds its size bound`);
}

function realContainedFile(dir, name) {
  const realBase = realpathSync(dir);
  const realFile = realpathSync(join(dir, name));
  return realFile.startsWith(`${realBase}${sep}`);
}

function caseInventory(artifactDir) {
  const source = join(artifactDir, "cases");
  if (!existsSync(source)) return [];
  if (!lstatSync(source).isDirectory()) throw new Error(`case artifact root is not a directory: ${source}`);
  const files = [];
  for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    const name = relative(source, path).replaceAll("\\", "/");
    if (!entry.isFile()) throw new Error(`case artifact is not a regular file: ${name}`);
    files.push({ name, path });
  }
  checkFileBounds(files, source, "case artifact inventory");
  return files.map(({ name, path }) => ({ name, digest: fileDigest(path, MAX_CASE_BYTES) })).sort((left, right) => left.name.localeCompare(right.name));
}

export function captureInventory(root) {
  const source = join(root, "screenshots", "ui-smoke");
  if (!existsSync(source)) return [];
  const entries = readdirSync(source, { withFileTypes: true }).filter((entry) => CAPTURE.test(entry.name)).sort((left, right) => left.name.localeCompare(right.name));
  const files = entries.map((entry) => {
    if (!entry.isFile()) throw new Error(`capture artifact is not a regular file: ${entry.name}`);
    return { name: entry.name, path: join(source, entry.name) };
  });
  checkFileBounds(files, source, "capture artifact inventory");
  return files.map(({ name, path }) => ({ name, digest: fileDigest(path, MAX_CASE_BYTES) }));
}

function bundleCaptures(root, outDir, inventory) {
  if (inventory.length === 0) return;
  const target = join(outDir, "captures");
  mkdirSync(target, { recursive: true });
  for (const { name } of inventory) cpSync(join(root, "screenshots", "ui-smoke", name), join(target, name), { dereference: false, force: false, errorOnExist: true });
}

/** Events live in their own digested artifact so a receipt stays small. */
function writeEventInventory(outDir, laneId, events, root) {
  const file = `events-${laneId}.jsonl`;
  const bounded = boundedEvents(events);
  const persistedEvents = bounded.overflow ? [] : bounded.events.map((event) => ({ ...event, file: reportedFile(event?.file, root) }));
  const lines = persistedEvents.map((event) => JSON.stringify(event));
  writeFileSync(join(outDir, file), `${lines.join("\n")}\n`);
  return { file, count: persistedEvents.length, digest: digestOf(persistedEvents) };
}

async function runGate({ root, gate, artifactDir, testEvents }) {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const before = testEvents.length;
  let outcome;
  try {
    outcome = await executeVerificationGate({ root, script: gate.script, testEvents, artifactDir, files: gate.files });
  } catch (error) {
    outcome = { status: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
  const gateEvents = testEvents.slice(before);
  const observed = observedInventory(gate, gateEvents, root);
  const inventoryFailure = observedInventoryFailure(observed);
  const events = boundedEvents(testEvents);
  const networkViolations = readViolations(outcome.networkGuardArtifact);
  const notes = gateNotes(events, networkViolations);
  if (inventoryFailure) notes.push(inventoryFailure);
  return {
    id: gate.id,
    script: gate.script,
    ...(Array.isArray(gate.files) ? { files: gate.files, observedFiles: observed.observed } : {}),
    exitCode: events.overflow || inventoryFailure ? 1 : outcome.status,
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    log: gateLog(outcome, notes),
    testEventCount: gateEvents.length,
    ...(networkViolations ? { networkViolations } : {}),
  };
}

function preflightResult(root) {
  try {
    return { passed: true, ran: true, output: sanitize(preflight(root)) };
  } catch (error) {
    return { passed: false, ran: true, output: sanitize(error instanceof Error ? error.message : String(error)) };
  }
}

function blockedGate(gate, after) {
  return {
    id: gate.id,
    script: gate.script,
    ...(Array.isArray(gate.files) ? { files: gate.files, observedFiles: [] } : {}),
    blocked: true,
    reason: `not run after ${after} failed`,
  };
}

/** Stop admission after the first failure; later gates stay truthfully blocked. */
async function executeLane({ root, lane, artifactDir, testEvents }) {
  const preflightState = preflightResult(root);
  const gates = [];
  if (!preflightState.passed) {
    return {
      preflight: preflightState,
      gates: lane.gates.map((gate) => blockedGate(gate, "preflight")),
      testEvents,
      failure: "Worker preflight failed; assigned gates were not executed.",
    };
  }
  for (const [index, gate] of lane.gates.entries()) {
    const result = await runGate({ root, gate, artifactDir, testEvents });
    gates.push(result);
    if (result.exitCode === 0) continue;
    for (const rest of lane.gates.slice(index + 1)) gates.push(blockedGate(rest, gate.id));
    return { preflight: preflightState, gates, testEvents, failure: `Gate ${gate.id} failed; later gates did not run.` };
  }
  return { preflight: preflightState, gates, testEvents };
}

function checkoutDrift(root, checkout) {
  if (sourceHash(root) !== checkout.sourceHashStart) return "Repository source changed during execution.";
  if (git(root, ["rev-parse", "HEAD"]) !== checkout.sha) return "HEAD changed during execution.";
  return null;
}

function evaluatedFailure({ laneRun, checkout, root, cleanAtEnd }) {
  const drift = checkoutDrift(root, checkout);
  const dirty = cleanAtEnd ? null : "Working tree was dirty after execution (gates may write tracked files).";
  return laneRun.failure ?? drift ?? dirty;
}

function buildReceipt({ plan, lane, toolchain, state, cases, captures, interrupted }) {
  const success = !state.failure && !interrupted;
  return {
    version: RECEIPT_VERSION,
    kind: RECEIPT_KIND,
    plan: {
      digest: plan.digest,
      version: plan.version,
      scope: plan.scope,
      repository: plan.repository,
      runId: plan.runId,
      runAttempt: plan.runAttempt,
      event: plan.event,
      eventSha: plan.eventSha,
      baseSha: plan.baseSha,
      headSha: plan.headSha,
    },
    lane: lane.id,
    state: interrupted ? "interrupted" : success ? "completed" : "failed",
    exitCode: success ? 0 : 1,
    preflight: state.preflight,
    checkout: state.checkout,
    toolchain,
    producer: { job: plan.job, outcome: success ? "success" : "failure", startedAt: state.startedAt, endedAt: new Date().toISOString() },
    gates: state.gates,
    cases,
    captures,
    ...(interrupted ? { error: `Worker interrupted by ${interrupted}.` } : {}),
    ...(state.failure ? { error: state.failure } : {}),
  };
}

function boundReceiptLogs(receipt) {
  // The collector rejects receipts over 1 MiB unread; keep gate statuses and
  // a useful error by truncating log bodies to a serialized-size budget.
  const budget = MAX_RECEIPT_BYTES - 64 * 1024;
  let serialized = JSON.stringify(receipt, null, 2);
  while (Buffer.byteLength(serialized) > budget) {
    let longest = null;
    for (const gate of receipt.gates ?? []) {
      if (typeof gate.log === "string" && gate.log.length > 0 && (!longest || gate.log.length > longest.log.length)) longest = gate;
    }
    if (!longest) break;
    longest.log = `${longest.log.slice(0, Math.floor(longest.log.length / 2))}\n[log truncated to receipt bound]`;
    serialized = JSON.stringify(receipt, null, 2);
  }
  return receipt;
}

function laneArtifactOutcome({ root, artifactDir, outDir }) {
  // Oversized/nonregular artifacts reject their inventory (unbundled) but
  // never prevent the failed lane receipt from being written.
  const artifactErrors = [];
  let cases = [];
  try { cases = caseInventory(artifactDir); bundleCaseArtifacts(artifactDir, outDir); }
  catch (error) { artifactErrors.push(error instanceof Error ? error.message : String(error)); }
  let captures = [];
  try { captures = captureInventory(root); bundleCaptures(root, outDir, captures); }
  catch (error) { artifactErrors.push(error instanceof Error ? error.message : String(error)); }
  return { cases, captures, artifactErrors };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const finishTermination = registerTerminationHandlers();
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const plan = planFromEnvironment({ scope: process.env.BIFROST_GATE_SCOPE, root });
  const lane = laneByName(plan, options.lane);
  if (!lane) throw new Error(`Lane ${options.lane} is not part of the ${plan.scope} plan`);
  const artifactDir = join(root, "screenshots", "acceptance", `${plan.runId}-${lane.id}`);
  mkdirSync(artifactDir, { recursive: true });
  const outDir = resolve(root, options.out);
  mkdirSync(outDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const checkout = checkoutState(root);
  const toolchain = toolchainState(root);
  const admitted = admissionErrors(root, plan, lane, checkout);
  const laneRun = admitted.length > 0
    ? {
        preflight: { passed: false, ran: false, output: `Not run after worker admission failed: ${admitted.join("; ")}`, reason: "worker admission failed" },
        gates: lane.gates.map((gate) => blockedGate(gate, "admission")),
        testEvents: [],
        failure: `Worker admission failed: ${admitted.join("; ")}`,
      }
    : await executeLane({ root, lane, artifactDir, testEvents: [] });
  const cleanAtEnd = workingTreeClean(root);
  const interrupted = finishTermination();
  const { cases, captures, artifactErrors } = laneArtifactOutcome({ root, artifactDir, outDir });
  const failure = evaluatedFailure({ laneRun, checkout, root, cleanAtEnd }) ?? (artifactErrors.length ? artifactErrors.join("; ") : null);
  const sourceHashEnd = sourceHash(root);
  const headShaAtEnd = git(root, ["rev-parse", "HEAD"]);
  const sourceChangedDuringRun = sourceHashEnd !== checkout.sourceHashStart;
  const revisionChangedDuringRun = headShaAtEnd !== checkout.sha;
  const receipt = buildReceipt({
    plan,
    lane,
    toolchain,
    cases,
    captures,
    interrupted,
    state: {
      preflight: laneRun.preflight,
      gates: laneRun.gates,
      startedAt,
      failure,
      checkout: {
        sha: checkout.sha,
        parents: checkout.parents,
        sourceHashStart: checkout.sourceHashStart,
        sourceHashEnd,
        sourceChangedDuringRun,
        workingTreeCleanAtStart: checkout.workingTreeCleanAtStart,
        workingTreeCleanAtEnd: cleanAtEnd,
        headShaAtEnd,
        revisionChangedDuringRun,
      },
    },
  });
  const inventory = writeEventInventory(outDir, lane.id, laneRun.testEvents, root);
  writeFileSync(join(outDir, `receipt-${lane.id}.json`), `${JSON.stringify(boundReceiptLogs({ ...receipt, events: inventory }), null, 2)}\n`);
  process.stdout.write(`[worker] ${plan.scope}/${lane.id}: ${failure || interrupted ? `failed — ${failure ?? `interrupted by ${interrupted}`}` : "completed"}\n`);
  if (failure || interrupted) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
