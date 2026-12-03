import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runVerification, validateGateLanes } from "../scripts/verify-release.mjs";
import { fixtureGitEnv, withFixtureEnv } from "./fixtures/git-env.mjs";

const scripts = { test: "true", typecheck: "true", "build:router": "true", "test:integration": "true", "test:ui": "true", "test:ui:reliability": "true" };

function repository(packageScripts = scripts) {
  const root = mkdtempSync(join(tmpdir(), "bifrost-verify-"));
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, ".gitignore"), "screenshots/\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: packageScripts }));
  writeFileSync(join(root, "scripts", "source.js"), "original\n");
  execFileSync("git", ["init", "-q"], { cwd: root, env: fixtureGitEnv() });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "."], { cwd: root, env: fixtureGitEnv() });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: root, env: fixtureGitEnv() });
  return root;
}

function passingGates() {
  return async () => ({ status: 0, stdout: "ok", stderr: "" });
}

function proposedMergeFixture(root) {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env: fixtureGitEnv(), encoding: "utf8" }).trim();
  const tree = execFileSync("git", ["rev-parse", `${commit}^{tree}`], { cwd: root, env: fixtureGitEnv(), encoding: "utf8" }).trim();
  const makeCommit = (message, ...parents) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", tree,
    ...parents.flatMap((parent) => ["-p", parent]), "-m", message,
  ], { cwd: root, env: fixtureGitEnv(), encoding: "utf8" }).trim();
  const baseSha = makeCommit("base", commit);
  const headSha = makeCommit("head", commit);
  const eventSha = makeCommit("merge", baseSha, headSha);
  execFileSync("git", ["update-ref", "refs/heads/proposed-merge", eventSha], { cwd: root, env: fixtureGitEnv() });
  execFileSync("git", ["checkout", "-q", "proposed-merge"], { cwd: root, env: fixtureGitEnv() });
  return { eventName: "pull_request", eventSha, baseSha, headSha, runId: "12345", runAttempt: "2", commonSha: commit, makeCommit };
}

async function verify(root, options = {}) {
  return withFixtureEnv(() => runVerification({ root, checkPreflight: () => "fixture preflight passed", execute: passingGates(), ...options }));
}

test("a failed gate fails the result without source drift", async () => {
  const root = repository();
  try {
    const result = await verify(root, { execute: async ({ index }) => ({ status: index === 0 ? 3 : 0, stdout: "", stderr: "" }) });
    assert.equal(result.exitCode, 1);
    assert.equal(result.gates[1].exitCode, 3);
    assert.equal(result.sourceChangedDuringRun, false);
    assert.equal(result.revisionChangedDuringRun, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("typecheck runs before unit while a failure retains every gate in manifest order", async () => {
  const root = repository();
  const calls = [];
  try {
    const result = await verify(root, { execute: async ({ script }) => {
      calls.push(script);
      return { status: script === "typecheck" ? 3 : 0, stdout: "", stderr: "" };
    } });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(calls.filter((script) => script !== "test:integration"), [
      "typecheck", "test", "build:router", "test:ui", "test:ui:reliability",
    ]);
    assert.equal(calls.filter((script) => script === "test:integration").length, 1);
    assert.deepEqual(result.gates.map(({ id, exitCode }) => [id, exitCode]), [
      ["preflight", 0], ["unit", 0], ["typecheck", 3], ["router-build", 0],
      ["pinned-pi-integration", 0], ["pinned-pi-ui", 0], ["pinned-pi-reliability-ui", 0],
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("source drift alone fails an otherwise passing verification", async () => {
  const root = repository();
  try {
    const result = await verify(root, { execute: async ({ index }) => {
      if (index === 0) writeFileSync(join(root, "scripts", "source.js"), "changed\n");
      return { status: 0, stdout: "ok", stderr: "" };
    } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.gates.every(({ exitCode }) => exitCode === 0), true);
    assert.equal(result.sourceChangedDuringRun, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("executable-bit drift fails an otherwise passing verification", async () => {
  const root = repository();
  try {
    const source = join(root, "scripts", "source.js");
    chmodSync(source, 0o644);
    const result = await verify(root, { execute: async ({ index }) => {
      if (index === 0) chmodSync(source, 0o755);
      return { status: 0, stdout: "ok", stderr: "" };
    } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.gates.every(({ exitCode }) => exitCode === 0), true);
    assert.equal(result.sourceChangedDuringRun, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("clean passing verification records a successful candidate", async () => {
  const root = repository();
  try {
    const result = await verify(root);
    assert.equal(result.exitCode, 0);
    assert.equal(result.workingTreeCleanAtStart, true);
    assert.equal(result.workingTreeCleanAtEnd, true);
    assert.equal(result.sourceHashAtStart, result.sourceHashAtEnd);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("proposed-merge qualification binds event SHA, exact parents, and workflow attempt", async () => {
  const root = repository();
  const foreign = repository();
  try {
    await withFixtureEnv(async () => {
      process.env.GIT_DIR = join(foreign, ".git");
      const proposedMerge = proposedMergeFixture(root);
      const result = await verify(root, { proposedMerge });
      assert.equal(result.exitCode, 0);
      assert.equal(result.proposedMerge.status, "passed");
      assert.equal(result.proposedMerge.checkoutSha, proposedMerge.eventSha);
      assert.deepEqual(result.proposedMerge.parents, [proposedMerge.baseSha, proposedMerge.headSha]);
      assert.equal(result.proposedMerge.runId, "12345");
      assert.equal(result.proposedMerge.runAttempt, "2");
      assert.equal(result.workingTreeCleanAtStart, true);
      assert.equal(result.workingTreeCleanAtEnd, true);
      assert.equal(JSON.parse(readFileSync(join(root, result.manifestPath), "utf8")).proposedMerge.status, "passed");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(foreign, { recursive: true, force: true });
  }
});

async function assertRejectedParentCount(root, fixture, eventSha) {
  execFileSync("git", ["checkout", "-q", eventSha], { cwd: root, env: fixtureGitEnv() });
  const result = await verify(root, { proposedMerge: { ...fixture, eventSha } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.proposedMerge.status, "failed");
  assert.equal(result.gates.length, 1);
  assert.equal(result.gates[0].id, "preflight");
  assert.equal(result.gates[0].exitCode, 1);
}

test("proposed-merge qualification rejects single and extra parents", async () => {
  const root = repository();
  try {
    const fixture = proposedMergeFixture(root);
    await assertRejectedParentCount(root, fixture, fixture.makeCommit("single-parent", fixture.baseSha));
    await assertRejectedParentCount(root, fixture, fixture.makeCommit("extra-parent", fixture.baseSha, fixture.headSha, fixture.commonSha));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("proposed-merge qualification fails closed on wrong revision, parents, or attempt", async () => {
  const root = repository();
  try {
    const valid = proposedMergeFixture(root);
    const cases = [
      { ...valid, eventSha: valid.baseSha },
      { ...valid, eventSha: undefined },
      { ...valid, baseSha: undefined },
      { ...valid, headSha: undefined },
      { ...valid, baseSha: valid.headSha, headSha: valid.baseSha },
      { ...valid, eventName: "push" },
      { ...valid, runId: undefined },
      { ...valid, runAttempt: undefined },
    ];
    for (const proposedMerge of cases) {
      let executed = false;
      const result = await verify(root, { proposedMerge, execute: async () => { executed = true; return { status: 0, stdout: "ok", stderr: "" }; } });
      assert.equal(result.exitCode, 1);
      assert.equal(result.proposedMerge.status, "failed");
      assert.equal(result.gates.length, 1);
      assert.equal(result.gates[0].id, "preflight");
      assert.equal(result.gates[0].exitCode, 1);
      assert.equal(executed, false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pre-existing dirty source cannot pass a revision-bound release gate", async () => {
  const root = repository();
  try {
    writeFileSync(join(root, "scripts", "source.js"), "local candidate\n");
    const result = await verify(root);
    assert.equal(result.exitCode, 1);
    assert.equal(result.workingTreeCleanAtStart, false);
    assert.equal(result.workingTreeCleanAtEnd, false);
    assert.equal(result.sourceChangedDuringRun, false);
    assert.equal(result.sourceHashAtStart, result.sourceHashAtEnd);
    assert.doesNotMatch(readFileSync(join(root, result.manifestPath), "utf8"), /source\.js/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("untracked source drift fails and the manifest records dirty state without paths", async () => {
  const root = repository();
  try {
    const result = await verify(root, { execute: async ({ index }) => {
      if (index === 0) writeFileSync(join(root, "new-source.js"), "new\n");
      return { status: 0, stdout: "ok", stderr: "" };
    } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.sourceChangedDuringRun, true);
    assert.equal(result.workingTreeCleanAtStart, true);
    assert.equal(result.workingTreeCleanAtEnd, false);
    const manifest = readFileSync(join(root, result.manifestPath), "utf8");
    assert.doesNotMatch(manifest, /new-source\.js/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a HEAD-only change fails even when the source tree stays identical", async () => {
  const root = repository();
  try {
    const result = await verify(root, { execute: async ({ index }) => {
      if (index === 0) execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "empty"], { cwd: root, env: fixtureGitEnv() });
      return { status: 0, stdout: "ok", stderr: "" };
    } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.sourceChangedDuringRun, false);
    assert.equal(result.revisionChangedDuringRun, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preflight failure is recorded with its actionable reason", async () => {
  const root = repository();
  try {
    const result = await withFixtureEnv(() => runVerification({ root, checkPreflight: () => { throw new Error("Pillow is missing"); } }));
    assert.equal(result.exitCode, 1);
    assert.equal(result.gates[0].id, "preflight");
    assert.equal(result.gates[0].exitCode, 1);
    assert.match(readFileSync(join(root, result.gates[0].logPath), "utf8"), /Pillow is missing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("symlink target changes are source drift even when both targets contain the same bytes", async () => {
  const root = repository();
  try {
    writeFileSync(join(root, "target-a"), "same bytes\n");
    writeFileSync(join(root, "target-b"), "same bytes\n");
    symlinkSync("target-a", join(root, "source-link"));
    const result = await verify(root, { execute: async ({ index }) => {
      if (index === 0) {
        rmSync(join(root, "source-link"));
        symlinkSync("target-b", join(root, "source-link"));
      }
      return { status: 0, stdout: "ok", stderr: "" };
    } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.sourceChangedDuringRun, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("large spawned gate output stays bounded and preserves its failure tail", async () => {
  const root = repository({ ...scripts, test: "node scripts/large-output.mjs" });
  const marker = "UNIQUE_FAILTAIL_RELEASE_GATE";
  try {
    writeFileSync(join(root, "scripts", "large-output.mjs"), `process.stdout.write("x".repeat(1200000)); process.stderr.write("y".repeat(1200000) + "${marker}"); process.exitCode = 7;`);
    const result = await withFixtureEnv(() => runVerification({ root, checkPreflight: () => "fixture preflight passed" }));
    assert.equal(result.exitCode, 1);
    assert.equal(result.gates[1].exitCode, 7);
    const log = readFileSync(join(root, result.gates[1].logPath), "utf8");
    assert.match(log, new RegExp(marker));
    assert.ok(Buffer.byteLength(log) < 300_000);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("verification rejects a package missing any required gate", async () => {
  const root = repository({ test: "true", typecheck: "true" });
  try {
    const result = await withFixtureEnv(() => runVerification({ root, execute: async () => assert.fail("must not run gates") }));
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /build:router/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const fastLane = ["unit", "typecheck", "router-build", "pinned-pi-ui", "pinned-pi-reliability-ui"];
const integrationLane = ["pinned-pi-integration"];

test("lane partition rejects duplicate, missing, unknown and displaced ids", () => {
  const invalid = [
    ["duplicate within lane", [[...fastLane, "unit"], integrationLane]],
    ["duplicate across lanes", [fastLane, [...integrationLane, "unit"]]],
    ["missing id", [fastLane.slice(0, -1), integrationLane]],
    ["unknown id", [[...fastLane.slice(0, -1), "unknown"], integrationLane]],
    ["displaced id", [["typecheck", "typecheck", ...fastLane.slice(2)], integrationLane]],
  ];
  for (const [name, lanes] of invalid) {
    assert.throws(() => validateGateLanes(lanes), /must partition REQUIRED_GATES exactly once/u, name);
  }
});

test("lane partition accepts the committed layout and a different valid two-lane split", () => {
  assert.doesNotThrow(() => validateGateLanes());
  assert.doesNotThrow(() => validateGateLanes([["unit", "typecheck"], ["router-build", ...integrationLane, "pinned-pi-ui", "pinned-pi-reliability-ui"]]));
});
