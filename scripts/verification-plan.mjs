#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { REQUIRED_GATES } from "./verify-release.mjs";

export const PLAN_VERSION = 1;
export const RECEIPT_VERSION = 1;
export const RECEIPT_KIND = "bifrost-verification-receipt";
export const SCOPES = ["head", "merge"];
export const INTEGRATION_PARTITIONS = 2;
export const INTEGRATION_GATE = "pinned-pi-integration";
export const WEIGHTS_PATH = join("docs", "ci", "integration-shard-weights.json");
const SHA = /^[a-f0-9]{40}$/u;
const POSITIVE_ID = /^[1-9][0-9]*$/u;
// Head scope covers every event that produces a candidate revision; only a
// proposed merge needs pull-request identity.
const HEAD_EVENTS = ["pull_request", "push", "schedule", "workflow_dispatch"];
const BINDING_FIELDS = ["scope", "repository", "runId", "runAttempt", "event", "eventSha", "baseSha", "headSha"];

/** Stable JSON so the same plan and receipt always hash to the same digest. */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function digestOf(value) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

/** The one integration-file discovery authority. Helpers are not tests. */
export function discoverIntegrationFiles(root) {
  const listed = execFileSync("git", ["ls-files", "-z", "--", "tests/integration"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(Boolean).filter((file) => file.endsWith(".test.mjs")).sort();
  if (listed.length === 0) throw new Error("No integration test files were discovered; refusing to build an empty plan.");
  return [...new Set(listed)];
}

/** Optional measured weights. Absent or invalid weights mean an even stable split. */
export function loadIntegrationWeights(root, files) {
  const path = join(root, WEIGHTS_PATH);
  if (!existsSync(path)) return { source: "stable-sorted-round-robin", weights: null };
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); }
  catch { return { source: "stable-sorted-round-robin", weights: null }; }
  const weights = parsed?.files;
  const valid = weights && typeof weights === "object" && files.every((file) => Number.isFinite(weights[file]) && weights[file] > 0);
  return valid
    ? { source: "measured-file-durations", weights }
    : { source: "stable-sorted-round-robin", weights: null };
}

function evenSplit(files, shards) {
  [...files].sort().forEach((file, index) => {
    const shard = shards[index % shards.length];
    shard.files.push(file);
    shard.load += 1;
  });
}

function weightedSplit(files, shards, weights) {
  const ordered = [...files].sort((left, right) => (weights[right] ?? 1) - (weights[left] ?? 1) || left.localeCompare(right));
  for (const file of ordered) {
    const shard = shards.reduce((best, candidate) => (candidate.load < best.load ? candidate : best));
    shard.files.push(file);
    shard.load += weights[file] ?? 1;
  }
}

/** Deterministic, disjoint, exhaustive: every discovered file lands in exactly one shard. */
export function partitionIntegrationFiles(files, { partitions = INTEGRATION_PARTITIONS, weights = null } = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new Error("Integration partitions require a nonempty file inventory.");
  if (new Set(files).size !== files.length) throw new Error("Integration file inventory contains duplicates.");
  if (!Number.isInteger(partitions) || partitions < 1) throw new Error("Integration partition count must be a positive integer.");
  const shards = Array.from({ length: partitions }, () => ({ files: [], load: 0 }));
  if (weights) weightedSplit(files, shards, weights);
  else evenSplit(files, shards);
  return shards.map((shard) => {
    shard.files.sort();
    return { files: shard.files, load: Number(shard.load.toFixed(3)) };
  });
}

function revisionErrors(input) {
  const errors = [];
  for (const field of ["eventSha", "baseSha", "headSha"]) {
    if (typeof input?.[field] !== "string" || !SHA.test(input[field])) errors.push(`${field} must be a full commit SHA`);
  }
  return errors;
}

function scopeErrors(input) {
  const errors = [];
  if (!SCOPES.includes(input?.scope)) errors.push("scope must be head or merge");
  if (!HEAD_EVENTS.includes(input?.eventName)) errors.push(`event must be one of ${HEAD_EVENTS.join(", ")}`);
  if (input?.scope === "head" && input?.eventSha !== input?.headSha) errors.push("head scope must check out the event head");
  if (input?.scope === "merge" && typeof input?.eventSha === "string" && input.eventSha === input.headSha) {
    errors.push("merge scope must check out the proposed merge commit");
  }
  if (input?.scope === "merge" && input?.eventName !== "pull_request") errors.push("merge scope requires a pull_request event");
  return errors;
}

function workflowErrors(input) {
  const errors = [];
  if (typeof input?.repository !== "string" || !/^[^/\s]+\/[^/\s]+$/u.test(input.repository)) errors.push("repository must be owner/name");
  for (const field of ["runId", "runAttempt"]) {
    if (typeof input?.[field] !== "string" || !POSITIVE_ID.test(input[field])) errors.push(`${field} must be a positive decimal ID`);
  }
  if (typeof input?.job !== "string" || input.job.length === 0) errors.push("job must name the producing workflow job");
  return errors;
}

export function gateJobForScope(scope) {
  if (!SCOPES.includes(scope)) throw new Error(`Unknown verification scope: ${scope}`);
  return scope === "merge" ? "merge-gates" : "head-gates";
}

function laneGate(gateId, files) {
  const gate = REQUIRED_GATES.find(([id]) => id === gateId);
  if (!gate) throw new Error(`Unknown required gate: ${gateId}`);
  return { id: gate[0], script: gate[1], ...(files ? { files: [...files].sort() } : {}) };
}

function buildLanes({ job, shards }) {
  const lane = (id, gates) => ({ id, job, preflight: true, gates });
  return [
    lane("core", ["typecheck", "unit", "router-build"].map((id) => laneGate(id))),
    ...shards.map((shard) => lane(shard.id, [laneGate(INTEGRATION_GATE, shard.files)])),
    lane("ui", [laneGate("pinned-pi-ui")]),
    lane("reliability-ui", [laneGate("pinned-pi-reliability-ui")]),
  ];
}

/**
 * Immutable expected inventory for one scope. It is derived from the required
 * gate authority and stable discovery, never from a candidate artifact.
 */
export function buildExecutionPlan(input) {
  const errors = [...revisionErrors(input), ...scopeErrors(input), ...workflowErrors(input)];
  if (errors.length) throw new Error(`Invalid execution plan: ${errors.join("; ")}`);
  const files = [...input.integrationFiles].sort();
  const weights = input.integrationWeights ?? null;
  const partitions = partitionIntegrationFiles(files, { partitions: input.partitions ?? INTEGRATION_PARTITIONS, weights })
    .map((partition, index) => ({ id: `integration-${String.fromCharCode(97 + index)}`, ...partition }));
  const plan = {
    version: PLAN_VERSION,
    scope: input.scope,
    repository: input.repository,
    runId: input.runId,
    runAttempt: input.runAttempt,
    event: input.eventName,
    eventSha: input.eventSha,
    baseSha: input.baseSha,
    headSha: input.headSha,
    job: input.job,
    gateInventory: REQUIRED_GATES.map(([id, script]) => ({ id, script })),
    integration: {
      gate: INTEGRATION_GATE,
      strategy: weights ? "measured-file-durations" : "stable-sorted-round-robin",
      files,
      partitions,
    },
    lanes: buildLanes({ job: input.job, shards: partitions }),
  };
  return { ...plan, digest: digestOf(plan) };
}

/** Build the plan from event identity only; never from a candidate artifact. */
export function planFromEnvironment({ scope, root, env = process.env, integrationFiles, integrationWeights } = {}) {
  const files = integrationFiles ?? discoverIntegrationFiles(root);
  const weights = integrationWeights ?? loadIntegrationWeights(root, files);
  return buildExecutionPlan({
    scope,
    repository: env.GITHUB_REPOSITORY,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    eventName: env.GITHUB_EVENT_NAME,
    eventSha: env.BIFROST_GATE_EVENT_SHA,
    baseSha: env.BIFROST_GATE_BASE_SHA,
    headSha: env.BIFROST_GATE_HEAD_SHA,
    job: gateJobForScope(scope),
    integrationFiles: files,
    integrationWeights: weights.weights,
  });
}

export function laneByName(plan, laneId) {
  return plan.lanes.find((lane) => lane.id === laneId);
}

function bindingErrors(receipt, plan) {
  const binding = receipt?.plan ?? {};
  const errors = [];
  if (receipt?.kind !== RECEIPT_KIND) errors.push("receipt kind is not a verification receipt");
  if (receipt?.version !== RECEIPT_VERSION) errors.push("receipt version is unsupported");
  if (binding.digest !== plan.digest) errors.push("receipt plan digest does not match the expected plan");
  for (const field of BINDING_FIELDS) {
    if (binding[field] !== plan[field]) errors.push(`receipt ${field} does not match this plan`);
  }
  return errors;
}

/** Collect the failed checks without a branch per condition. */
function failedChecks(checks) {
  return checks.filter(([passed]) => !passed).map(([, message]) => message);
}

function parentsMatch(plan, parents) {
  return plan.scope !== "merge" || (parents.length === 2 && parents[0] === plan.baseSha && parents[1] === plan.headSha);
}

/** Reporter events may carry absolute paths; plans always use repo-relative files. */
export function reportedFile(file, root) {
  if (typeof file !== "string" || !root) return typeof file === "string" ? file : null;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

/** Completed test files come from real reporter events, never from argv. */
export function executedFiles(events = [], root) {
  return [...new Set(events.map((event) => reportedFile(event?.file, root)).filter(Boolean))].sort();
}

const isDigest = (value) => typeof value === "string" && value.length === 64;
const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
const isCount = (value) => Number.isInteger(value) && value >= 0;
const absentOrEqual = (observed, actual) => observed === undefined || observed === actual;

function toolchainErrors(toolchain, observed = {}) {
  return failedChecks([
    [isNonEmptyString(toolchain.node), "receipt Node identity is missing"],
    [isDigest(toolchain.lockfile), "receipt lockfile identity is missing"],
    [absentOrEqual(observed.node, toolchain.node), "receipt Node version does not match the collector toolchain"],
    [absentOrEqual(observed.lockfile, toolchain.lockfile), "receipt lockfile does not match the collector checkout"],
  ]);
}

function checkoutErrors(receipt, plan, observed = {}) {
  const checkout = receipt?.checkout ?? {};
  const parents = Array.isArray(checkout.parents) ? checkout.parents : [];
  const clean = checkout.workingTreeCleanAtStart === true && checkout.workingTreeCleanAtEnd === true;
  return [
    ...failedChecks([
      [checkout.sha === plan.eventSha, "receipt checkout SHA does not match the expected revision"],
      [parentsMatch(plan, parents), "receipt checkout parents do not match the event base and head"],
      [clean, "receipt checkout was not clean at both ends"],
      [isDigest(checkout.sourceHashStart), "receipt source hash is missing"],
      [checkout.sourceHashStart === checkout.sourceHashEnd, "receipt source changed during execution"],
      [absentOrEqual(observed.sourceHash, checkout.sourceHashStart), "receipt source hash does not match the collector checkout"],
    ]),
    ...toolchainErrors(receipt?.toolchain ?? {}, observed),
  ];
}

function gateErrors(gate, expected) {
  if (gate.blocked === true) return [`gate ${gate.id} did not run: ${gate.reason ?? "blocked after an earlier failure"}`];
  return failedChecks([
    [gate.exitCode === 0, `gate ${gate.id} exited ${gate.exitCode}`],
    [isNonEmptyString(gate.script) && gate.script === expected.script, `gate ${gate.id} script does not match the plan`],
    [isNonEmptyString(gate.log), `gate ${gate.id} has no bounded log`],
    [isCount(gate.testEventCount), `gate ${gate.id} has no test-event count`],
  ]);
}

/** The event artifact is referenced and digested, never trusted by name alone. */
function eventInventoryErrors(receipt, lane) {
  const events = receipt?.events ?? {};
  const expectedFile = `events-${lane.id}.jsonl`;
  return failedChecks([
    [events.file === expectedFile, "receipt event inventory does not name its own lane artifact"],
    [Number.isInteger(events.count) && events.count >= 0, "receipt event count is missing"],
    [typeof events.digest === "string" && events.digest.length === 64, "receipt event digest is missing"],
  ]);
}

function gateInventoryErrors(receipt, lane) {
  const gates = Array.isArray(receipt?.gates) ? receipt.gates : [];
  const expected = lane.gates.map((gate) => gate.id);
  const exact = gates.length === expected.length && gates.every((gate, index) => gate.id === expected[index]);
  if (!exact) return [`receipt gates must be exactly: ${expected.join(", ")}`];
  return gates.flatMap((gate, index) => gateErrors(gate, lane.gates[index]));
}

function sameFileSet(left, right) {
  const expected = new Set(right);
  return left.length === right.length && left.every((file) => expected.has(file));
}

function partitionErrors(receipt, lane) {
  const expected = lane.gates.find((gate) => Array.isArray(gate.files));
  if (!expected) return [];
  const gate = (receipt?.gates ?? []).find((candidate) => candidate.id === expected.id);
  const planned = gate?.files;
  if (!Array.isArray(planned)) return [`gate ${expected.id} receipt has no executed file inventory`];
  const unique = new Set(planned).size === planned.length;
  const declaredMatch = sameFileSet(planned, expected.files);
  const observed = gate.observedFiles;
  return failedChecks([
    [unique, `gate ${expected.id} receipt duplicates a file`],
    [declaredMatch, `gate ${expected.id} receipt file inventory does not match its partition`],
    [Array.isArray(observed), `gate ${expected.id} receipt has no observed file inventory`],
    [Array.isArray(observed) && sameFileSet(observed, expected.files), `gate ${expected.id} observed files do not match its partition`],
  ]);
}

function producerErrors(receipt, lane, outcomes) {
  const producer = receipt?.producer ?? {};
  return failedChecks([
    [producer.job === lane.job, "receipt producer job does not match the plan lane job"],
    [producer.outcome === "success", `receipt producer outcome is ${producer.outcome ?? "missing"}`],
    [receipt?.state === "completed", `receipt state is ${receipt?.state ?? "missing"}`],
    [receipt?.exitCode === 0, `receipt exit code is ${receipt?.exitCode ?? "missing"}`],
    [receipt?.preflight?.passed === true, "receipt preflight did not pass on this worker"],
    [outcomes[lane.job] === "success", `GitHub job outcome for ${lane.job} is ${outcomes[lane.job] ?? "missing"}`],
  ]);
}

/** Validate one worker receipt against the expected plan and its GitHub job outcome. */
export function validateReceipt({ receipt, plan, laneId, outcomes = {}, observed = {} }) {
  const lane = laneByName(plan, laneId);
  if (!lane) return [`lane ${laneId} is not part of this plan`];
  const errors = [...bindingErrors(receipt, plan)];
  if (receipt?.lane !== lane.id) errors.push("receipt lane does not match its artifact name");
  return [
    ...errors,
    ...checkoutErrors(receipt, plan, observed),
    ...producerErrors(receipt, lane, outcomes),
    ...eventInventoryErrors(receipt, lane),
    ...gateInventoryErrors(receipt, lane),
    ...partitionErrors(receipt, lane),
  ];
}

function gateLogText(gate, lane) {
  return `===== lane ${lane} gate ${gate.id} =====\n${gate.log}`;
}

function mergedGate(receipts, gateId, required, logPath) {
  const entries = receipts.flatMap(({ receipt, lane }) => receipt.gates
    .filter((gate) => gate.id === gateId).map((gate) => ({ gate, lane })));
  const started = entries.map(({ gate }) => gate.startedAt).filter(Boolean).sort()[0] ?? null;
  const ended = entries.map(({ gate }) => gate.endedAt).filter(Boolean).sort().at(-1) ?? null;
  return {
    id: gateId,
    script: required[1],
    exitCode: entries.length > 0 && entries.every(({ gate }) => gate.exitCode === 0) ? 0 : 1,
    startedAt: started,
    endedAt: ended,
    logPath,
    partitions: entries.map(({ gate, lane }) => ({
      lane,
      ...(Array.isArray(gate.files) ? { files: gate.files } : {}),
      exitCode: gate.exitCode,
      durationMs: gate.durationMs ?? null,
    })),
  };
}

function preflightRecord(receipts, logPath) {
  const started = receipts.map(({ receipt }) => receipt.producer?.startedAt).filter(Boolean).sort()[0] ?? null;
  const ended = receipts.map(({ receipt }) => receipt.producer?.endedAt).filter(Boolean).sort().at(-1) ?? null;
  // An empty inventory must never read as a passed preflight.
  const passed = receipts.length > 0 && receipts.every(({ receipt }) => receipt.preflight?.passed === true);
  return {
    id: "preflight",
    script: null,
    exitCode: passed ? 0 : 1,
    startedAt: started,
    endedAt: ended,
    logPath,
    workers: receipts.map(({ receipt, lane }) => ({
      lane,
      passed: receipt.preflight?.passed === true,
      output: receipt.preflight?.output ?? null,
    })),
  };
}

function inventoryErrors(plan, receipts) {
  if (receipts.length === 0) return ["no worker receipts were supplied"];
  const errors = [];
  const lanes = receipts.map(({ lane }) => lane);
  if (new Set(lanes).size !== lanes.length) errors.push("duplicate worker receipts for one lane");
  for (const lane of plan.lanes) {
    if (!lanes.includes(lane.id)) errors.push(`missing receipt for lane ${lane.id}`);
  }
  for (const lane of lanes) {
    if (!laneByName(plan, lane)) errors.push(`foreign-scope receipt from lane ${lane}`);
  }
  return [...errors, ...partitionCoverageErrors(plan, receipts)];
}

function partitionCoverageErrors(plan, receipts) {
  const executed = receipts.flatMap(({ receipt }) => (receipt.gates ?? []).flatMap((gate) => gate.files ?? []));
  if (new Set(executed).size !== executed.length) return ["an integration file was executed by more than one partition"];
  const expected = new Set(plan.integration.files);
  const missing = plan.integration.files.filter((file) => !executed.includes(file));
  const unexpected = executed.filter((file) => !expected.has(file));
  const errors = [];
  if (missing.length) errors.push(`integration inventory is missing: ${missing.join(", ")}`);
  if (unexpected.length) errors.push(`integration inventory has unexpected files: ${unexpected.join(", ")}`);
  return errors;
}

function scopeEvidence(receipts, gates) {
  const ordered = receipts;
  return {
    logs: gates.map((gate) => {
      const entries = ordered.flatMap(({ receipt, lane }) => (receipt.gates ?? [])
        .filter((candidate) => candidate.id === gate.id).map((candidate) => ({ gate: candidate, lane })));
      const text = gate.id === "preflight"
        ? ordered.map(({ receipt, lane }) => `===== lane ${lane} preflight =====\n${receipt.preflight?.output ?? ""}\n`).join("")
        : entries.map(({ gate: entry, lane }) => gateLogText(entry, lane)).join("");
      return { id: gate.id, logPath: gate.logPath, text };
    }),
    testEvents: ordered.flatMap(({ testEvents }) => testEvents ?? []),
    network: ordered.flatMap(({ receipt }) => (receipt.gates ?? [])
      .filter((gate) => typeof gate.networkViolations === "string" && gate.networkViolations.length > 0)
      .map((gate) => ({ script: gate.script, text: gate.networkViolations }))),
  };
}

function orderedReceipts(plan, receipts) {
  const laneIndex = (lane) => plan.lanes.findIndex((candidate) => candidate.id === lane);
  return [...receipts].sort((left, right) => laneIndex(left.lane) - laneIndex(right.lane));
}

function distributedBlock(plan, receipts, errors) {
  return {
    plan: { version: plan.version, digest: plan.digest, scope: plan.scope, strategy: plan.integration.strategy, lanes: plan.lanes.map((lane) => lane.id) },
    receipts: receipts.map(({ receipt, lane, digest }) => ({
      lane,
      job: receipt.producer?.job ?? null,
      outcome: receipt.producer?.outcome ?? null,
      runId: receipt.plan?.runId ?? null,
      runAttempt: receipt.plan?.runAttempt ?? null,
      sourceHash: receipt.checkout?.sourceHashStart ?? null,
      digest: digest ?? digestOf(receipt),
    })),
    integrationPartitions: plan.integration.partitions.map(({ id, files, load }) => ({ lane: id, files, load })),
    ...(errors.length ? { errors } : {}),
  };
}

function proposedMergeBlock(plan, errors, clean) {
  if (plan.scope !== "merge") return {};
  return {
    proposedMerge: {
      eventName: plan.event,
      eventSha: plan.eventSha,
      baseSha: plan.baseSha,
      headSha: plan.headSha,
      checkoutSha: plan.eventSha,
      parents: [plan.baseSha, plan.headSha],
      runId: plan.runId,
      runAttempt: plan.runAttempt,
      status: clean ? "passed" : "failed",
      errors,
    },
  };
}

/**
 * Fail-closed scope collector. Returns the existing version-1 manifest shape so
 * report and journey consumers stay unchanged, plus a distributed evidence block.
 * `evidence` holds the artifacts the caller must persist before publishing.
 */
function resolvedLogPath(logPathFor, runId) {
  return logPathFor ?? ((gateId) => `screenshots/verification/${runId}/gates/${gateId}.log`);
}

function manifestGates(ordered, logPath) {
  return [
    preflightRecord(ordered, logPath("preflight")),
    ...REQUIRED_GATES.map((required) => mergedGate(ordered, required[0], required, logPath(required[0]))),
  ];
}

function observedSourceHash(observed, ordered) {
  return observed.sourceHash ?? ordered[0]?.receipt.checkout?.sourceHashStart ?? null;
}

function collectorIdentity(plan, observed, evidence, sourceHash) {
  return {
    runId: plan.runId,
    runAttempt: plan.runAttempt,
    sourceHash,
    node: observed.node ?? null,
    lockfile: observed.lockfile ?? null,
    eventDigest: digestOf(evidence.testEvents),
  };
}

export function collectScope({ plan, receipts, outcomes = {}, logPathFor, observed = {} }) {
  const errors = inventoryErrors(plan, receipts);
  for (const { receipt, lane } of receipts) {
    for (const error of validateReceipt({ receipt, plan, laneId: lane, outcomes, observed })) errors.push(`${lane}: ${error}`);
  }
  const logPath = resolvedLogPath(logPathFor, plan.runId);
  const ordered = orderedReceipts(plan, receipts);
  const gates = manifestGates(ordered, logPath);
  const clean = errors.length === 0;
  const exitCode = clean && gates.every((gate) => gate.exitCode === 0) ? 0 : 1;
  const evidence = scopeEvidence(ordered, gates);
  const sourceHash = observedSourceHash(observed, ordered);
  const manifest = {
    version: 1,
    headSha: plan.eventSha,
    headShaAtEnd: plan.eventSha,
    // These flags report what the collector observed, not what a worker claims.
    workingTreeCleanAtStart: observed.clean ?? true,
    workingTreeCleanAtEnd: observed.clean ?? true,
    revisionChangedDuringRun: false,
    sourceHashAtStart: sourceHash,
    sourceHashAtEnd: sourceHash,
    sourceChangedDuringRun: false,
    ...proposedMergeBlock(plan, errors, clean),
    startedAt: gates[0].startedAt,
    endedAt: gates[0].endedAt,
    exitCode,
    ...(clean ? {} : { error: errors.join("; ") }),
    gates,
    distributed: {
      ...distributedBlock(plan, ordered, errors),
      collector: collectorIdentity(plan, observed, evidence, sourceHash),
    },
  };
  return { manifest, errors, evidence };
}
