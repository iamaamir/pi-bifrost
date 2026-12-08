import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { gateDirectory, gitTruth, installedToolVersions, matchNamedTestEvent, parseArgs, sourceFingerprint, summarizeCases } from "../scripts/acceptance/core.mjs";
import { buildGateEvidenceCases, collectedEvidenceErrors, runChild, supportingTestCase, terminateProcessGroup, validateProposedMergeManifest, verificationGateEnvironment, writeNodeTestEventsArtifact } from "../scripts/acceptance.mjs";
import { REQUIRED_GATES } from "../scripts/verify-release.mjs";
import { fixtureGitEnv, withFixtureEnv } from "./fixtures/git-env.mjs";

const temporary = [];
after(() => temporary.forEach((path) => rmSync(path, { recursive: true, force: true })));

// ── acceptance-artifact privacy projection ──────────────────────
//
// The real acceptance artifact boundary is the Node test event reporter +
// writeNodeTestEventsArtifact: the reporter projects each Node test event onto a
// declared, structural field set, and the artifact writer serializes the same
// projection to `gates/node-test-events.jsonl`. That projection is deliberately
// NOT a content-free redaction layer:
//   * `name`, `file`, and `line` are intentional SOURCE fields (which test ran),
//   * `failure.code/failureType/message/stack/cause` are intentional bounded
//     DIAGNOSTIC fields, sanitized only for secret-shaped tokens.
// This suite therefore asserts the scoped structural allowlist plus an
// off-channel canary exclusion. It does not assert the artifact is content-free,
// which would invent a policy this boundary does not have.
const PROJECTED_TEST_EVENT_KEYS = new Set(["type", "name", "file", "line", "passed", "skipped", "todo", "durationMs", "failure"]);
const PROJECTED_FAILURE_KEYS = new Set(["code", "failureType", "message", "stack", "cause"]);
const OFFCHANNEL_CANARY = "CANARY_OFFCHANNEL_diagnostic_9a4f";
const DIAGNOSTIC_CANARY = "CANARY_DIAGNOSTIC_2c7b";
const SECRET_CANARY = "sk-CANARY_ACCEPTANCE_7d1e";
const OVERSIZE_TAIL_SENTINEL = "TAIL_SENTINEL_NEVER_PROJECTED_6f2a";
const MERGE_EXPECTED = {
  eventName: "pull_request",
  eventSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  headSha: "c".repeat(40),
  runId: "12345",
  runAttempt: "2",
};

function proposedMergeManifest(expected = MERGE_EXPECTED) {
  const timestamp = "2026-11-29T00:00:00.000Z";
  const hash = "d".repeat(64);
  return {
    version: 1,
    headSha: expected.eventSha,
    headShaAtEnd: expected.eventSha,
    workingTreeCleanAtStart: true,
    workingTreeCleanAtEnd: true,
    revisionChangedDuringRun: false,
    sourceHashAtStart: hash,
    sourceHashAtEnd: hash,
    sourceChangedDuringRun: false,
    proposedMerge: {
      ...expected,
      checkoutSha: expected.eventSha,
      parents: [expected.baseSha, expected.headSha],
      status: "passed",
      errors: [],
    },
    startedAt: timestamp,
    endedAt: timestamp,
    exitCode: 0,
    gates: [
      { id: "preflight", script: null, startedAt: timestamp, endedAt: timestamp, exitCode: 0, logPath: "preflight.log" },
      ...REQUIRED_GATES.map(([id, script]) => ({ id, script, startedAt: timestamp, endedAt: timestamp, exitCode: 0, logPath: `${id}.log` })),
    ],
  };
}

function assertFailedMergeJourneys(failed, successful, marker) {
  assert.equal(failed.qualification?.status, "failed");
  assert.equal(failed.evidence.exitCode, 1);
  assert.equal(failed.evidence.cases.find((row) => row.id === "gate:typecheck")?.status, "failed");
  // The successful fixture has only the real journey inventory after the
  // terminal-capture row. Compare that exact ordered inventory.
  const start = successful.evidence.cases.findIndex((row) => row.id === "r14-local-artifact-privacy");
  assert.ok(start >= 0);
  const expected = successful.evidence.cases.slice(start).filter((row) => row.id !== "candidate-stable").map((row) => row.id);
  const blocked = failed.evidence.cases.filter((row) => expected.includes(row.id));
  assert.deepEqual(blocked.map((row) => row.id), expected);
  assert.ok(blocked.every((row) => row.status === "blocked" && row.required && row.attempts.length === 0 && row.artifacts.length === 0));
  assert.ok(blocked.every((row) => row.detail.includes("proposed-merge qualification failed") && row.detail.includes("typecheck failed")));
  assert.equal(existsSync(marker), false);
}

function writeProposedMergeManifest(root, manifestPath, manifest) {
  const fullPath = join(root, manifestPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...manifest, manifestPath };
}

function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Scoped structural allowlist for one projected Node test event. The exact key
 * set is asserted (an undeclared field fails) and the failure cause chain must
 * stay inside the declared diagnostic keys and bounded depth; nothing here
 * asserts the *values* are privacy-free, because source/diagnostic values are
 * intentionally carried.
 */
function assertProjectedTestEvent(event, label) {
  for (const key of Object.keys(event)) {
    assert.equal(PROJECTED_TEST_EVENT_KEYS.has(key), true, `${label}: key outside the declared acceptance projection: ${key}`);
  }
  assert.equal(event.type, "test:complete", `${label}: must be a terminal test event`);
  assert.equal(typeof event.name, "string", `${label}: must carry the source test name`);
  assert.equal(typeof event.file, "string", `${label}: must carry the source file`);
  assert.equal(typeof event.passed, "boolean", `${label}: must carry the pass/fail result`);
  let depth = 0;
  for (let failure = event.failure; failure !== undefined; failure = failure.cause) {
    assert.ok(depth <= 2, `${label}: failure cause depth must stay bounded`);
    for (const key of Object.keys(failure)) {
      assert.equal(PROJECTED_FAILURE_KEYS.has(key), true, `${label}: failure key outside the declared acceptance projection: ${key}`);
    }
    depth += 1;
  }
}

/** Run a real node:test process through a real reporter and parse its JSONL. */
function runRealReporter({ reporterPath, testFile }) {
  const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporterPath}`, testFile], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: tmpdir() },
  });
  const events = (result.stdout ?? "").split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  return { status: result.status, stderr: result.stderr ?? "", events };
}

/** Write the same real fixture used by both the contract and its fault control. */
function writeProjectionFixture(directory) {
  const testFile = join(directory, "projection.test.mjs");
  writeFileSync(testFile, [
    'import { it } from "node:test";',
    'it("drops an off-channel diagnostic canary", (t) => {',
    `  t.diagnostic("${OFFCHANNEL_CANARY} must never reach the projection");`,
    "});",
    'it("carries a bounded diagnostic failure", () => {',
    `  const cause = new Error(\`route failed for ${DIAGNOSTIC_CANARY}\`);`,
    '  cause.code = "E_SYNTHETIC_CAUSE";',
    `  const error = new Error(\`upstream rejected \${"${SECRET_CANARY}"}\`);`,
    '  error.code = "E_SYNTHETIC_ROUTE";',
    "  error.cause = cause;",
    "  throw error;",
    "});",
    'it("bounds an oversized diagnostic message", () => {',
    `  throw new Error("A".repeat(8192) + "${OVERSIZE_TAIL_SENTINEL}");`,
    "});",
  ].join("\n") + "\n");
  return testFile;
}

describe("acceptance runner boundary", () => {
  it("requires the exact current proposed-merge manifest for independent artifact upload", () => {
    const root = mkdtempSync(join(tmpdir(), "bifrost-merge-manifest-"));
    temporary.push(root);
    const manifestPath = "screenshots/verification/run-12345/result.json";
    const output = join(root, "github-output");
    writeFileSync(output, "");
    const manifest = proposedMergeManifest();
    const verification = writeProposedMergeManifest(root, manifestPath, manifest);
    const valid = validateProposedMergeManifest({ root, verification, expected: MERGE_EXPECTED, requiredGates: REQUIRED_GATES, env: { GITHUB_OUTPUT: output } });
    assert.equal(valid.status, "passed", JSON.stringify(valid.errors));
    assert.equal(valid.manifestPath, manifestPath);
    assert.equal(readFileSync(output, "utf8"), `manifest=${manifestPath}\n`);

    const stale = proposedMergeManifest({ ...MERGE_EXPECTED, runAttempt: "1" });
    writeProposedMergeManifest(root, manifestPath, stale);
    writeFileSync(output, "");
    const rejected = validateProposedMergeManifest({ root, verification, expected: MERGE_EXPECTED, requiredGates: REQUIRED_GATES, env: { GITHUB_OUTPUT: output } });
    assert.equal(rejected.status, "failed");
    assert.match(rejected.errors.join(" "), /differs from verifier result/u);
    assert.match(rejected.errors.join(" "), /event and workflow attempt/u);
    assert.equal(readFileSync(output, "utf8"), `manifest=${manifestPath}\n`);

    const missing = validateProposedMergeManifest({
      root,
      verification: { ...verification, manifestPath: "screenshots/verification/missing/result.json" },
      expected: MERGE_EXPECTED,
      requiredGates: REQUIRED_GATES,
      env: { GITHUB_OUTPUT: output },
    });
    assert.equal(missing.status, "failed");
    assert.match(missing.errors.join(" "), /missing or unreadable/u);

    const outside = mkdtempSync(join(tmpdir(), "bifrost-foreign-manifest-"));
    temporary.push(outside);
    writeFileSync(join(outside, "result.json"), JSON.stringify(manifest));
    symlinkSync(outside, join(root, "screenshots", "verification", "foreign"), "dir");
    writeFileSync(output, "");
    const foreign = validateProposedMergeManifest({
      root,
      verification: { ...verification, manifestPath: "screenshots/verification/foreign/result.json" },
      expected: MERGE_EXPECTED,
      requiredGates: REQUIRED_GATES,
      env: { GITHUB_OUTPUT: output },
    });
    assert.equal(foreign.status, "failed");
    assert.match(foreign.errors.join(" "), /outside its run-owned directory/u);
    assert.equal(readFileSync(output, "utf8"), "", "foreign symlink content must not be sent to artifact upload");
  });

  it("rejects a proposed-merge manifest that omits a required gate", () => {
    const root = mkdtempSync(join(tmpdir(), "bifrost-merge-manifest-gate-"));
    temporary.push(root);
    const manifestPath = "screenshots/verification/run-12345/result.json";
    const manifest = proposedMergeManifest();
    manifest.gates.pop();
    const verification = writeProposedMergeManifest(root, manifestPath, manifest);
    const result = validateProposedMergeManifest({ root, verification, expected: MERGE_EXPECTED, requiredGates: REQUIRED_GATES, env: {} });
    assert.equal(result.status, "failed");
    assert.match(result.errors.join(" "), /successful full verification/u);
  });

  it("defaults to deterministic and rejects unknown flags before profile loading", () => {
    assert.equal(parseArgs([]).profile, "deterministic");
    assert.equal(parseArgs(["--proposed-merge"]).proposedMerge, true);
    assert.throws(() => parseArgs(["--profile", "contract", "--proposed-merge"]), /requires --profile deterministic/);
    assert.throws(() => parseArgs(["--profil", "live"]), /Unknown acceptance flag/);
  });

  it("rejects unknown CLI flags without starting a profile", () => {
    const script = new URL("../scripts/acceptance.mjs", import.meta.url);
    const result = spawnSync(process.execPath, [script.pathname, "--not-a-real-flag"], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown acceptance flag/);
    assert.doesNotMatch(result.stdout, /Acceptance deterministic:/);
  });

  it("runs the real contract CLI to final stable-fingerprint evidence", { timeout: 240_000 }, () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-acceptance-cli-home-"));
    temporary.push(home);
    const sparseBin = join(home, "bin");
    mkdirSync(sparseBin);
    symlinkSync(process.execPath, join(sparseBin, "node"));
    for (const binary of ["npm", "git", "python3"]) {
      const source = process.env.PATH?.split(delimiter).map((directory) => join(directory, binary)).find(existsSync);
      if (source) symlinkSync(source, join(sparseBin, binary));
    }
    const sparsePath = [join(process.cwd(), "node_modules", ".bin"), sparseBin].join(delimiter);
    const resolvedPi = sparsePath.split(delimiter).map((directory) => join(directory, "pi")).find(existsSync);
    assert.equal(resolvedPi, join(process.cwd(), "node_modules", ".bin", "pi"));
    const script = fileURLToPath(new URL("../scripts/acceptance.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script, "--profile", "contract"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 220_000,
      env: { PATH: sparsePath, HOME: home, CI: "1" },
    });
    const evidenceLine = (result.stdout ?? "").match(/^Evidence: (.+)$/m)?.[1];
    const evidencePath = evidenceLine ? join(process.cwd(), evidenceLine) : undefined;
    let succeeded = false;
    try {
      assert.equal(result.error, undefined, result.error?.message);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /Acceptance contract: passed/);
      assert.ok(evidencePath, result.stdout);
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
      assert.equal(evidence.profile, "contract");
      assert.equal(evidence.exitCode, 0);
      assert.equal(evidence.source.changedDuringRun, false);
      assert.equal(evidence.source.fingerprintAtStart, evidence.source.fingerprintAtEnd);
      assert.equal(evidence.cases.find((item) => item.id === "candidate-stable")?.status, "passed");
      const faultCaseDir = join(dirname(evidencePath), "cases", "native-codex-temperature-fault-red");
      assert.ok(existsSync(join(faultCaseDir, "fault-injected-probe.ts")));
      assert.equal(existsSync(join(faultCaseDir, "fault-fixture")), false);
      succeeded = true;
    } finally {
      if (succeeded && evidencePath) rmSync(join(evidencePath, ".."), { recursive: true, force: true });
    }
  });

  it("resolves a normal child close after checking the detached process group", async () => {
    const result = await runChild(process.execPath, ["-e", "process.stdout.write('complete')"], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "complete");
  });

  it("requires explicit bounded live opt-in and exact model allowlists", () => {
    assert.throws(() => parseArgs(["--profile", "live"]), /--allow-live/);
    assert.throws(() => parseArgs(["--profile", "live", "--allow-live"]), /exact --allow-model/);
    assert.throws(() => parseArgs(["--profile", "live", "--allow-live", "--allow-model", "provider"]), /exact --allow-model/);
    assert.throws(() => parseArgs(["--profile", "live", "--allow-live", "--allow-model", "p/m", "--allow-model", "q/n"]), /exactly one/);
    assert.throws(() => parseArgs(["--profile", "live", "--allow-live", "--allow-model", "p/*"]), /exact --allow-model/);
    assert.throws(() => parseArgs(["--profile", "live", "--allow-live", "--allow-model", "p/m", "--max-requests-per-model", "5"]), /may not exceed 4/);
    const parsed = parseArgs(["--profile=live", "--allow-live", "--allow-model", "p/m", "--deadline-seconds=30"]);
    assert.deepEqual(parsed.allowModels, ["p/m"]);
    assert.equal(parsed.deadlineSeconds, 30);
    assert.equal(parsed.maxRequestsPerModel, 4);
  });

  it("fails required blocked or missing cases while allowing optional deferred rows", () => {
    const summary = summarizeCases([
      { status: "passed" },
      { status: "blocked" },
      { status: "blocked", required: false },
      { status: "missing" },
      { status: "deferred", required: false },
    ]);
    assert.deepEqual(summary, { required: 3, passed: 1, failed: 0, blocked: 2, missing: 1, deferred: 1, exitCode: 1 });
    assert.equal(summarizeCases([{ status: "passed" }, { status: "deferred", required: false }]).exitCode, 0);
  });

  it("records installed package versions separately from declared ranges", () => {
    const versions = installedToolVersions(new URL("..", import.meta.url).pathname);
    const installedTypeScript = JSON.parse(readFileSync(new URL("../node_modules/typescript/package.json", import.meta.url), "utf8")).version;
    const declared = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).devDependencies;
    assert.equal(versions.installed.typescript, installedTypeScript);
    assert.equal(versions.declared.typescript, declared.typescript);
    assert.match(versions.installed.agentTui, /\d+\.\d+\.\d+/);
    assert.equal(versions.installed.agentTuiNative.package, `agent-tui-${process.platform}-${process.arch}`);
    assert.equal(versions.installed.agentTuiNative.platformArch, `${process.platform}-${process.arch}`);
    assert.match(versions.installed.agentTuiNative.executableVersion, /^agent-tui \d+\.\d+\.\d+$/);
    assert.equal(versions.installed.agentTuiNative.executableVersion, `agent-tui ${versions.installed.agentTuiNative.version}`);
    assert.match(versions.installed.agentTuiNative.binarySha256, /^[a-f0-9]{64}$/);
    assert.equal(versions.declared.agentTui, declared["agent-tui"]);
    assert.notEqual(versions.installed.agentTui, versions.declared.agentTui);
  });

  it("builds a sanitized, isolated gate environment with the loopback network fence", () => {
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "ambient-secret-fixture";
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-env-"));
    temporary.push(directory);
    try {
      const { env, violationPath } = verificationGateEnvironment({ root: process.cwd(), artifactDir: directory, script: "test:integration", sourceEnv: { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: "/fixture/push.json", GITHUB_TOKEN: "ambient-token-fixture" } });
      assert.equal(env.GITHUB_EVENT_NAME, "push");
      assert.equal(env.GITHUB_EVENT_PATH, "/fixture/push.json");
      assert.equal(env.GITHUB_TOKEN, undefined);
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.HOME, join(directory, "gates", "test-integration", "home"));
      assert.equal(env.PI_CODING_AGENT_DIR, join(env.HOME, ".pi", "agent"));
      assert.equal(env.PATH.split(delimiter)[0], join(process.cwd(), "node_modules", ".bin"));
      assert.equal(env.BIFROST_TEST_ALLOW_LOOPBACK, "1");
      assert.equal(env.BIFROST_TEST_NETWORK_VIOLATIONS, violationPath);
      assert.equal(env.NODE_OPTIONS, `--require=${join(process.cwd(), "scripts", "test-outbound-guard.cjs")}`);
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  it("passes the shard setting only to the full UI smoke gate", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-ui-shard-env-"));
    temporary.push(directory);
    const gate = (script, sourceEnv) => verificationGateEnvironment({
      root: process.cwd(), artifactDir: directory, script, sourceEnv,
    }).env;
    const sourceEnv = { BIFROST_UI_SHARDS: "6", BIFROST_UI_SHARD_INDEX: "3" };
    assert.equal(gate("test:ui", sourceEnv).BIFROST_UI_SHARDS, "6");
    assert.equal(gate("test:ui", {}).BIFROST_UI_SHARDS, undefined);
    assert.equal(gate("test:ui", sourceEnv).BIFROST_UI_SHARD_INDEX, undefined);
    for (const script of ["test:integration", "test:ui:reliability", "test", "journey-first-use"]) {
      assert.equal(gate(script, sourceEnv).BIFROST_UI_SHARDS, undefined, script);
    }
  });

  it("allows only loopback requests and records an attempted external request", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-fence-"));
    temporary.push(directory);
    const server = createServer((_request, response) => { response.end("ok"); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const violationPath = join(directory, "violations.log");
    const guardPath = fileURLToPath(new URL("../scripts/test-outbound-guard.cjs", import.meta.url));
    const script = `import dgram from 'node:dgram';const response=await fetch('http://127.0.0.1:${port}');if(!response.ok)process.exit(2);try{await fetch('https://example.invalid')}catch{};const udp=dgram.createSocket('udp4');try{udp.send(Buffer.from('fixture'),53,'8.8.8.8',()=>{})}catch{}`;
    try {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", script], { env: {
          PATH: process.env.PATH,
          HOME: directory,
          BIFROST_TEST_ALLOW_LOOPBACK: "1",
          BIFROST_TEST_NETWORK_VIOLATIONS: violationPath,
          NODE_OPTIONS: `--require=${guardPath}`,
        }, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.once("error", reject);
        child.once("close", (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(result.status, 0, result.stderr);
      const violations = readFileSync(violationPath, "utf8");
      assert.match(violations, /blocked fetch to https:\/\/example\.invalid/);
      assert.match(violations, /blocked UDP datagram to 8\.8\.8\.8/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("blocks when an expected exact Node test event has no matching completed test", () => {
    const events = [
      { file: "/repo/tests/routing.test.ts", name: "defaults to first", passed: true },
      { file: "/repo/tests/routing.test.ts", name: "file:///repo/tests/routing.test.ts", passed: true },
    ];
    assert.equal(matchNamedTestEvent(events, { file: "tests/routing.test.ts", name: "defaults to random" }, "/repo"), undefined);
    assert.equal(matchNamedTestEvent(events, { file: "tests/routing.test.ts", name: "defaults to first" }, "/repo").passed, true);
  });

  for (const ambiguous of [false, true]) {
    it(`blocks ${ambiguous ? "ambiguous" : "missing"} required results at the acceptance report boundary`, () => {
      const target = { id: "support:required-report", requirement: "R16", file: "tests/required-report.test.mjs", name: "required witness", boundary: "required acceptance report" };
      const event = { type: "test:complete", file: join(process.cwd(), target.file), name: target.name, passed: true };
      const result = supportingTestCase({ target, testEvents: ambiguous ? [event, event] : [], artifactDir: tmpdir(), root: process.cwd(), eventPath: "events.jsonl" });
      assert.equal(result.status, "blocked", `${ambiguous ? "ambiguous" : "missing"} required result must block the report case`);
      assert.equal(result.id, target.id);
      assert.equal(result.required, true);
      assert.equal(result.detail, `The pinned test runner did not emit the exact required test result: ${target.file} — ${target.name}`);
    });
  }

  for (const fault of [
    { label: "missing-result", anchor: '!result ? "blocked"', replacement: '!result ? "passed"' },
    { label: "missing-artifact", anchor: '!hasCaseArtifact ? "blocked"', replacement: '!hasCaseArtifact ? "passed"' },
  ]) {
    it(`fault control: the ${fault.label} guard is required by the acceptance report`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-report-guard-"));
      const sourceUrl = new URL("../scripts/acceptance.mjs", import.meta.url);
      const source = readFileSync(sourceUrl, "utf8");
      const copy = source.replace(/from "(\.\/[^"]+)"/gu, (_, specifier) => `from ${JSON.stringify(new URL(specifier, sourceUrl).href)}`);
      assert.equal(copy.split(fault.anchor).length, 2, "report guard fault anchor must be unique");
      const file = join(directory, "acceptance.mjs");
      const target = { id: "support:required-report", requirement: "R16", file: "tests/required-report.test.mjs", name: "required witness", boundary: "required acceptance report", ...(fault.label === "missing-artifact" ? { caseArtifact: "absent.json" } : {}) };
      const testEvents = fault.label === "missing-artifact" ? [{ type: "test:complete", file: join(process.cwd(), target.file), name: target.name, passed: true }] : [];
      const requireBlocked = (consumer) => assert.equal(consumer({ target, testEvents, artifactDir: directory, root: process.cwd(), eventPath: "events.jsonl" }).status, "blocked", `a ${fault.label} report case must stay blocked`);
      try {
        writeFileSync(file, copy);
        requireBlocked((await import(pathToFileURL(file).href)).supportingTestCase);
        writeFileSync(file, copy.replace(fault.anchor, fault.replacement));
        const mutant = await import(pathToFileURL(file).href + "?fault");
        assert.throws(() => requireBlocked(mutant.supportingTestCase), { code: "ERR_ASSERTION", message: new RegExp(`a ${fault.label} report case must stay blocked`) });
        writeFileSync(file, copy);
        requireBlocked((await import(pathToFileURL(file).href + "?restored")).supportingTestCase);
        assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), createHash("sha256").update(copy).digest("hex"), "report source copy must be restored byte-for-byte");
        assert.equal(readFileSync(sourceUrl, "utf8"), source, "submitted report source must remain untouched");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  it("rejects ambiguous duplicate exact test events instead of accepting the first pass", () => {
    const events = [
      { file: "/repo/tests/routing.test.ts", name: "defaults to first", passed: true },
      { file: "/repo/tests/routing.test.ts", name: "defaults to first", passed: false, skipped: true },
    ];
    assert.equal(matchNamedTestEvent(events, { file: "tests/routing.test.ts", name: "defaults to first" }, "/repo"), undefined);
  });

  it("reports real Node skip and TODO results as non-passing required events", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-reporter-"));
    temporary.push(directory);
    const testFile = join(directory, "skipped.test.mjs");
    writeFileSync(testFile, "import { it } from 'node:test';\nit.skip('required skipped case', () => {});\nit.todo('required todo case', () => {});\n");
    const reporterPath = fileURLToPath(new URL("../scripts/acceptance/test-event-reporter.mjs", import.meta.url));
    const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporterPath}`, testFile], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: tmpdir() },
    });
    assert.equal(result.status, 0, result.stderr);
    const events = result.stdout.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
    const skipped = events.find((event) => event.name === "required skipped case");
    const todo = events.find((event) => event.name === "required todo case");
    assert.deepEqual({ passed: skipped.passed, skipped: skipped.skipped, todo: skipped.todo }, { passed: false, skipped: true, todo: false });
    assert.deepEqual({ passed: todo.passed, skipped: todo.skipped, todo: todo.todo }, { passed: false, skipped: false, todo: true });
    for (const event of [skipped, todo]) {
      assert.equal(typeof event.file, "string", "the real reporter must identify its skipped/TODO witness");
      const result = supportingTestCase({ target: { id: "support:nonpassing", requirement: "R16", file: event.file, name: event.name, boundary: "real reporter result" }, testEvents: events, artifactDir: directory, root: directory, eventPath: "events.jsonl" });
      assert.equal(result.status, "failed", "real skip/TODO events must fail the required report case");
    }
  });

  it("keeps bounded actionable failure diagnostics while redacting secrets in real Node events", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-reporter-failure-"));
    temporary.push(directory);
    const testFile = join(directory, "failure.test.mjs");
    writeFileSync(testFile, `import { it } from 'node:test';\nit('synthetic routed failure', () => { const cause = new Error('upstream returned 429\\nAuthorization: Bearer sk-live-sentinel-123456789\\nCookie: sid=sentinel-cookie\\nJWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZW50aW5lbCJ9.signature'); cause.code = 'E_SYNTHETIC_UPSTREAM'; const error = new Error('fallback route was not attempted'); error.cause = cause; throw error; });\n`);
    const reporterPath = fileURLToPath(new URL("../scripts/acceptance/test-event-reporter.mjs", import.meta.url));
    const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporterPath}`, testFile], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: tmpdir() },
    });
    assert.equal(result.status, 1, result.stderr);
    const events = result.stdout.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
    const failure = events.find((event) => event.name === "synthetic routed failure");
    assert.equal(failure.passed, false);
    assert.match(failure.failure.message, /fallback route was not attempted/);
    assert.equal(failure.failure.cause.cause.code, "E_SYNTHETIC_UPSTREAM");
    assert.match(failure.failure.cause.cause.message, /upstream returned 429/);
    const serialized = JSON.stringify(failure.failure);
    assert.doesNotMatch(serialized, /sk-live-sentinel-123456789|sentinel-cookie|eyJhbGciOiJIUzI1NiJ9/);
    assert.ok(serialized.length < 20_000, "diagnostic fields should remain bounded");
    assert.equal(Object.hasOwn(failure.failure.cause.cause, "actual"), false);
    assert.equal(Object.hasOwn(failure.failure.cause.cause, "expected"), false);

    const evidencePath = writeNodeTestEventsArtifact({ root: directory, artifactDir: join(directory, "evidence"), testEvents: events });
    const evidenceText = readFileSync(evidencePath, "utf8");
    assert.doesNotMatch(evidenceText, /sk-live-sentinel-123456789|sentinel-cookie|eyJhbGciOiJIUzI1NiJ9/);
    assert.match(evidenceText, /fallback route was not attempted/);
  });

  it("assembles release gate evidence including its recorded network guard artifact", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-gate-evidence-"));
    temporary.push(directory);
    const artifactDir = join(directory, "acceptance");
    const gateLog = join(directory, "verify.log");
    writeFileSync(gateLog, "gate completed\n");
    const networkLog = join(gateDirectory(artifactDir, "test:integration"), "network-violations.log");
    mkdirSync(join(networkLog, ".."), { recursive: true });
    writeFileSync(networkLog, "");
    const cases = buildGateEvidenceCases({
      verification: { gates: [{ id: "integration", script: "test:integration", exitCode: 0, logPath: "verify.log", startedAt: "start", endedAt: "end" }] },
      root: directory,
      artifactDir,
    });
    assert.deepEqual(cases[0].artifacts, ["acceptance/gates/integration.log", "acceptance/gates/test-integration/network-violations.log"]);
  });

  it("reports an unstarted release gate as blocked without execution evidence", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-blocked-gate-"));
    temporary.push(directory);
    const cases = buildGateEvidenceCases({
      verification: { gates: [{ id: "unit", script: "test", exitCode: null, blocked: "typecheck failed; see its log." }] },
      root: directory,
      artifactDir: join(directory, "acceptance"),
    });
    assert.equal(cases[0].status, "blocked");
    assert.equal(cases[0].required, true);
    assert.deepEqual(cases[0].attempts, []);
    assert.deepEqual(cases[0].artifacts, []);
    assert.match(cases[0].detail, /typecheck failed/u);
    assert.equal(existsSync(join(directory, "acceptance")), false);
  });

  it("checks required case artifacts and blocks when the real artifact is absent", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-artifact-"));
    temporary.push(directory);
    const target = {
      id: "artifact-case",
      requirement: "R01",
      file: "tests/example.test.mjs",
      name: "writes structured artifact",
      boundary: "fixture test boundary",
      caseArtifact: "cases/artifact-case/result.json",
    };
    const artifactDir = join(directory, "run");
    const artifact = join(artifactDir, target.caseArtifact);
    mkdirSync(join(artifactDir, "cases", "artifact-case"), { recursive: true });
    writeFileSync(artifact, "{}\n");
    const input = {
      target,
      testEvents: [{ file: join(directory, "tests/example.test.mjs"), name: target.name, passed: true }],
      artifactDir,
      root: directory,
      eventPath: "events.jsonl",
    };
    assert.equal(supportingTestCase(input).status, "passed");
    rmSync(artifact);
    assert.equal(supportingTestCase(input).status, "blocked");

    // Distributed runs collect the case beside the scope manifest, not in the
    // run-owned artifact directory.
    const caseRoot = join(directory, "verification", "run");
    const collected = join(caseRoot, target.caseArtifact);
    mkdirSync(join(caseRoot, "cases", "artifact-case"), { recursive: true });
    writeFileSync(collected, "{}\n");
    assert.equal(supportingTestCase({ ...input, caseRoot }).status, "passed");
    rmSync(collected);
    assert.equal(supportingTestCase({ ...input, caseRoot }).status, "blocked");
  });

  it("bounds captured output while preserving every structured reporter event", async () => {
    const events = [];
    const output = await runChild(process.execPath, ["-e", "for (let id = 1; id <= 3; id++) process.stdout.write(JSON.stringify({ id, payload: 'x'.repeat(4096) }) + '\\n')"], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      captureLimit: 128,
      onStdoutLine: (line) => events.push(JSON.parse(line)),
    });
    assert.equal(output.status, 0);
    assert.equal(output.outputTruncated, true);
    assert.match(output.stdout, /stream output truncated/);
    assert.deepEqual(events.map(({ id }) => id), [1, 2, 3]);
  });

  it("fails if a JSON reporter record exceeds its line bound", async () => {
    const output = await runChild(process.execPath, ["-e", "process.stdout.write(JSON.stringify({ payload: 'x'.repeat(1100000) }) + '\\n')"], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      captureLimit: 128,
      onStdoutLine: () => assert.fail("oversized structured events must not be parsed"),
    });
    assert.equal(output.status, 1);
    assert.equal(output.reporterLineTooLarge, true);
    assert.equal(output.outputTruncated, true);
  });

  it("fails explicitly when structured reporter events exceed the total capture budget", async () => {
    const events = [];
    const output = await runChild(process.execPath, ["-e", "for (let id = 1; id <= 3; id++) process.stdout.write(JSON.stringify({ id }) + '\\n')"], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      onStdoutLine: (line) => events.push(JSON.parse(line)),
      reporterMaxEvents: 2,
    });
    assert.equal(output.status, 1);
    assert.equal(output.reporterEventOverflowed, true);
    assert.deepEqual(events.map(({ id }) => id), [1, 2]);
  });

  it("terminates and awaits an active detached gate process group on SIGTERM", () => {
    const acceptanceUrl = new URL("../scripts/acceptance.mjs", import.meta.url).href;
    const script = `const {registerTerminationHandlers,runChild}=await import(process.env.BIFROST_TEST_ACCEPTANCE_URL);const remove=registerTerminationHandlers();setTimeout(()=>process.kill(process.pid,'SIGTERM'),100);const result=await runChild(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:process.cwd(),env:{PATH:process.env.PATH}});const signal=remove();const next=await runChild(process.execPath,['-e',"process.stdout.write('unexpected launch')"],{cwd:process.cwd(),env:{PATH:process.env.PATH}});process.stdout.write(JSON.stringify({status:result.status,signal,nextStatus:next.status,nextStdout:next.stdout}));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: process.env.PATH, BIFROST_TEST_ACCEPTANCE_URL: acceptanceUrl },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: 143, signal: "SIGTERM", nextStatus: 143, nextStdout: "" });
  });

  it("kills and awaits a SIGTERM-ignoring grandchild after its gate parent exits", () => {
    const acceptanceUrl = new URL("../scripts/acceptance.mjs", import.meta.url).href;
    const directory = mkdtempSync(join(tmpdir(), "bifrost-grandchild-cleanup-"));
    temporary.push(directory);
    const heartbeat = join(directory, "heartbeat");
    const grandchildCode = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.env.BIFROST_TEST_HEARTBEAT,'ready');setInterval(()=>fs.appendFileSync(process.env.BIFROST_TEST_HEARTBEAT,'.'),10);`;
    const childCode = `const {spawn}=require('node:child_process');spawn(process.execPath,['-e',process.env.BIFROST_TEST_GRANDCHILD_CODE],{stdio:'ignore'});process.stdout.write(String(process.pid));process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);`;
    const script = `const fs=await import('node:fs');const {registerTerminationHandlers,runChild,processGroupExists}=await import(process.env.BIFROST_TEST_ACCEPTANCE_URL);const remove=registerTerminationHandlers();let ready=false;const deadline=Date.now()+5000;const poll=setInterval(()=>{if(fs.existsSync(process.env.BIFROST_TEST_HEARTBEAT)){ready=true;clearInterval(poll);process.kill(process.pid,'SIGTERM')}else if(Date.now()>deadline){clearInterval(poll);process.kill(process.pid,'SIGTERM')}},10);const result=await runChild(process.execPath,['-e',process.env.BIFROST_TEST_CHILD_CODE],{cwd:process.cwd(),env:{PATH:process.env.PATH,BIFROST_TEST_HEARTBEAT:process.env.BIFROST_TEST_HEARTBEAT,BIFROST_TEST_GRANDCHILD_CODE:process.env.BIFROST_TEST_GRANDCHILD_CODE}});clearInterval(poll);const signal=remove();const before=ready?fs.readFileSync(process.env.BIFROST_TEST_HEARTBEAT,'utf8'):'';await new Promise(resolve=>setTimeout(resolve,150));const after=ready?fs.readFileSync(process.env.BIFROST_TEST_HEARTBEAT,'utf8'):'';const groupId=Number(result.stdout);process.stdout.write(JSON.stringify({status:result.status,signal,ready,stopped:before===after,groupGone:groupId>0&&!processGroupExists(groupId),cleanupFailed:result.processCleanupFailed}));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: process.env.PATH, BIFROST_TEST_ACCEPTANCE_URL: acceptanceUrl, BIFROST_TEST_HEARTBEAT: heartbeat, BIFROST_TEST_CHILD_CODE: childCode, BIFROST_TEST_GRANDCHILD_CODE: grandchildCode },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: 143, signal: "SIGTERM", ready: true, stopped: true, groupGone: true, cleanupFailed: false });
  });

  it("reports process-group cleanup failure after its bounded deadline", async () => {
    const signals = [];
    const clean = await terminateProcessGroup({ pid: 123 }, {
      graceMs: 0,
      cleanupTimeoutMs: 1,
      groupExists: () => true,
      signalGroup: (_groupId, signal) => signals.push(signal),
      wait: async () => {},
    });
    assert.equal(clean, false);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  });

  it("fingerprints tracked source bytes and retains dirty Git paths", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-runner-"));
    temporary.push(directory);
    execFileSync("git", ["init", "-q"], { cwd: directory, env: fixtureGitEnv() });
    writeFileSync(join(directory, "source.txt"), "before");
    execFileSync("git", ["add", "source.txt"], { cwd: directory, env: fixtureGitEnv() });
    execFileSync("git", ["-c", "user.name=Acceptance Test", "-c", "user.email=acceptance@example.invalid", "commit", "-qm", "fixture"], { cwd: directory, env: fixtureGitEnv() });
    const before = await withFixtureEnv(() => sourceFingerprint(directory));
    writeFileSync(join(directory, "source.txt"), "after");
    writeFileSync(join(directory, "fresh.txt"), "new");
    assert.notEqual(await withFixtureEnv(() => sourceFingerprint(directory)), before);
    const dirty = (await withFixtureEnv(() => gitTruth(directory))).sort((left, right) => left.path.localeCompare(right.path));
    assert.deepEqual(dirty, [
      { index: "??", path: "fresh.txt" },
      { index: " M", path: "source.txt" },
    ]);
  });

  it("projects real Node test events into a declared allowlist without leaking off-channel diagnostics", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-projection-"));
    temporary.push(directory);
    const reporterPath = fileURLToPath(new URL("../scripts/acceptance/test-event-reporter.mjs", import.meta.url));
    const testFile = writeProjectionFixture(directory);

    const { status, events } = runRealReporter({ reporterPath, testFile });
    assert.equal(status, 1, "the fixture intentionally fails; the reporter still projects every event");

    // Scoped structural allowlist over the projection that was actually generated.
    for (const event of events) assertProjectedTestEvent(event, "projected event");

    // Nonempty witnesses: a pass, a diagnostic failure, and a bounded failure.
    const passed = events.find((event) => event.name === "drops an off-channel diagnostic canary");
    const failed = events.find((event) => event.name === "carries a bounded diagnostic failure");
    const oversized = events.find((event) => event.name === "bounds an oversized diagnostic message");
    assert.equal(passed?.passed, true, "the passing fixture test must project as passed");
    assert.equal(failed?.passed, false, "the failing fixture test must project as failed");
    assert.ok(failed?.failure, "a failing event must carry its bounded diagnostic");
    assert.ok(oversized?.failure, "the oversized fixture test must project as failed");

    // Source fields are intentional and carried verbatim (node:test reports the
    // canonical realpath, so compare the resolved source identity).
    assert.equal(realpathSync(failed.file), realpathSync(testFile), "projected file must be the real source file");
    assert.equal(realpathSync(passed.file), realpathSync(testFile), "projected file must be the real source file");

    // Off-channel diagnostics never reach the projection; the declared diagnostic
    // channel does, and secret-shaped tokens are redacted by the real bounded
    // policy. Off-channel is what a leak would look like; the diagnostic channel
    // is explicitly outside the privacy projection.
    const artifactText = events.map((event) => JSON.stringify(event)).join("\n");
    assert.equal(artifactText.includes(OFFCHANNEL_CANARY), false, "an off-channel t.diagnostic canary must never be projected");
    assert.equal(artifactText.includes(DIAGNOSTIC_CANARY), true, "the declared diagnostic channel is intentionally outside the privacy projection");
    assert.equal(artifactText.includes(SECRET_CANARY), false, "secret-shaped tokens must be redacted inside the diagnostic channel");
    assert.equal(artifactText.includes(OVERSIZE_TAIL_SENTINEL), false, "an oversized diagnostic must be truncated before its tail");
    assert.ok(failed.failure.message.length < 4096, "diagnostic messages must stay bounded");

    // The real artifact writer preserves the same projection on disk.
    const evidencePath = writeNodeTestEventsArtifact({ root: directory, artifactDir: join(directory, "evidence"), testEvents: events });
    const fileText = readFileSync(evidencePath, "utf8");
    const fileEvents = fileText.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(fileEvents.length, events.length, "the artifact must serialize every projected event");
    for (const event of fileEvents) assertProjectedTestEvent(event, "written artifact event");
    assert.equal(fileText.includes(OFFCHANNEL_CANARY), false, "the written artifact must not carry an off-channel canary");
    assert.equal(fileText.includes(SECRET_CANARY), false, "the written artifact must not carry a secret-shaped token");
  });

  it("fault control: an undeclared acceptance projection key turns the named allowlist assertion RED", () => {
    const directory = mkdtempSync(join(tmpdir(), "bifrost-acceptance-projection-fault-"));
    temporary.push(directory);
    const reporterPath = fileURLToPath(new URL("../scripts/acceptance/test-event-reporter.mjs", import.meta.url));
    const original = readFileSync(reporterPath, "utf8");
    const originalHash = sha256Text(original);
    const testFile = writeProjectionFixture(directory);

    // Pristine GREEN: the real reporter stays inside the declared projection.
    for (const event of runRealReporter({ reporterPath, testFile }).events) {
      assertProjectedTestEvent(event, "pristine projection");
    }

    const anchor = "      this.push(JSON.stringify({";
    assert.ok(original.includes(anchor), "reporter projection anchor must exist");
    const mutated = original.replace(anchor, "      this.push(JSON.stringify({\n        leakedOffChannel: data?.name,");
    assert.notEqual(mutated, original, "reporter mutation must apply");
    assert.notEqual(sha256Text(mutated), originalHash, "mutation must be a real source change");
    const mutatedPath = join(directory, "mutated-reporter.mjs");
    writeFileSync(mutatedPath, mutated);

    // RED: a private mutated reporter copy must fail the named allowlist assertion.
    let redError;
    try {
      for (const event of runRealReporter({ reporterPath: mutatedPath, testFile }).events) {
        assertProjectedTestEvent(event, "mutated projection");
      }
    } catch (error) {
      redError = error;
    }
    assert.ok(redError, "an undeclared projection key must fail the allowlist assertion");
    assert.equal(redError.name, "AssertionError", "the mutation must fail by assertion, not by a spawn or parse error");
    assert.match(String(redError.message), /key outside the declared acceptance projection/u, "the mutation must fail the named projection assertion");
    assert.equal(sha256Text(readFileSync(mutatedPath, "utf8")), sha256Text(mutated), "the mutated copy must stay mutated");

    // Restore: the shared committed reporter is untouched and GREEN again.
    assert.equal(sha256Text(readFileSync(reporterPath, "utf8")), originalHash, "the shared reporter must be unchanged after the proof");
    for (const event of runRealReporter({ reporterPath, testFile }).events) {
      assertProjectedTestEvent(event, "restored projection");
    }
  });

  // The copied fixture runs the real verifier and acceptance caller with no-op gates.
  it("actual acceptance CLI binds proposed-merge identity through manifest and upload", { timeout: 90_000 }, (t) => {
    const root = mkdtempSync(join(tmpdir(), "bifrost-push-cli-"));
    temporary.push(root);
    cpSync(join(process.cwd(), "scripts"), join(root, "scripts"), { recursive: true });
    cpSync(join(process.cwd(), "package.json"), join(root, "package.json"));
    cpSync(join(process.cwd(), "package-lock.json"), join(root, "package-lock.json"));
    cpSync(join(process.cwd(), ".gitignore"), join(root, ".gitignore"));
    symlinkSync(realpathSync(join(process.cwd(), "node_modules")), join(root, "node_modules"), "dir");
    // This owned copy keeps the real verifier and caller but makes release gates cheap.
    const acceptancePath = join(root, "scripts", "acceptance.mjs");
    let acceptanceSource = readFileSync(acceptancePath, "utf8");
    acceptanceSource = acceptanceSource.replace(/const SUPPORTING_TESTS = \[([\s\S]*?)\n\];/u, "const SUPPORTING_TESTS = [];");
    assert.notEqual(acceptanceSource, readFileSync(acceptancePath, "utf8"), "fixture must narrow unrelated support rows");
    acceptanceSource = acceptanceSource.replace(/(id: "node-test-event-capture"[\s\S]*?required:) true/u, "$1 false")
      .replace(/(id: "terminal-captures"[\s\S]*?required:) true/u, "$1 false");
    writeFileSync(acceptancePath, acceptanceSource);
    const packagePath = join(root, "package.json");
    const fixturePackage = JSON.parse(readFileSync(packagePath, "utf8"));
    for (const [, scriptName] of REQUIRED_GATES) fixturePackage.scripts[scriptName] = 'node -e "process.exit(0)"';
    writeFileSync(packagePath, `${JSON.stringify(fixturePackage, null, 2)}\n`);
    const verifyReleasePath = join(root, "scripts", "verify-release.mjs");
    const verifyReleaseSource = readFileSync(verifyReleasePath, "utf8");
    const fixturePreflight = verifyReleaseSource.replace("checkPreflight = () => preflight(root),", 'checkPreflight = () => "fixture preflight passed",');
    assert.notEqual(fixturePreflight, verifyReleaseSource, "fixture must bypass host-only preflight probes");
    writeFileSync(verifyReleasePath, fixturePreflight);
    // Retain the real journey inventory and admission logic; replace only the
    // expensive child execution at this CLI boundary.
    const journeyPath = join(root, "scripts", "acceptance", "journeys.mjs");
    const journeySource = readFileSync(journeyPath, "utf8");
    const journeyFixture = journeySource.replace(
      "async function runAcceptanceTest({ root, artifactDir, journey }) {",
      'async function runAcceptanceTest({ root, artifactDir, journey }) {\n' +
      '  const directory = join(root, "screenshots", "acceptance");\n' +
      '  mkdirSync(directory, { recursive: true });\n' +
      '  writeFileSync(join(directory, "journeys-ran"), "yes");\n' +
      '  return { id: journey.id, requirements: journey.requirements, boundary: journey.boundary, status: "passed", required: true, attempts: [], exclusions: [], artifacts: [] };\n' +
      '}\nasync function unusedNativeJourney({ root, artifactDir, journey }) {'
    );
    assert.notEqual(journeyFixture, journeySource);
    writeFileSync(journeyPath, journeyFixture);
    const cli = join(root, "cli.mjs");
    writeFileSync(cli, [
      'import { fileURLToPath } from "node:url";',
      'const script = new URL("./scripts/acceptance.mjs", import.meta.url);',
      'process.argv[1] = fileURLToPath(script);',
      'await import(script.href);',
    ].join("\n") + "\n");
    const git = (...args) => execFileSync("git", args, { cwd: root, env: fixtureGitEnv(), encoding: "utf8" }).trim();
    git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
    const emptyHooks = mkdtempSync(join(tmpdir(), "bifrost-empty-hooks-"));
    temporary.push(emptyHooks);
    git("config", "commit.gpgsign", "false"); git("config", "core.hooksPath", emptyHooks);
    git("add", "scripts", "package.json", "package-lock.json", ".gitignore", "cli.mjs"); git("commit", "-qm", "fixture baseline");
    writeFileSync(join(root, "candidate.txt"), "first\n"); git("add", "candidate.txt"); git("commit", "-qm", "first");
    const before = git("rev-parse", "HEAD");
    writeFileSync(join(root, "candidate.txt"), "second\n"); git("add", "candidate.txt"); git("commit", "-qm", "second");
    writeFileSync(join(root, "candidate.txt"), "third\n"); git("add", "candidate.txt"); git("commit", "-qm", "third");
    const after = git("rev-parse", "HEAD");
    assert.notEqual(before, git("rev-parse", "HEAD^"), "event.before must precede HEAD^ in this multi-commit fixture");

    const eventDir = mkdtempSync(join(tmpdir(), "bifrost-push-event-"));
    temporary.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(eventPath, JSON.stringify({ before, after, ref: "refs/heads/main" }));
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath };
    const invoke = () => spawnSync(process.execPath, [cli, "--profile", "deterministic"], {
      cwd: root, env, encoding: "utf8", timeout: 20_000,
    });
    const readPushCase = (result) => {
      const relativeEvidence = result.stdout.match(/^Evidence: (.+)$/m)?.[1];
      assert.ok(relativeEvidence, `status=${result.status} signal=${result.signal}\nstderr=${result.stderr}\nstdout=${result.stdout}`);
      const evidencePath = join(root, relativeEvidence);
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
      const pushCase = evidence.cases.find((item) => item.id === "push-revision");
      assert.equal(evidence.cases.find((item) => item.id === "candidate-stable")?.status, "passed",
        JSON.stringify(evidence.cases.filter((item) => item.required && item.status !== "passed")));
      rmSync(dirname(evidencePath), { recursive: true, force: true });
      return { evidence, pushCase };
    };
    const green = invoke();
    assert.equal(green.error, undefined, green.stderr);
    const greenResult = readPushCase(green);
    assert.equal(green.status, 0, JSON.stringify(greenResult.evidence.cases.filter((item) => item.required && item.status !== "passed")) + green.stderr + green.stdout);
    assert.equal(greenResult.pushCase?.status, "passed", green.stderr + green.stdout);
    assert.equal(greenResult.evidence.exitCode, 0);
    t.diagnostic(JSON.stringify({ before, after, green: "passed", exitCode: green.status }));

    writeFileSync(eventPath, JSON.stringify({ before, after: "f".repeat(40), ref: "refs/heads/main" }));
    const red = invoke();
    assert.equal(red.error, undefined, red.stderr);
    const redResult = readPushCase(red);
    assert.notEqual(red.status, 0, red.stderr + red.stdout);
    assert.equal(redResult.evidence.exitCode, 1);
    assert.equal(redResult.pushCase?.status, "failed", JSON.stringify(redResult.pushCase));
    assert.match(redResult.pushCase.detail, /after SHA does not match/u);
    t.diagnostic(JSON.stringify({ before, after: "f".repeat(40), red: "failed", exitCode: red.status }));

    const journeyMarker = join(root, "screenshots", "acceptance", "journeys-ran");
    let nextRunId = 4100;
    const createProposedMerge = (label) => {
      const common = git("rev-parse", "HEAD");
      const tree = git("rev-parse", `${common}^{tree}`);
      const baseSha = git("commit-tree", tree, "-p", common, "-m", `${label} base`);
      const headSha = git("commit-tree", tree, "-p", common, "-m", `${label} head`);
      const eventSha = git("commit-tree", tree, "-p", baseSha, "-p", headSha, "-m", `${label} merge`);
      git("checkout", "--detach", eventSha);
      return { baseSha, headSha, eventSha };
    };
    const invokeProposedMerge = (merge, overrides = {}) => {
      const outputPath = join(eventDir, "github-output");
      writeFileSync(outputPath, "");
      const runId = Object.hasOwn(overrides, "GITHUB_RUN_ID") ? overrides.GITHUB_RUN_ID : String(nextRunId++);
      const result = spawnSync(process.execPath, [cli, "--profile", "deterministic", "--proposed-merge"], {
        cwd: root,
        env: {
          ...env,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_RUN_ID: runId,
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_OUTPUT: outputPath,
          BIFROST_PROPOSED_MERGE_SHA: merge.eventSha,
          BIFROST_PROPOSED_BASE_SHA: merge.baseSha,
          BIFROST_PROPOSED_HEAD_SHA: merge.headSha,
          ...overrides,
        },
        encoding: "utf8",
        timeout: 20_000,
      });
      return { result, outputPath, runId };
    };
    const inspectMergeRun = ({ result, outputPath }) => {
      const relativeEvidence = result.stdout.match(/^Evidence: (.+)$/m)?.[1];
      assert.ok(relativeEvidence, `status=${result.status} signal=${result.signal}\nstderr=${result.stderr}\nstdout=${result.stdout}`);
      const evidencePath = join(root, relativeEvidence);
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
      const qualification = evidence.cases.find((item) => item.id === "proposed-merge-qualification");
      const manifestPath = readFileSync(outputPath, "utf8").trim().replace(/^manifest=/u, "");
      return { evidence, evidencePath, qualification, manifestPath };
    };
    const disposeMergeRun = ({ evidencePath }) => rmSync(dirname(evidencePath), { recursive: true, force: true });

    const merge = createProposedMerge("correct qualification");
    const mergeRun = invokeProposedMerge(merge);
    const mergeResult = inspectMergeRun(mergeRun);
    try {
      assert.equal(mergeRun.result.status, 0, mergeRun.result.stderr + mergeRun.result.stdout);
      assert.equal(mergeResult.qualification?.status, "passed", JSON.stringify(mergeResult.qualification));
      assert.equal(mergeResult.evidence.exitCode, 0);
      assert.deepEqual(mergeResult.qualification?.artifacts, [mergeResult.manifestPath]);
      const recorded = JSON.parse(readFileSync(join(root, mergeResult.manifestPath), "utf8"));
      assert.equal(recorded.proposedMerge.eventName, "pull_request");
      assert.equal(recorded.proposedMerge.eventSha, merge.eventSha);
      assert.equal(recorded.proposedMerge.baseSha, merge.baseSha);
      assert.equal(recorded.proposedMerge.headSha, merge.headSha);
      assert.equal(recorded.proposedMerge.runId, mergeRun.runId);
      assert.equal(recorded.proposedMerge.runAttempt, "2");
      assert.ok(existsSync(journeyMarker), "valid identity must reach journey execution");
    } finally { disposeMergeRun(mergeResult); }

    for (const fault of [
      { BIFROST_PROPOSED_HEAD_SHA: "f".repeat(40) },
      { GITHUB_RUN_ID: "" },
    ]) {
      rmSync(journeyMarker, { force: true });
      const attempt = invokeProposedMerge(merge, fault);
      const attemptResult = inspectMergeRun(attempt);
      try {
        assert.notEqual(attempt.result.status, 0, attempt.result.stderr + attempt.result.stdout);
        assert.equal(attemptResult.qualification?.status, "failed", JSON.stringify(attemptResult.qualification));
        assert.equal(attemptResult.evidence.exitCode, 1);
        assert.equal(existsSync(journeyMarker), false, "invalid identity must stop before journeys");
      } finally { disposeMergeRun(attemptResult); }
    }

    // A valid merge identity with a real mandatory npm gate failure must
    // preserve the complete blocked journey inventory without child admission.
    const passingPackage = readFileSync(packagePath, "utf8");
    fixturePackage.scripts.typecheck = 'node -e "process.exit(7)"';
    writeFileSync(packagePath, JSON.stringify(fixturePackage));
    git("add", "package.json"); git("commit", "-qm", "mandatory gate fault");
    const failedMerge = createProposedMerge("failed mandatory gate");
    rmSync(journeyMarker, { force: true });
    const failedRun = inspectMergeRun(invokeProposedMerge(failedMerge));
    try {
      assertFailedMergeJourneys(failedRun, mergeResult, journeyMarker);
    } finally { disposeMergeRun(failedRun); }
    writeFileSync(packagePath, passingPackage);
    git("add", "package.json"); git("commit", "-qm", "restore mandatory gate");

    const manifestWrite = '  writeFileSync(join(root, manifestPath), `${JSON.stringify(manifest, null, 2)}\\n`);';
    const missingManifestVerifier = fixturePreflight.replace(manifestWrite, "  // Fixture fault: suppress the verifier manifest.");
    assert.notEqual(missingManifestVerifier, fixturePreflight, "manifest fault must remove the verifier write");
    writeFileSync(verifyReleasePath, missingManifestVerifier);
    git("add", "scripts/verify-release.mjs"); git("commit", "-qm", "missing manifest fixture");
    const missingManifestMerge = createProposedMerge("missing manifest");
    const missingManifestRun = invokeProposedMerge(missingManifestMerge);
    const missingManifestResult = inspectMergeRun(missingManifestRun);
    try {
      assert.notEqual(missingManifestRun.result.status, 0);
      assert.equal(missingManifestResult.qualification?.status, "failed");
      assert.match(missingManifestResult.qualification.detail, /missing or unreadable/u);
      assert.equal(missingManifestResult.manifestPath, "");
      assert.ok(existsSync(missingManifestResult.evidencePath), "other acceptance evidence remains available");
    } finally { disposeMergeRun(missingManifestResult); }
    writeFileSync(verifyReleasePath, fixturePreflight);
    git("add", "scripts/verify-release.mjs"); git("commit", "-qm", "restore manifest fixture");

    const wiringAnchor = "    proposedMerge: expectedMerge,";
    const callerMutant = acceptanceSource.replace(wiringAnchor, "    proposedMerge: undefined,");
    assert.notEqual(callerMutant, acceptanceSource, "caller-wiring fault must remove expected identity propagation");
    writeFileSync(acceptancePath, callerMutant);
    git("add", "scripts/acceptance.mjs"); git("commit", "-qm", "caller-wiring fault fixture");
    const mutantMerge = createProposedMerge("mutated caller");
    rmSync(journeyMarker, { force: true });
    const mutantRun = invokeProposedMerge(mutantMerge);
    const mutantResult = inspectMergeRun(mutantRun);
    try {
      assert.notEqual(mutantRun.result.status, 0, mutantRun.result.stderr + mutantRun.result.stdout);
      assert.equal(mutantResult.qualification?.status, "failed");
      assert.match(mutantResult.qualification.detail, /event and workflow attempt/u);
      assert.equal(existsSync(journeyMarker), false);
    } finally { disposeMergeRun(mutantResult); }

    writeFileSync(acceptancePath, acceptanceSource);
    git("add", "scripts/acceptance.mjs"); git("commit", "-qm", "restore caller wiring fixture");
    const restoredMerge = createProposedMerge("restored caller");
    const restoredRun = invokeProposedMerge(restoredMerge);
    const restoredResult = inspectMergeRun(restoredRun);
    try {
      assert.equal(restoredRun.result.status, 0, restoredRun.result.stderr + restoredRun.result.stdout);
      assert.equal(restoredResult.qualification?.status, "passed", JSON.stringify(restoredResult.qualification));
      assert.ok(existsSync(journeyMarker), "restored caller must pass and reach journeys");
    } finally { disposeMergeRun(restoredResult); }
  });
});
