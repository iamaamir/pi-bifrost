#!/usr/bin/env node
/**
 * Required terminal verdict for distributed verification.
 *
 * The dependency conclusions alone cannot distinguish this attempt from an
 * earlier one: a job-only rerun can reuse successful dependencies. This check
 * requires this attempt's own collected manifests for every PR scope and
 * applies the same handoff contract acceptance uses.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { collectedEvidenceErrors, readCollectedTestEvents } from "./acceptance.mjs";
import { planFromEnvironment } from "./verification-plan.mjs";
import { REQUIRED_GATES, git } from "./verify-release.mjs";

function parseArgs(argv) {
  const values = {};
  const flags = { "--head": "head", "--merge": "merge", "--head-root": "headRoot", "--merge-root": "mergeRoot" };
  for (let index = 0; index < argv.length; index += 1) {
    const key = flags[argv[index]];
    if (!key) throw new Error(`Unknown verdict flag: ${argv[index]}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`${argv[index - 1]} requires a value`);
    values[key] = value;
  }
  if (!values.head) throw new Error("verification-verdict requires --head and, for pull requests, --merge");
  return values;
}

function readManifest(path) {
  const file = resolve(path);
  if (!existsSync(file)) throw new Error(`manifest is missing: ${path}`);
  let manifest;
  try { manifest = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { throw new Error(`verification manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`); }
  return { manifest, dir: dirname(file), file };
}

function recomputeExpectedPlan(scope, checkoutRoot, sha) {
  const env = {
    ...process.env,
    BIFROST_GATE_SCOPE: scope,
    BIFROST_GATE_EVENT_SHA: scope === "merge" ? sha : (process.env.BIFROST_GATE_HEAD_SHA ?? sha),
    BIFROST_GATE_HEAD_SHA: scope === "merge" ? (process.env.BIFROST_GATE_HEAD_SHA ?? sha) : sha,
  };
  if (scope === "merge") {
    // Bind the recomputation to the base tip inside the immutable merge
    // commit, not the payload base which can go stale mid-run.
    try { env.BIFROST_GATE_BASE_SHA = git(checkoutRoot, ["rev-parse", "HEAD^1"]); } catch { /* keep payload base; plan errors will surface */ }
  }
  try { return { plan: planFromEnvironment({ scope, root: checkoutRoot, env }), error: null }; }
  catch (error) { return { plan: null, error: error instanceof Error ? error.message : String(error) }; }
}

function expectedPlanErrors(manifest, expectedPlan) {
  const plan = manifest?.distributed?.plan && typeof manifest.distributed.plan === "object" ? manifest.distributed.plan : {};
  const errors = [];
  if (plan.digest !== expectedPlan.digest) errors.push("distributed plan digest does not match the recomputed plan");
  const expectedLanes = expectedPlan.lanes.map((lane) => lane.id);
  if (!sameStrings(Array.isArray(plan.lanes) ? plan.lanes : [], expectedLanes)) errors.push("distributed plan lanes do not match the recomputed plan");
  return errors;
}

function scopeErrors({ manifest, dir, file, checkoutRoot, scope, requiredGateIds, runId, runAttempt, sha, repository }) {
  const testEvents = readCollectedTestEvents(join(dir, "result.json"));
  const errors = collectedEvidenceErrors({
    verification: { ...manifest, manifestPath: file }, testEvents, root: checkoutRoot, scope, runId, runAttempt,
    headSha: scope === "head" ? sha : manifest.proposedMerge?.checkoutSha,
    requiredGateIds, manifestRoot: dir, repository,
  });
  if (manifest.version !== 1) errors.push("collected verification version is not 1");
  if (!Array.isArray(manifest.gates)) errors.push("collected verification gates are not an array");
  const { plan: expectedPlan, error: planError } = recomputeExpectedPlan(scope, checkoutRoot, sha);
  if (expectedPlan) errors.push(...expectedPlanErrors(manifest, expectedPlan));
  else errors.push(`cannot recompute expected plan from checkout: ${planError}`);
  errors.push(...producerRecheckErrors(manifest, { scope, runId, runAttempt, repository }, expectedPlan));
  errors.push(...integrationPartitionErrors(manifest, expectedPlan));
  if (scope === "merge") errors.push(...proposedMergeErrors(manifest, { runId, runAttempt, eventSha: sha, checkoutSha: sha }, checkoutRoot));
  return errors;
}

function isNonEmptyString(value) { return typeof value === "string" && value.length > 0; }
function isSha256(value) { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }

function producerLaneErrors(laneId, receipt, verification, { scope, runId, runAttempt }) {
  const expectedJob = scope === "merge" ? "merge-gates" : "head-gates";
  const expectedArtifact = `${scope}-receipt-${laneId}`;
  const checks = [
    [receipt.runId === runId, `lane ${laneId} producer run identity does not match`],
    [receipt.runAttempt === runAttempt, `lane ${laneId} producer attempt does not match`],
    [receipt.job === expectedJob, `lane ${laneId} producer job does not match`],
    [receipt.producerJobName === `${expectedJob} (${laneId})`, `lane ${laneId} producer GitHub job name does not match`],
    [isNonEmptyString(receipt.jobId), `lane ${laneId} has no producer job ID`],
    [receipt.producerOutcome === "success", `lane ${laneId} producer GitHub job did not succeed`],
    [receipt.outcome === "success", `lane ${laneId} producer outcome did not succeed`],
    [isNonEmptyString(receipt.artifactId), `lane ${laneId} has no artifact ID`],
    [receipt.artifactName === expectedArtifact, `lane ${laneId} artifact name does not match`],
    [isNonEmptyString(receipt.artifactDigest), `lane ${laneId} has no artifact digest`],
    [isNonEmptyString(receipt.artifactUrl), `lane ${laneId} has no artifact URL`],
    [receipt.sourceHash === verification.sourceHashAtStart, `lane ${laneId} source hash does not match`],
    [isSha256(receipt.digest), `lane ${laneId} receipt digest is invalid`],
  ];
  return checks.filter(([passed]) => !passed).map(([, message]) => message);
}

function producerPlanErrors(plan, repository) {
  const checks = [
    [plan.version === 1, "distributed plan version is not 1"],
    [isSha256(plan.digest), "distributed plan has invalid digest"],
  ];
  if (repository) checks.push([plan.repository === repository, "distributed plan belongs to another repository"]);
  return checks.filter(([passed]) => !passed).map(([, message]) => message);
}

function producerLaneCoverageErrors(receipts, laneIds, verification, { scope, runId, runAttempt }) {
  const errors = [];
  if (receipts.length !== laneIds.length) errors.push("distributed producer receipt inventory is incomplete");
  for (const laneId of laneIds) {
    const matches = receipts.filter((receipt) => receipt?.lane === laneId);
    if (matches.length !== 1) { errors.push(`distributed producer receipt for lane ${laneId} is missing, duplicate, or malformed`); continue; }
    errors.push(...producerLaneErrors(laneId, matches[0], verification, { scope, runId, runAttempt }));
  }
  const unknown = receipts.filter((receipt) => !receipt || typeof receipt !== "object" || !laneIds.includes(receipt.lane)).length;
  if (unknown > 0) errors.push("distributed producer receipts contain foreign or malformed lanes");
  return errors;
}

function producerRecheckErrors(manifest, { scope, runId, runAttempt, repository }, expectedPlan = null) {
  const distributed = manifest?.distributed;
  const plan = distributed?.plan && typeof distributed.plan === "object" && !Array.isArray(distributed.plan) ? distributed.plan : {};
  const receipts = Array.isArray(distributed?.receipts) ? distributed.receipts : [];
  const laneIds = expectedPlan ? expectedPlan.lanes.map((lane) => lane.id) : (Array.isArray(plan.lanes) ? plan.lanes.filter((lane) => typeof lane === "string") : []);
  const errors = producerPlanErrors(plan, repository);
  if (!Array.isArray(distributed?.receipts)) return [...errors, "distributed producer receipts are missing or malformed"];
  if (!Array.isArray(plan.lanes)) return [...errors, "distributed plan lane inventory is malformed"];
  errors.push(...producerLaneCoverageErrors(receipts, laneIds, manifest, { scope, runId, runAttempt }));
  return errors;
}

function sortedStrings(value) { return Array.isArray(value) ? [...value].sort() : []; }

function sameFileInventory(actual, expected) {
  const sortedActual = sortedStrings(actual);
  const sortedExpected = sortedStrings(expected);
  return sortedActual.length === sortedExpected.length
    && sortedActual.every((file, index) => file === sortedExpected[index])
    && new Set(sortedActual).size === sortedActual.length;
}

function integrationPartitionMatchErrors(expected, actualParts) {
  const matches = actualParts.filter((actual) => actual?.lane === expected?.lane);
  if (matches.length !== 1) return [`integration partition ${expected?.lane ?? "unknown"} is missing, duplicate, or malformed`];
  const errors = [];
  if (matches[0].exitCode !== 0) errors.push(`integration partition ${expected.lane} did not exit successfully`);
  if (matches[0].blocked === true) errors.push(`integration partition ${expected.lane} was blocked`);
  if (!sameFileInventory(matches[0].files, expected.files)) errors.push(`integration partition ${expected.lane} file inventory does not match the plan`);
  return errors;
}

function integrationPartitionErrors(manifest, expectedPlan = null) {
  const distributed = manifest?.distributed ?? {};
  const expectedParts = expectedPlan
    ? expectedPlan.integration.partitions.map((part) => ({ lane: part.id, files: part.files }))
    : (Array.isArray(distributed.integrationPartitions) ? distributed.integrationPartitions : []);
  const integration = Array.isArray(manifest?.gates) ? manifest.gates.find((gate) => gate?.id === "pinned-pi-integration") : undefined;
  const actualParts = Array.isArray(integration?.partitions) ? integration.partitions : [];
  const errors = [];
  if (expectedParts.length === 0) return ["distributed integration partition inventory is missing"];
  if (actualParts.length !== expectedParts.length) errors.push("integration partition count does not match the plan");
  for (const expected of expectedParts) errors.push(...integrationPartitionMatchErrors(expected, actualParts));
  const flattened = actualParts.flatMap((part) => Array.isArray(part?.files) ? part.files : []);
  if (new Set(flattened).size !== flattened.length) errors.push("integration partitions contain duplicate files");
  return errors;
}

function sameStrings(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => value === right[index]);
}

function checkoutParents(checkoutRoot) {
  try { return git(checkoutRoot, ["show", "-s", "--format=%P", "HEAD"]).split(" ").filter(Boolean); }
  catch { return null; }
}

function failedChecks(checks) { return checks.filter(([passed]) => !passed).map(([, message]) => message); }

function proposedMergeErrors(manifest, identity, checkoutRoot) {
  const proposed = manifest.proposedMerge && typeof manifest.proposedMerge === "object" ? manifest.proposedMerge : {};
  const proposedParents = Array.isArray(proposed.parents) ? proposed.parents : [];
  const actualParents = checkoutParents(checkoutRoot);
  // The merge commit's first parent is the base tip GitHub actually used;
  // the payload base can go stale when the base branch moves mid-run.
  const baseSha = actualParents?.[0] ?? process.env.BIFROST_GATE_BASE_SHA ?? process.env.BIFROST_PROPOSED_BASE_SHA;
  const headSha = process.env.BIFROST_GATE_HEAD_SHA ?? process.env.BIFROST_PROPOSED_HEAD_SHA;
  const errors = failedChecks([
    [proposed.status === "passed", "proposed merge qualification did not pass"],
    [proposed.checkoutSha === identity.checkoutSha, "proposed merge manifest belongs to another revision"],
    [proposed.eventSha === identity.eventSha, "proposed merge event revision does not match this run"],
    [proposed.checkoutSha === proposed.eventSha, "proposed merge checkout revision does not match its event revision"],
    [proposed.checkoutSha === manifest.headSha, "proposed merge checkout revision does not match manifest head"],
    [proposed.runId === identity.runId, "proposed merge belongs to another workflow run"],
    [proposed.runAttempt === identity.runAttempt, "proposed merge belongs to another workflow attempt"],
    [proposed.eventName === process.env.GITHUB_EVENT_NAME, "proposed merge event name does not match this run"],
    [Array.isArray(proposed.errors) && proposed.errors.length === 0, "proposed merge records validation errors"],
    [Array.isArray(proposed.parents), "proposed merge has no verified parents"],
    [proposedParents.length === 2, "proposed merge must have exactly two parents"],
    [proposed.baseSha === baseSha, "proposed merge base revision does not match this event"],
    [proposed.headSha === headSha, "proposed merge head revision does not match this event"],
    [sameStrings(proposedParents, [baseSha, headSha]), "proposed merge parents do not match event base and head"],
  ]);
  if (actualParents === null) return [...errors, "actual checkout parents are unavailable"];
  return [...errors, ...failedChecks([[sameStrings(actualParents, proposedParents), "actual checkout parents do not match proposed merge parents"]])];
}

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const requiredGateIds = REQUIRED_GATES.map(([id]) => id);

try {
  const options = parseArgs(process.argv.slice(2));
  const runId = process.env.GITHUB_RUN_ID;
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const repository = process.env.GITHUB_REPOSITORY;
  const sha = process.env.BIFROST_GATE_HEAD_SHA ?? process.env.GITHUB_SHA;
  if (!runId || !runAttempt || !sha || !repository) throw new Error("verification-verdict requires GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_REPOSITORY and the expected head SHA");
  if (process.env.GITHUB_EVENT_NAME === "pull_request" && !options.merge) throw new Error("verification-verdict requires --merge for pull_request events");
  const checkoutRoot = options.headRoot ? resolve(options.headRoot) : root;
  const head = readManifest(options.head);
  const errors = [...scopeErrors({ ...head, checkoutRoot, scope: "head", requiredGateIds, runId, runAttempt, sha, repository })];
  if (options.merge) {
    const mergeSha = process.env.GITHUB_SHA ?? sha;
    const mergeRoot = options.mergeRoot ? resolve(options.mergeRoot) : checkoutRoot;
    errors.push(...scopeErrors({ ...readManifest(options.merge), checkoutRoot: mergeRoot, scope: "merge", requiredGateIds, runId, runAttempt, sha: mergeSha, repository }));
  }
  if (errors.length) {
    for (const error of errors) process.stderr.write(`verification verdict: ${error}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`verification verdict: ${options.merge ? "head and proposed-merge" : "head"} evidence belongs to run ${runId} attempt ${runAttempt} at ${sha}\n`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
