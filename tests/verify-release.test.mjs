import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { REQUIRED_GATES, runVerification, validateGateLanes } from "../scripts/verify-release.mjs";
import { DIRECT_PACKAGES, FAMILY_PACKAGES, readPinnedVersion } from "../scripts/check-pi-version.mjs";
import { processGroupExists } from "../scripts/acceptance/core.mjs";
import { fixtureGitEnv, withFixtureEnv } from "./fixtures/git-env.mjs";

const scripts = { test: "true", typecheck: "true", "build:router": "true", "test:integration": "true", "test:ui": "true", "test:ui:reliability": "true" };
// The host pin is owned by package.json, never repeated in a fixture.
const PINNED_PI = readPinnedVersion(fileURLToPath(new URL("..", import.meta.url)));
const piPins = Object.fromEntries(DIRECT_PACKAGES.map((name) => [name, PINNED_PI]));
const piInventory = JSON.stringify(FAMILY_PACKAGES.map((name) => ({ name, version: PINNED_PI, location: `node_modules/${name}` })));

function repository(packageScripts = scripts) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bifrost-verify-")));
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

test("three lanes preserve gate dependencies and complete successful diagnostics in manifest order", async () => {
  const root = repository();
  const calls = [];
  const finished = new Set();
  const pending = new Map(Object.keys(scripts).map((script) => [script, Promise.withResolvers()]));
  const release = (script) => pending.get(script).resolve();
  const run = verify(root, { execute: async ({ script }) => {
    calls.push(script);
    await pending.get(script).promise;
    finished.add(script);
    return { status: 0, stdout: "", stderr: "" };
  } });
  try {
    await waitForGateCondition(() => calls.length >= 3, "three lane starters must enter");
    assert.deepEqual(new Set(calls), new Set(["typecheck", "test:integration", "test:ui"]));
    release("typecheck");
    await waitForGateCondition(() => calls.includes("test"), "unit follows typecheck");
    assert.equal(calls.includes("build:router"), false, "build waits for unit settlement");
    assert.equal(calls.includes("test:ui:reliability"), false, "reliability waits for UI settlement");
    release("test");
    await waitForGateCondition(() => calls.includes("build:router"), "build follows unit");
    release("test:ui");
    await waitForGateCondition(() => calls.includes("test:ui:reliability"), "reliability follows UI");
    ["build:router", "test:ui:reliability", "test:integration"].forEach(release);
    const result = await run;
    assert.equal(result.exitCode, 0);
    assert.deepEqual(new Set(calls.slice(0, 3)), new Set(["typecheck", "test:integration", "test:ui"]), "three lane starters enter before the next gate");
    assert.deepEqual(calls.filter((script) => ["typecheck", "test", "build:router"].includes(script)), [
      "typecheck", "test", "build:router",
    ], "typecheck and unit precede root build");
    assert.deepEqual(calls.filter((script) => ["test:ui", "test:ui:reliability"].includes(script)), ["test:ui", "test:ui:reliability"], "UI suites remain sequential");
    assert.deepEqual([...calls].sort(), Object.keys(scripts).sort(), "each gate executes exactly once");
    assert.equal(finished.size, Object.keys(scripts).length);
    assert.deepEqual(result.gates.map(({ id, exitCode }) => [id, exitCode]), [
      ["preflight", 0], ["unit", 0], ["typecheck", 0], ["router-build", 0],
      ["pinned-pi-integration", 0], ["pinned-pi-ui", 0], ["pinned-pi-reliability-ui", 0],
    ]);
  } finally {
    Object.keys(scripts).forEach(release);
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});

test("first mandatory failure blocks pending gates and waits for active lanes", async () => {
  const root = repository();
  const calls = [];
  const failure = Promise.withResolvers();
  const active = Promise.withResolvers();
  let settled = false;
  const run = verify(root, { execute: async ({ script }) => {
    calls.push(script);
    if (script === "typecheck") { await failure.promise; return { status: 3, stdout: "", stderr: "first failure" }; }
    await active.promise;
    return { status: 0, stdout: "", stderr: "" };
  } }).then((result) => { settled = true; return result; });
  try {
    await waitForGateCondition(() => calls.length >= 3, "all lane starters enter");
    failure.resolve();
    await waitForGateCondition(() => {
      const dir = join(root, "screenshots", "verification");
      return readdirSync(dir).some((name) => existsSync(join(dir, name, "logs", "typecheck.log")));
    }, "first failure recorded");
    assert.equal(settled, false);
    active.resolve();
    const result = await run;
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /typecheck failed/u);
    assert.deepEqual(calls.sort(), ["test:integration", "test:ui", "typecheck"]);
    assert.deepEqual(result.gates.filter((gate) => gate.blocked).map((gate) => gate.id), ["unit", "router-build", "pinned-pi-reliability-ui"]);
    assert.ok(result.gates.filter((gate) => gate.blocked).every((gate) => gate.exitCode === null && !gate.logPath));
  } finally {
    failure.resolve();
    active.resolve();
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});

test("independent lane failure preserves first reason after later failures", async () => {
  const root = repository();
  const calls = [];
  const first = Promise.withResolvers();
  const others = Promise.withResolvers();
  const run = verify(root, { execute: async ({ script }) => {
    calls.push(script);
    await (script === "test:integration" ? first.promise : others.promise);
    return { status: 7, stdout: "", stderr: script };
  } });
  try {
    await waitForGateCondition(() => calls.length === 3, "all starters enter");
    first.resolve();
    await waitForGateCondition(() => {
      const dir = join(root, "screenshots", "verification");
      return readdirSync(dir).some((name) => existsSync(join(dir, name, "logs", "pinned-pi-integration.log")));
    }, "first failure recorded");
    others.resolve();
    const result = await run;
    assert.match(result.error, /^pinned-pi-integration failed/u);
    assert.equal(result.exitCode, 1);
    assert.equal(calls.length, 3);
    assert.equal(result.gates.filter((gate) => gate.exitCode === 7).length, 3);
    assert.equal(result.gates.filter((gate) => gate.blocked).length, 3);
  } finally {
    first.resolve();
    others.resolve();
    await run;
    rmSync(root, { recursive: true, force: true });
  }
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
  assert.equal(result.gates.length, REQUIRED_GATES.length + 1);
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
      assert.equal(result.gates.length, REQUIRED_GATES.length + 1);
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

async function waitForGateCondition(predicate, message, boundMs = 8_000) {
  const deadline = Date.now() + boundMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(25);
  }
}

function installCancellationFixture(root) {
  mkdirSync(join(root, "scripts", "acceptance"));
  for (const file of ["verify-release.mjs", "resolve-test-binary.mjs", "check-pi-version.mjs", "acceptance/core.mjs"]) {
    copyFileSync(new URL("../scripts/" + file, import.meta.url), join(root, "scripts", file));
  }
  // Real preflight reads the pinned host from this fixture manifest.
  writeFileSync(join(root, "package.json"), JSON.stringify({
    scripts, devDependencies: piPins, peerDependencies: piPins, pi: { minPiVersion: PINNED_PI },
  }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nprintf '${PINNED_PI}\\n'\n`, { mode: 0o700 });
  writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  // A bounded npm stand-in is its own gate leader. No nested child can escape
  // the fixture; even a cancelled verifier without handlers cannot strand it.
  writeFileSync(join(bin, "npm"), `#!/usr/bin/env node
const fs = require("node:fs");
// Preflight validates the installed Pi family before any gate starts.
if (process.argv[2] === "query") {
  process.stdout.write(${JSON.stringify(piInventory)});
  process.exit(0);
}
const gate = process.argv[3];
// The independent watchdog must outlive cancellation setup under concurrent CI load.
const deadline = setTimeout(() => process.exit(9), 60_000);
process.on("SIGTERM", () => {
  if (gate === "typecheck") return;
  clearTimeout(deadline);
  process.exit(0);
});
// Publish readiness only after the complete PID is written. The parent can
// observe an empty file between open and write, even with writeFileSync.
const ready = "screenshots/" + gate.replaceAll(":", "-") + ".pid";
fs.writeFileSync(ready + ".tmp", String(process.pid));
fs.renameSync(ready + ".tmp", ready);
`, { mode: 0o700 });
  execFileSync("git", ["add", "."], { cwd: root, env: fixtureGitEnv() });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "cancellation fixture"], { cwd: root, env: fixtureGitEnv() });
  return bin;
}

for (const name of ["SIGINT", "SIGTERM"]) {
  test(`default CLI settles active gate groups and refuses late admissions after ${name}`, { skip: process.platform === "win32", timeout: 90_000 }, async () => {
    const root = repository();
    const bin = installCancellationFixture(root);
    const shots = join(root, "screenshots");
    const initial = ["typecheck", "test-integration", "test-ui"].map((gate) => join(shots, gate + ".pid"));
    const child = spawn(process.execPath, [join(root, "scripts", "verify-release.mjs")], {
      cwd: root, env: { ...fixtureGitEnv(), PATH: bin + delimiter + process.env.PATH, PI_BIN: join(bin, "pi"), AGENT_TUI_BIN: join(bin, "pi") },
      stdio: "ignore",
    });
    const closed = once(child, "close");
    let pids = [];
    try {
      await waitForGateCondition(() => initial.every(existsSync), "all three gate leaders must be ready");
      pids = initial.map((file) => Number(readFileSync(file, "utf8")));
      assert.ok(pids.every((pid) => pid > 0 && processGroupExists(pid)), `all three owned gate groups must be active: ${JSON.stringify(pids)}`);
      child.kill(name);
      await waitForGateCondition(() => child.exitCode !== null, "verifier must stop after cancellation");
      const [code, childSignal] = await closed;
      assert.equal(childSignal, null, "default CLI must handle the signal");
      assert.equal(code, 1);
      assert.ok(pids.every((pid) => !processGroupExists(pid)), "cancelled gate groups must settle before verifier exit");
      const admitted = readdirSync(shots).filter((file) => file.endsWith(".pid")).sort();
      assert.deepEqual(admitted, ["test-integration.pid", "test-ui.pid", "typecheck.pid"], "no gate may start after cancellation");
      const manifests = join(shots, "verification");
      const manifest = JSON.parse(readFileSync(join(manifests, readdirSync(manifests)[0], "result.json"), "utf8"));
      assert.equal(manifest.exitCode, 1);
      assert.match(manifest.error, new RegExp(name));
      assert.deepEqual(manifest.gates.map((gate) => gate.id), ["preflight", ...REQUIRED_GATES.map(([id]) => id)]);
      assert.ok(manifest.gates.slice(1).every((gate) => gate.exitCode !== 0));
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await closed;
      // The stand-in's independent lifetime bound contains the old-code fault.
      // Never signal a numeric PID read from a file during fallback cleanup.
      await waitForGateCondition(() => pids.every((pid) => !processGroupExists(pid)), "fixture gate groups did not expire", 65_000);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
