import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGateEvidenceCases, collectedEvidenceErrors, runAcceptance, supportingTestCase } from "../scripts/acceptance.mjs";
import { renderCiReport } from "../scripts/ci-report.mjs";
import { buildExecutionPlan, collectScope, digestOf, MAX_CASE_BYTES, VERIFICATION_NODE_VERSION } from "../scripts/verification-plan.mjs";
import { inventoryBoundErrors } from "../scripts/verification-collect.mjs";
import { REQUIRED_GATES, sourceHash } from "../scripts/verify-release.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = root;
const A = "a".repeat(40);
const B = "b".repeat(40);
const SOURCE_HASH = "d".repeat(64);
const requiredGateIds = REQUIRED_GATES.map(([id]) => id);
const requiredGates = new Map(REQUIRED_GATES);

function artifactEntry(name, body) {
  return { name, digest: createHash("sha256").update(body).digest("hex"), size: Buffer.byteLength(body) };
}

function consumerVerification(overrides = {}) {
  return {
    version: 1,
    headSha: A,
    headShaAtEnd: A,
    sourceHashAtStart: SOURCE_HASH,
    sourceHashAtEnd: SOURCE_HASH,
    revisionChangedDuringRun: false,
    sourceChangedDuringRun: false,
    workingTreeCleanAtStart: true,
    workingTreeCleanAtEnd: true,
    exitCode: 0,
    gates: [
      { id: "preflight", script: null, exitCode: 0 },
      ...REQUIRED_GATES.map(([id, script]) => ({ id, script, exitCode: 0 })),
    ],
    distributed: {
      plan: { scope: "head", digest: "f".repeat(64) },
      collector: { runId: "4242", runAttempt: "2", sourceHash: SOURCE_HASH, eventDigest: digestOf([]) },
    },
    ...overrides,
  };
}

function consumerErrors(verification, testEvents = [], extra = {}) {
  return collectedEvidenceErrors({
    verification, testEvents, scope: "head", runId: "4242", runAttempt: "2", headSha: A, requiredGateIds, ...extra,
  });
}

test("collected evidence requires exactly one ordered required gate with exact preflight and script identity", () => {
  const valid = consumerVerification();
  assert.deepEqual(consumerErrors(valid), []);

  const cases = [
    ["missing", (v) => { v.gates.pop(); }],
    ["duplicate", (v) => { v.gates[1] = { ...v.gates[2] }; }],
    ["extra", (v) => { v.gates.push({ id: "extra", script: "extra", exitCode: 0 }); }],
    ["wrong-script", (v) => { v.gates.find((gate) => gate.id === "unit").script = "wrong"; }],
    ["wrong-preflight", (v) => { v.gates[0].script = "test"; }],
  ];
  for (const [name, mutate] of cases) {
    const verification = consumerVerification();
    mutate(verification);
    const errors = consumerErrors(verification).join("; ");
    assert.ok(errors.length > 0, `${name}: invalid inventory was accepted`);
    if (name === "wrong-script" || name === "wrong-preflight") assert.match(errors, /script identity/u, name);
    if (name === "duplicate") assert.match(errors, /duplicate/u, name);
    if (name === "extra") assert.match(errors, /unexpected|exactly/u, name);
    if (name === "missing") assert.match(errors, /missing|exactly/u, name);
  }
});

test("collected evidence rejects changed event inventory against its independently recorded digest", () => {
  const original = [{ file: "tests/a.test.mjs", name: "original", passed: true }];
  const changed = [{ ...original[0], name: "changed" }];
  const verification = consumerVerification();
  verification.distributed.collector.eventDigest = digestOf(original);
  const errors = consumerErrors(verification, changed);
  assert.ok(errors.includes("collected event inventory does not match the manifest digest"), errors.join("; "));
});

test("collected evidence requires current attempt, scope, checkout, source and drift identity", () => {
  assert.match(consumerErrors(consumerVerification(), [], { runId: "" }).join("; "), /run identity/u);
  assert.match(consumerErrors(consumerVerification(), [], { runAttempt: "" }).join("; "), /attempt identity/u);
  assert.match(consumerErrors(consumerVerification(), [], { headSha: B }).join("; "), /another revision/u);

  const scope = consumerVerification();
  scope.distributed.plan.scope = "merge";
  assert.match(consumerErrors(scope).join("; "), /scope/u);

  const sourceDrift = consumerVerification({
    sourceChangedDuringRun: true,
    revisionChangedDuringRun: true,
    headShaAtEnd: B,
    workingTreeCleanAtStart: false,
    workingTreeCleanAtEnd: false,
  });
  sourceDrift.sourceHashAtEnd = "e".repeat(64);
  sourceDrift.distributed.collector.sourceHash = sourceDrift.sourceHashAtStart;
  const driftErrors = consumerErrors(sourceDrift).join("; ");
  assert.match(driftErrors, /source changed/u);
  assert.match(driftErrors, /revision changed/u);
  assert.match(driftErrors, /working tree/u);

  const missingSource = consumerVerification({ sourceHashAtStart: "", sourceHashAtEnd: "" });
  missingSource.distributed.collector.sourceHash = "";
  assert.match(consumerErrors(missingSource).join("; "), /source.*identity|source.*hash/u);

  const actualSource = sourceHash(repoRoot);
  const current = consumerVerification({ sourceHashAtStart: actualSource, sourceHashAtEnd: actualSource });
  current.distributed.collector.sourceHash = actualSource;
  assert.deepEqual(consumerErrors(current), []);
  const stale = consumerVerification({ sourceHashAtStart: "0".repeat(64), sourceHashAtEnd: "0".repeat(64) });
  stale.distributed.collector.sourceHash = "0".repeat(64);
  assert.match(consumerErrors(stale, [], { root: repoRoot }).join("; "), /current checkout source|checkout revision/u);
});

test("manifest realpath checks reject symlink and path escape", () => {
  const directory = mkdtempSync(join(tmpdir(), "bifrost-manifest-realpath-"));
  try {
    const verificationRoot = join(directory, "screenshots", "verification");
    const runDir = join(verificationRoot, "run");
    mkdirSync(runDir, { recursive: true });
    const inside = join(runDir, "result.json");
    writeFileSync(inside, "{}\n");
    const base = consumerVerification({ manifestPath: "screenshots/verification/run/result.json", sourceHashAtStart: "", sourceHashAtEnd: "" });
    base.distributed.collector.sourceHash = "";
    const realpathErrors = consumerErrors(base, [], { root: directory }).join("; ");
    assert.doesNotMatch(realpathErrors, /manifest.*(?:outside|missing)|realpath/u);

    const outside = join(directory, "outside-result.json");
    writeFileSync(outside, "{}\n");
    const escaped = { ...base, manifestPath: "screenshots/verification/run/../../../outside-result.json" };
    assert.match(consumerErrors(escaped, [], { root: directory }).join("; "), /outside its run-owned directory|unreadable|missing/u);

    rmSync(inside);
    symlinkSync(outside, inside);
    const linked = { ...base, manifestPath: "screenshots/verification/run/result.json" };
    assert.match(consumerErrors(linked, [], { root: directory }).join("; "), /outside its run-owned directory|unreadable|missing/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("aggregate artifact inventory rejects total count and byte bounds", () => {
  const directory = mkdtempSync(join(tmpdir(), "bifrost-artifact-bounds-"));
  const captures = join(directory, "captures");
  mkdirSync(captures);
  try {
    const tooMany = Array.from({ length: 201 }, (_, index) => ({ name: `missing-${index}.txt` }));
    const countErrors = inventoryBoundErrors([{ receipt: { captures: tooMany }, lane: "ui" }], "captures", () => directory);
    assert.ok(countErrors.includes("capture artifact inventory exceeds its file bound"), countErrors.join("; "));

    writeFileSync(join(captures, "a.txt"), "");
    writeFileSync(join(captures, "b.txt"), "");
    truncateSync(join(captures, "a.txt"), Math.floor(MAX_CASE_BYTES / 2) + 1);
    truncateSync(join(captures, "b.txt"), Math.floor(MAX_CASE_BYTES / 2) + 1);
    const byteErrors = inventoryBoundErrors([{ receipt: { captures: [{ name: "a.txt" }, { name: "b.txt" }] }, lane: "ui" }], "captures", () => directory);
    assert.ok(byteErrors.includes("capture artifact inventory exceeds its size bound"), byteErrors.join("; "));
    assert.ok(!byteErrors.some((error) => error.includes("file exceeds its size bound")), "this checks aggregate bytes without per-file oversize");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("collected case and capture inventory verifies real digests, size, counts, and substitution", () => {
  const runId = `artifact-inventory-${process.pid}`;
  const verificationDir = join(repoRoot, "screenshots", "verification", runId);
  mkdirSync(verificationDir, { recursive: true });
  try {
    const actualSource = sourceHash(repoRoot);
    const verification = consumerVerification({ sourceHashAtStart: actualSource, sourceHashAtEnd: actualSource });
    verification.distributed.collector.sourceHash = actualSource;
    verification.manifestPath = `screenshots/verification/${runId}/result.json`;
    writeFileSync(join(verificationDir, "result.json"), "{}\n");

    const caseName = "runtime-preview-router-parity/parity.json";
    const caseBody = "{}\n";
    const casePath = join(verificationDir, "cases", caseName);
    mkdirSync(dirname(casePath), { recursive: true });
    writeFileSync(casePath, caseBody);
    const captureName = `inventory-capture-${process.pid}.txt`;
    const captureBody = "capture";
    const capturePath = join(verificationDir, "captures", captureName);
    mkdirSync(dirname(capturePath), { recursive: true });
    writeFileSync(capturePath, captureBody);

    verification.distributed.caseArtifacts = 1;
    verification.distributed.caseArtifactsInventory = [artifactEntry(caseName, caseBody)];
    verification.distributed.captures = 1;
    verification.distributed.capturesInventory = [artifactEntry(captureName, captureBody)];
    const run = () => consumerErrors(verification, [], { root: repoRoot }).filter((error) => error.includes("case artifact") || error.includes("capture artifact"));
    assert.deepEqual(run(), []);

    writeFileSync(casePath, "{\"substituted\":true}\n");
    assert.match(run().join("; "), /case artifact.*(?:size|digest) changed/u);
    writeFileSync(casePath, caseBody);
    rmSync(capturePath);
    assert.match(run().join("; "), /capture artifact.*(?:missing|unreadable)/u);

    verification.distributed.captures = 2;
    writeFileSync(capturePath, captureBody);
    assert.match(run().join("; "), /capture artifact inventory count/u);
  } finally { rmSync(verificationDir, { recursive: true, force: true }); }
});

test("rejected distributed evidence uses no local capture fallback and starts no journeys", async () => {
  const runId = `rejected-captures-${process.pid}`;
  const verificationDir = join(repoRoot, "screenshots", "verification", runId);
  const verificationPath = `screenshots/verification/${runId}/result.json`;
  const acceptanceRoot = join(repoRoot, "screenshots", "acceptance");
  const uiSmoke = join(repoRoot, "screenshots", "ui-smoke");
  mkdirSync(verificationDir, { recursive: true });
  mkdirSync(acceptanceRoot, { recursive: true });
  mkdirSync(uiSmoke, { recursive: true });
  writeFileSync(join(verificationDir, "result.json"), JSON.stringify({ version: 1, gates: [], distributed: {}, exitCode: 1 }));
  mkdirSync(join(verificationDir, "gates"), { recursive: true });
  writeFileSync(join(verificationDir, "gates", "node-test-events.jsonl"), "");
  const localPng = join(uiSmoke, `${runId}.png`);
  const localText = join(uiSmoke, `${runId}.txt`);
  writeFileSync(localPng, "not-a-real-png-but-copy-would-not-check");
  writeFileSync(localText, "local fallback");
  const before = new Set(readdirSync(acceptanceRoot));
  const oldRunId = process.env.GITHUB_RUN_ID;
  const oldAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const oldExitCode = process.exitCode;
  process.env.GITHUB_RUN_ID = "4242";
  process.env.GITHUB_RUN_ATTEMPT = "2";
  let ownedRunDir = null;
  try {
    await runAcceptance(["--profile", "deterministic", "--verification", verificationPath]);
    const newRuns = readdirSync(acceptanceRoot).filter((name) => !before.has(name));
    assert.equal(newRuns.length, 1);
    const artifactDir = join(acceptanceRoot, newRuns[0]);
    ownedRunDir = artifactDir;
    const evidence = JSON.parse(readFileSync(join(artifactDir, "evidence.json"), "utf8"));
    const terminal = evidence.cases.find((item) => item.id === "terminal-captures");
    assert.equal(terminal.status, "blocked");
    assert.deepEqual(terminal.artifacts, []);
    assert.ok(!JSON.stringify(terminal.artifacts).includes(runId));
    assert.equal(readdirSync(artifactDir).includes("cases"), false, "no journey was admitted");
    assert.ok(evidence.cases.some((item) => item.id === "deterministic:collected-evidence-rejected"));
  } finally {
    process.exitCode = oldExitCode;
    if (oldRunId === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRunId;
    if (oldAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT; else process.env.GITHUB_RUN_ATTEMPT = oldAttempt;
    rmSync(verificationDir, { recursive: true, force: true });
    rmSync(localPng, { force: true });
    rmSync(localText, { force: true });
    // Remove only the run directory this test asserted on, never a
    // concurrent invocation's evidence.
    if (ownedRunDir) rmSync(ownedRunDir, { recursive: true, force: true });
  }
});

test("supporting cases read only the collected scope when one is supplied", () => {
  const artifactDir = mkdtempSync(join(tmpdir(), "bifrost-local-case-"));
  const caseRoot = mkdtempSync(join(tmpdir(), "bifrost-collected-case-"));
  try {
    const name = "example.json";
    const local = join(artifactDir, "cases", name);
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, "{}\n");
    const target = { id: "case", requirement: "R16", boundary: "test", file: "tests/example.test.mjs", name: "works", caseArtifact: name };
    const testEvents = [{ file: "tests/example.test.mjs", name: "works", passed: true, durationMs: 1 }];
    const input = { target, testEvents, artifactDir, root: repoRoot, eventPath: "events" };
    const rejected = supportingTestCase({ ...input, caseRoot });
    assert.equal(rejected.status, "blocked");
    assert.ok(!rejected.artifacts.some((path) => path.includes(artifactDir)));
    mkdirSync(dirname(join(caseRoot, name)), { recursive: true });
    writeFileSync(join(caseRoot, name), "{}\n");
    assert.equal(supportingTestCase({ ...input, caseRoot }).status, "passed");
  } finally { rmSync(artifactDir, { recursive: true, force: true }); rmSync(caseRoot, { recursive: true, force: true }); }
});

test("malformed evidence fields reject without throwing", () => {
  const cases = [
    (v) => { v.version = 2; },
    (v) => { v.version = "1"; },
    (v) => { v.gates[0] = null; },
    (v) => { v.gates[0].script = 4; },
    (v) => { v.gates.find((gate) => gate.id === "unit").script = "typecheck"; },
    (v) => { v.sourceHashAtStart = 4; },
    (v) => { v.sourceHashAtStart = ""; v.sourceHashAtEnd = ""; v.distributed.collector.sourceHash = ""; },
    (v) => { v.headShaAtEnd = null; },
    (v) => { v.distributed.collector.eventDigest = "changed"; },
    (v) => { v.distributed.collector.runId = 4242; },
    (v) => { v.distributed.caseArtifactsInventory = "invalid"; },
    (v) => { v.distributed.caseArtifactsInventory = [null]; },
    (v) => { v.distributed.capturesInventory = [{ name: 4, digest: "x", size: 1 }]; },
    (v) => { v.distributed.capturesInventory = "invalid"; },
    (v) => { v.distributed.caseArtifacts = "1"; },
  ];
  for (const [caseIndex, mutate] of cases.entries()) {
    const verification = consumerVerification();
    mutate(verification);
    let errors;
    assert.doesNotThrow(() => { errors = consumerErrors(verification); });
    assert.ok(errors.length > 0, `case ${caseIndex}`);
  }
  assert.doesNotThrow(() => consumerErrors(null, null));
});

test("receipt toolchain checks observed Node identity", () => {
  const plan = buildHeadPlan();
  const receipts = receiptsForPlan(plan);
  receipts.find((entry) => entry.lane === "core").receipt.toolchain.node = "v0.0.0-invalid";
  const { errors } = collectScope({
    plan, receipts, outcomes: { [plan.job]: "success" }, observed: { node: `v${VERIFICATION_NODE_VERSION}`, lockfile: "e".repeat(64), sourceHash: SOURCE_HASH },
  });
  assert.match(errors.join("; "), /Node identity does not match/u);
});

test("per-lane producer evidence binds attempt-specific GitHub job and artifact identity", () => {
  const plan = buildHeadPlan();
  const producerEvidence = Object.fromEntries(plan.lanes.map((lane, index) => [lane.id, {
    runId: plan.runId, runAttempt: plan.runAttempt, job: plan.job, jobName: `${plan.job} (${lane.id})`, jobId: String(1000 + index), jobOutcome: "success",
    artifactId: String(2000 + index), artifactName: `${plan.scope}-receipt-${lane.id}`, artifactDigest: `sha256:${"a".repeat(64)}`, artifactUrl: `https://example.invalid/artifacts/${2000 + index}`,
  }]));
  const run = (evidence) => collectScope({ plan, receipts: receiptsForPlan(plan), outcomes: { [plan.job]: "success" }, producerEvidence: evidence, producerEvidenceRequired: true });
  const accepted = run(producerEvidence);
  assert.deepEqual(accepted.errors, [], accepted.errors.join("; "));
  assert.equal(accepted.manifest.exitCode, 0);
  const core = accepted.manifest.distributed.receipts.find((receipt) => receipt.lane === "core");
  assert.equal(core.jobId, "1000");
  assert.equal(core.artifactId, "2000");
  assert.equal(core.artifactName, "head-receipt-core");
  assert.equal(core.artifactDigest, `sha256:${"a".repeat(64)}`);

  const wrong = { ...producerEvidence, core: { ...producerEvidence.core, artifactName: "head-receipt-ui", jobOutcome: "failure" } };
  const rejected = run(wrong).errors.join("; ");
  assert.match(rejected, /artifact name does not match/u);
  assert.match(rejected, /job outcome is failure/u);
});

test("malformed blocked reasons render safe blocked output without invented attempts or object coercion", () => {
  const plan = buildHeadPlan();
  const receipts = receiptsForPlan(plan);
  const core = receipts.find((entry) => entry.lane === "core");
  core.receipt.gates[1] = { id: "unit", script: requiredGates.get("unit"), blocked: true, reason: { injected: "[object Object]" } };
  const { manifest } = collectScope({ plan, receipts, outcomes: { [plan.job]: "failure" } });
  const rendered = buildGateEvidenceCases({ verification: manifest, root, artifactDir: join(root, "screenshots", "acceptance", "unused") });
  const unit = rendered.find((item) => item.id === "gate:unit");
  assert.equal(unit.status, "blocked");
  assert.equal(unit.attempts.length, 0);
  assert.equal(unit.detail, "blocked after an earlier failure");
  const published = renderCiReport({ schemaVersion: 1, cases: rendered }, { trusted: true }).markdown;
  assert.ok(!published.includes("[object Object]"));
  assert.ok(!published.includes("&#91;object Object&#93;"));
});

test("renderCiReport receives real failed and blocked gates with accurate attempts", () => {
  const plan = buildHeadPlan();
  const receipts = receiptsForPlan(plan);
  const core = receipts.find((entry) => entry.lane === "core");
  const typecheck = core.receipt.gates.find((gate) => gate.id === "typecheck");
  typecheck.exitCode = 1;
  typecheck.log = "typecheck failed";
  const reason = "not run after typecheck failed";
  for (const [index, id] of ["unit", "router-build"].entries()) {
    core.receipt.gates[index + 1] = { id, script: requiredGates.get(id), blocked: true, reason };
  }
  core.receipt.producer.outcome = "failure";
  core.receipt.state = "failed";
  core.receipt.exitCode = 1;

  const { manifest } = collectScope({ plan, receipts, outcomes: { [plan.job]: "failure" } });
  const rendered = buildGateEvidenceCases({ verification: manifest, root, artifactDir: join(root, "screenshots", "acceptance", "unused") });
  const renderedTypecheck = rendered.find((item) => item.id === "gate:typecheck");
  const renderedUnit = rendered.find((item) => item.id === "gate:unit");
  const renderedRouterBuild = rendered.find((item) => item.id === "gate:router-build");
  assert.equal(renderedTypecheck.status, "failed");
  assert.equal(renderedTypecheck.attempts, 1);
  assert.equal(renderedUnit.status, "blocked");
  assert.equal(renderedUnit.attempts.length, 0);
  assert.equal(renderedUnit.detail, reason);
  assert.equal(renderedRouterBuild.status, "blocked");
  assert.equal(renderedRouterBuild.attempts.length, 0);
  assert.equal(renderedRouterBuild.detail, reason);
  assert.ok(!renderedUnit.detail.includes("[object Object]"));

  const published = renderCiReport({ schemaVersion: 1, cases: rendered }, { trusted: true }).markdown;
  for (const id of ["gate:typecheck", "gate:unit", "gate:router-build", reason]) assert.ok(published.includes(id), id);
  assert.ok(!published.includes("[object Object]"));
});

test("blocked gates preserve reason and failed workers preserve drift", () => {
  // Use the repository's real plan builder through a complete valid scope, then
  // replace only the first core lane with the worker's failed/blocked shape.
  const plan = buildHeadPlan();
  const receipts = receiptsForPlan(plan);
  const core = receipts.find((entry) => entry.lane === "core");
  const typecheck = core.receipt.gates.find((gate) => gate.id === "typecheck");
  typecheck.exitCode = 1;
  typecheck.log = "typecheck failed";
  for (const [index, id] of ["unit", "router-build"].entries()) {
    const replacement = { id, script: requiredGates.get(id), blocked: true, reason: "not run after typecheck failed" };
    core.receipt.gates[index + 1] = replacement;
  }
  core.receipt.checkout.sourceHashEnd = "e".repeat(64);
  core.receipt.checkout.workingTreeCleanAtEnd = false;

  const { manifest } = collectScope({ plan, receipts, outcomes: { [plan.job]: "failure" } });
  const unit = manifest.gates.find((gate) => gate.id === "unit");
  const routerBuild = manifest.gates.find((gate) => gate.id === "router-build");
  assert.equal(unit.blocked, true);
  assert.equal(routerBuild.blocked, true);
  assert.equal(unit.reason, "not run after typecheck failed");
  assert.equal(routerBuild.reason, "not run after typecheck failed");
  assert.equal(manifest.sourceChangedDuringRun, true);
  assert.equal(manifest.workingTreeCleanAtEnd, false);

  const rendered = buildGateEvidenceCases({ verification: manifest, root, artifactDir: join(root, "screenshots", "acceptance", "unused") });
  const renderedUnit = rendered.find((item) => item.id === "gate:unit");
  assert.equal(renderedUnit.status, "blocked");
  assert.match(renderedUnit.detail, /not run after typecheck failed/u);
  assert.ok(!renderedUnit.detail.includes("[object Object]"));
  const published = renderCiReport({ schemaVersion: 1, cases: rendered }, { trusted: true }).markdown;
  assert.match(published, /not run after typecheck failed/u);
});

function buildHeadPlan() {
  return buildExecutionPlan({
    scope: "head", repository: "iamaamir/pi-bifrost", runId: "4242", runAttempt: "2", eventName: "pull_request",
    eventSha: A, baseSha: B, headSha: A, job: "head-gates",
    integrationFiles: ["tests/integration/a.test.mjs", "tests/integration/b.test.mjs"],
  });
}

function receiptsForPlan(plan) {
  return plan.lanes.map((lane) => ({ lane: lane.id, receipt: receiptForLane(plan, lane) }));
}

function receiptForLane(plan, lane) {
  const events = lane.gates.flatMap((gate) => Array.isArray(gate.files) ? gate.files.map((file) => ({ file })) : []);
  return {
    version: 1, kind: "bifrost-verification-receipt", plan: planBinding(plan), lane: lane.id,
    checkout: { sha: plan.eventSha, parents: [plan.baseSha], sourceHashStart: SOURCE_HASH, sourceHashEnd: SOURCE_HASH, sourceChangedDuringRun: false, revisionChangedDuringRun: false, headShaAtEnd: plan.eventSha, workingTreeCleanAtStart: true, workingTreeCleanAtEnd: true },
    state: "completed", exitCode: 0,
    toolchain: { node: `v${VERIFICATION_NODE_VERSION}`, lockfile: "e".repeat(64) }, producer: { job: plan.job, outcome: "success", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z" },
    preflight: { passed: true, output: "" }, cases: [], captures: [], events: { file: `events-${lane.id}.jsonl`, count: events.length, digest: digestOf(events) },
    gates: lane.gates.map((gate) => ({ id: gate.id, script: gate.script, exitCode: 0, log: "ok", testEventCount: 0, ...(Array.isArray(gate.files) ? { files: gate.files, observedFiles: gate.files } : {}) })),
  };
}

function planBinding(plan) {
  return { digest: plan.digest, version: plan.version, scope: plan.scope, repository: plan.repository, runId: plan.runId, runAttempt: plan.runAttempt, event: plan.event, eventSha: plan.eventSha, baseSha: plan.baseSha, headSha: plan.headSha };
}
