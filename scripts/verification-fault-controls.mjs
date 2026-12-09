#!/usr/bin/env node
/**
 * Hosted negative qualification for distributed verification evidence.
 *
 * Every control starts from the receipts a real workflow run produced, copies
 * them, applies exactly one fault, and runs the real collector CLI. The valid
 * control proves the copy still passes; each fault control proves the collector
 * rejects it and still writes its failure evidence. This harness is a canary:
 * it derives the expected plan identity from the receipts so it can replay them
 * outside their original run. It must never be used to qualify a release.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectedEvidenceErrors } from "./acceptance.mjs";
import { digestOf } from "./verification-plan.mjs";
import { REQUIRED_GATES } from "./verify-release.mjs";

const MAX_CONTROLS = 32;
const COLLECTOR_TIMEOUT_MS = 120_000;

function parseArgs(argv) {
  const values = {};
  const flags = { "--receipts": "receipts", "--out": "out" };
  for (let index = 0; index < argv.length; index += 1) {
    const key = flags[argv[index]];
    if (!key) throw new Error(`Unknown fault-control flag: ${argv[index]}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`${argv[index - 1]} requires a value`);
    values[key] = value;
  }
  if (!values.receipts || !values.out) throw new Error("verification-fault-controls requires --receipts and --out");
  return values;
}

function receiptFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith("receipt-") && entry.name.endsWith(".json"))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
    .sort();
}

function readReceipts(dir) {
  const files = receiptFiles(dir);
  if (files.length === 0) throw new Error(`no lane receipts under ${dir}`);
  return files.map((path) => ({ path, receipt: JSON.parse(readFileSync(path, "utf8")) }));
}

function verifyEvidenceDispatch(identity, checkout) {
  const errors = [];
  if (checkout !== identity.eventSha) errors.push(`this checkout is ${checkout}, but the evidence belongs to ${identity.eventSha}; fault controls require the matching revision`);
  const evidenceRepository = process.env.EVIDENCE_REPOSITORY ?? process.env.GITHUB_REPOSITORY;
  if (!evidenceRepository || identity.repository !== evidenceRepository) errors.push("evidence repository does not match this checkout repository");
  if (!process.env.EVIDENCE_RUN || String(identity.runId) !== process.env.EVIDENCE_RUN) errors.push("evidence run does not match the selected evidence run");
  if (!process.env.EVIDENCE_ATTEMPT || String(identity.runAttempt) !== process.env.EVIDENCE_ATTEMPT) errors.push("evidence attempt does not match the selected evidence attempt");
  return errors;
}

/** Rebuild the plan identity the receipts were produced under. */
function evidenceIdentity(receipts) {
  const plans = receipts.map(({ receipt }) => receipt.plan ?? {});
  const fields = ["repository", "runId", "runAttempt", "event", "eventSha", "baseSha", "headSha"];
  for (const plan of plans) {
    const divergent = fields.filter((field) => plan[field] !== plans[0][field]);
    if (divergent.length) throw new Error(`receipts disagree on plan ${divergent.join(", ")}`);
  }
  return plans[0];
}

function collectorEnvironment(identity) {
  return {
    ...process.env,
    GITHUB_REPOSITORY: String(identity.repository),
    GITHUB_RUN_ID: String(identity.runId),
    GITHUB_RUN_ATTEMPT: String(identity.runAttempt),
    GITHUB_EVENT_NAME: String(identity.event),
    BIFROST_GATE_SCOPE: "head",
    BIFROST_GATE_EVENT_SHA: String(identity.eventSha),
    BIFROST_GATE_BASE_SHA: String(identity.baseSha),
    BIFROST_GATE_HEAD_SHA: String(identity.headSha),
  };
}

function editReceipt(dir, index, lane, edit) {
  const path = join(dir, index.get(lane));
  const receipt = JSON.parse(readFileSync(path, "utf8"));
  edit(receipt);
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
}

/** Receipt and event artifacts sit side by side inside each lane artifact. */
function laneArtifact(index, lane) {
  const receiptPath = index.get(lane);
  return { receipt: receiptPath, events: join(dirname(receiptPath), `events-${lane}.jsonl`) };
}

// One small mutator per fault, so each control differs from valid evidence in
// exactly one respect.
function mutateNothing() {}

function dropWorker(dir, index, lane) {
  const artifact = laneArtifact(index, lane);
  rmSync(join(dir, artifact.receipt), { force: true });
  rmSync(join(dir, artifact.events), { force: true });
}

function failWorker(dir, index, lane) {
  editReceipt(dir, index, lane, (receipt) => {
    receipt.state = "failed";
    receipt.exitCode = 1;
    receipt.producer.outcome = "failure";
    receipt.error = "One or more assigned gates failed; see their logs.";
    receipt.gates[0].exitCode = 1;
  });
}

function wrongRevision(dir, index, lane) {
  editReceipt(dir, index, lane, (receipt) => { receipt.checkout.sha = "0".repeat(40); });
}

function driftSource(dir, index, lane) {
  editReceipt(dir, index, lane, (receipt) => { receipt.checkout.sourceHashEnd = "1".repeat(64); });
}

function dropPartitionFile(dir, index, lane) {
  editReceipt(dir, index, lane, (receipt) => {
    const gate = receipt.gates.find((candidate) => Array.isArray(candidate.files));
    gate.files = gate.files.slice(1);
  });
}

function duplicatePartitionFile(dir, index, lane, file) {
  editReceipt(dir, index, lane, (receipt) => {
    const gate = receipt.gates.find((candidate) => Array.isArray(candidate.files));
    gate.files = [...gate.files, file];
  });
}

function corruptEvents(dir, index, lane) {
  const { events } = laneArtifact(index, lane);
  writeFileSync(join(dir, events), `${readFileSync(join(dir, events), "utf8")}{"name":"injected","passed":true}\n`);
}

function wrongScript(dir, index, lane) {
  editReceipt(dir, index, lane, (receipt) => { receipt.gates[0].script = "test:unit"; });
}

/** Digest-consistent, but nothing was observed: the declaration is not execution. */
function emptyObservedInventory(dir, index, lane) {
  const artifact = laneArtifact(index, lane);
  editReceipt(dir, index, lane, (receipt) => {
    const gate = receipt.gates.find((candidate) => Array.isArray(candidate.files));
    gate.observedFiles = [];
    receipt.events = { file: `events-${receipt.lane}.jsonl`, count: 0, digest: digestOf([]) };
  });
  writeFileSync(join(dir, artifact.events), "");
}

function blockedGate(dir, index, lane) {
  editReceipt(dir, index, lane, (receipt) => {
    receipt.state = "failed";
    receipt.exitCode = 1;
    receipt.producer.outcome = "failure";
    receipt.gates[1] = { id: "unit", script: "test", blocked: true, reason: "not run after typecheck failed" };
  });
}

function declaredFile(dir, receipt, field) {
  return (receipt[field] ?? [])[0]?.name ?? null;
}

function dropDeclared(dir, index, lane, field) {
  const receipt = JSON.parse(readFileSync(join(dir, index.get(lane)), "utf8"));
  const name = declaredFile(dir, receipt, field);
  if (!name || typeof name !== "string" || name.includes("..") || name.startsWith("/") || name.includes("\\") || isAbsolute(name)) return;
  rmSync(join(dir, dirname(index.get(lane)), field, name), { force: true });
}

function nextAttempt(dir, index, lane) {
  editReceipt(dir, index, lane, (receipt) => {
    receipt.plan.runAttempt = Number(receipt.plan.runAttempt) + 1;
  });
}

/** Each control: one isolated fault over a copy of real receipts. */
function controlList(receipts, index) {
  const integration = receipts.find(({ receipt }) => (receipt.gates ?? []).some((gate) => Array.isArray(gate.files)));
  if (!integration) throw new Error("no lane receipt carries an integration partition");
  const integrationGate = integration.receipt.gates.find((gate) => Array.isArray(gate.files));
  const ui = receipts.find(({ receipt }) => receipt.lane === "ui") ?? receipts[0];
  const uiLane = ui.receipt.lane;
  const integrationLane = integration.receipt.lane;
  const otherLanes = receipts
    .filter(({ receipt }) => receipt.lane !== integrationLane && (receipt.gates ?? []).some((gate) => Array.isArray(gate.files)))
    .map(({ receipt }) => receipt.lane);
  const withCases = receipts.find(({ receipt }) => (receipt.cases ?? []).length > 0);
  const withCaptures = receipts.find(({ receipt }) => (receipt.captures ?? []).length > 0);
  const controls = [
    { name: "valid", fault: "none", expect: "accepted", mutate: mutateNothing },
    { name: "missing-worker", fault: "the ui worker receipt and its event artifact are absent", expect: "rejected", error: /missing receipt for lane ui/u, mutate: (dir) => dropWorker(dir, index, uiLane) },
    { name: "failed-worker", fault: "a worker receipt records a failed gate and failed producer state", expect: "rejected", error: /receipt state is failed|exited 1/u, mutate: (dir) => failWorker(dir, index, uiLane) },
    { name: "revision-mismatch", fault: "a worker receipt was produced on a different revision", expect: "rejected", error: /checkout SHA does not match/u, mutate: (dir) => wrongRevision(dir, index, uiLane) },
    { name: "source-drift", fault: "the checked-out source changed during lane execution", expect: "rejected", error: /source changed during execution/u, mutate: (dir) => driftSource(dir, index, uiLane) },
    { name: "incomplete-inventory", fault: "an integration lane receipt drops one of its assigned files", expect: "rejected", error: /file inventory does not match its partition|inventory is missing/u, mutate: (dir) => dropPartitionFile(dir, index, integrationLane) },
    { name: "duplicate-coverage", fault: "two partitions claim the same integration file", expect: "rejected", error: /executed by more than one partition/u, mutate: (dir) => otherLanes.forEach((lane) => duplicatePartitionFile(dir, index, lane, integrationGate.files[0])) },
    { name: "corrupt-events", fault: "the lane event artifact no longer matches its receipt digest", expect: "rejected", error: /event inventory count .* does not match|event inventory digest does not match/u, mutate: (dir) => corruptEvents(dir, index, uiLane) },
    { name: "partial-rerun", fault: "a receipt comes from an earlier workflow attempt", expect: "rejected", error: /plan digest does not match|runAttempt does not match/u, mutate: (dir) => nextAttempt(dir, index, uiLane) },
    { name: "skipped-job", fault: "GitHub reports the producing job as canceled", expect: "rejected", error: /job outcome for head-gates is cancelled/u, mutate: mutateNothing, outcomes: JSON.stringify({ "head-gates": "cancelled" }) },
    { name: "wrong-script", fault: "a receipt advertises a different command for a required gate", expect: "rejected", error: /script does not match the plan/u, mutate: (dir) => wrongScript(dir, index, uiLane) },
    { name: "declared-only-inventory", fault: "the receipt keeps planned files but its digest-consistent event stream is empty", expect: "rejected", error: /observed files do not match|observed test events/u, mutate: (dir) => emptyObservedInventory(dir, index, integrationLane) },
    { name: "blocked-gate", fault: "a later core gate is recorded as blocked, not failed", expect: "rejected", error: /did not run|receipt state is failed/u, mutate: (dir) => blockedGate(dir, index, "core") },
    { name: "missing-case", fault: "a required declared case artifact is removed from the producing lane", expect: "rejected", error: /declared cases file is missing/u, mutate: (dir) => dropDeclared(dir, index, (withCases?.receipt.lane ?? integrationLane), "cases") },
    { name: "missing-capture", fault: "a required UI capture is removed while other captures remain", expect: "rejected", error: /declared captures file is missing/u, mutate: (dir) => dropDeclared(dir, index, (withCaptures?.receipt.lane ?? uiLane), "captures") },
  ];
  if (controls.length > MAX_CONTROLS) throw new Error(`fault-control inventory exceeds its bound of ${MAX_CONTROLS}`);
  return controls;
}

function runCollector({ root, receipts, out, environment, outcomes }) {
  const collector = join(root, "scripts", "verification-collect.mjs");
  const args = [collector, "--scope", "head", "--receipts", receipts, "--out", out, "--outcomes", outcomes ?? JSON.stringify({ "head-gates": "success" })];
  try {
    return { status: 0, stderr: "", stdout: execFileSync(process.execPath, args, { cwd: root, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: COLLECTOR_TIMEOUT_MS }) };
  } catch (error) {
    return { status: error.status ?? 2, stderr: error.stderr ?? String(error), stdout: error.stdout ?? "" };
  }
}

function retainedEvidence(out) {
  const manifest = join(out, "result.json");
  if (!existsSync(manifest)) return { manifest: false, exitCode: null, error: null, logs: 0 };
  const parsed = JSON.parse(readFileSync(manifest, "utf8"));
  return {
    manifest: true,
    exitCode: parsed.exitCode,
    error: parsed.error ?? null,
    logs: existsSync(join(out, "gates")) ? readdirSync(join(out, "gates")).length : 0,
  };
}

function acceptanceProblems(run, retained) {
  if (run.status !== 0) return [`expected the collector to accept this evidence, exit ${run.status}: ${run.stderr.trim()}`];
  return retained.exitCode === 0 ? [] : [`accepted evidence recorded exitCode ${retained.exitCode}`];
}

function rejectionProblems(control, run, retained) {
  const problems = [];
  if (run.status === 0) problems.push("the collector accepted invalid evidence");
  if (!retained.manifest) problems.push("the collector did not retain a result manifest");
  if (!(retained.exitCode > 0)) problems.push("the retained manifest does not record the rejection");
  if (!retained.error) problems.push("the retained manifest has no failure reason");
  if (control.error && !control.error.test(retained.error ?? "")) problems.push(`unexpected rejection reason: ${retained.error}`);
  if (retained.logs === 0) problems.push("the collector did not retain gate logs");
  return problems;
}

function evaluateControl({ control, root, source, out, environment }) {
  const work = join(out, control.name, "receipts");
  const scope = join(out, control.name, "scope");
  rmSync(join(out, control.name), { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  for (const name of readdirSync(source)) cpSync(join(source, name), join(work, name), { recursive: true, dereference: false });
  control.mutate(work);
  const run = runCollector({ root, receipts: work, out: scope, environment, outcomes: control.outcomes });
  const retained = retainedEvidence(scope);
  const problems = control.expect === "accepted" ? acceptanceProblems(run, retained) : rejectionProblems(control, run, retained);
  return { control: control.name, fault: control.fault, expected: control.expect, collectorExit: run.status, retained, problems };
}

function writeReport(out, payload) {
  writeFileSync(join(out, "report.json"), `${JSON.stringify(payload, null, 2)}\n`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const source = resolve(root, options.receipts);
  const reportOut = resolve(options.out);
  const out = reportOut;
  mkdirSync(reportOut, { recursive: true });
  const receipts = readReceipts(source);
  const index = new Map(receipts.map(({ path, receipt }) => [receipt.lane, relative(source, path)]));
  const identity = evidenceIdentity(receipts);
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const dispatchErrors = verifyEvidenceDispatch(identity, checkout);
  if (dispatchErrors.length) throw new Error(dispatchErrors.join("; "));
  const environment = collectorEnvironment(identity);
  const requiredGateIds = REQUIRED_GATES.map(([id]) => id);
  const results = controlList(receipts, index).map((control) => {
    const result = evaluateControl({ control, root, source, out, environment });
    process.stdout.write(`[fault-controls] ${control.name}: ${result.problems.length ? "FAILED" : "as expected"} (collector exit ${result.collectorExit}, manifest exit ${result.retained.exitCode ?? "none"}, ${result.retained.logs} log(s))\n`);
    return result;
  });
  const validScope = join(out, "valid", "scope");
  const validManifest = JSON.parse(readFileSync(join(validScope, "result.json"), "utf8"));
  const manifestEvents = readFileSync(join(validScope, "gates", "node-test-events.jsonl"), "utf8")
    .split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
  const consumerProblems = collectedEvidenceErrors({
    verification: { ...validManifest, manifestPath: join(validScope, "result.json") }, testEvents: manifestEvents, root, scope: "head",
    runId: String(identity.runId), runAttempt: String(identity.runAttempt), headSha: identity.eventSha, requiredGateIds, manifestRoot: validScope,
  });
  if (consumerProblems.length) results.push({ control: "acceptance-consumer", fault: "the accepted scope is handed to the real consumer contract", expected: "accepted", collectorExit: null, retained: {}, problems: consumerProblems });
  const invalidConsumer = collectedEvidenceErrors({
    verification: { ...validManifest, manifestPath: join(validScope, "result.json"), distributed: undefined }, testEvents: manifestEvents, root, scope: "head",
    runId: String(identity.runId), runAttempt: String(identity.runAttempt), headSha: identity.eventSha, requiredGateIds, manifestRoot: validScope,
  });
  if (invalidConsumer.length === 0) results.push({ control: "consumer-rejects-stale", fault: "the consumer sees a manifest without distributed identity", expected: "rejected", collectorExit: null, retained: {}, problems: ["the consumer accepted evidence without a distributed collector identity"] });
  const failed = results.filter((result) => result.problems.length > 0);
  writeReport(reportOut, {
    kind: "verification-fault-controls",
    revision: checkout,
    evidenceRun: identity.runId,
    evidenceAttempt: identity.runAttempt,
    planDigest: validManifest.distributed?.plan?.digest ?? null,
    consumerAccepted: consumerProblems.length === 0,
    consumerRejectedStale: invalidConsumer.length > 0,
    controls: results,
    passed: failed.length === 0,
  });
  if (failed.length) {
    process.stderr.write(`${failed.length} fault control(s) did not fail closed as required\n`);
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
