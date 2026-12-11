import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_REPORT_BYTES, makeReportData, renderCiReport, writeCiReport } from "../scripts/ci-report.mjs";
import {
  COMMENT_MARKER,
  admissionResultsFromJobs,
  createGitHubApi,
  publishWorkflowRun,
  reportArtifactName,
  readReportDataDirectory,
  validateArtifactMetadata,
  validateReportData,
} from "../scripts/ci-report-publish.mjs";

test("publisher starts from a dependency-free checkout for a push workflow event", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bifrost-publisher-no-deps-")));
  try {
    cpSync(fileURLToPath(new URL("../scripts", import.meta.url)), join(root, "scripts"), { recursive: true });
    const eventPath = join(root, "event.json");
    writeFileSync(eventPath, JSON.stringify({ action: "in_progress", workflow_run: { event: "push" } }));
    const run = () => spawnSync(process.execPath, [join(root, "scripts", "ci-report-publish.mjs")], {
      encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_TOKEN: "fixture", GITHUB_REPOSITORY: "example/repo", GITHUB_EVENT_PATH: eventPath },
    });
    const assertStarts = (result) => {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Acceptance report publisher: ignored/);
    };
    assertStarts(run());
    appendFileSync(join(root, "scripts", "ci-report.mjs"), '\nimport "typescript";\n');
    const faulty = run();
    assert.notEqual(faulty.status, 0);
    assert.match(faulty.stderr, /ERR_MODULE_NOT_FOUND/);
    assert.throws(() => assertStarts(faulty), { code: "ERR_ASSERTION" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reports a bounded GitHub permission error without logging a token", async () => {
  const api = createGitHubApi({
    token: "fixture-secret",
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ message: "Permission denied\nby GitHub" }) }),
  });
  await assert.rejects(api.createIssueComment("iamaamir/pi-bifrost", 35, "test"), /GitHub comment request failed \(403\): Permission denied by GitHub\./);
});

const headSha = "a".repeat(40);
const workflowPath = ".github/workflows/verification.yml@main";
const gates = ["preflight", "unit", "typecheck", "router-build", "pinned-pi-integration", "pinned-pi-ui", "pinned-pi-reliability-ui"];

function reportData() {
  return {
    schemaVersion: 1,
    evidence: {
      schemaVersion: 1,
      profile: "deterministic",
      startedAt: "2026-10-12T10:00:00Z",
      endedAt: "2026-10-12T10:04:00Z",
      exitCode: 0,
      source: {
        revisionAtStart: headSha,
        revisionAtEnd: headSha,
        fingerprintAtStart: "f".repeat(64),
        fingerprintAtEnd: "f".repeat(64),
        dirtyPathsAtStart: [],
        dirtyPathsAtEnd: [],
        changedDuringRun: false,
      },
      toolVersions: { runtime: { node: "v24" } },
      cases: [
        ...gates.map((id, index) => ({ order: index + 1, id: `gate:${id}`, requirements: ["R16"], boundary: "release gate", status: "passed", required: true, startedAt: "2026-10-12T10:00:00Z", endedAt: "2026-10-12T10:00:01Z", durationMs: 1000, attempts: index === 0 ? [{ durationMs: 10, result: "passed" }] : 1, exclusions: [], artifacts: [] })),
        { order: 8, id: "journey:first-use", requirements: ["R03"], boundary: "physical Pi RPC", status: "passed", required: true, startedAt: "2026-10-12T10:00:00Z", endedAt: "2026-10-12T10:00:01Z", durationMs: 1000, attempts: "passed once", exclusions: [], artifacts: [] },
      ],
    },
  };
}

function fixture({ action = "completed", attempt = 1, head = headSha, prHead = headSha, conclusion = "success", pullRepository = "fork-owner/pi-bifrost", mutateBeforeFinalCheck } = {}) {
  const prNumber = 41;
  const run = {
    id: 9001,
    run_attempt: attempt,
    head_sha: head,
    head_branch: "feature/report",
    head_repository: { full_name: pullRepository },
    workflow_id: 77,
    run_number: 14,
    path: workflowPath,
    event: "pull_request",
    status: action === "in_progress" ? "in_progress" : "completed",
    conclusion: action === "in_progress" ? null : conclusion,
    pull_requests: [],
    repository: { full_name: "iamaamir/pi-bifrost" },
  };
  const pr = {
    number: prNumber,
    base: { repo: { full_name: "iamaamir/pi-bifrost" } },
    head: { sha: prHead, ref: "feature/report", repo: { full_name: pullRepository } },
  };
  const calls = { create: [], update: [], comments: [], headLookups: [] };
  const state = { run, pr, comments: [], workflows: [run], linkedPulls: [], headPulls: [pr] };
  const api = {
    async getRun() { return structuredClone(state.run); },
    async getRunAttempt() { return {
      id: state.run.id, run_attempt: state.run.run_attempt, head_sha: state.run.head_sha,
      status: state.run.status, run_started_at: "2026-10-12T10:00:00Z",
      updated_at: "2026-10-12T10:06:50Z",
    }; },
    async listJobs() { return [{ name: "crap-trend", conclusion: "success",
      started_at: "2026-10-12T10:00:00Z", completed_at: "2026-10-12T10:04:00Z" }]; },
    async listArtifacts() { return []; },
    async getPullRequest() { return structuredClone(state.pr); },
    async listWorkflowRuns() { return structuredClone(state.workflows); },
    async listPullRequestsForCommit() { return structuredClone(state.linkedPulls); },
    async listOpenPullRequestsByHead(_repo, owner, branch) {
      calls.headLookups.push({ owner, branch });
      return structuredClone(state.headPulls);
    },
    async listIssueComments() {
      calls.comments.push(true);
      if (mutateBeforeFinalCheck) mutateBeforeFinalCheck(state);
      return structuredClone(state.comments);
    },
    async createIssueComment(_repo, number, body) {
      const comment = { id: 81, issue: number, body };
      calls.create.push(comment);
      return comment;
    },
    async updateIssueComment(_repo, id, body) {
      const comment = { id, body };
      calls.update.push(comment);
      return comment;
    },
  };
  const event = {
    action,
    repository: { full_name: "iamaamir/pi-bifrost" },
    workflow_run: {
      id: run.id,
      run_attempt: attempt,
      head_sha: head,
      event: "pull_request",
      repository: { full_name: "iamaamir/pi-bifrost" },
      pull_requests: [],
    },
  };
  return { api, event, calls, state, report: reportData(), repository: "iamaamir/pi-bifrost" };
}

test("creates one candidate-bound comment for a fork PR after all release gates pass", async () => {
  const value = fixture();
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "published");
  assert.equal(result.results[0].status, "created");
  assert.equal(result.results[0].confidence, "VERIFIED CHECKS");
  assert.equal(value.calls.create.length, 1);
  assert.deepEqual(value.calls.headLookups, [{ owner: "fork-owner", branch: "feature/report" }]);
  assert.match(value.calls.create[0].body, /Workflow run/);
  assert.match(value.calls.create[0].body, /Workflow attempt duration: 410\.0 s/);
  assert.match(value.calls.create[0].body, /acceptance phase: 240\.0 s/);
  assert.equal(value.calls.create[0].body.includes("fork-owner"), false);
});

test("malformed CRAP artifact content cannot crash the trusted publisher", async () => {
  const value = fixture();
  value.report.crapHistory = { at: "2026-10-12T10:03:00Z" };
  value.report.crapRefresh = { sha: headSha, runId: { toString: "not callable" }, attempt: "1" };
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "published");
  assert.match(value.calls.create[0].body, /no current measurement or verified history/);
});

test("publisher refuses foreign, incomplete or pending attempt timestamps", async () => {
  const value = fixture();
  value.api.getRunAttempt = async () => ({ id: 9001, run_attempt: 2, head_sha: headSha,
    status: "completed", run_started_at: "2026-10-12T10:00:00Z", updated_at: "2026-10-12T10:06:50Z" });
  await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.match(value.calls.create[0].body, /Workflow attempt duration: unknown/);
  value.calls.create.length = 0;
  value.api.getRunAttempt = async () => ({ id: 9001, run_attempt: 1, head_sha: headSha,
    status: "completed", run_started_at: "2026-10-12T10:00:00Z", updated_at: null });
  await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.match(value.calls.create[0].body, /Workflow attempt duration: unknown/);
});

test("publisher marks failed refresh history stale despite valid head and retains workflow duration", async () => {
  const value = fixture({ conclusion: "failure", attempt: 2 });
  const row = { at: "2026-10-12T10:03:00Z", revision: headSha, runId: "9001", attempt: "2",
    dirty: false, coverageKind: "statement", threshold: 30, functions: 5, flagged: 1, percentFlagged: 20, max: 30 };
  value.report.crapHistorical = [row];
  value.api.listJobs = async () => [{ name: "crap-trend", conclusion: "failure" }];
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "published");
  assert.match(value.calls.create[0].body, /Historical snapshot \(not current\)/);
  assert.match(value.calls.create[0].body, /CRAP refresh: failed/);
  assert.match(value.calls.create[0].body, /Workflow attempt duration: 410\.0 s/);
});

test("producer failure survives unavailable artifact lookup but success remains unverified", async () => {
  for (const [conclusion, label] of [["failure", "failed"], ["skipped", "skipped"], ["cancelled", "cancelled"], ["success", "unavailable or unverified"]]) {
    const value = fixture();
    value.api.listJobs = async () => [{ name: "crap-trend", conclusion }];
    value.api.listArtifacts = async () => { throw new Error("unavailable"); };
    await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
    assert.match(value.calls.create[0].body, new RegExp(`CRAP refresh: ${label}`));
    assert.doesNotMatch(value.calls.create[0].body, /Current successful measurement/);
  }
});

test("publisher accepts fresh CRAP only with unique same-attempt producer and artifact", async () => {
  const value = fixture({ attempt: 2 });
  const row = { at: "2026-10-12T10:03:00Z", revision: headSha, runId: "9001", attempt: "2",
    dirty: false, coverageKind: "statement", threshold: 30, functions: 5, flagged: 1, percentFlagged: 20, max: 30 };
  value.report.crapHistory = [row];
  value.report.crapRefresh = { sha: headSha, runId: "9001", attempt: "2" };
  const artifact = { id: 33, name: `crap-history-${headSha}-run-9001-attempt-2`, expired: false, size_in_bytes: 512,
    workflow_run: { id: 9001, head_sha: headSha } };
  value.api.listArtifacts = async () => [artifact];
  await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.match(value.calls.create[0].body, /Current successful measurement/);
  value.calls.create.length = 0;
  value.api.listArtifacts = async () => [{ ...artifact, workflow_run: { id: 9002, head_sha: headSha } }];
  await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.match(value.calls.create[0].body, /Historical snapshot \(not current\)/);
  value.calls.create.length = 0;
  value.api.listArtifacts = async () => [artifact, artifact];
  await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.match(value.calls.create[0].body, /Historical snapshot \(not current\)/);
  value.calls.create.length = 0;
  value.api.listArtifacts = async () => [artifact];
  value.report.crapHistory[0].attempt = "1";
  await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.match(value.calls.create[0].body, /Historical snapshot \(not current\)/);
  value.calls.create.length = 0;
  value.report.crapHistory[0].attempt = "2";
  value.api.listJobs = async () => [{ name: "crap-trend", conclusion: "success",
    started_at: "2026-10-12T10:04:00Z", completed_at: "2026-10-12T10:05:00Z" }];
  await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.match(value.calls.create[0].body, /Historical snapshot \(not current\)/);
});

test("ignores a fork head lookup whose SHA no longer matches the run", async () => {
  const value = fixture();
  value.state.headPulls[0].head.sha = "b".repeat(40);
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "ignored");
  assert.equal(value.calls.create.length, 0);
});

test("keeps closing provenance when a failing report exceeds the old comment cap", async () => {
  const value = fixture({ conclusion: "failure" });
  value.report.evidence.cases.push(...Array.from({ length: 8 }, (_, index) => ({
    id: `failure-${index}-${"@".repeat(180)}`,
    status: "failed",
    required: true,
    detail: "@".repeat(2_000),
    artifacts: Array(30).fill("`".repeat(1_000)),
  })));
  value.report.evidence.cases.push(...Array.from({ length: 200 }, (_, index) => ({
    id: `deferred-${index}-${"@".repeat(180)}`,
    status: "deferred",
    required: false,
    boundary: "@".repeat(300),
  })));
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "published");
  const body = value.calls.create[0].body;
  assert.ok(Buffer.byteLength(body) <= 65_000, "comment body stays within the publisher file limit");
  assert.match(body, /PR controls the workflow producer and test code/u);
  assert.ok(body.endsWith("</details>\n"));
  // Artifact lists may mention additional evidence; omitted acceptance cases are
  // not referenced in the published comment.
});

test("updates only a marker comment owned by github-actions[bot]", async () => {
  const value = fixture();
  value.state.comments = [
    { id: 2, body: COMMENT_MARKER, user: { login: "human", type: "User" } },
    { id: 8, body: `${COMMENT_MARKER}\nold`, user: { login: "github-actions[bot]", type: "Bot" } },
  ];
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "published");
  assert.equal(result.results[0].status, "updated");
  assert.equal(value.calls.update.length, 1);
  assert.equal(value.calls.update[0].id, 8);
  assert.equal(value.calls.create.length, 0);
});

test("rejects an old run attempt and a changed PR head before writing", async () => {
  const oldAttempt = fixture({ attempt: 1 });
  oldAttempt.state.run.run_attempt = 2;
  oldAttempt.state.workflows = [{ ...oldAttempt.state.run }];
  const oldResult = await publishWorkflowRun({ ...oldAttempt, serverUrl: "https://github.com", reportData: oldAttempt.report });
  assert.equal(oldResult.status, "stale");
  assert.equal(oldAttempt.calls.create.length, 0);

  const changedHead = fixture({ mutateBeforeFinalCheck(state) { state.pr.head.sha = "b".repeat(40); } });
  const changedResult = await publishWorkflowRun({ ...changedHead, serverUrl: "https://github.com", reportData: changedHead.report });
  assert.equal(changedResult.status, "stale");
  assert.equal(changedHead.calls.create.length, 0);
});

test("rejects a run that is no longer the latest verification run for this PR", async () => {
  const value = fixture();
  value.state.workflows.push({ ...value.state.run, id: 9002, run_number: 15 });
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "stale");
  assert.equal(value.calls.create.length, 0);
});

test("creates a low-confidence incomplete report when report data is missing", async () => {
  const value = fixture({ conclusion: "cancelled" });
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", artifactError: "The named report artifact is missing." });
  assert.equal(result.status, "published");
  assert.equal(result.results[0].confidence, "BLOCKED");
  assert.match(value.calls.create[0].body, /PR confidence: 🔴 BLOCKED/u);
  assert.match(value.calls.create[0].body, /⬜ 7 missing/u);
  assert.match(value.calls.create[0].body, /Unit tests \| ⬜ MISSING/u);
});

test("static prerequisite reduction is order-independent and never infers success from ambiguity", () => {
  const jobs = (...conclusions) => conclusions.map((conclusion, index) => ({ name: `static-analysis / job-${index}`, conclusion }));
  assert.deepEqual(admissionResultsFromJobs(jobs("skipped", "success", "failure")), { staticAnalysis: "failure" });
  assert.deepEqual(admissionResultsFromJobs(jobs("cancelled", "failure")), { staticAnalysis: "failure" });
  assert.deepEqual(admissionResultsFromJobs(jobs("failure", "cancelled")), { staticAnalysis: "failure" });
  assert.deepEqual(admissionResultsFromJobs(jobs("skipped", "cancelled")), { staticAnalysis: "cancelled" });
  assert.deepEqual(admissionResultsFromJobs(jobs("success", "success")), { staticAnalysis: "success" });
  assert.equal(admissionResultsFromJobs(jobs("skipped", "success")), undefined);
  assert.equal(admissionResultsFromJobs(jobs("neutral")), undefined);
  assert.equal(admissionResultsFromJobs([]), undefined);
  assert.deepEqual(
    admissionResultsFromJobs([{ name: "complexity", conclusion: "failure" }, ...jobs("success", "failure")]),
    { complexity: "failure", staticAnalysis: "failure" },
  );
});

test("renders admission-blocked gates as BLOCKED with reasons when evidence is absent", async () => {
  const value = fixture({ conclusion: "failure" });
  value.api.listJobs = async () => [
    { name: "complexity", conclusion: "failure" },
    { name: "static-analysis / workflow-lint", conclusion: "success" },
    { name: "static-analysis / architecture-and-structure", conclusion: "failure" },
  ];
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", artifactError: "The named report artifact is missing." });
  assert.equal(result.status, "published");
  const body = value.calls.create[0].body;
  assert.match(body, /Unit tests \| 🟨 BLOCKED/u);
  assert.match(body, /not run after complexity failure and static analysis failure/u);
  assert.doesNotMatch(body, /⬜ MISSING/u);
});

test("rejects spoofed repository association and malformed evidence", async () => {
  const wrongRepository = fixture();
  wrongRepository.event.repository.full_name = "attacker/fork";
  const result = await publishWorkflowRun({ ...wrongRepository, serverUrl: "https://github.com", reportData: wrongRepository.report });
  assert.equal(result.status, "ignored");
  assert.equal(wrongRepository.calls.create.length, 0);

  const badReport = reportData();
  badReport.evidence.cases[0].artifacts = ["../../hostile.md"];
  const safe = validateReportData(badReport);
  assert.ok(safe);
  const rendered = renderCiReport(safe, { trusted: true, sha: headSha, runId: 9001, repository: "iamaamir/pi-bifrost", serverUrl: "https://github.com", conclusion: "success" }).markdown;
  assert.equal(rendered.includes("](../../hostile.md)"), false, "artifact paths remain inert text, never links");
});

test("rejects malformed source provenance before publishing a verified report", async () => {
  const corruptions = [
    (source) => { source.revisionAtStart = "garbage"; },
    (source) => { source.fingerprintAtEnd = "garbage"; },
    (source) => { source.changedDuringRun = "false"; },
  ];
  for (const corrupt of corruptions) {
    const value = fixture();
    corrupt(value.report.evidence.source);
    assert.equal(validateReportData(value.report), null);
    const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
    assert.equal(result.status, "published");
    assert.notEqual(result.results[0].confidence, "VERIFIED CHECKS");
    assert.match(value.calls.create[0].body, /INCOMPLETE|MISSING|BLOCKED/u);
  }
});

test("shared renderer never verifies the wrong SHA, limited profile, duplicate IDs, or required deferred cases", () => {
  const context = { trusted: true, sha: headSha, runId: 9001, attempt: 1, repository: "iamaamir/pi-bifrost", serverUrl: "https://github.com", conclusion: "success" };
  const wrongSha = reportData();
  wrongSha.evidence.source.revisionAtStart = "b".repeat(40);
  wrongSha.evidence.source.revisionAtEnd = "b".repeat(40);
  assert.equal(renderCiReport(makeReportData(wrongSha.evidence), context).confidence.state, "BLOCKED");

  const contract = reportData();
  contract.evidence.profile = "contract";
  assert.equal(renderCiReport(makeReportData(contract.evidence), context).confidence.state, "LIMITED");

  const deferred = reportData();
  deferred.evidence.cases[7].status = "deferred";
  assert.equal(renderCiReport(makeReportData(deferred.evidence), context).confidence.state, "BLOCKED");

  const duplicate = reportData();
  duplicate.evidence.cases[7].id = duplicate.evidence.cases[0].id;
  assert.equal(renderCiReport(makeReportData(duplicate.evidence), context).confidence.state, "BLOCKED");
});

test("renders untrusted case strings as inert table text and neutralizes mentions", async () => {
  const value = fixture();
  value.report.evidence.cases[7].boundary = "tier | <img src=x> @all";
  value.report.evidence.cases[7].status = "failed";
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "published");
  const body = value.calls.create[0].body;
  assert.equal(body.includes("@all"), false);
  assert.equal(body.includes("<img src=x>"), false);
  assert.equal(body.includes("@all"), false);
});

test("validates only the exact SHA, run, and attempt artifact name and report directory shape", () => {
  const identity = { headSha, runId: 9001, runAttempt: 2 };
  const artifact = { id: 3, name: reportArtifactName(identity), expired: false, size_in_bytes: 900, workflow_run: { id: 9001, head_sha: headSha } };
  assert.equal(artifact.name, `acceptance-report-${headSha}-run-9001-attempt-2`);
  assert.equal(validateArtifactMetadata([artifact], identity), artifact);
  assert.equal(validateArtifactMetadata([{ ...artifact, name: reportArtifactName({ ...identity, runAttempt: 1 }) }], identity), null);
  assert.equal(validateArtifactMetadata([{ ...artifact, name: reportArtifactName({ ...identity, runId: 9002 }) }], identity), null);
  assert.equal(validateArtifactMetadata([{ ...artifact, workflow_run: { id: 99, head_sha: headSha } }], identity), null);
  assert.equal(validateArtifactMetadata([{ ...artifact, size_in_bytes: 2 * 1024 * 1024 }], identity), null);
  assert.equal(validateArtifactMetadata([artifact], { ...identity, runAttempt: 0 }), null);

  const root = mkdtempSync(join(tmpdir(), "bifrost-report-"));
  try {
    writeFileSync(join(root, "report-data.json"), JSON.stringify(reportData()));
    assert.equal(validateReportData(readReportDataDirectory(root))?.evidence.profile, "deterministic");
    writeFileSync(join(root, "ci-report.md"), "Untrusted rendered Markdown is ignored.");
    assert.equal(readReportDataDirectory(root), undefined, "publisher input artifact stays JSON-only");
    rmSync(join(root, "ci-report.md"));
    writeFileSync(join(root, "extra.txt"), "ignored files must reject the artifact");
    assert.equal(readReportDataDirectory(root), undefined);
    rmSync(join(root, "report-data.json"));
    rmSync(join(root, "extra.txt"));
    const payload = join(root, "report-data.json");
    const outside = join(root, "outside.json");
    writeFileSync(outside, JSON.stringify(reportData()));
    symlinkSync(outside, payload);
    assert.equal(readReportDataDirectory(root), undefined);
    rmSync(payload);
    rmSync(outside);
    mkdirSync(join(root, "2026-10-12T10-00-00-000Z"));
    writeFileSync(join(root, "2026-10-12T10-00-00-000Z", "report-data.json"), JSON.stringify(reportData()));
    assert.equal(validateReportData(readReportDataDirectory(root))?.evidence.profile, "deterministic");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every accepted report fits the publisher's file limit", () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-report-limit-"));
  try {
    const evidence = reportData().evidence;
    evidence.cases = Array.from({ length: 200 }, (_, index) => ({
      id: `case-${index}`,
      status: "passed",
      detail: "x".repeat(2_000),
    }));
    const output = writeCiReport({ evidence, outputDir: root });
    assert.ok(readFileSync(output.dataPath).byteLength <= MAX_REPORT_BYTES);
    assert.ok(readReportDataDirectory(root) === undefined, "publisher input stays JSON-only");
    rmSync(output.markdownPath);
    assert.ok(readReportDataDirectory(root));

    evidence.cases = Array.from({ length: 300 }, (_, index) => ({
      id: `case-${index}`,
      status: "passed",
      detail: "x".repeat(2_000),
    }));
    assert.equal(validateReportData(evidence), null, "publisher validation rejects oversized evidence");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Verification uploads exported Markdown and JSON paths with SHA, run, and attempt identities", () => {
  const workflow = readFileSync(new URL("../.github/workflows/verification.yml", import.meta.url), "utf8");
  assert.match(workflow, /id: acceptance\n/u);
  assert.match(workflow, /name: ci-report-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(workflow, /name: acceptance-report-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(workflow, /path: \$\{\{ steps\.acceptance\.outputs\.report-markdown \}\}/u);
  assert.match(workflow, /path: \$\{\{ steps\.acceptance\.outputs\.report-data \}\}/u);
  assert.doesNotMatch(workflow, /screenshots\/acceptance\/\*\*\/report-data\.json/u);
});

test("pending workflow_run activity updates the existing report without trusting artifacts", async () => {
  const value = fixture({ action: "in_progress" });
  value.state.comments = [{ id: 18, body: COMMENT_MARKER, user: { login: "github-actions[bot]", type: "Bot" } }];
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: { malicious: true } });
  assert.equal(result.status, "published");
  assert.equal(result.results[0].confidence, "INCOMPLETE");
  assert.match(value.calls.update[0].body, /PENDING/);
  assert.equal(value.calls.update[0].body.includes("malicious"), false);
});

test("late in-progress event cannot overwrite a completed attempt", async () => {
  const value = fixture({ action: "in_progress" });
  value.state.run.status = "completed";
  value.state.run.conclusion = "success";
  value.state.workflows = [{ ...value.state.run }];
  const result = await publishWorkflowRun({ ...value, serverUrl: "https://github.com", reportData: value.report });
  assert.equal(result.status, "stale");
  assert.equal(value.calls.update.length + value.calls.create.length, 0);
});
