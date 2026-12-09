import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digestOf, VERIFICATION_NODE_VERSION } from "../scripts/verification-plan.mjs";
import { sourceHash } from "../scripts/verify-release.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(root, "scripts", "verification-verdict.mjs");
const B = "b".repeat(40);

function command(command, args, cwd, check = true) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (check) assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout.trim();
}

function eventsFor(lane) {
  const partition = lane.gates.find((gate) => Array.isArray(gate.files));
  return partition ? partition.files.map((file) => ({ file })) : [];
}

function receiptFor(plan, lane) {
  const events = eventsFor(lane);
  return {
    version: 1,
    kind: "bifrost-verification-receipt",
    plan: { digest: plan.digest, version: plan.version, scope: plan.scope, repository: plan.repository, runId: plan.runId, runAttempt: plan.runAttempt, event: plan.event, eventSha: plan.eventSha, baseSha: plan.baseSha, headSha: plan.headSha },
    lane: lane.id,
    checkout: { sha: plan.eventSha, parents: [B], sourceHashStart: "d".repeat(64), sourceHashEnd: "d".repeat(64), sourceChangedDuringRun: false, revisionChangedDuringRun: false, headShaAtEnd: plan.eventSha, workingTreeCleanAtStart: true, workingTreeCleanAtEnd: true },
    toolchain: { node: `v${VERIFICATION_NODE_VERSION}`, lockfile: "e".repeat(64) },
    producer: { job: plan.job, outcome: "success", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z" },
    preflight: { passed: true, ran: true, output: "" },
    gates: lane.gates.map((gate) => ({ id: gate.id, script: gate.script, ...(Array.isArray(gate.files) ? { files: gate.files, observedFiles: gate.files } : {}), exitCode: 0, log: "ok", testEventCount: 0 })),
    cases: [], captures: [], events: { file: `events-${lane.id}.jsonl`, count: events.length, digest: digestOf(events) },
  };
}

test("actual verification-verdict CLI accepts complete evidence and rechecks version, producer, source, repository and checkout", async () => {
  const { buildExecutionPlan } = await import("../scripts/verification-plan.mjs");
  const checkout = mkdtempSync(join(tmpdir(), "bifrost-verdict-checkout-"));
  const output = mkdtempSync(join(tmpdir(), "bifrost-verdict-output-"));
  try {
    command("git", ["init", "-q"], checkout);
    command("git", ["config", "user.name", "Test"], checkout);
    command("git", ["config", "user.email", "test@example.invalid"], checkout);
    writeFileSync(join(checkout, ".gitignore"), "screenshots/\n");
    writeFileSync(join(checkout, "README.md"), "fixture\n");
    mkdirSync(join(checkout, "tests", "integration"), { recursive: true });
    writeFileSync(join(checkout, "tests", "integration", "a.test.mjs"), "");
    writeFileSync(join(checkout, "tests", "integration", "b.test.mjs"), "");
    command("git", ["add", ".gitignore", "README.md", "tests/integration/a.test.mjs", "tests/integration/b.test.mjs"], checkout);
    command("git", ["commit", "-q", "-m", "fixture"], checkout);
    const eventSha = command("git", ["rev-parse", "HEAD"], checkout);
    const source = sourceHash(checkout);
    const plan = buildExecutionPlan({
      scope: "head", repository: "iamaamir/pi-bifrost", runId: "4242", runAttempt: "2", eventName: "push",
      eventSha, baseSha: B, headSha: eventSha, job: "head-gates", integrationFiles: ["tests/integration/a.test.mjs", "tests/integration/b.test.mjs"],
    });
    const producerEvidence = Object.fromEntries(plan.lanes.map((lane, index) => [lane.id, {
      runId: plan.runId, runAttempt: plan.runAttempt, job: plan.job, jobName: `${plan.job} (${lane.id})`, jobId: String(1000 + index), jobOutcome: "success",
      artifactId: String(2000 + index), artifactName: `head-receipt-${lane.id}`, artifactDigest: `sha256:${"a".repeat(64)}`, artifactUrl: `https://example.invalid/artifacts/${2000 + index}`,
    }]));
    // Match verification-plan's actual receipt digest while supplying independently read producer identity.
    const receipts = plan.lanes.map((lane) => ({ lane: lane.id, receipt: receiptFor(plan, lane) }));
    const { collectScope } = await import("../scripts/verification-plan.mjs");
    const collected = collectScope({
      plan, receipts, outcomes: { [plan.job]: "success" }, producerEvidence, producerEvidenceRequired: true,
      observed: { checkoutSha: eventSha, parents: [B], sourceHash: source, node: `v${VERIFICATION_NODE_VERSION}`, lockfile: "e".repeat(64), clean: true },
    });
    const verification = collected.manifest;
    // This verdict test isolates terminal validation; verification-collect owns checkout fingerprint equality.
    verification.sourceHashAtStart = source;
    verification.sourceHashAtEnd = source;
    verification.distributed.collector.sourceHash = source;
    verification.distributed.receipts = verification.distributed.receipts.map((receipt) => ({ ...receipt, sourceHash: source }));
    verification.distributed.collector.eventDigest = digestOf([]);
    verification.headSha = eventSha;
    verification.headShaAtEnd = eventSha;
    verification.revisionChangedDuringRun = false;
    verification.sourceChangedDuringRun = false;
    verification.workingTreeCleanAtStart = true;
    verification.workingTreeCleanAtEnd = true;
    verification.exitCode = 0;
    delete verification.error;

    const resultDir = join(output, "head");
    mkdirSync(join(resultDir, "gates"), { recursive: true });
    const resultFile = join(resultDir, "result.json");
    writeFileSync(join(resultDir, "gates", "node-test-events.jsonl"), "");
    const writeVerification = (value) => writeFileSync(resultFile, JSON.stringify(value, null, 2) + "\n");
    const runVerdict = (value) => {
      writeVerification(value);
      return spawnSync(process.execPath, [SCRIPT, "--head", resultFile, "--head-root", checkout], {
        cwd: checkout, encoding: "utf8", env: { ...process.env, GITHUB_RUN_ID: "4242", GITHUB_RUN_ATTEMPT: "2", GITHUB_REPOSITORY: "iamaamir/pi-bifrost", GITHUB_SHA: eventSha, BIFROST_GATE_HEAD_SHA: eventSha, BIFROST_GATE_BASE_SHA: B, GITHUB_EVENT_NAME: "push" },
      });
    };

    const valid = runVerdict(verification);
    assert.equal(valid.status, 0, valid.stderr + readFileSync(resultFile, "utf8"));
    const rejects = (mutate, pattern) => {
      const changed = structuredClone(verification);
      mutate(changed);
      const result = runVerdict(changed);
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.match(result.stderr, pattern);
    };
    rejects((v) => { v.version = 2; }, /version is not 1/u);
    rejects((v) => { v.distributed.plan.lanes = v.distributed.plan.lanes.filter((lane) => lane !== "ui"); }, /lanes do not match the recomputed plan/u);
    rejects((v) => { v.distributed.receipts[0].artifactId = ""; }, /artifact ID/u);
    rejects((v) => { v.distributed.receipts[0].producerOutcome = "failure"; }, /producer GitHub job did not succeed/u);
    rejects((v) => { v.distributed.plan.repository = "other/repo"; }, /another repository/u);
    rejects((v) => { v.headSha = B; v.headShaAtEnd = B; }, /another revision/u);
    rejects((v) => { v.sourceHashAtStart = "0".repeat(64); v.sourceHashAtEnd = "0".repeat(64); v.distributed.collector.sourceHash = "0".repeat(64); }, /current checkout source|source identity/u);
  } finally { rmSync(checkout, { recursive: true, force: true }); rmSync(output, { recursive: true, force: true }); }
});
