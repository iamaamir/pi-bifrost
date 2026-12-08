#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { executeVerificationGate, sanitize } from "./acceptance.mjs";
import { git, preflight, sourceHash, workingTreeClean } from "./verify-release.mjs";
import { digestOf, laneByName, planFromEnvironment, RECEIPT_KIND, RECEIPT_VERSION } from "./verification-plan.mjs";

const MAX_TEST_EVENTS = 20_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;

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

function checkoutState(root) {
  return {
    sha: git(root, ["rev-parse", "HEAD"]),
    parents: git(root, ["show", "-s", "--format=%P", "HEAD"]).split(" ").filter(Boolean),
    sourceHashStart: sourceHash(root),
    workingTreeCleanAtStart: workingTreeClean(root),
  };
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

/** Structured case artifacts belong to the run that produced them; move them
 *  with the receipt so the collector can hand them to acceptance intact. */
function bundleCaseArtifacts(artifactDir, outDir) {
  const source = join(artifactDir, "cases");
  if (!existsSync(source)) return;
  cpSync(source, join(outDir, "cases"), { recursive: true, dereference: false, force: true });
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
  let outcome;
  try {
    outcome = await executeVerificationGate({ root, script: gate.script, testEvents, artifactDir, files: gate.files });
  } catch (error) {
    outcome = { status: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
  const events = boundedEvents(testEvents);
  const networkViolations = readViolations(outcome.networkGuardArtifact);
  const notes = gateNotes(events, networkViolations);
  return {
    id: gate.id,
    script: gate.script,
    ...(Array.isArray(gate.files) ? { files: gate.files } : {}),
    exitCode: events.overflow ? 1 : outcome.status,
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    log: gateLog(outcome, notes),
    testEventCount: events.events.length,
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

/** Run the assigned gates only after this worker's own preflight passes. */
async function executeLane({ root, lane, artifactDir }) {
  const preflightState = preflightResult(root);
  const testEvents = [];
  if (!preflightState.passed) {
    return { preflight: preflightState, gates: [], testEvents, failure: "Worker preflight failed; assigned gates were not executed." };
  }
  const gates = [];
  for (const gate of lane.gates) gates.push(await runGate({ root, gate, artifactDir, testEvents }));
  const failed = gates.some((gate) => gate.exitCode !== 0);
  return { preflight: preflightState, gates, testEvents, ...(failed ? { failure: "One or more assigned gates failed; see their logs." } : {}) };
}

function checkoutDrift(root, checkout) {
  if (sourceHash(root) !== checkout.sourceHashStart) return "Repository source changed during execution.";
  if (git(root, ["rev-parse", "HEAD"]) !== checkout.sha) return "HEAD changed during execution.";
  return null;
}

function buildReceipt({ plan, lane, checkout, state }) {
  const success = !state.failure;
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
    state: success ? "completed" : "failed",
    exitCode: success ? 0 : 1,
    preflight: state.preflight,
    checkout: state.checkout,
    producer: { job: plan.job, outcome: success ? "success" : "failure", startedAt: state.startedAt, endedAt: new Date().toISOString() },
    gates: state.gates,
    ...(state.failure ? { error: state.failure } : {}),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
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
  const laneRun = await executeLane({ root, lane, artifactDir });
  const cleanAtEnd = workingTreeClean(root);
  const failure = laneRun.failure ?? checkoutDrift(root, checkout)
    ?? (cleanAtEnd ? null : "Working tree was dirty after execution (gates may write tracked files).");
  const receipt = buildReceipt({
    plan,
    lane,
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
  bundleCaseArtifacts(artifactDir, outDir);
  const inventory = writeEventInventory(outDir, lane.id, laneRun.testEvents);
  writeFileSync(join(outDir, `receipt-${lane.id}.json`), `${JSON.stringify({ ...receipt, events: inventory }, null, 2)}\n`);
  process.stdout.write(`[worker] ${plan.scope}/${lane.id}: ${failure ? `failed — ${failure}` : "completed"}\n`);
  if (failure) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
