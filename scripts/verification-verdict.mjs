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
import { collectedEvidenceErrors } from "./acceptance.mjs";
import { digestOf } from "./verification-plan.mjs";
import { REQUIRED_GATES } from "./verify-release.mjs";

function parseArgs(argv) {
  const values = {};
  const flags = { "--head": "head", "--merge": "merge" };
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
  return { manifest: JSON.parse(readFileSync(file, "utf8")), dir: dirname(file) };
}

function eventDigestErrors({ manifest, dir }) {
  const collector = manifest.distributed?.collector;
  if (!collector) return ["manifest has no collector identity"];
  const events = join(dir, "gates", "node-test-events.jsonl");
  if (!existsSync(events)) return ["collected event inventory is missing"];
  const parsed = readFileSync(events, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
  return digestOf(parsed) === collector.eventDigest ? [] : ["collected event inventory does not match the manifest digest"];
}

function scopeErrors({ manifest, dir, scope, requiredGateIds, runId, runAttempt, sha }) {
  const errors = collectedEvidenceErrors({
    verification: manifest, testEvents: [], root: root, scope, runId, runAttempt,
    headSha: scope === "head" ? sha : manifest.proposedMerge?.checkoutSha,
    requiredGateIds,
  });
  errors.push(...eventDigestErrors({ manifest, dir }));
  if (scope === "merge") {
    if (manifest.proposedMerge?.status !== "passed") errors.push("proposed merge qualification did not pass");
    if (manifest.proposedMerge?.checkoutSha !== sha) errors.push("proposed merge manifest belongs to another revision");
  }
  return errors;
}

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const requiredGateIds = REQUIRED_GATES.map(([id]) => id);

try {
  const options = parseArgs(process.argv.slice(2));
  const runId = process.env.GITHUB_RUN_ID;
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const sha = process.env.BIFROST_GATE_HEAD_SHA ?? process.env.GITHUB_SHA;
  if (!runId || !runAttempt || !sha) throw new Error("verification-verdict requires GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT and the expected head SHA");
  const head = readManifest(options.head);
  const errors = [...scopeErrors({ ...head, scope: "head", requiredGateIds, runId, runAttempt, sha })];
  if (options.merge) {
    errors.push(...scopeErrors({ ...readManifest(options.merge), scope: "merge", requiredGateIds, runId, runAttempt, sha: process.env.GITHUB_SHA ?? sha }));
  }
  if (errors.length) {
    for (const error of errors) process.stderr.write(`verification verdict: ${error}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`verification verdict: head and proposed-merge evidence belong to run ${runId} attempt ${runAttempt} at ${sha}\n`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
