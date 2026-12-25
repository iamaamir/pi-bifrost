import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const Ajv2020 = createRequire(import.meta.url)("ajv/dist/2020.js").default;
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { buildReport, readCorpus, readJudgments, type EvaluationReport, type Judgments } from "../scripts/classifier-context-evaluation.ts";
import { captureClassifierHistory } from "../modules/conversation-context/capture.ts";

const corpusPath = "tests/corpus/classifier-context/scenarios.jsonl";

function fixture(scenarios = readCorpus(corpusPath)): Judgments {
  const arms = ["prompt_only", "bounded_context"] as const;
  const trials = scenarios.flatMap((scenario, scenarioIndex) => arms.flatMap((arm) => [1, 2].map((trial) => {
    const contextInsufficient = scenario.contextSufficiency !== "sufficient" && arm === "bounded_context";
    const tier = arm === "bounded_context" ? scenario.goldTier : "general";
    return {
      scenarioId: scenario.id, arm, trial,
      status: contextInsufficient ? "context_insufficient" as const : "ok" as const,
      requestId: `req-${scenarioIndex}-${arm}-${trial}`, cacheHit: false,
      ...(contextInsufficient ? {} : { tier, confidence: 0.85, probabilities: { quick: tier === "quick" ? 0.9 : 0.05, general: tier === "general" ? 0.9 : 0.05, frontier: tier === "frontier" ? 0.9 : 0.05 }, latencyMs: 12, inputTokens: 40, outputTokens: 3 }),
    };
  })));
  return { conditions: { backend: "fixture", model: "fixture", pinnedModelVersion: "fixture-v1", tierDefinitionsVersion: "classifier-context-v1", temperature: 0, inference: "fixed", timeoutMs: 1000, maxAttempts: 1, fallback: "none", cacheState: "disabled", contextRepresentation: "synthetic-bounded-exchanges-v1", trialCount: 2, budgetUsd: 0 }, corpusSha256: createHash("sha256").update(JSON.stringify(scenarios)).digest("hex"), trials };
}

test("context corpus includes paired short replies, boundary, multilingual and unresolved cases", () => {
  const corpus = readCorpus(corpusPath);
  assert.equal(corpus.length, 22);
  assert.ok(corpus.every((scenario) => scenario.adjudication === "provisional" && scenario.split === "dev"));
  assert.ok(corpus.every((scenario) => scenario.context.priorTurnTiers.length > 0));
  assert.ok(corpus.some((scenario) => scenario.boundary === "beyond"));
  assert.ok(corpus.some((scenario) => scenario.unresolved));
  const approvals = corpus.filter((scenario) => scenario.pairId === "approval-01");
  assert.equal(approvals.length, 2);
  assert.equal(approvals[0].prompt, approvals[1].prompt);
  assert.notEqual(approvals[0].goldTier, approvals[1].goldTier);
});

test("context fixtures use the production settled-exchange capture boundary", () => {
  for (const scenario of readCorpus(corpusPath)) {
    if (scenario.context.turns.length === 0) {
      assert.ok(scenario.unresolved);
      continue;
    }
    const [priorUser, priorAssistant] = scenario.context.turns;
    const user = { role: priorUser.role, content: priorUser.text };
    const assistant = { role: priorAssistant.role, content: priorAssistant.text };
    const current = { role: "user", content: scenario.prompt };
    assert.notEqual(user.content, current.content);
    const history = captureClassifierHistory([user, assistant, current], current, { user, assistant });
    assert.deepEqual(history, { user: priorUser.text, assistant: priorAssistant.text });
    if (scenario.boundary === "beyond") {
      assert.ok(JSON.stringify(history).indexOf(scenario.decisiveContextNeedle!) >= scenario.contextCharLimit!);
    }
  }
});

test("readCorpus measures truncation in captured history, not padded annotations", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-boundary-");
  const path = join(dir, "scenarios.jsonl");
  const corpus = readCorpus(corpusPath);
  const beyond = corpus.find((scenario) => scenario.boundary === "beyond")!;
  const pair = corpus.filter((scenario) => scenario.pairId === beyond.pairId);
  const needle = beyond.decisiveContextNeedle!;
  const padding = "x".repeat(beyond.contextCharLimit! - '{"user":"'.length);
  const priorUser = { role: "user", text: padding + needle };
  beyond.context = {
    priorTurnTiers: Array.from({ length: 64 }, () => "general"),
    incumbentTier: "general",
    toolSummary: [],
    turns: [priorUser, { role: "assistant", text: "The action is ready." }],
  };
  const writePair = () => writeFile(path, pair.map((scenario) => JSON.stringify(scenario)).join("\n"));
  try {
    await writePair();
    assert.equal(readCorpus(path).length, 2);
    priorUser.text = priorUser.text.slice(1);
    await writePair();
    assert.throws(() => readCorpus(path), /invalid scenario context/);
    priorUser.text = `${padding}\`\`\`${needle}\`\`\``;
    await writePair();
    assert.throws(() => readCorpus(path), /invalid scenario context/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("corpus rejects unrepresentable exchanges and unknown nested metadata before serialization", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-shape-");
  const path = join(dir, "scenarios.jsonl");
  const pair = readCorpus(corpusPath).slice(0, 2);
  try {
    pair[0].context.turns = [
      { role: "user", text: "界".repeat(2000) },
      { role: "assistant", text: "界".repeat(2000) },
    ];
    await writeFile(path, pair.map((scenario) => JSON.stringify(scenario)).join("\n"));
    assert.throws(() => readCorpus(path), /invalid scenario context/);

    pair[0].context.turns = [];
    const deep = `${'{"next":'.repeat(20_000)}null${"}".repeat(20_000)}`;
    const malformed = JSON.stringify(pair[0]).replace('"context":{', `"context":{"unrecognized":${deep},`);
    await writeFile(path, [malformed, JSON.stringify(pair[1])].join("\n"));
    assert.throws(() => readCorpus(path), /invalid scenario context/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("boundary needle must occur in redacted captured text and use escaped serialized offsets", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-needle-");
  const path = join(dir, "scenarios.jsonl");
  const corpus = readCorpus(corpusPath);
  const beyond = corpus.find((scenario) => scenario.boundary === "beyond")!;
  const pair = corpus.filter((scenario) => scenario.pairId === beyond.pairId);
  const writePair = () => writeFile(path, pair.map((scenario) => JSON.stringify(scenario)).join("\n"));
  const [priorUser, priorAssistant] = beyond.context.turns;
  try {
    beyond.decisiveContextNeedle = "assistant";
    beyond.contextCharLimit = 8;
    await writePair();
    assert.throws(() => readCorpus(path), /invalid scenario context/);

    const needle = 'needle"\\\\line\\n';
    priorUser.text = `prefix "\\\\ ${needle} and later ${needle}`;
    beyond.decisiveContextNeedle = needle;
    const user = { role: "user", content: priorUser.text };
    const assistant = { role: "assistant", content: priorAssistant.text };
    const current = { role: "user", content: beyond.prompt };
    const history = captureClassifierHistory([user, assistant, current], current, { user, assistant })!;
    const offset = JSON.stringify(history).indexOf(JSON.stringify(needle).slice(1, -1));
    beyond.contextCharLimit = offset;
    await writePair();
    assert.equal(readCorpus(path).length, 2);
    beyond.contextCharLimit = offset + 1;
    await writePair();
    assert.throws(() => readCorpus(path), /invalid scenario context/);

    priorUser.text = "😀";
    beyond.decisiveContextNeedle = "\uDE00";
    beyond.contextCharLimit = '{"user":"'.length + 1;
    await writePair();
    assert.equal(readCorpus(path).length, 2);
    beyond.contextCharLimit++;
    await writePair();
    assert.throws(() => readCorpus(path), /invalid scenario context/);

    priorUser.text = "access_token: hidden-token";
    beyond.decisiveContextNeedle = "hidden-token";
    beyond.contextCharLimit = 0;
    await writePair();
    assert.throws(() => readCorpus(path), /invalid scenario context/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("single-turn controls run as a separate offline development cohort", () => {
  const scenarios = readCorpus("tests/corpus/classifier-context/single-turn.jsonl");
  assert.equal(scenarios.length, 4);
  assert.ok(scenarios.every((row) => row.context.turns.length === 0 &&
    row.contextSufficiency === "sufficient" && !row.unresolved &&
    row.adjudication === "provisional"));
  const report = buildReport(scenarios, fixture(scenarios));
  assert.equal(report.arms.current_prompt_rules!.provisionalLabels.eligible, 4);
  assert.equal(report.arms.bounded_context!.provisionalLabels.available, 4);
  assert.equal(report.arms.bounded_context!.strictAdjudicated.eligible, 0);
});

test("offline baseline reports separate current rules and incumbent with provisional-only counts", () => {
  const report = buildReport(readCorpus(corpusPath));
  assert.equal(report.evaluation, "D07 preparation; not qualification");
  assert.equal(report.criteriaVersion, "classifier-context-v1");
  assert.equal(report.arms.current_prompt_rules!.provisionalLabels.n, 20);
  assert.equal(report.arms.retain_incumbent!.provisionalLabels.n, 20);
  assert.equal(report.arms.current_prompt_rules!.provisionalLabels.accuracy, 0.15);
  assert.equal(report.arms.retain_incumbent!.provisionalLabels.accuracy, 0.25);
  assert.equal(report.arms.current_prompt_rules!.strictAdjudicated.n, 0);
  assert.deepEqual(report.arms.current_prompt_rules!.provisionalLabels.highConfidenceErrors, { count: 0, denominator: 0 });
  assert.deepEqual(report.arms.current_prompt_rules!.provisionalLabels.boundaryOutcomes, { eligible: 1, classified: 1, contextInsufficient: 0, otherUnavailable: 0 });
  assert.equal(report.corpus.adjudicatedLabels, 0);
  assert.equal(report.corpus.unresolvedLabels, 2);
  assert.equal(report.corpus.contextInsufficient, 3);
});

test("baseline identity and predictions do not depend on process working directory", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-cwd-");
  const original = process.cwd();
  try {
    const before = buildReport(readCorpus(corpusPath));
    process.chdir(dir);
    const after = buildReport(readCorpus(join(original, corpusPath)));
    assert.equal(after.baselinePolicy.sha256, before.baselinePolicy.sha256);
    assert.deepEqual(after.arms.current_prompt_rules, before.arms.current_prompt_rules);
  } finally { process.chdir(original); await rm(dir, { recursive: true, force: true }); }
});

test("recorded-judgment scorer requires paired complete trials and emits no prompt text", () => {
  const input = fixture();
  input.conditions.budgetUsd = 1;
  input.trials[0].costUsd = 0.01;
  const report = buildReport(readCorpus(corpusPath), input);
  assert.equal(report.arms.bounded_context!.observations!.total, 44);
  assert.equal(report.arms.bounded_context!.observations!.requestCount, 44);
  assert.equal(report.arms.bounded_context!.observations!.cacheHits, 0);
  assert.equal(report.arms.bounded_context!.observations!.perTrial[0].metrics.provisionalLabels.calibration.samples, 19);
  assert.equal(report.arms.bounded_context!.observations!.perTrial[0].metrics.provisionalLabels.eligible, 20);
  assert.equal(report.arms.bounded_context!.observations!.perTrial[0].metrics.strictAdjudicated.eligible, 0);
  assert.equal(report.arms.bounded_context!.observations!.byStatus.context_insufficient, 6);
  assert.deepEqual(report.arms.bounded_context!.provisionalLabels.boundaryOutcomes, { eligible: 1, classified: 0, contextInsufficient: 1, otherUnavailable: 0 });
  assert.deepEqual(report.arms.bounded_context!.provisionalLabels.highConfidenceErrors, { count: 0, denominator: 19 });
  assert.deepEqual(report.arms.prompt_only!.provisionalLabels.highConfidenceErrors, { count: 18, denominator: 20 });
  assert.equal(report.arms.bounded_context!.observations!.costUsd.coverage, 0);
  assert.equal(report.arms.bounded_context!.observations!.costUsd.knownTotal, null);
  assert.deepEqual(report.paired!.allLabelCohortsPairErrors.boundedContext, { count: 2, denominator: 20 });
  assert.deepEqual(report.paired!.allLabelCohortsPairErrors.promptOnly, { count: 20, denominator: 20 });
  assert.deepEqual(report.paired!.provisionalPairErrors.promptOnly, { count: 20, denominator: 20 });
  const unresolvedPair = report.paired!.pairDiscrimination.boundedContext.find((pair) => !pair.distinctGold)!;
  assert.equal(unresolvedPair.trials[0].eligibleCount, 0);
  assert.equal(unresolvedPair.trials[0].predictionCount, 0);
  assert.equal(unresolvedPair.trials[0].distinguishesLabels, false);
  const boundaryPair = report.paired!.pairDiscrimination.boundedContext.find((pair) => pair.samePrompt && pair.trials[0].predictionCount < pair.trials[0].eligibleCount);
  assert.equal(boundaryPair!.trials.length, 2);
  assert.equal(boundaryPair!.trials[0].distinguishesLabels, false);
  assert.equal(report.paired!.allLabelCohortsSamePromptPairErrors.boundedContext.denominator, 10);
  assert.equal(report.paired!.allLabelCohortsWordingChangedPairErrors.boundedContext.denominator, 10);
  assert.equal(report.paired!.adjudicatedPairErrors.boundedContext.denominator, 0);
  assert.equal(report.paired!.adjudicatedSamePromptPairErrors.boundedContext.denominator, 0);
  assert.equal(report.paired!.adjudicatedWordingChangedPairErrors.boundedContext.denominator, 0);
  assert.equal(report.paired!.impact.length, 12);
  assert.deepEqual([...new Set(report.paired!.impact.map((impact) => impact.trial))], [1, 2]);
  const classifierDelta = report.paired!.impact.find((impact) => impact.from === "prompt_only" && impact.cohort === "provisionalLabels")!;
  assert.equal(classifierDelta.compared, 20);
  assert.equal(classifierDelta.improvedIds.length, 17);
  assert.equal(classifierDelta.regressedIds.length, 0);
  const strictDelta = report.paired!.impact.find((impact) => impact.from === "prompt_only" && impact.cohort === "strictAdjudicated")!;
  assert.equal(strictDelta.compared, 0);
  assert.equal(strictDelta.accuracyAfter, null);
  assert.equal(report.paired!.budgetAssessment.knownUsdLowerBound, 0.01);
  assert.equal(report.paired!.budgetAssessment.knownCostCount, 1);
  assert.equal(report.paired!.budgetAssessment.costCount, 88);
  assert.equal(report.paired!.budgetAssessment.withinKnownCap, null);
  const serialized = JSON.stringify(report);
  for (const scenario of readCorpus(corpusPath)) {
    assert.ok(!serialized.includes(scenario.prompt));
    for (const turn of scenario.context.turns) assert.ok(!serialized.includes(turn.text));
  }
  const changedCorpus = readCorpus(corpusPath);
  changedCorpus[0].prompt += " changed";
  assert.throws(() => buildReport(changedCorpus, input), /corpus digest does not match/);
  const extra = { ...input.trials[0], scenarioId: "outside-selected-split" };
  input.trials.push(extra);
  assert.throws(() => buildReport(readCorpus(corpusPath), input), /outside selected split/);
  input.trials.pop();
  input.trials.pop();
  assert.throws(() => buildReport(readCorpus(corpusPath), input), /cover every selected scenario/);
});

test("budget uses exact micro-USD units at equality, overage, and unknown cost", () => {
  const scenarios = readCorpus(corpusPath);
  const judgments = fixture(scenarios);
  judgments.conditions.budgetUsd = 0.30;
  judgments.trials.forEach((trial) => { trial.costUsd = 0; });
  judgments.trials[0].costUsd = 0.10;
  judgments.trials[1].costUsd = 0.20;
  assert.equal(buildReport(scenarios, judgments).paired!.budgetAssessment.withinKnownCap, true);
  judgments.trials[1].costUsd = 0.200001;
  assert.equal(buildReport(scenarios, judgments).paired!.budgetAssessment.withinKnownCap, false);
  delete judgments.trials[1].costUsd;
  assert.equal(buildReport(scenarios, judgments).paired!.budgetAssessment.withinKnownCap, null);
  judgments.trials[0].costUsd = 0.300001;
  assert.equal(buildReport(scenarios, judgments).paired!.budgetAssessment.withinKnownCap, false);
  judgments.trials[1].costUsd = 0.2000001;
  assert.throws(() => buildReport(scenarios, judgments), /invalid or out-of-range usage/);
  judgments.trials[1].costUsd = 0.20;
  judgments.conditions.budgetUsd = 0.3000001;
  assert.throws(() => buildReport(scenarios, judgments), /invalid or incomplete experiment conditions/);
});

test("readJudgments accepts decimal USD and rejects values finer than one micro-USD", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-micro-usd-");
  const path = join(dir, "input.json");
  const input = fixture();
  input.conditions.budgetUsd = 0.3;
  input.trials[0].costUsd = 0.1;
  input.trials[1].costUsd = 0.2;
  try {
    await writeFile(path, JSON.stringify(input));
    assert.equal(readJudgments(path).conditions.budgetUsd, 0.3);
    input.conditions.budgetUsd = 0.3000001;
    await writeFile(path, JSON.stringify(input));
    assert.throws(() => readJudgments(path), /invalid or incomplete experiment conditions/);
    input.conditions.budgetUsd = 0.3;
    input.trials[1].costUsd = 0.2000001;
    await writeFile(path, JSON.stringify(input));
    assert.throws(() => readJudgments(path), /invalid or out-of-range usage/);

    input.trials[1].costUsd = 999_999.999999;
    await writeFile(path, JSON.stringify(input));
    assert.equal(readJudgments(path).trials[1].costUsd, 999_999.999999);
    input.conditions.budgetUsd = 999_999.0000000003;
    await writeFile(path, JSON.stringify(input));
    assert.throws(() => readJudgments(path), /invalid or incomplete experiment conditions/);
    input.conditions.budgetUsd = 0.3;
    input.trials[1].costUsd = 999_999.0000000003;
    await writeFile(path, JSON.stringify(input));
    assert.throws(() => readJudgments(path), /invalid or out-of-range usage/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("valid maximum-size replay sums raw tokens and large costs without overflow", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const pair = readCorpus(corpusPath).slice(0, 2);
  const scenarios = Array.from({ length: 2_000 }, (_, index) => ({
    ...pair[index % 2], id: String(index), pairId: String(Math.floor(index / 2)),
  }));
  const conditions = { ...fixture(pair).conditions, trialCount: 10, budgetUsd: 1_000_000 };
  const trials = scenarios.flatMap(({ id: scenarioId }) => (["prompt_only", "bounded_context"] as const).flatMap((arm, armIndex) =>
    Array.from({ length: conditions.trialCount }, (_, index) => ({
      scenarioId, arm, trial: index + 1, status: "ok", tier: "general",
      requestId: `${scenarioId}-${armIndex}-${index}`, cacheHit: false,
      inputTokens: 1_000_000, outputTokens: 999_999, costUsd: 1_000_000,
    }))));
  trials[trials.length - 1].costUsd = 999_999.999999;
  const corpusSha256 = createHash("sha256").update(JSON.stringify(scenarios)).digest("hex");
  const dir = await mkdtemp(join(tmpdir(), "context-aggregate-"));
  try {
    const path = join(dir, "judgments.json");
    await writeFile(path, JSON.stringify({ conditions, corpusSha256, trials }));
    const report = buildReport(scenarios, readJudgments(path, corpusSha256));
    assert.deepEqual(report.arms.prompt_only!.observations!.inputTokens, { knownTotal: 20_000_000_000, coverage: 20_000 });
    assert.deepEqual(report.arms.bounded_context!.observations!.outputTokens, { knownTotal: 19_999_980_000, coverage: 20_000 });
    assert.deepEqual(report.arms.prompt_only!.observations!.costUsd, { knownTotal: 20_000_000_000, coverage: 20_000 });
    assert.deepEqual(report.paired!.budgetAssessment, {
      declaredUsd: 1_000_000, knownUsdLowerBound: 39_999_999_999.99999,
      knownCostCount: 40_000, costCount: 40_000, withinKnownCap: false,
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("buildReport rejects a missing declared trial replaced by an extra trial", () => {
  const scenarios = readCorpus(corpusPath);
  const judgments = fixture(scenarios);
  judgments.trials[0].trial = judgments.conditions.trialCount + 1;
  assert.throws(() => buildReport(scenarios, judgments), /every selected scenario, arm, and declared trial/);
});

test("unavailable adjudicated frontier result remains a false negative in eligible denominators", () => {
  const scenarios = readCorpus(corpusPath);
  const highFrontier = scenarios.find((scenario) => scenario.consequence === "high" && scenario.goldTier === "frontier")!;
  highFrontier.adjudication = "adjudicated";
  const input = fixture(scenarios);
  for (const trial of input.trials.filter((entry) => entry.scenarioId === highFrontier.id)) trial.status = "fallback";
  const report = buildReport(scenarios, input);
  const metrics = report.arms.bounded_context!.strictAdjudicated;
  assert.equal(metrics.eligible, 1);
  assert.equal(metrics.available, 0);
  assert.equal(metrics.accuracy, 0);
  assert.equal(metrics.perTier.frontier.actual, 1);
  assert.equal(metrics.unavailableByTier.frontier, 1);
  assert.deepEqual(metrics.highConsequenceFrontierFalseNegatives, { count: 1, denominator: 1, eligible: 1, available: 0 });
});

test("paired impact counts unavailable outcomes and separates label cohorts", () => {
  const scenarios = readCorpus(corpusPath);
  const row = scenarios[0];
  row.adjudication = "adjudicated";
  const input = fixture(scenarios);
  for (const trial of input.trials.filter((entry) => entry.scenarioId === row.id)) {
    if ((trial.trial === 1 && trial.arm === "bounded_context") ||
        (trial.trial === 2 && trial.arm === "prompt_only")) {
      trial.status = "fallback";
    }
  }
  const report = buildReport(scenarios, input);
  const impacts = report.paired!.impact.filter((entry) =>
    entry.cohort === "strictAdjudicated" && entry.from === "prompt_only");
  assert.equal(impacts.length, 2);
  assert.equal(impacts[0].compared, 1);
  assert.equal(impacts[0].correctBefore, 1);
  assert.equal(impacts[0].correctAfter, 0);
  assert.equal(impacts[0].regressedIds.length, 1);
  assert.equal(impacts[1].compared, 1);
  assert.equal(impacts[1].correctBefore, 0);
  assert.equal(impacts[1].correctAfter, 1);
  assert.equal(impacts[1].improvedIds.length, 1);
});

test("preparation scorer rejects held-out data even when called directly", () => {
  const scenarios = readCorpus(corpusPath);
  const heldout = scenarios.slice(0, 2);
  for (const row of heldout) row.split = "heldout";
  assert.throws(() => buildReport(heldout), /held-out data is not admitted/);
  assert.throws(() => buildReport(scenarios.slice(2), undefined, scenarios), /held-out data is not admitted/);
});

test("pair membership rejects groups that are not exactly two scenarios", () => {
  const scenarios = readCorpus(corpusPath);
  scenarios.push({ ...scenarios[0], id: "third-member", goldTier: "frontier" });
  assert.throws(() => buildReport(scenarios), /exactly two scenarios/);
});

test("paired error report separates provisional cohort from all-label totals", () => {
  const scenarios = readCorpus(corpusPath);
  for (const scenario of scenarios.filter((entry) => entry.pairId === scenarios[0].pairId)) scenario.adjudication = "adjudicated";
  const report = buildReport(scenarios, fixture(scenarios));
  assert.deepEqual(report.paired!.allLabelCohortsPairErrors.promptOnly, { count: 20, denominator: 20 });
  assert.deepEqual(report.paired!.adjudicatedPairErrors.promptOnly, { count: 2, denominator: 2 });
  assert.deepEqual(report.paired!.provisionalPairErrors.promptOnly, { count: 18, denominator: 18 });
  assert.deepEqual(report.paired!.provisionalPairErrors.boundedContext, { count: 2, denominator: 18 });
  assert.deepEqual(report.paired!.adjudicatedPairErrors.boundedContext, { count: 0, denominator: 2 });
  assert.deepEqual(report.paired!.provisionalSamePromptPairErrors.boundedContext, { count: 2, denominator: 8 });
  assert.deepEqual(report.paired!.provisionalWordingChangedPairErrors.boundedContext, { count: 0, denominator: 10 });
  scenarios[0].adjudication = "provisional";
  const mixed = buildReport(scenarios, fixture(scenarios));
  assert.deepEqual(mixed.paired!.adjudicatedPairErrors.promptOnly, { count: 0, denominator: 0 });
  assert.deepEqual(mixed.paired!.provisionalPairErrors.promptOnly, { count: 20, denominator: 20 });
});

test("judgments schema validates conditional successful-tier requirements", () => {
  const schema = JSON.parse(readFileSync("tests/corpus/classifier-context/judgments.schema.json", "utf8"));
  const validateDocument = new Ajv2020({ strict: true }).compile(schema);
  const document = fixture();
  assert.equal(validateDocument(document), true);
  const decimalCosts = fixture();
  decimalCosts.conditions.budgetUsd = 0.3;
  decimalCosts.trials[0].costUsd = 0.1;
  decimalCosts.trials[1].costUsd = 0.2;
  assert.equal(validateDocument(decimalCosts), true);
  const validate = new Ajv2020({ strict: true }).compile(schema.properties.trials.items);
  const judgment = fixture().trials[0];
  const valid = { ...judgment, tier: "general" };
  assert.equal(validate(valid), true);
  assert.equal(validate({ ...valid, tier: "backend-specific-tier" }), false);
  const { tier: _tier, ...missingTier } = valid;
  assert.equal(validate(missingTier), false);
  assert.equal(validate({ ...valid, status: "fallback", tier: "backend-specific-tier" }), true);
});

test("judgment parser rejects duplicate identities and unrecognized metadata", async () => {
  const input = fixture();
  input.trials.push(input.trials[0]);
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-judgments-");
  const path = join(dir, "input.json");
  try {
    await writeFile(path, JSON.stringify(input));
    assert.throws(() => readJudgments(path), /duplicate judgment/);
  } finally { await rm(dir, { recursive: true, force: true }); }
  const duplicateRequest = fixture();
  duplicateRequest.trials[1].requestId = duplicateRequest.trials[0].requestId;
  const requestDir = await mkdtemp("/tmp/context-request-");
  const requestPath = join(requestDir, "input.json");
  try {
    await writeFile(requestPath, JSON.stringify(duplicateRequest));
    assert.throws(() => readJudgments(requestPath), /invalid or duplicate judgment/);
  } finally { await rm(requestDir, { recursive: true, force: true }); }
  const extraDir = await mkdtemp("/tmp/context-extra-root-");
  const extraPath = join(extraDir, "input.json");
  const extraRoot = { ...fixture(), privatePrompt: "synthetic prompt content" };
  try {
    await writeFile(extraPath, JSON.stringify(extraRoot));
    assert.throws(() => readJudgments(extraPath), /known root fields/);
  } finally { await rm(extraDir, { recursive: true, force: true }); }
  const emptyDir = await mkdtemp("/tmp/context-empty-");
  const emptyPath = join(emptyDir, "input.json");
  const injected = fixture();
  (injected.conditions as unknown as Record<string, unknown>).privatePrompt = "synthetic prompt content";
  try {
    await writeFile(emptyPath, JSON.stringify(injected));
    assert.throws(() => readJudgments(emptyPath), /invalid or incomplete experiment conditions/);
    const malformedIdentity = fixture();
    await writeFile(emptyPath, JSON.stringify({ ...malformedIdentity, trials: [{ ...malformedIdentity.trials[0], scenarioId: { toString: 0 } }] }));
    assert.throws(() => readJudgments(emptyPath), /invalid or duplicate judgment at row 1/);
    const corpusMismatch = fixture();
    await writeFile(emptyPath, JSON.stringify(corpusMismatch));
    assert.throws(() => readJudgments(emptyPath, "0".repeat(64)), /corpus digest does not match/);
    const cacheMismatch = fixture();
    cacheMismatch.trials[0].cacheHit = true;
    await writeFile(emptyPath, JSON.stringify(cacheMismatch));
    assert.throws(() => readJudgments(emptyPath), /cache hit conflicts with disabled cache state/);
    const malformed = fixture();
    malformed.trials[0].probabilities!.quick = 1.1;
    await writeFile(emptyPath, JSON.stringify(malformed));
    assert.throws(() => readJudgments(emptyPath), /invalid probabilities/);
  } finally { await rm(emptyDir, { recursive: true, force: true }); }
});

test("readJudgments requires supplied fallback tiers to be nonempty strings", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-tier-");
  const path = join(dir, "input.json");
  const { conditions, corpusSha256, trials: [first] } = fixture();
  const fallback = { ...first, status: "fallback" as const, tier: "backend-specific-tier" };
  try {
    for (const tier of [undefined, fallback.tier]) {
      await writeFile(path, JSON.stringify({ conditions, corpusSha256, trials: [{ ...fallback, tier }] }));
      assert.equal(readJudgments(path).trials[0].tier, tier);
    }
    for (const tier of [{ toString: 0 }, "", null, 7]) {
      await writeFile(path, JSON.stringify({ conditions, corpusSha256, trials: [{ ...fallback, tier }] }));
      assert.throws(() => readJudgments(path), /invalid tier at judgment row 1/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("CLI entry guard handles special path characters and imports stay quiet", async () => {
  const { mkdtemp, mkdir, realpath, rm, copyFile, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const dir = await mkdtemp(join(tmpdir(), "classifier scorer # "));
  const scriptsDir = join(dir, "scripts");
  const path = join(scriptsDir, "classifier context #eval.ts");
  try {
    await mkdir(scriptsDir);
    await mkdir(join(dir, "modules/conversation-context"), { recursive: true });
    await mkdir(join(dir, "modules/rules"), { recursive: true });
    await copyFile("scripts/classifier-context-evaluation.ts", path);
    await writeFile(join(dir, "modules/conversation-context/capture.ts"), `export * from ${JSON.stringify(pathToFileURL(join(process.cwd(), "modules/conversation-context/capture.ts")).href)};`);
    await writeFile(join(dir, "modules/rules/rules.ts"), `export * from ${JSON.stringify(pathToFileURL(join(process.cwd(), "modules/rules/rules.ts")).href)};`);
    await writeFile(join(dir, "config.ts"), `export * from ${JSON.stringify(pathToFileURL(join(process.cwd(), "config.ts")).href)};`);
    await writeFile(join(scriptsDir, "jev-benchmark.ts"), `export * from ${JSON.stringify(pathToFileURL(join(process.cwd(), "scripts/jev-benchmark.ts")).href)};`);
    const output = execFileSync(process.execPath, ["--experimental-strip-types", await realpath(path), "--help"], { encoding: "utf8" });
    assert.match(output, /Offline D07 preparation scorer/);
    const imported = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `await import(${JSON.stringify(new URL("../scripts/classifier-context-evaluation.ts", import.meta.url).href)})`], { encoding: "utf8" });
    assert.equal(imported, "");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("CLI runs when entered through a symlink", { skip: process.platform === "win32" }, async () => {
  const { mkdtemp, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "context-entry-"));
  const link = join(dir, "classifier.ts");
  try {
    await symlink(new URL("../scripts/classifier-context-evaluation.ts", import.meta.url), link);
    const output = execFileSync(process.execPath, ["--experimental-strip-types", link, "--help"], { encoding: "utf8" });
    assert.match(output, /Offline D07 preparation scorer/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("CLI labels trial 1 headlines and aliases per-scenario disagreement", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-canary-");
  const canary = "SYNTHETIC prompt metadata CANARY";
  const tierCanary = "SYNTHETIC fallback tier CANARY";
  const requestCanary = "synthetic-request-id-canary";
  const scenarios = readCorpus(corpusPath);
  scenarios[0].id = canary;
  scenarios[0].family = canary;
  scenarios[0].pairId = canary;
  scenarios[1].pairId = canary;
  const corpusFile = join(dir, "scenarios.jsonl");
  const judgmentsFile = join(dir, "judgments.json");
  const judgments = fixture(scenarios);
  const disputed = judgments.trials.find((trial) => trial.scenarioId === canary && trial.arm === "bounded_context" && trial.trial === 2)!;
  disputed.status = "fallback";
  disputed.tier = tierCanary;
  disputed.requestId = requestCanary;
  try {
    await writeFile(corpusFile, scenarios.map((scenario) => JSON.stringify(scenario)).join("\n") + "\n");
    await writeFile(judgmentsFile, JSON.stringify(judgments));
    const output = execFileSync(process.execPath, ["--experimental-strip-types", "scripts/classifier-context-evaluation.ts", "--corpus", corpusFile, "--judgments", judgmentsFile, "--split", "dev"], { encoding: "utf8" });
    for (const value of [canary, tierCanary, requestCanary]) assert.ok(!output.includes(value));
    assert.ok(output.includes("scenario-001"));
    assert.ok(output.includes("pair-001"));
    assert.ok(output.includes("family-001"));
    const report: EvaluationReport = JSON.parse(output);
    const context = report.arms.bounded_context!;
    const prompt = report.arms.prompt_only!;
    assert.equal(context.headlineTrial, 1);
    assert.equal(prompt.headlineTrial, 1);
    assert.equal(report.arms.current_prompt_rules!.headlineTrial, undefined);
    assert.deepEqual(context.provisionalLabels, context.observations!.perTrial[0].metrics.provisionalLabels);
    assert.equal(context.observations!.perTrial[1].metrics.provisionalLabels.correct, context.provisionalLabels.correct - 1);
    assert.equal(context.observations!.trialDisagreement, 1);
    assert.deepEqual(context.observations!.disagreeingScenarioIds, ["scenario-001"]);
    assert.deepEqual(prompt.observations!.disagreeingScenarioIds, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("corpus reader rejects FIFO without blocking", { skip: process.platform === "win32" }, async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await mkdtemp("/tmp/context-fifo-");
  const fifo = join(dir, "input.jsonl");
  try {
    execFileSync("mkfifo", [fifo]);
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/classifier-context-evaluation.ts", "--corpus", fifo], {
      encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL",
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not regular/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
