#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { executeVerificationGate, registerTerminationHandlers, sanitize } from "./acceptance.mjs";
import { git, preflight, sourceHash, workingTreeClean } from "./verify-release.mjs";
import { digestOf, executedFiles, laneByName, planFromEnvironment, RECEIPT_KIND, RECEIPT_VERSION } from "./verification-plan.mjs";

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

function fileDigest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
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
  const encoded = events.map((event) => sanitize(JSON.stringify(event)));
  const bytes = encoded.reduce((total, line) => total + line.length + 1, 0);
  return { events, overflow: events.length > MAX_TEST_EVENTS || bytes > MAX_EVENT_BYTES };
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
function observedInventory(gate, events, root) {
  const observed = executedFiles(events, root);
  const planned = Array.isArray(gate.files) ? gate.files : null;
  const missing = planned ? planned.filter((file) => !observed.includes(file)) : [];
  return { observed: planned ? observed.filter((file) => planned.includes(file)) : observed, missing };
}

/** Structured case artifacts belong to the run that produced them; move them
 *  with the receipt so the collector can hand them to acceptance intact. */
function bundleCaseArtifacts(artifactDir, outDir) {
  const source = join(artifactDir, "cases");
  if (!existsSync(source)) return;
  cpSync(source, join(outDir, "cases"), { recursive: true, dereference: false, force: true });
}

function caseInventory(artifactDir) {
  const source = join(artifactDir, "cases");
  if (!existsSync(source)) return [];
  return readdirSync(source, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath ?? entry.path, entry.name);
      return { name: relative(source, path), digest: fileDigest(path) };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

function captureInventory(root) {
  const source = join(root, "screenshots", "ui-smoke");
  if (!existsSync(source)) return [];
  return readdirSync(source)
    .filter((name) => CAPTURE.test(name))
    .sort()
    .map((name) => ({ name, digest: fileDigest(join(source, name)) }));
}

function bundleCaptures(root, outDir, inventory) {
  if (inventory.length === 0) return;
  const target = join(outDir, "captures");
  mkdirSync(target, { recursive: true });
  for (const { name } of inventory) cpSync(join(root, "screenshots", "ui-smoke", name), join(target, name));
}

/** Events live in their own digested artifact so a receipt stays small. */
function writeEventInventory(outDir, laneId, events) {
  const file = `events-${laneId}.jsonl`;
  const lines = events.map((event) => sanitize(JSON.stringify(event)));
  writeFileSync(join(outDir, file), `${lines.join("\n")}\n`);
  return { file, count: events.length, digest: digestOf(events) };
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
  const inventoryFailure = observed.missing.length > 0
    ? `Observed test events are missing planned files: ${observed.missing.join(", ")}`
    : null;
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
    return { passed: true, output: sanitize(preflight(root)) };
  } catch (error) {
    return { passed: false, output: sanitize(error instanceof Error ? error.message : String(error)) };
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
  if (!preflightState.passed) return { preflight: preflightState, gates, testEvents, failure: "Worker preflight failed; assigned gates were not executed." };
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

function buildReceipt({ plan, lane, checkout, toolchain, state, cases, captures, interrupted }) {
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
    ? { preflight: preflightResult(root), gates: [], testEvents: [], failure: `Worker admission failed: ${admitted.join("; ")}` }
    : await executeLane({ root, lane, artifactDir, testEvents: [] });
  const cleanAtEnd = workingTreeClean(root);
  const interrupted = finishTermination();
  const failure = evaluatedFailure({ laneRun, checkout, root, cleanAtEnd });
  const cases = caseInventory(artifactDir);
  const captures = captureInventory(root);
  bundleCaseArtifacts(artifactDir, outDir);
  bundleCaptures(root, outDir, captures);
  const receipt = buildReceipt({
    plan,
    lane,
    toolchain,
    cases,
    captures,
    interrupted,
    checkout,
    state: {
      preflight: laneRun.preflight,
      gates: laneRun.gates,
      startedAt,
      failure,
      checkout: {
        sha: checkout.sha,
        parents: checkout.parents,
        sourceHashStart: checkout.sourceHashStart,
        sourceHashEnd: sourceHash(root),
        workingTreeCleanAtStart: checkout.workingTreeCleanAtStart,
        workingTreeCleanAtEnd: cleanAtEnd,
      },
    },
  });
  const inventory = writeEventInventory(outDir, lane.id, laneRun.testEvents);
  writeFileSync(join(outDir, `receipt-${lane.id}.json`), `${JSON.stringify({ ...receipt, events: inventory }, null, 2)}\n`);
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
