// Verification workflow campaign regression tests (issue #85).
//
// The expanded campaign stays opt-in on the existing Verification workflow, but
// its commands now live in a reusable workflow shared with the PR-label router.
// These tests keep the invariants issue #85 requires: all seven release gates
// and the report publishers stay intact and unconditional, campaign jobs stay
// opt-in for normal PR/push/default manual runs, the single pinned Pi family is
// qualified by the ordinary gates rather than an alternate-version matrix, and
// every added job keeps a hard bound.
//
// Mutation measurement is deliberately not here. It moved to
// `.github/workflows/mutation.yml` because it is a scheduled measurement, not a
// release gate; `tests/mutation-workflow.test.mjs` owns those invariants.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverIntegrationFiles } from "../scripts/verification-plan.mjs";

const workflow = readFileSync(new URL("../.github/workflows/verification.yml", import.meta.url), "utf8");
const staticWorkflow = readFileSync(new URL("../.github/workflows/static-analysis.yml", import.meta.url), "utf8");
const campaignWorkflow = readFileSync(new URL("../.github/workflows/campaign.yml", import.meta.url), "utf8");
const ciReportSource = readFileSync(new URL("../scripts/ci-report.mjs", import.meta.url), "utf8");
const verifyReleaseSource = readFileSync(new URL("../scripts/verify-release.mjs", import.meta.url), "utf8");
const mergeEligibilitySource = readFileSync(new URL("../scripts/merge-eligibility.mjs", import.meta.url), "utf8");

function jobBlocks(source) {
  const lines = source.split("\n");
  const start = lines.indexOf("jobs:");
  assert.notEqual(start, -1, "workflow must declare jobs");
  const blocks = {};
  let current;
  let buffer = [];
  for (const line of lines.slice(start + 1)) {
    const match = line.match(/^ {2}([a-z][a-z0-9-]*):$/u);
    if (match) {
      if (current) blocks[current] = buffer.join("\n");
      current = match[1];
      buffer = [];
      continue;
    }
    if (current) buffer.push(line);
  }
  if (current) blocks[current] = buffer.join("\n");
  return blocks;
}

function jobCondition(block) {
  const match = block.match(/^ {4}if: (.+)$/mu);
  return match ? match[1].trim() : null;
}

/** Evaluate a job-level `if:` expression the way GitHub evaluates it. */
function runsFor(condition, eventName, inputs = {}) {
  if (condition === null) return true;
  const expression = condition.replaceAll("github.event_name", "eventName");
  // The expression is repository-authored workflow YAML, never prompt or
  // configuration input. Evaluating it is the point of this test.
  // nosemgrep: bifrost-no-eval
  return Boolean(new Function("eventName", "inputs", `return (${expression});`)(eventName, inputs));
}

function requiredGatesFrom(source) {
  const match = source.match(/const REQUIRED_GATES = \[([\s\S]*?)\];/u);
  assert.ok(match, "REQUIRED_GATES declaration must exist");
  return [...match[1].matchAll(/"([^"]+)"/gu)].map((entry) => entry[1]);
}

function releaseGateScriptsFrom(source) {
  const match = source.match(/const REQUIRED_GATES = \[([\s\S]*?)\];/u);
  assert.ok(match, "REQUIRED_GATES declaration must exist");
  return [...match[1].matchAll(/\["([^"]+)", "([^"]+)"\]/gu)].map((entry) => ({ id: entry[1], script: entry[2] }));
}

const jobs = jobBlocks(workflow);
const campaignJobs = jobBlocks(campaignWorkflow);
const CAMPAIGN_JOBS = ["campaign"];
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * The hard job-level budget of the release-gates job. GitHub enforces the
 * ceiling, and a green run must fit the head acceptance (seven gates plus
 * journeys) inside the budget on the slowest hosted runners observed; a
 * 45-minute budget killed a fully green run mid-stage. The proposed-merge
 * acceptance and the CRAP trend refresh run in parallel jobs with their own
 * bounds, and finalize-report joins them.
 */
function releaseGateBudget(source) {
  const block = jobBlocks(source)["release-gates"];
  assert.ok(block, "release-gates job must exist");
  const bound = block.match(/^ {4}timeout-minutes: (\d+)$/mu);
  assert.ok(bound, "release-gates must set timeout-minutes");
  const minutes = Number(bound[1]);
  assert.ok(minutes >= 60 && minutes <= 360,
    `release-gates budget must stay hard-bound between 60 and 360 minutes, got ${minutes}`);
  return minutes;
}

test("release-gates requires every PR stage and allows only non-applicable skips", () => {
  const block = jobs["release-gates"];
  assert.ok(block, "release-gates job must exist");
  assert.equal(jobCondition(block), "${{ !cancelled() }}");
  assert.match(block, /^ {4}needs: \[head-acceptance, acceptance-merge, crap-trend, complexity, static-analysis, finalize-report\]$/mu);
  assert.doesNotMatch(workflow, /evidence-preflight|evidence-rebind|change-evidence\.json|release-evidence\.json/u);
  releaseGateBudget(workflow);

  const complexity = jobs["complexity"];
  assert.ok(complexity, "complexity job must exist");
  assert.match(complexity, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/u);
  assert.match(complexity, /git merge-base/u, "the PR target is the branch point, not a moved base tip");
  assert.match(complexity, /npm run --silent check:complexity:base -- "\$target" --candidate "\$HEAD_SHA" --json/u);
  assert.match(complexity, /complexity-evidence\/delta\.json/u);

  const runBlock = block.match(/      - name: Require release stages for this event to succeed\n[\s\S]*?        run: \|\n((?:          .*\n)+)/u)?.[1];
  assert.ok(runBlock, "release-gates must keep its event-aware stage check");
  const script = runBlock.split("\n").filter(Boolean).map((line) => line.slice(10)).join("\n") + "\n";
  const run = (eventName, merge, report, complexity = "success", staticResult = "success", head = "success", crap = "success") => spawnSync("bash", ["-e"], { input: script, encoding: "utf8", env: {
    ...process.env, GITHUB_EVENT_NAME: eventName, HEAD_RESULT: head, CRAP_RESULT: crap, STATIC_RESULT: staticResult,
    COMPLEXITY_RESULT: complexity, MERGE_RESULT: merge, REPORT_RESULT: report,
  } });
  assert.equal(run("pull_request", "success", "success").status, 0);
  assert.notEqual(run("pull_request", "success", "success", "failure").status, 0,
    "a failed complexity check must fail the required release-gates context");
  assert.notEqual(run("pull_request", "skipped", "success").status, 0, "a skipped proposed-merge check must fail PR release-gates");
  assert.equal(run("push", "skipped", "skipped").status, 0, "merge/report skips are non-applicable on pushes");
  assert.notEqual(run("push", "failure", "skipped").status, 0, "a failed non-applicable stage must still fail");

  assert.notEqual(run("pull_request", "skipped", "success", "failure", "success", "skipped", "skipped").status, 0);
  assert.notEqual(run("pull_request", "skipped", "success", "success", "failure", "skipped", "skipped").status, 0);
  assert.notEqual(run("pull_request", "success", "success", "success", "skipped").status, 0);
  assert.notEqual(run("push", "skipped", "skipped", "success", "cancelled").status, 0);
  assert.equal(run("schedule", "skipped", "skipped", "success", "skipped").status, 0);

  // Seven release gates, checked against both declaring modules.
  assert.deepEqual(requiredGatesFrom(ciReportSource), [
    "preflight", "unit", "typecheck", "router-build",
    "pinned-pi-integration", "pinned-pi-ui", "pinned-pi-reliability-ui",
  ]);
  assert.deepEqual(releaseGateScriptsFrom(verifyReleaseSource), [
    { id: "unit", script: "test" },
    { id: "typecheck", script: "typecheck" },
    { id: "router-build", script: "build:router" },
    { id: "pinned-pi-integration", script: "test:integration" },
    { id: "pinned-pi-ui", script: "test:ui" },
    { id: "pinned-pi-reliability-ui", script: "test:ui:reliability" },
  ]);
  assert.match(mergeEligibilitySource, /const REQUIRED_JOB = "release-gates";/u);

  // Ordinary PR/push/manual-default execution path stays intact. The head
  // acceptance publishes the acceptance evidence uploads; the required
  // release-gates check waits for every required stage.
  const head = jobs["head-acceptance"];
  assert.ok(head, "head-acceptance job must exist");
  assert.match(head, /id: acceptance\n/u);
  assert.match(head, /run: npm run acceptance -- --verification "screenshots\/verification\/\$\{GITHUB_RUN_ID\}-a\$\{GITHUB_RUN_ATTEMPT\}\/result\.json"\n/u,
    "head acceptance must consume the collector-validated manifest instead of rerunning gates");
  assert.match(head, /node scripts\/verification-collect\.mjs --scope head/u, "head gates are collected, not executed in the acceptance job");
  assert.match(head, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/u, "push acceptance must check out the event SHA");
  assert.match(workflow, /branches: \[main\]/u, "push verification runs only on main");
  assert.match(head, /name: ci-report-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(head, /name: head-report-data-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
});

test("a failed release stage turns the required release-gates check red", () => {
  const block = jobs["release-gates"];
  assert.ok(block, "release-gates job must exist");
  const weakened = block.replace("echo \"$name: $result (failing the required release-gates check)\"; fail=1", "echo \"$name: $result\"");
  assert.notEqual(weakened, block, "the fault must remove the stage-gate failure");
  assert.throws(() => assert.match(weakened, /failing the required release-gates check/u),
    "every failed release stage must fail the required check");
});

test("exactly one release-gates job exists per run", () => {
  assert.equal([...workflow.matchAll(/^ {2}release-gates:$/gmu)].length, 1,
    "the required status context must have one producer");
});

test("the proposed-merge acceptance runs beside release-gates", () => {
  const block = jobs["acceptance-merge"];
  assert.ok(block, "acceptance-merge job must exist");
  assert.equal(jobCondition(block), "${{ !cancelled() && github.event_name == 'pull_request' && needs.complexity.result == 'success' && (needs.static-analysis.result == 'success' || (github.event_name == 'schedule' && needs.static-analysis.result == 'skipped')) }}");
  assert.match(block, /ref: \$\{\{ github\.sha \}\}/u, "the merge job must check out the immutable event SHA");
  assert.match(block, /BIFROST_PROPOSED_MERGE_SHA: \$\{\{ github\.sha \}\}/u);
  assert.match(block, /BIFROST_PROPOSED_BASE_SHA=%s\\n.*git rev-parse HEAD\^1/u, "proposed base resolves from the immutable merge commit, not the stale payload base");
  assert.match(block, /BIFROST_PROPOSED_HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/u);
  assert.match(block, /id: merge-acceptance\n/u);
  assert.match(block, /run: npm run acceptance:deterministic -- --proposed-merge --verification "screenshots\/verification\/\$\{GITHUB_RUN_ID\}-merge-a\$\{GITHUB_RUN_ATTEMPT\}\/result\.json"\n/u);
  assert.match(block, /node scripts\/verification-collect\.mjs --scope merge/u, "the merge manifest is collector-produced, not acceptance-produced");
  assert.match(block, /name: Upload exact proposed-merge manifest/u);
  assert.match(block, /name: merge-manifest-\$\{\{ github\.run_id \}\}-a\$\{\{ github\.run_attempt \}\}/u);
  assert.match(block, /path: \$\{\{ steps\.merge-acceptance\.outputs\.manifest \}\}/u);
  assert.match(block, /if-no-files-found: error/u);
  assert.match(block, /name: merge-result-evidence-\$\{\{ github\.sha \}\}/u);
  assert.match(block, /path: \|\n            screenshots\/verification\/\*\*\/result\.json[\s\S]*?if-no-files-found: error/u);
  // Keep evidence upload names unique across the workflow.
  assert.equal([...workflow.matchAll(/^ {6}- name: Upload acceptance evidence$/gmu)].length, 1);
  assert.equal([...workflow.matchAll(/^ {6}- name: Upload merge-result evidence$/gmu)].length, 1);
  assert.equal([...workflow.matchAll(/^ {6}- name: Upload exact proposed-merge manifest$/gmu)].length, 1);
  const missingManifestUpload = block.replace(/      - name: Upload exact proposed-merge manifest[\s\S]*?          retention-days: 7\n/u, "");
  assert.notEqual(missingManifestUpload, block, "the fault must remove the exact manifest upload");
  assert.throws(() => assert.match(missingManifestUpload, /name: Upload exact proposed-merge manifest/u),
    "the exact manifest upload must remain required");

  const weakened = block.replace("run: npm run acceptance:deterministic -- --proposed-merge", "run: npm run acceptance");
  assert.notEqual(weakened, block, "the fault must rewrite the merge acceptance command");
  assert.throws(() => assert.match(weakened, /run: npm run acceptance:deterministic -- --proposed-merge --verification/u),
    "the merge acceptance must stay on deterministic proposed-merge qualification");
  const uncollected = block.replace(/ --verification "[^"]+"/u, "");
  assert.notEqual(uncollected, block, "the fault must drop the collected-evidence consumption");
  assert.throws(() => assert.match(uncollected, /--proposed-merge --verification/u),
    "the merge acceptance must consume the collected manifest, never rerun the gates");
  const mutableCheckout = block.replace("ref: ${{ github.sha }}", "ref: ${{ github.ref }}");
  assert.equal(mutableCheckout.includes("ref: ${{ github.sha }}"), false,
    "the fault must rewrite the checkout to the mutable PR ref");
  assert.throws(() => assert.ok(mutableCheckout.includes("ref: ${{ github.sha }}")),
    "the merge checkout must not regress to the mutable PR ref");
});

test("both acceptance jobs use six bounded UI shards and journey workers", () => {
  for (const name of ["head-acceptance", "acceptance-merge"]) {
    const block = jobs[name];
    assert.ok(block, `${name} job must exist`);
    assert.match(block, /BIFROST_UI_SHARDS: "6"/u);
    assert.match(block, /BIFROST_ACCEPTANCE_JOURNEY_WORKERS: "6"/u);
  }
});

function assertAdmission(source) {
  const blocks = jobBlocks(source);
  const needs = {
    "head-gates": "[complexity, static-analysis]",
    "head-acceptance": "[head-gates, complexity, static-analysis]",
    "merge-gates": "[complexity, static-analysis]",
    "acceptance-merge": "[merge-gates, complexity, static-analysis]",
    "crap-trend": "[complexity, static-analysis]",
  };
  for (const [id, expectedNeeds] of Object.entries(needs)) {
    assert.ok(blocks[id], `${id} job must exist`);
    assert.equal(blocks[id].match(/^ {4}needs: (.+)$/mu)?.[1], expectedNeeds, `${id} admission changed`);
    const expected = id === "acceptance-merge" || id === "merge-gates"
      ? "${{ !cancelled() && github.event_name == 'pull_request' && needs.complexity.result == 'success' && (needs.static-analysis.result == 'success' || (github.event_name == 'schedule' && needs.static-analysis.result == 'skipped')) }}"
      : "${{ !cancelled() && needs.complexity.result == 'success' && (needs.static-analysis.result == 'success' || (github.event_name == 'schedule' && needs.static-analysis.result == 'skipped')) }}";
    assert.equal(jobCondition(blocks[id]), expected);
  }
  // A scope collector must never run before its own worker matrix settles.
  assert.match(blocks["head-acceptance"], /^ {4}needs: \[head-gates, /mu);
  assert.match(blocks["acceptance-merge"], /^ {4}needs: \[merge-gates, /mu);
}

test("expensive jobs require successful same-run prerequisites", () => {
  assertAdmission(workflow);
  assert.match(jobs["static-analysis"], /uses: \.\/\.github\/workflows\/static-analysis\.yml/u);
  assert.match(staticWorkflow, /^ {2}workflow_call:$/mu);
  assert.doesNotMatch(staticWorkflow, /^ {2}(pull_request|push):/mu);
  const fault = workflow.replace("needs: [complexity, static-analysis]", "needs: [complexity]");
  assert.notEqual(fault, workflow);
  assert.throws(() => assertAdmission(fault));
  const bypass = workflow.replace("needs.complexity.result == 'success'", "needs.complexity.result != 'success'");
  assert.notEqual(bypass, workflow);
  assert.throws(() => assertAdmission(bypass));
});

test("the CRAP trend refresh runs beside the gates", () => {
  const block = jobs["crap-trend"];
  assert.ok(block, "crap-trend job must exist");
  assert.match(block, /npm run test:coverage/u);
  assert.match(block, /node scripts\/crap-report\.mjs --record --history/u);
  assert.match(block, /name: crap-history-\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
});

test("finalize-report joins the parallel evidence into the candidate report", () => {
  const block = jobs["finalize-report"];
  assert.ok(block, "finalize-report job must exist");
  assert.equal(jobCondition(block), "${{ !cancelled() && github.event_name == 'pull_request' }}");
  assert.match(block, /^ {4}needs: \[head-acceptance, acceptance-merge, crap-trend, complexity, static-analysis\]$/mu);
  assert.match(block, /RELEASE_RESULT: \$\{\{ needs\.head-acceptance\.result == 'success' && needs\.acceptance-merge\.result == 'success' && needs\.crap-trend\.result == 'success' && needs\.complexity\.result == 'success' && needs\.static-analysis\.result == 'success' && 'success' \|\| 'failure' \}\}/u);
  assert.match(block, /name: head-report-data-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(block, /name: crap-history-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(block, /name: acceptance-report-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(block, /name: final-ci-report-\$\{\{ github\.event\.pull_request\.head\.sha \}\}-run-\$\{\{ github\.run_id \}\}-attempt-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(block, /renderCiReport\(data, \{/u);
  assert.match(block, /appendFileSync\(process\.env\.GITHUB_STEP_SUMMARY, markdown\);/u);

  // A failed acceptance job must still render a failure report, never skip it.
  const skipping = block.replaceAll("        continue-on-error: true\n", "");
  assert.notEqual(skipping, block, "the fault must remove the tolerant artifact downloads");
  assert.throws(() => assert.match(skipping, /continue-on-error: true/u),
    "artifact downloads must stay tolerant so a failed acceptance still renders");
});

test("candidate finalizer renders failed refresh history as stale", () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-ci-finalizer-"));
  try {
    const block = jobs["finalize-report"].split("- name: Render final candidate report")[1]
      .split("- name: Upload final candidate report")[0];
    const script = block.split("        run: |\n")[1].trimEnd()
      .split("\n").map((line) => line.slice(10)).join("\n") + "\n";
    const input = join(root, "report-data.json");
    const output = join(root, "ci-report.md");
    const summary = join(root, "summary.md");
    writeFileSync(input, JSON.stringify({ schemaVersion: 1, evidence: { schemaVersion: 1, cases: [] } }));
    const env = { ...process.env, REPORT_INPUT: input, REPORT_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary, CRAP_HISTORY: fileURLToPath(new URL("../docs/quality/crap-history.jsonl", import.meta.url)),
      CRAP_RESULT: "failure", RELEASE_RESULT: "failure", REPORT_SHA: "a".repeat(40),
      REPORT_RUN_ID: "9001", REPORT_ATTEMPT: "2", COMPLEXITY_RESULT: "success",
      STATIC_RESULT: "success", REPORT_REPOSITORY: "example/repo", REPORT_SERVER_URL: "https://github.com" };
    const run = spawnSync("bash", ["-e"], { input: script, encoding: "utf8", env });
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(output, "utf8"), /CRAP refresh: failed; no current measurement/);
    assert.match(readFileSync(output, "utf8"), /Historical snapshot \(not current\)/);
    assert.match(readFileSync(output, "utf8"), /Workflow attempt duration: unknown/);
    const cancelled = spawnSync("bash", ["-e"], { input: script, encoding: "utf8", env: { ...env, CRAP_RESULT: "cancelled" } });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.match(readFileSync(output, "utf8"), /CRAP refresh: cancelled; no current measurement/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("report attachment tolerates absent prerequisite artifacts", () => {
  const block = jobs["finalize-report"];
  const step = block.split("- name: Attach CRAP history to report data")[1].split("- name:")[0];
  const script = step.split("        run: |\n")[1].trimEnd().split("\n").map((line) => line.slice(10)).join("\n") + "\n";
  const env = { ...process.env, REPORT_DATA: "/dev/null/absent/report-data.json", CRAP_HISTORY: "/dev/null/absent/crap-history.jsonl" };
  const result = spawnSync("bash", ["-e"], { input: script, encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  const mutant = 'if [ ! -f "$CRAP_HISTORY" ]; then : > "$CRAP_HISTORY"; fi\n' + script;
  assert.notEqual(spawnSync("bash", ["-e"], { input: mutant, encoding: "utf8", env }).status, 0);
});

test("campaign jobs never run on ordinary PR, push, or default manual dispatch", () => {
  assert.deepEqual(Object.keys(jobs), ["static-analysis", "head-gates", "head-acceptance", "merge-gates", "acceptance-merge", "crap-trend", "complexity", "finalize-report", "release-gates", "campaign"]);
  const cases = [
    ["pull_request", {}],
    ["push", {}],
    ["workflow_dispatch", { campaign: "default", campaign_repeats: "3", campaign_seed: "1729" }],
    ["workflow_dispatch", {}],
  ];
  for (const job of CAMPAIGN_JOBS) {
    const condition = jobCondition(jobs[job]);
    assert.ok(condition, `${job} must carry an explicit if: condition`);
    for (const [eventName, inputs] of cases) {
      assert.equal(runsFor(condition, eventName, inputs), false, `${job} must not run for ${eventName} ${JSON.stringify(inputs)}`);
    }
    assert.doesNotMatch(condition, /pull_request/u, `${job} must not opt itself into pull_request runs`);
  }
});

test("expanded mode is opt-in: campaign runs only when dispatched as expanded or scheduled", () => {
  const expandedInputs = { campaign: "expanded", campaign_repeats: "3", campaign_seed: "1729" };
  for (const job of CAMPAIGN_JOBS) {
    const condition = jobCondition(jobs[job]);
    assert.equal(runsFor(condition, "workflow_dispatch", expandedInputs), true, `${job} must run for expanded dispatch`);
    assert.equal(runsFor(condition, "schedule", {}), true, `${job} must run for the bounded schedule`);
    assert.equal(runsFor(condition, "workflow_dispatch", { ...expandedInputs, campaign: "default" }), false);
  }
  // Mutation measurement lives in its own workflow and must not reappear here.
  assert.equal(jobs["mutation-experiment"], undefined, "mutation must not be a Verification job");
  assert.doesNotMatch(workflow, /mutation-experiment|stryker run/u, "verification must not run Stryker");
});

test("dispatch inputs default to the ordinary path with bounded campaign values", () => {
  assert.match(workflow, /^ {2}workflow_dispatch:\n/mu);
  assert.match(workflow, /^ {6}campaign:\n(?:.*\n)*?^ {8}default: default$/mu);
  assert.doesNotMatch(workflow, /^ {6}mutation:\n/mu, "the mutation dispatch input moved to the mutation workflow");
  assert.match(workflow, /^ {6}campaign_repeats:\n(?:.*\n)*?^ {8}default: "3"$/mu);
  assert.match(workflow, /^ {6}campaign_seed:\n(?:.*\n)*?^ {8}default: "1729"$/mu);
  assert.match(workflow, /^ {8}options:\n(?:.*\n)*?^ {10}- default\n(?:.*\n)*?^ {10}- expanded$/mu);

  // Verification forwards its dispatch inputs to the reusable campaign. The
  // reusable job hands them to the bounded runner through the job env (no user
  // input interpolated into shell text) and validates them first.
  const campaignCaller = jobs["campaign"];
  assert.match(campaignCaller, /uses: \.\/\.github\/workflows\/campaign\.yml/u);
  assert.match(campaignCaller, /campaign_repeats: \$\{\{ inputs\.campaign_repeats \}\}/u);
  assert.match(campaignCaller, /campaign_seed: \$\{\{ inputs\.campaign_seed \}\}/u);
  const campaign = campaignJobs.campaign;
  assert.match(campaign, /^ {4}env:\n {6}CAMPAIGN_REPEATS: \$\{\{ inputs\.campaign_repeats \|\| '3' \}\}\n {6}CAMPAIGN_SEED: \$\{\{ inputs\.campaign_seed \|\| '1729' \}\}$/mu);
  assert.match(campaign, /--validate-only/u, "campaign bounds must be validated before any run");
  assert.match(campaign, /--repeat "\$CAMPAIGN_REPEATS"/u);
  assert.match(campaign, /--seed-base "\$CAMPAIGN_SEED"/u);
  assert.match(campaign, /--out "\$RUNNER_TEMP\//u);
});

test("no alternate-version Pi matrix or install path remains", () => {
  assert.equal(existsSync(new URL("../.github/workflows/pi-compatibility.yml", import.meta.url)), false,
    "the multi-version compatibility workflow must stay removed");
  for (const [name, block] of Object.entries(jobs)) {
    assert.doesNotMatch(block, /pi-compatibility/u, `${name} must not call a retired compatibility workflow`);
  }
  const workflows = [workflow, staticWorkflow, campaignWorkflow].join("\n");
  assert.doesNotMatch(workflows, /@earendil-works\/chord/u, "the retired Pi 1.0.1 chord workaround must stay removed");
  assert.doesNotMatch(workflows, /PI_VERSION/u, "no workflow may install an alternate Pi version");
  assert.doesNotMatch(workflows, /npm install --no-save/u, "the locked install is the only dependency path");
});

test("the pinned gates still execute every native Pi E2E scenario the matrix used to qualify", () => {
  const integration = new Set(discoverIntegrationFiles(repositoryRoot));
  for (const file of [
    "tests/integration/native-classifier.test.mjs",
    "tests/integration/native-faux-provider.test.mjs",
    "tests/integration/native-faux-lifecycle.test.mjs",
    "tests/integration/native-tool-continuation.test.mjs",
    "tests/integration/reliability-v2-auto.test.mjs",
    "tests/integration/auto-virtual.test.mjs",
  ]) {
    assert.ok(integration.has(file), `${file} must stay in pinned-pi-integration discovery`);
  }
  // The unit gate runs `npm test`; the packed consumer stays inside that glob
  // rather than relying on a separate invocation. Its execution is confirmed in
  // the release manifest's unit log, not by this file's existence.
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(verifyReleaseSource, /\["unit", "test"\]/u, "the unit gate must run the root test script");
  assert.match(scripts.test, /"tests\/\*\.test\.mjs"/u, "the unit gate must discover every root test file");
  assert.ok(existsSync(new URL("../tests/router-package.test.mjs", import.meta.url)),
    "the packed-package consumer test stays in the unit gate's discovery glob");
  assert.match(verifyReleaseSource, /npm query/u, "preflight must validate the installed Pi family before gates run");
});

test("release-gates keeps a hard budget that fits every release stage", () => {
  assert.ok(releaseGateBudget(workflow) >= 60,
    "release-gates must budget at least 60 minutes for the four release stages");
});

test("every parallel release job keeps a hard job-level bound", () => {
  const bounds = { "acceptance-merge": 60, "crap-trend": 30, "finalize-report": 10 };
  for (const [job, ceiling] of Object.entries(bounds)) {
    const bound = jobs[job].match(/^ {4}timeout-minutes: (\d+)$/mu);
    assert.ok(bound, `${job} must set timeout-minutes`);
    const minutes = Number(bound[1]);
    assert.ok(minutes >= 1 && minutes <= ceiling, `${job} bound must stay within ${ceiling} minutes, got ${minutes}`);
  }
});

test("fault control: a 45-minute release-gates budget turns the named budget assertion red", () => {
  const shrunk = workflow.replace(/(^ {2}release-gates:$[\s\S]*?^ {4}timeout-minutes: )60/mu, "$145");
  assert.notEqual(shrunk, workflow, "the fault must rewrite the release-gates budget");
  assert.throws(() => releaseGateBudget(shrunk),
    /release-gates budget must stay hard-bound between 60 and 360 minutes/u);
});

test("every campaign job keeps a hard job-level bound", () => {
  for (const job of CAMPAIGN_JOBS) {
    const bound = campaignJobs[job].match(/^ {4}timeout-minutes: (\d+)$/mu);
    assert.ok(bound, `${job} must set timeout-minutes`);
    assert.ok(Number(bound[1]) >= 1 && Number(bound[1]) <= 60, `${job} bound must stay within 60 minutes, got ${bound[1]}`);
  }
});

test("the schedule is bounded to one daily run and needs no secrets", () => {
  const schedule = workflow.match(/^ {2}schedule:\n((?: {4}.*\n)+)/mu);
  assert.ok(schedule, "workflow must declare a schedule");
  const crons = [...schedule[1].matchAll(/^\s+- cron: "(.+)"$/gmu)].map((entry) => entry[1]);
  assert.equal(crons.length, 1, "exactly one bounded nightly entry");
  assert.match(crons[0], /^\d+ \d+ \* \* \*$/u, "a single daily cron");
  const [minute, hour] = crons[0].split(" ").map(Number);
  assert.ok(hour >= 0 && hour <= 23, "cron hour must be valid");
  assert.notEqual(minute, 0, "avoid the documented top-of-hour load window");
  assert.doesNotMatch(workflow, /secrets\./u, "campaign jobs must not consume repository secrets");
  assert.match(workflow, /^permissions:\n {2}contents: read$/mu, "permissions stay read-only");
});

test("verification campaign docs state the default-branch schedule boundary", () => {
  const doc = readFileSync(new URL("../docs/verification-campaign.md", import.meta.url), "utf8");
  assert.match(doc, /default branch/u, "docs must explain where scheduled runs execute");
  assert.match(doc, /GitHub runs\s+scheduled workflows from the default\s+branch/u, "docs must quote the only-default-branch rule");
  assert.match(doc, /cron: "23 4 \* \* \*"/u, "docs must state the configured cron");
  assert.match(doc, /configured trigger, not\s+proof of a completed run/u, "docs must distinguish configuration from execution");
  assert.match(doc, /Check the Actions history/u, "docs must point to execution history");
});

test("reliability campaign includes the receipt state machine", () => {
  const command = campaignJobs.campaign.split("- name: Reliability replay-control campaign")[1]?.split("- name:")[0];
  assert.ok(command, "reliability campaign command must exist");
  assert.match(command, /node scripts\/campaign-run\.mjs/u, "reliability campaign must use the bounded runner");
  assert.match(command, /^ {10}tests\/reliability-v2-state-machine\.test\.ts$/mu,
    "reliability campaign must execute the receipt state machine");
});

function stepBlock(source, name) {
  const start = source.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `step ${name} must exist`);
  const rest = source.slice(start);
  const next = rest.indexOf("\n      - name:", 1);
  return next === -1 ? rest : rest.slice(0, next);
}

function stepCondition(source, name) {
  const match = stepBlock(source, name).match(/^ {8}if: (.+)$/mu);
  return match ? match[1].trim() : null;
}

test("campaign provisions pinned Pillow for the integration repeats (#546)", () => {
  const campaign = campaignJobs.campaign;
  assert.match(campaign, /uses: actions\/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7\.1\.0/u);
  assert.match(campaign, /python-version: "3\.12"/u);
  assert.match(campaign, /python -m pip install Pillow==12\.3\.0/u);
  const pillow = campaign.indexOf("Pillow==12.3.0");
  assert.ok(pillow > -1 && pillow < campaign.indexOf("- run: npm ci"),
    "Pillow must be installed before the integration repeats can run");
  assert.ok(pillow < campaign.indexOf("npm run test:integration"));
  const mutant = campaign.replace(/^.*Pillow==12\.3\.0.*\n/mu, "");
  assert.notEqual(mutant, campaign, "the fault must remove the Pillow install");
  assert.throws(() => assert.match(mutant, /Pillow==12\.3\.0/u));
});

test("secret scans are event-scoped and exhaustive over reachable events (#546)", () => {
  const action = stepCondition(staticWorkflow, "Scan commits for secrets");
  const prScan = stepCondition(staticWorkflow, "Scan all introduced commits and merge resolutions");
  const pushScan = stepCondition(staticWorkflow, "Scan commits introduced by this push");
  const dispatchScan = stepCondition(staticWorkflow, "Scan candidate ancestry history");
  assert.equal(action, "github.event_name == 'pull_request'");
  assert.equal(prScan, "github.event_name == 'pull_request'");
  assert.equal(pushScan, "github.event_name == 'push'");
  assert.equal(dispatchScan, "github.event_name == 'workflow_dispatch'");
  const matrix = [
    ["pull_request", [true, true, false, false]],
    ["push", [false, false, true, false]],
    ["workflow_dispatch", [false, false, false, true]],
    // Static analysis is skipped for schedule by the Verification caller and
    // has no schedule trigger of its own; no step may claim schedule coverage.
    ["schedule", [false, false, false, false]],
  ];
  for (const [eventName, expected] of matrix) {
    const actual = [action, prScan, pushScan, dispatchScan].map((condition) => runsFor(condition, eventName, {}));
    assert.deepEqual(actual, expected, `secret scan steps for ${eventName}`);
  }
  const dispatchStep = stepBlock(staticWorkflow, "Scan candidate ancestry history");
  assert.match(dispatchStep, /test "\$AFTER_SHA" = "\$\(git rev-parse HEAD\)"/u);
  assert.match(dispatchStep, /scripts\/scan-gitleaks-pr-history\.sh "\$AFTER_SHA"$/mu,
    "dispatched runs scan the candidate ancestry through the owner script, one explicit SHA");
  const widened = action.replace("== 'pull_request'", "!= 'push'");
  assert.notEqual(widened, action, "the fault must widen the action step back to every non-push event");
  assert.throws(() => assert.equal(runsFor(widened, "workflow_dispatch", {}), false));
});

test("head manifest producer and release-gates consumer names agree (#546)", () => {
  const producer = jobs["head-acceptance"].match(/name: (verification-manifest-\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\})/u)?.[1];
  assert.ok(producer, "head-acceptance must upload the attempt-bound manifest artifact");
  const consumer = jobs["release-gates"].match(/verification-artifact-id\.mjs "(verification-manifest-[^"]+)"/u)?.[1];
  assert.equal(consumer, producer, "release-gates must look up the exact artifact head-acceptance uploads");
  const mutant = consumer.replace("verification-manifest-", "verification-evidence-");
  assert.notEqual(mutant, producer, "the fault must rename the consumer lookup");
  assert.throws(() => assert.equal(mutant, producer));
});
