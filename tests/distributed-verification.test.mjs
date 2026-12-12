import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildExecutionPlan,
  collectScope,
  digestOf,
  discoverIntegrationFiles,
  laneByName,
  partitionIntegrationFiles,
  planFromEnvironment,
  RECEIPT_KIND,
  RECEIPT_VERSION,
  stableStringify,
  validateReceipt,
  VERIFICATION_NODE_VERSION,
} from "../scripts/verification-plan.mjs";
import { sanitizeJsonEvent } from "../scripts/acceptance.mjs";
import { captureInventory } from "../scripts/verification-worker.mjs";
import { REQUIRED_GATES, sourceHash, workingTreeClean } from "../scripts/verify-release.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const A = "a".repeat(40);
const B = "b".repeat(40);
const M = "c".repeat(40);
const FILES = ["tests/integration/a.test.mjs", "tests/integration/b.test.mjs", "tests/integration/c.test.mjs", "tests/integration/d.test.mjs"];

function headPlan(overrides = {}) {
  return buildExecutionPlan({
    scope: "head",
    repository: "iamaamir/pi-bifrost",
    runId: "4242",
    runAttempt: "2",
    eventName: "pull_request",
    eventSha: A,
    baseSha: B,
    headSha: A,
    job: "head-gates",
    integrationFiles: FILES,
    ...overrides,
  });
}

function mergePlan(overrides = {}) {
  return buildExecutionPlan({
    scope: "merge",
    repository: "iamaamir/pi-bifrost",
    runId: "4242",
    runAttempt: "2",
    eventName: "pull_request",
    eventSha: M,
    baseSha: B,
    headSha: A,
    job: "merge-gates",
    integrationFiles: FILES,
    ...overrides,
  });
}

function binding(plan) {
  return {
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
  };
}

const SOURCE_HASH = "d".repeat(64);
const LOCKFILE = "e".repeat(64);

function eventsFor(lane) {
  const partition = lane.gates.find((gate) => Array.isArray(gate.files));
  return partition ? partition.files.map((file) => ({ file, name: `${file} runs`, passed: true })) : [];
}

function receiptFor(plan, laneId, identity = {}) {
  const lane = laneByName(plan, laneId);
  if (!lane) throw new Error(`unknown lane ${laneId}`);
  const events = eventsFor(lane);
  return {
    version: RECEIPT_VERSION,
    kind: RECEIPT_KIND,
    plan: binding(plan),
    lane: lane.id,
    events: { file: `events-${lane.id}.jsonl`, count: events.length, digest: digestOf(events) },
    state: "completed",
    exitCode: 0,
    preflight: { passed: true, output: "Pi pinned host, agent-tui, and Python Pillow are available." },
    checkout: {
      sha: plan.eventSha,
      parents: plan.scope === "merge" ? [plan.baseSha, plan.headSha] : [plan.baseSha],
      sourceHashStart: identity.sourceHash ?? SOURCE_HASH,
      sourceHashEnd: identity.sourceHash ?? SOURCE_HASH,
      sourceChangedDuringRun: false,
      revisionChangedDuringRun: false,
      headShaAtEnd: plan.eventSha,
      workingTreeCleanAtStart: true,
      workingTreeCleanAtEnd: true,
    },
    toolchain: { node: identity.node ?? `v${VERIFICATION_NODE_VERSION}`, lockfile: identity.lockfile ?? LOCKFILE },
    producer: { job: plan.job, outcome: "success", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:00.000Z" },
    gates: lane.gates.map((gate) => ({
      id: gate.id,
      script: gate.script,
      ...(Array.isArray(gate.files) ? { files: [...gate.files], observedFiles: [...gate.files] } : {}),
      exitCode: 0,
      startedAt: "2026-01-01T00:00:05.000Z",
      endedAt: "2026-01-01T00:00:50.000Z",
      durationMs: 45_000,
      log: `lane ${lane.id} gate ${gate.id} passed`,
      testEventCount: Array.isArray(gate.files) ? gate.files.length : 0,
    })),
    cases: [],
    captures: [],
  };
}

function receiptsFor(plan, identity) {
  return plan.lanes.map((lane) => ({ receipt: receiptFor(plan, lane.id, identity), lane: lane.id }));
}

function collect(plan, receipts, outcomes = { [plan.job]: "success" }) {
  return collectScope({ plan, receipts, outcomes });
}

test("integration discovery is stable and every discovered file lands in exactly one shard", () => {
  const discovered = discoverIntegrationFiles(root);
  assert.ok(discovered.length > 0);
  assert.deepEqual(discovered, [...discovered].sort());
  assert.ok(discovered.every((file) => file.endsWith(".test.mjs")));
  const shards = partitionIntegrationFiles(discovered);
  const flattened = shards.flatMap((shard) => shard.files);
  assert.equal(flattened.length, discovered.length);
  assert.equal(new Set(flattened).size, discovered.length);
  assert.deepEqual([...flattened].sort(), discovered);
  assert.ok(shards.every((shard) => shard.files.length > 0), "a shard must not be empty");
  assert.deepEqual(partitionIntegrationFiles(discovered), shards, "the partition is deterministic");
});

test("canonical discovery includes recursive non-hidden tests and excludes hidden or helper files", () => {
  const temporary = mkdtempSync(join(tmpdir(), "bifrost-recursive-discovery-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: temporary });
    mkdirSync(join(temporary, "tests", "integration", "nested"), { recursive: true });
    mkdirSync(join(temporary, "tests", "integration", ".hidden"), { recursive: true });
    writeFileSync(join(temporary, "tests", "integration", "a.test.mjs"), "");
    writeFileSync(join(temporary, "tests", "integration", "nested", "b.test.mjs"), "");
    writeFileSync(join(temporary, "tests", "integration", "nested", ".c.test.mjs"), "");
    writeFileSync(join(temporary, "tests", "integration", ".hidden", "d.test.mjs"), "");
    writeFileSync(join(temporary, "tests", "integration", "nested", "helper.mjs"), "");
    assert.deepEqual(discoverIntegrationFiles(temporary), ["tests/integration/a.test.mjs", "tests/integration/nested/b.test.mjs"]);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test("the plan binds event identity, gate authority and a stable digest", () => {
  const plan = headPlan();
  assert.equal(plan.digest, headPlan().digest, "the same inputs produce the same digest");
  assert.notEqual(plan.digest, headPlan({ runAttempt: "3" }).digest);
  assert.notEqual(plan.digest, mergePlan().digest);
  assert.deepEqual(plan.gateInventory, REQUIRED_GATES.map(([id, script]) => ({ id, script })));
  assert.deepEqual(plan.lanes.map((lane) => lane.id), ["core", "integration-a", "integration-b", "ui", "reliability-ui"]);
  assert.equal(plan.integration.partitions.length, 2);
  assert.deepEqual(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));
});

test("head scope covers push, schedule and dispatch; merge stays pull-request only", () => {
  for (const eventName of ["push", "schedule", "workflow_dispatch"]) {
    const plan = headPlan({ eventName });
    assert.equal(plan.event, eventName);
    const { manifest, errors } = collect(plan, receiptsFor(plan));
    assert.deepEqual(errors, [], `${eventName} must qualify like a pull request`);
    assert.equal(manifest.exitCode, 0);
    assert.equal(manifest.proposedMerge, undefined);
  }
  assert.throws(() => mergePlan({ eventName: "schedule" }), /merge scope requires a pull_request event/u);
});

test("plan construction rejects invalid or ambiguous identity without inventing defaults", () => {
  assert.throws(() => headPlan({ eventSha: B }), /head scope must check out the event head/u);
  assert.throws(() => mergePlan({ eventSha: A }), /merge scope must check out the proposed merge commit/u);
  assert.throws(() => headPlan({ runAttempt: "0" }), /runAttempt must be a positive decimal ID/u);
  assert.throws(() => headPlan({ repository: "not-a-repo" }), /repository must be owner\/name/u);
  assert.throws(() => headPlan({ integrationFiles: [] }), /nonempty file inventory/u);
  assert.throws(() => headPlan({ integrationFiles: [...FILES, FILES[0]] }), /duplicates/u);
  assert.throws(() => partitionIntegrationFiles(FILES, { partitions: 0 }), /positive integer/u);
});

test("a complete scope collects into the existing version-1 manifest shape", () => {
  const plan = mergePlan();
  const { manifest, errors } = collect(plan, receiptsFor(plan));
  assert.deepEqual(errors, []);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.exitCode, 0);
  assert.equal(manifest.headSha, plan.eventSha);
  assert.deepEqual(manifest.gates.map((gate) => gate.id), ["preflight", ...REQUIRED_GATES.map(([id]) => id)]);
  assert.ok(manifest.gates.every((gate) => gate.exitCode === 0));
  const integration = manifest.gates.find((gate) => gate.id === "pinned-pi-integration");
  assert.equal(integration.partitions.length, 2, "both shards contribute to the single required gate record");
  assert.equal(integration.partitions.flatMap((part) => part.files).length, FILES.length);
  assert.equal(manifest.proposedMerge.status, "passed");
  assert.deepEqual(manifest.proposedMerge.parents, [B, A]);
  assert.equal(manifest.distributed.plan.digest, plan.digest);
  assert.equal(manifest.distributed.receipts.length, plan.lanes.length);
});

test("the collector rejects every incomplete or foreign evidence shape", () => {
  const plan = headPlan();
  const cases = [
    ["missing lane receipt", (receipts) => receipts.filter(({ lane }) => lane !== "ui"), {}, /missing receipt for lane ui/u],
    ["duplicate lane receipt", (receipts) => [...receipts, receipts[0]], {}, /duplicate worker receipts/u],
    ["foreign-scope lane", (receipts) => [...receipts, { receipt: receiptFor(headPlan(), "ui"), lane: "unknown-lane" }], {}, /foreign-scope receipt/u],
    ["wrong plan digest", (receipts) => tamperLane(receipts, "core", (receipt) => { receipt.plan.digest = "0".repeat(64); }), {}, /plan digest/u],
    ["wrong run attempt", (receipts) => tamperLane(receipts, "core", (receipt) => { receipt.plan.runAttempt = "9"; }), {}, /runAttempt/u],
    ["wrong checkout revision", (receipts) => tamperLane(receipts, "core", (receipt) => { receipt.checkout.sha = B; }), {}, /checkout SHA/u],
    ["source changed mid-run", (receipts) => tamperLane(receipts, "core", (receipt) => { receipt.checkout.sourceHashEnd = "other"; }), {}, /source changed/u],
    ["dirty working tree", (receipts) => tamperLane(receipts, "core", (receipt) => { receipt.checkout.workingTreeCleanAtEnd = false; }), {}, /clean at both ends/u],
    ["dead worker outcome", (receipts) => tamperLane(receipts, "integration-a", (receipt) => { receipt.state = "failed"; receipt.exitCode = 1; receipt.producer.outcome = "failure"; }), {}, /state is failed|producer outcome/u],
    ["failed preflight", (receipts) => tamperLane(receipts, "ui", (receipt) => { receipt.preflight.passed = false; }), {}, /preflight/u],
    ["dropped integration file", (receipts) => tamperLane(receipts, "integration-a", (receipt) => { receipt.gates[0].files = []; }), {}, /does not match its partition|missing:/u],
    ["duplicated integration file", (receipts) => tamperLane(receipts, "integration-b", (receipt) => { receipt.gates[0].files = [...receipt.gates[0].files, ...laneByName(plan, "integration-a").gates[0].files]; }), {}, /duplicates a file|executed by more than one partition/u],
    ["failed gate", (receipts) => tamperLane(receipts, "reliability-ui", (receipt) => { receipt.gates[0].exitCode = 1; }), {}, /exited 1/u],
    ["wrong producing job", (receipts) => tamperLane(receipts, "core", (receipt) => { receipt.producer.job = "merge-gates"; }), {}, /producer job|outcome/u],
    ["stale attempt", (receipts) => receipts, { "head-gates": "cancelled" }, /GitHub job outcome/u],
  ];
  for (const [name, mutate, outcomes, expected] of cases) {
    const { manifest, errors } = collect(plan, mutate(receiptsFor(plan)), outcomes);
    assert.equal(manifest.exitCode, 1, `${name}: manifest must fail closed`);
    assert.match(errors.join("; "), expected, `${name}: unexpected rejection reason: ${errors.join("; ")}`);
  }
});

test("receipts must bind the exact script, observed files and collector fingerprint", () => {
  const plan = headPlan();
  const observed = { sourceHash: SOURCE_HASH, lockfile: LOCKFILE, node: `v${VERIFICATION_NODE_VERSION}` };
  const cases = [
    ["wrong gate script", (receipts) => tamperLane(receipts, "ui", (receipt) => { receipt.gates[0].script = "test:unit"; }), /script does not match/u],
    ["argv-only file inventory", (receipts) => tamperLane(receipts, "integration-a", (receipt) => { receipt.gates[0].observedFiles = []; }), /observed files do not match/u],
    ["missing observed inventory", (receipts) => tamperLane(receipts, "integration-a", (receipt) => { delete receipt.gates[0].observedFiles; }), /no observed file inventory/u],
    ["blocked gate is not a pass", (receipts) => tamperLane(receipts, "core", (receipt) => { receipt.gates[1] = { id: "unit", script: "test", blocked: true, reason: "not run after typecheck failed" }; }), /did not run/u],
  ];
  for (const [name, mutate, expected] of cases) {
    const { manifest, errors } = collectScope({ plan, receipts: mutate(receiptsFor(plan)), outcomes: { "head-gates": "success" }, observed });
    assert.equal(manifest.exitCode, 1, `${name}: manifest must fail closed`);
    assert.match(errors.join("; "), expected, `${name}: unexpected rejection reason: ${errors.join("; ")}`);
  }
  const stable = collectScope({ plan, receipts: receiptsFor(plan, observed), outcomes: { "head-gates": "success" }, observed });
  assert.deepEqual(stable.errors, [], "matching collector identity is accepted");
  const foreign = collectScope({ plan, receipts: receiptsFor(plan, { ...observed, sourceHash: "f".repeat(64) }), outcomes: { "head-gates": "success" }, observed });
  assert.match(foreign.errors.join("; "), /source hash does not match the collector checkout/u);
  const otherLock = collectScope({ plan, receipts: receiptsFor(plan, { ...observed, lockfile: "a".repeat(64) }), outcomes: { "head-gates": "success" }, observed });
  assert.match(otherLock.errors.join("; "), /lockfile does not match the collector checkout/u);
});

test("receipts match independently observed checkout revision, parents and event identity", () => {
  const plan = headPlan();
  const receipts = receiptsFor(plan);
  const matchingParents = ["d".repeat(40), "e".repeat(40)];
  for (const entry of receipts) entry.receipt.checkout.parents = [...matchingParents];
  const observed = {
    checkoutSha: plan.eventSha,
    parents: matchingParents,
    sourceHash: SOURCE_HASH,
    lockfile: LOCKFILE,
    node: `v${VERIFICATION_NODE_VERSION}`,
  };
  const run = (patch) => collectScope({ plan, receipts, outcomes: { [plan.job]: "success" }, observed: { ...observed, ...patch } }).errors.join("; ");
  assert.equal(run({}), "");
  assert.match(run({ checkoutSha: B }), /actual checkout revision/u);
  assert.match(run({ checkoutSha: plan.eventSha, parents: [B] }), /actual checkout parents/u);
});

test("merge receipts must prove both parent commits", () => {
  const plan = mergePlan();
  const receipts = tamperLane(receiptsFor(plan), "core", (receipt) => { receipt.checkout.parents = [B]; });
  const { errors } = collect(plan, receipts);
  assert.match(errors.join("; "), /parents do not match/u);
});

test("malformed nested gate diagnostics retain rejected output without aborting or promotion", () => {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-malformed-nested-"));
  const outRel = join("screenshots", "verification", `malformed-nested-${process.pid}-${Date.now()}`);
  const outAbs = join(root, outRel);
  const laneDir = join(dir, "head-receipt-core");
  mkdirSync(laneDir, { recursive: true });
  const checkoutSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  writeFileSync(join(laneDir, "events-core.jsonl"), "");
  writeFileSync(join(laneDir, "receipt-core.json"), JSON.stringify({
    version: 1, kind: RECEIPT_KIND, lane: "core", checkout: {}, producer: { outcome: {} }, preflight: { ran: false, passed: false, reason: {}, output: {} }, toolchain: {},
    gates: [{ id: {}, script: {}, reason: {}, log: {}, files: {}, observedFiles: {}, blocked: {}, networkViolations: "Cookie: session=secret\ncredential-like diagnostic" }],
    events: { file: "events-core.jsonl", count: 0, digest: digestOf([]) }, cases: [], captures: [],
  }));
  try {
    const result = spawnSync(process.execPath, [join(root, "scripts", "verification-collect.mjs"), "--scope", "head", "--receipts", dir, "--out", outRel], {
      cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "iamaamir/pi-bifrost", GITHUB_RUN_ID: "4242", GITHUB_RUN_ATTEMPT: "2", GITHUB_EVENT_NAME: "pull_request", BIFROST_GATE_EVENT_SHA: checkoutSha, BIFROST_GATE_HEAD_SHA: checkoutSha, BIFROST_GATE_BASE_SHA: B },
    });
    assert.equal(result.status, 1, `rejected result expected, got ${result.status}: ${result.stderr}`);
    const retained = readFileSync(join(outAbs, "result.json"), "utf8");
    assert.ok(!retained.includes("[object Object]"), JSON.parse(retained).error);
    for (const logFile of readdirSync(join(outAbs, "gates"), { recursive: true }).filter((name) => name.endsWith(".log"))) {
      const text = readFileSync(join(outAbs, "gates", logFile), "utf8");
      assert.ok(!text.includes("[object Object]"), `${logFile}: ${text.slice(0, 200)}`);
    }
    const diagnostic = readFileSync(join(outAbs, "gates", "unknown", "network-violations.log"), "utf8");
    assert.ok(!diagnostic.includes("session=secret"));
    assert.ok(diagnostic.includes("[REDACTED]"));
    assert.equal(existsSync(join(outAbs, "cases")) ? readdirSync(join(outAbs, "cases")).length : 0, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outAbs, { recursive: true, force: true }); }
});

test("corrupt receipt structure is rejected instead of trusted", () => {
  const plan = headPlan();
  for (const receipt of [null, {}, { kind: RECEIPT_KIND }, { ...receiptFor(plan, "core"), gates: "nope" }]) {
    assert.ok(validateReceipt({ receipt, plan, laneId: "core", outcomes: { "head-gates": "success" } }).length > 0);
  }
});

test("an unplanned integration file in the tree cannot be silently skipped", () => {
  const plan = headPlan();
  const narrowed = {
    ...plan,
    integration: { ...plan.integration, files: plan.integration.files.filter((file) => file !== FILES[0]) },
  };
  const { errors } = collectScope({ plan: narrowed, receipts: receiptsFor(plan), outcomes: { "head-gates": "success" } });
  assert.match(errors.join("; "), /unexpected files/u);
});

test("the collector CLI fails closed without receipts and accepts a complete scope", () => {
  const empty = mkdtempSync(join(tmpdir(), "bifrost-collect-empty-"));
  const checkoutSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  const checkoutParents = spawnSync("git", ["show", "-s", "--format=%P", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim().split(" ").filter(Boolean);
  const dir = mkdtempSync(join(tmpdir(), "bifrost-collect-"));
  const outRel = join("screenshots", "verification", `test-${process.pid}-${Date.now()}`);
  const outAbs = join(root, outRel);
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: "iamaamir/pi-bifrost",
    GITHUB_RUN_ID: "4242",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_EVENT_NAME: "pull_request",
    BIFROST_GATE_EVENT_SHA: checkoutSha,
    BIFROST_GATE_BASE_SHA: B,
    BIFROST_GATE_HEAD_SHA: checkoutSha,
  };
  // Synthetic run 4242 has no hosted producer API; hosted-mode lookup must not
  // be inherited from a coverage job's environment.
  delete env.GITHUB_ACTIONS;
  const run = (receipts) => spawnSync(process.execPath, [
    join(root, "scripts", "verification-collect.mjs"),
    "--scope", "head",
    "--receipts", receipts,
    "--out", outRel,
    "--outcomes", JSON.stringify({ "head-gates": "success" }),
  ], { cwd: root, env, encoding: "utf8" });
  try {
    const rejected = run(empty);
    assert.equal(rejected.status, 1, rejected.stderr);
    const rejectedManifest = JSON.parse(readFileSync(join(outAbs, "result.json"), "utf8"));
    assert.equal(rejectedManifest.exitCode, 1, "rejected evidence is still published for diagnostics");

    const plan = planFromEnvironment({ scope: "head", root, env });
    const identity = {
      sourceHash: sourceHash(root),
      lockfile: createHash("sha256").update(readFileSync(join(root, "package-lock.json"))).digest("hex"),
      node: process.version,
    };
    const laneReceipts = receiptsFor(plan, identity).map((entry) => ({ ...entry, receipt: { ...entry.receipt, checkout: { ...entry.receipt.checkout, parents: checkoutParents } } }));
    const caseBody = "{}\n";
    const caseDigest = createHash("sha256").update(caseBody).digest("hex");
    const captureDir = join(dir, "head-receipt-ui", "captures");
    mkdirSync(captureDir, { recursive: true });
    laneReceipts.find(({ lane }) => lane === "ui").receipt.captures = Array.from({ length: 200 }, (_, index) => {
      const name = `capture-${index}.txt`;
      writeFileSync(join(captureDir, name), caseBody);
      return { name, digest: caseDigest };
    });
    for (const { receipt, lane } of laneReceipts) {
      const laneDir = join(dir, `head-receipt-${lane}`);
      mkdirSync(laneDir, { recursive: true });
      const events = eventsFor(laneByName(plan, lane));
      writeFileSync(join(laneDir, receipt.events.file), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
      if (lane === "integration-a") {
        mkdirSync(join(laneDir, "cases", "runtime-preview-router-parity"), { recursive: true });
        writeFileSync(join(laneDir, "cases", "runtime-preview-router-parity", "parity.json"), caseBody);
        receipt.cases = [{ name: "runtime-preview-router-parity/parity.json", digest: caseDigest }];
      }
      writeFileSync(join(laneDir, `receipt-${lane}.json`), JSON.stringify(receipt));
    }
    rmSync(outAbs, { recursive: true, force: true });
    const accepted = run(dir);
    if (!workingTreeClean(root)) {
      // Hosted collector checkouts are clean; a dirty local checkout must
      // reject here rather than silently collect.
      assert.equal(accepted.status, 1, accepted.stderr);
      assert.match(accepted.stderr, /collector checkout working tree was not clean/u);
    } else {
      assert.equal(accepted.status, 0, accepted.stderr);
      const manifest = JSON.parse(readFileSync(join(outAbs, "result.json"), "utf8"));
      assert.equal(manifest.exitCode, 0);
      assert.equal(manifest.distributed.receipts.length, plan.lanes.length);
      assert.equal(manifest.distributed.captures, 200, "collector accepts the full bounded UI inventory");
      assert.ok(readFileSync(join(outAbs, "gates", "pinned-pi-integration.log"), "utf8").length > 0);
      assert.ok(existsSync(join(outAbs, "cases", "runtime-preview-router-parity", "parity.json")),
        "worker case artifacts travel with the collected scope");
    }

    // A receipt whose event artifact no longer matches its digest is rejected.
    const tamperedReceipt = structuredClone(laneReceipts[0].receipt);
    tamperedReceipt.events.digest = "0".repeat(64);
    writeFileSync(join(dir, `head-receipt-${laneReceipts[0].lane}`, `receipt-${laneReceipts[0].lane}.json`), JSON.stringify(tamperedReceipt));
    rmSync(outAbs, { recursive: true, force: true });
    const tampered = run(dir);
    assert.equal(tampered.status, 1, "a corrupt event inventory must fail closed");
    assert.match(tampered.stderr, /digest does not match/u);

    // A substituted case artifact with the same name is rejected by digest.
    writeFileSync(join(dir, `head-receipt-${laneReceipts[0].lane}`, `receipt-${laneReceipts[0].lane}.json`), JSON.stringify(laneReceipts[0].receipt));
    writeFileSync(join(dir, "head-receipt-integration-a", "cases", "runtime-preview-router-parity", "parity.json"), "{\"substituted\":true}\n");
    rmSync(outAbs, { recursive: true, force: true });
    const substituted = run(dir);
    assert.equal(substituted.status, 1, "a replaced case artifact must fail closed");
    assert.match(substituted.stderr, /declared cases digest does not match/u);
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    rmSync(outAbs, { recursive: true, force: true });
  }
});

test("complete UI capture outputs fit the real worker inventory without losing interaction evidence", () => {
  const temporary = mkdtempSync(join(tmpdir(), "bifrost-ui-inventory-"));
  const fixture = `
import ast, importlib.util, pathlib, sys
source = pathlib.Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("ui_smoke", source)
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
module.OUT = pathlib.Path(sys.argv[2]) / "screenshots" / "ui-smoke"
module.OUT.mkdir(parents=True)
module.consolidate_interaction_evidence()
assert not list(module.OUT.iterdir()), "unrelated focused captures must not create an interaction bundle"
captures = next(node.value for node in ast.walk(ast.parse(source.read_text()))
                if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "captures" for target in node.targets))
for capture in captures.elts:
    for path in module.capture_outputs(capture.elts[0].value):
        path.write_bytes((path.name + " witness\\n").encode())
# Other native UI journeys run after ui-smoke.py and publish these witnesses.
for name in ("init-cancel-narrow", "init-refresh-narrow", "probe-cancel-narrow", "probe-progress-narrow"):
    for suffix in (".png", ".txt"):
        (module.OUT / (name + suffix)).write_text(name)
originals = {path.name: path.read_bytes() for path in module.OUT.iterdir()}
module.consolidate_interaction_evidence()
bundle = (module.OUT / "interaction-evidence.ansi.log").read_bytes()
for name, body in originals.items():
    path = module.OUT / name
    if name.endswith(".png") or path.exists():
        assert path.read_bytes() == body, name
    else:
        assert b"\\n--- " + name.encode() + b" ---\\n" + body in bundle, name
`;
  try {
    const generated = spawnSync("python3", ["-B", "-c", fixture, join(root, "scripts", "ui-smoke.py"), temporary], { encoding: "utf8" });
    assert.equal(generated.status, 0, generated.stderr);
    const inventory = captureInventory(temporary);
    assert.ok(inventory.length <= 200, "all UI journeys must fit the unchanged distributed receipt budget");
    assert.ok(inventory.some(({ name }) => name === "interaction-evidence.ansi.log"));
    for (let index = inventory.length; index < 200; index++) {
      writeFileSync(join(temporary, "screenshots", "ui-smoke", `budget-${index}.txt`), "witness");
    }
    assert.equal(captureInventory(temporary).length, 200);
    writeFileSync(join(temporary, "screenshots", "ui-smoke", "overflow.txt"), "overflow");
    assert.throws(() => captureInventory(temporary), /capture artifact inventory exceeds its file bound/u);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test("distributed verification is wired into the required workflow topology", () => {
  const workflow = readFileSync(join(root, ".github", "workflows", "verification.yml"), "utf8");
  assert.match(workflow, /matrix:\n {8}lane: \[core, integration-a, integration-b, ui, reliability-ui\]/u);
  assert.equal((workflow.match(/fail-fast: false/gu) ?? []).length, 2, "both scope matrices retain evidence on failure");
  assert.equal((workflow.match(/max-parallel: 5/gu) ?? []).length, 2, "matrix parallelism stays bounded");
  assert.match(workflow, /head-acceptance:\n {4}needs: \[head-gates, complexity, static-analysis\]/u);
  assert.match(workflow, /acceptance-merge:\n {4}needs: \[merge-gates, complexity, static-analysis\]/u);
  assert.match(workflow, /needs: \[head-acceptance, acceptance-merge, crap-trend, complexity, static-analysis, finalize-report\]/u);
  assert.match(workflow, /scripts\/verification-collect\.mjs --scope merge/u);
  assert.match(workflow, /node scripts\/verification-verdict\.mjs --head/u,
    "the terminal verdict requires this attempt's collected evidence");
  assert.doesNotMatch(workflow, /merge-multiple: true/u,
    "lane artifact directories preserve producer identity");
  assert.match(workflow, /npm run acceptance -- --verification/u);
  assert.match(workflow, /--proposed-merge --verification/u);
  assert.doesNotMatch(workflow, /npm run acceptance:deterministic -- --proposed-merge\s*$/mu);
  assert.match(workflow, /runs-on: ubuntu-latest\n {4}timeout-minutes: 45\n(?: {4}#.*\n)? {4}env:\n {6}BIFROST_UI_SHARDS: "6"\n {4}strategy:\n {6}fail-fast: false/u,
    "gate workers keep #507's six-shard UI fan-out");
});

test("event sanitization preserves valid JSON, identity fields, matching digests and failed cases", () => {
  const secret = "credential-value-that-must-not-escape";
  const event = {
    type: "test:complete",
    name: "keeps event identity",
    file: "tests/integration/failed.test.mjs",
    passed: false,
    durationMs: 1,
    failure: { message: `Authorization: ${secret}`, stack: `Cookie: session=${secret}`, cause: { message: `x-api-key=${secret}` } },
  };
  const normalized = sanitizeJsonEvent(event);
  const serialized = JSON.stringify(normalized) + "\n";
  const parsed = serialized.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(parsed[0].name, event.name);
  assert.equal(parsed[0].file, event.file);
  assert.equal(parsed[0].passed, false);
  assert.ok(!serialized.includes(secret));
  assert.equal(digestOf(parsed), digestOf([normalized]));
  assert.equal(parsed[0].failure.message, "Authorization: [REDACTED]");
});

function tamperLane(receipts, laneId, mutate) {
  return receipts.map((entry) => {
    if (entry.lane !== laneId) return entry;
    const clone = structuredClone(entry);
    mutate(clone.receipt);
    return clone;
  });
}
