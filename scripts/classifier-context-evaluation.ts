import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { captureClassifierHistory } from "../modules/conversation-context/capture.ts";
import { DEFAULT_RULES } from "../config.ts";
import { classifyCompiled, compileRules } from "../modules/rules/rules.ts";
import { TIERS, type Tier } from "./jev-benchmark.ts";

const CORPUS = "tests/corpus/classifier-context/scenarios.jsonl";
const HIGH_CONFIDENCE = 0.8;
const MAX_CORPUS_BYTES = 2_000_000;
const MAX_JUDGMENT_BYTES = 8_000_000;
const MAX_SCENARIOS = 2_000;
const MAX_TRIALS = 10;
const MAX_CONTEXT_CHARS = 20_000;
const MAX_TOKEN_COUNT = 1_000_000;
const MAX_COST_USD = 1_000_000;
const MICROS_PER_USD = 1_000_000;
const MAX_TIMEOUT_MS = 86_400_000;
const MAX_JUDGMENT_RECORDS = MAX_SCENARIOS * 2 * MAX_TRIALS;
type Status = "ok" | "abstain" | "invalid" | "fallback" | "context_insufficient";
type ArmName = "current_prompt_rules" | "retain_incumbent" | "prompt_only" | "bounded_context";
interface Interval { low: number; high: number }
interface TierMetrics { correct: number; predicted: number; actual: number; precision: number | null; recall: number | null }
interface FamilyMetric { eligible: number; available: number; correct: number; accuracy: number | null; conditionalAccuracy: number | null }
interface ClassificationMetrics {
  eligible: number; n: number; available: number; correct: number; accuracy: number | null; conditionalAccuracy: number | null; wilson95?: Interval; conditionalWilson95?: Interval;
  perTier: Record<Tier, TierMetrics>; perFamily: Record<string, FamilyMetric>; confusionMatrix: Record<Tier, Record<Tier, number>>;
  unavailableByTier: Record<Tier, number>; unavailableByStatus: Record<Exclude<Status, "ok"> | "missing", number>;
  highConsequenceFrontierFalseNegatives: { count: number; denominator: number; eligible: number; available: number };
  highConfidenceErrors: { count: number; denominator: number }; boundaryOutcomes: { eligible: number; classified: number; contextInsufficient: number; otherUnavailable: number };
  underRoute: number; overRoute: number;
  calibration: { samples: number; brier?: number; logLoss?: number; expectedCalibrationError?: number };
}
interface MetricSet { strictAdjudicated: ClassificationMetrics; provisionalLabels: ClassificationMetrics }
interface Scenario {
  id: string; pairId: string; prompt: string; family: string; goldTier: Tier;
  goldRationale: string; consequence: "normal" | "high" | "unknown";
  contextSufficiency: string; boundary: string; language?: string; decisiveContextNeedle?: string; adjudication: "provisional" | "adjudicated";
  split: "dev" | "selection" | "heldout"; unresolved?: boolean; contextCharLimit?: number;
  context: { turns: { role: string; text: string }[]; incumbentTier: Tier; priorTurnTiers: Tier[]; toolSummary: { name: string; count: number }[] };
}
interface Trial {
  scenarioId: string; arm: "prompt_only" | "bounded_context"; trial: number; status: Status; requestId: string; cacheHit: boolean;
  tier?: string; confidence?: number; probabilities?: Record<Tier, number>; latencyMs?: number; inputTokens?: number; outputTokens?: number; costUsd?: number; // USD, quantized to 1e-6 for budget arithmetic.
}
interface Conditions {
  backend: string; model: string; pinnedModelVersion: string; tierDefinitionsVersion: string; temperature: number | null; inference: string; timeoutMs: number;
  maxAttempts: number; fallback: string; cacheState: string; contextRepresentation: string;
  trialCount: number; budgetUsd: number; // USD, quantized to 1e-6 for budget arithmetic.
}
export interface Judgments { conditions: Conditions; corpusSha256: string; trials: Trial[] }
interface ArmReport extends MetricSet {
  headlineTrial?: number;
  observations?: { total: number; byStatus: Record<Status, number>; requestCount: number; cacheHits: number; latencyMs: { p50: number | null; p95: number | null; coverage: number }; inputTokens: { knownTotal: number | null; coverage: number }; outputTokens: { knownTotal: number | null; coverage: number }; costUsd: { knownTotal: number | null; coverage: number }; trialDisagreement: number; disagreeingScenarioIds: string[]; perTrial: { trial: number; metrics: MetricSet }[] };
}
interface PairResult { pairId: string; distinctGold: boolean; samePrompt: boolean; adjudicatedGold: boolean; trials: { trial: number; eligibleCount: number; predictionCount: number; distinguishesLabels: boolean }[] }
type LabelCohort = "strictAdjudicated" | "provisionalLabels";
interface Impact { cohort: LabelCohort; trial: number; from: string; to: string; compared: number; correctBefore: number; correctAfter: number; accuracyBefore: number | null; accuracyAfter: number | null; improvedIds: string[]; regressedIds: string[] }
export interface EvaluationReport {
  evaluation: string;
  criteriaVersion: string;
  baselinePolicy: { name: string; sha256: string };
  splitCounts: Record<string, number>;
  corpus: { scenarios: number; sha256: string; provisionalLabels: number; adjudicatedLabels: number; unresolvedLabels: number; contextInsufficient: number; beyondInputBoundary: number };
  confidenceErrorThreshold: number;
  arms: Partial<Record<ArmName, ArmReport>>;
  paired?: { comparedScenarios: number; trialCount: number; conditions: Conditions; budgetAssessment: { declaredUsd: number; knownUsdLowerBound: number | null; knownCostCount: number; costCount: number; withinKnownCap: boolean | null }; pairDiscrimination: { promptOnly: PairResult[]; boundedContext: PairResult[] }; contextInsufficientCount: number; beyondBoundaryCount: number; allLabelCohortsPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; provisionalPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; provisionalSamePromptPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; provisionalWordingChangedPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; allLabelCohortsSamePromptPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; allLabelCohortsWordingChangedPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; adjudicatedPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; adjudicatedSamePromptPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; adjudicatedWordingChangedPairErrors: { promptOnly: { count: number; denominator: number }; boundedContext: { count: number; denominator: number } }; impact: Impact[] };
}

function readBoundedText(path: string, maxBytes: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes) throw new Error(`input file exceeds ${maxBytes} bytes or is not regular`);
    const buffer = Buffer.alloc(before.size + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const after = fstatSync(fd);
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("input file changed during read");
    return buffer.subarray(0, length).toString("utf8");
  } finally { closeSync(fd); }
}

function readJson(path: string, maxBytes: number): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(readBoundedText(path, maxBytes)); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(`invalid JSON file: ${path}`);
    throw error;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`JSON root must be an object: ${path}`);
  return value as Record<string, unknown>;
}

function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

function hasOnlyKeys<T extends object>(value: T, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validScenarioFields(s: Scenario): boolean {
  return hasOnlyKeys(s, ["id", "pairId", "prompt", "family", "language", "goldTier", "goldRationale", "consequence", "contextSufficiency", "boundary", "decisiveContextNeedle", "adjudication", "split", "unresolved", "contextCharLimit", "context"])
    && boundedText(s.id, 96) && boundedText(s.pairId, 96) && boundedText(s.prompt, 2048)
    && boundedText(s.family, 96) && boundedText(s.goldRationale, 1024)
    && validOptionalScenarioFields(s) && TIERS.includes(s.goldTier) && TIERS.includes(s.context?.incumbentTier);
}

function validOptionalScenarioFields(s: Scenario): boolean {
  return (s.language === undefined || boundedText(s.language, 96))
    && (s.decisiveContextNeedle === undefined || boundedText(s.decisiveContextNeedle, 256))
    && (s.contextCharLimit === undefined || (Number.isSafeInteger(s.contextCharLimit) && s.contextCharLimit >= 0 && s.contextCharLimit <= MAX_CONTEXT_CHARS));
}

function validScenarioLabels(s: Scenario): boolean {
  return ["normal", "high", "unknown"].includes(s.consequence) && ["provisional", "adjudicated"].includes(s.adjudication) && ["dev", "selection", "heldout"].includes(s.split) && ["sufficient", "insufficient", "insufficient-at-256"].includes(s.contextSufficiency) && ["within", "beyond", "not-applicable"].includes(s.boundary) && (s.unresolved === undefined || typeof s.unresolved === "boolean");
}

function validTurns(s: Scenario): boolean {
  if (!Array.isArray(s.context?.turns)) return false;
  const turns = s.context.turns;
  if (turns.length === 0) return true;
  return turns.length === 2 && turns[0]?.role === "user" && turns[1]?.role === "assistant"
    && turns.every((turn) => hasOnlyKeys(turn, ["role", "text"]) && boundedText(turn.text, 2048))
    && exactCapturedExchange(s);
}

function exactCapturedExchange(s: Scenario): boolean {
  const [priorUser, priorAssistant] = s.context.turns;
  if (!priorUser || !priorAssistant) return false;
  const user = { role: priorUser.role, content: priorUser.text };
  const assistant = { role: priorAssistant.role, content: priorAssistant.text };
  const current = { role: "user", content: s.prompt };
  const captured = captureClassifierHistory([user, assistant, current], current, { user, assistant });
  return captured !== undefined && captured.user === priorUser.text && captured.assistant === priorAssistant.text;
}

function validPriorTiers(s: Scenario): boolean {
  return hasOnlyKeys(s.context, ["turns", "incumbentTier", "priorTurnTiers", "toolSummary"]) && Array.isArray(s.context?.priorTurnTiers) && s.context.priorTurnTiers.length <= 128 && s.context.priorTurnTiers.every((tier) => TIERS.includes(tier));
}

function validTools(s: Scenario): boolean {
  return Array.isArray(s.context?.toolSummary) && s.context.toolSummary.length <= 64 && s.context.toolSummary.every((tool) => tool && hasOnlyKeys(tool, ["name", "count"]) && boundedText(tool.name, 64) && Number.isSafeInteger(tool.count) && tool.count >= 0);
}

function validContext(s: Scenario): boolean {
  return validTurns(s) && validPriorTiers(s) && validTools(s) && JSON.stringify(s.context).length <= MAX_CONTEXT_CHARS;
}

function needleBeyondBoundary(history: { user: string; assistant: string }, needle: string, limit: number): boolean {
  const serialized = JSON.stringify(history);
  for (const field of ["user", "assistant"] as const) {
    const text = history[field];
    const match = text.indexOf(needle);
    if (match < 0) continue;
    const fieldStart = serialized.indexOf(`"${field}":"`) + field.length + 4;
    const splitSurrogate = match > 0 && /[\uD800-\uDBFF]/u.test(text[match - 1]!) && /[\uDC00-\uDFFF]/u.test(text[match]!);
    const serializedPrefix = JSON.stringify(text.slice(0, match - Number(splitSurrogate))).slice(1, -1);
    return fieldStart + serializedPrefix.length + Number(splitSurrogate) >= limit;
  }
  return false;
}

function validBoundary(s: Scenario): boolean {
  if (s.boundary !== "beyond") return true;
  const { contextCharLimit: limit, decisiveContextNeedle: needle } = s;
  if (!boundedText(needle, 256) || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0 || limit > MAX_CONTEXT_CHARS) return false;
  const [priorUser, priorAssistant] = s.context.turns;
  if (!priorUser || !priorAssistant) return false;
  const user = { role: priorUser.role, content: priorUser.text };
  const assistant = { role: priorAssistant.role, content: priorAssistant.text };
  const current = { role: "user", content: s.prompt };
  const history = captureClassifierHistory([user, assistant, current], current, { user, assistant });
  return history !== undefined && needleBeyondBoundary(history, needle, limit);
}

function parseScenario(line: string, number: number): Scenario {
  let value: unknown;
  try { value = JSON.parse(line); } catch { throw new Error(`invalid corpus JSON on line ${number}`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid corpus record on line ${number}`);
  const scenario = value as Scenario;
  if (!validScenarioFields(scenario) || !validScenarioLabels(scenario)) throw new Error(`invalid scenario fields on line ${number}`);
  if (!validContext(scenario) || !validBoundary(scenario)) throw new Error(`invalid scenario context on line ${number}`);
  return scenario;
}

export function readCorpus(path = CORPUS): Scenario[] {
  const rows: Scenario[] = [];
  const ids = new Set<string>();
  for (const [index, line] of readBoundedText(path, MAX_CORPUS_BYTES).split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const scenario = parseScenario(line, index + 1);
    if (ids.has(scenario.id)) throw new Error(`duplicate corpus id on line ${index + 1}`);
    ids.add(scenario.id);
    rows.push(scenario);
    if (rows.length > MAX_SCENARIOS) throw new Error(`corpus exceeds ${MAX_SCENARIOS} records`);
  }
  if (!rows.length) throw new Error("corpus is empty");
  validatePairMembership(rows);
  return rows;
}

function hasSettingsStrings(c: Conditions): boolean {
  const safeToken = /^[A-Za-z0-9._:/+-]{1,96}$/;
  return [c.backend, c.model, c.pinnedModelVersion, c.tierDefinitionsVersion, c.inference, c.fallback, c.cacheState, c.contextRepresentation].every((entry) => typeof entry === "string" && safeToken.test(entry));
}

function hasValidCacheState(c: Conditions): boolean {
  return ["disabled", "cold", "warm"].includes(c.cacheState);
}

function hasValidBudget(c: Conditions): boolean {
  return validUsd(c.budgetUsd);
}

function microUsd(value: number): number {
  return Math.round(value * MICROS_PER_USD);
}

function validUsd(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_COST_USD) return false;
  return value === microUsd(value) / MICROS_PER_USD;
}

function hasValidTemperature(c: Conditions): boolean {
  return c.temperature === null || (typeof c.temperature === "number" && Number.isFinite(c.temperature) && c.temperature >= 0);
}

function hasValidLimits(c: Conditions): boolean {
  return Number.isSafeInteger(c.timeoutMs) && c.timeoutMs > 0 && c.timeoutMs <= MAX_TIMEOUT_MS && Number.isSafeInteger(c.maxAttempts) && c.maxAttempts > 0 && c.maxAttempts <= MAX_TRIALS && Number.isSafeInteger(c.trialCount) && c.trialCount > 0 && c.trialCount <= MAX_TRIALS;
}

function isConditions(value: unknown): value is Conditions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const c = value as Conditions;
  return hasOnlyKeys(c, ["backend", "model", "pinnedModelVersion", "tierDefinitionsVersion", "temperature", "inference", "timeoutMs", "maxAttempts", "fallback", "cacheState", "contextRepresentation", "trialCount", "budgetUsd"]) && hasSettingsStrings(c) && hasValidCacheState(c) && hasValidTemperature(c) && hasValidLimits(c) && hasValidBudget(c);
}

function requiredConditions(value: unknown): Conditions {
  if (!isConditions(value)) throw new Error("invalid or incomplete experiment conditions");
  return value;
}

function trialKey(trial: Trial, row: number, seen: Set<string>, requests: Set<string>): string {
  const safeId = /^[A-Za-z0-9._:/+-]{1,96}$/;
  if (!boundedText(trial.scenarioId, 96) || !boundedText(trial.requestId, 96) || !safeId.test(trial.requestId) || typeof trial.cacheHit !== "boolean" || !["prompt_only", "bounded_context"].includes(trial.arm) || !Number.isSafeInteger(trial.trial) || trial.trial < 1) throw new Error(`invalid or duplicate judgment at row ${row}`);
  const key = `${trial.scenarioId}/${trial.arm}/${trial.trial}`;
  if (seen.has(key) || requests.has(trial.requestId)) throw new Error(`invalid or duplicate judgment at row ${row}`);
  return key;
}

function validateTrialResult(trial: Trial, row: number): void {
  if (!["ok", "abstain", "invalid", "fallback", "context_insufficient"].includes(trial.status)) throw new Error(`invalid status at judgment row ${row}`);
  if (trial.status === "ok" && !TIERS.includes(trial.tier as Tier)) throw new Error(`successful judgment lacks valid tier at row ${row}`);
  if (trial.tier !== undefined && (typeof trial.tier !== "string" || trial.tier.length === 0)) throw new Error(`invalid tier at judgment row ${row}`);
}

function validateConfidence(trial: Trial, row: number): void {
  if (trial.confidence !== undefined && (!Number.isFinite(trial.confidence) || trial.confidence < 0 || trial.confidence > 1)) throw new Error(`invalid confidence at judgment row ${row}`);
}

function validTokenCount(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKEN_COUNT);
}

function validUsageValue(value: number | undefined, maximum: number): boolean {
  return value === undefined || (Number.isFinite(value) && value >= 0 && value <= maximum);
}

function validateUsage(trial: Trial, row: number): void {
  if (!validTokenCount(trial.inputTokens) || !validTokenCount(trial.outputTokens)) throw new Error(`invalid token count at judgment row ${row}`);
  if (!validUsageValue(trial.latencyMs, MAX_TIMEOUT_MS) || (trial.costUsd !== undefined && !validUsd(trial.costUsd))) throw new Error(`invalid or out-of-range usage at judgment row ${row}`);
}

function validateTrialMeasurements(trial: Trial, row: number): void {
  validateConfidence(trial, row);
  if (trial.probabilities !== undefined) validateProbabilities(trial, row);
  validateUsage(trial, row);
}

function parseTrial(value: unknown, row: number, seen: Set<string>, requests: Set<string>): Trial {
  if (!value || typeof value !== "object" || Array.isArray(value) || !hasOnlyKeys(value, ["scenarioId", "arm", "trial", "status", "requestId", "cacheHit", "tier", "confidence", "probabilities", "latencyMs", "inputTokens", "outputTokens", "costUsd"])) throw new Error(`invalid judgment at row ${row}`);
  const trial = value as Trial;
  const key = trialKey(trial, row, seen, requests);
  validateTrialResult(trial, row);
  validateTrialMeasurements(trial, row);
  seen.add(key);
  requests.add(trial.requestId);
  return trial;
}

export function readJudgments(path: string, expectedCorpusSha256?: string): Judgments {
  const data = readJson(path, MAX_JUDGMENT_BYTES);
  if (!hasOnlyKeys(data, ["conditions", "corpusSha256", "trials"]) || typeof data.corpusSha256 !== "string" || !/^[a-f0-9]{64}$/.test(data.corpusSha256)) throw new Error("judgments require corpus SHA-256 and known root fields");
  if (expectedCorpusSha256 !== undefined && data.corpusSha256 !== expectedCorpusSha256) throw new Error("judgments corpus digest does not match measured corpus");
  const conditions = requiredConditions(data.conditions);
  if (!Array.isArray(data.trials) || data.trials.length > MAX_JUDGMENT_RECORDS) throw new Error(`judgments require at most ${MAX_JUDGMENT_RECORDS} trials`);
  const seen = new Set<string>();
  const requests = new Set<string>();
  const trials = data.trials.map((value, index) => parseTrial(value, index + 1, seen, requests));
  if (conditions.cacheState === "disabled" && trials.some((trial) => trial.cacheHit)) throw new Error("cache hit conflicts with disabled cache state");
  return { conditions, corpusSha256: data.corpusSha256, trials };
}

function validateProbabilities(trial: Trial, row: number): void {
  const probabilities = trial.probabilities;
  const valuesValid = probabilities && typeof probabilities === "object" && !Array.isArray(probabilities) && hasOnlyKeys(probabilities, TIERS) && TIERS.every((tier) => Number.isFinite(probabilities[tier]) && probabilities[tier] >= 0 && probabilities[tier] <= 1);
  if (!valuesValid || Math.abs(TIERS.reduce((sum, tier) => sum + probabilities[tier], 0) - 1) > 0.001) throw new Error(`invalid probabilities at judgment row ${row}`);
  const max = Math.max(...TIERS.map((tier) => probabilities[tier]));
  if (trial.status === "ok" && probabilities[trial.tier as Tier] !== max) throw new Error(`selected tier is not maximal at judgment row ${row}`);
}

function wilson(correct: number, total: number): { low: number; high: number } | undefined {
  if (!total) return undefined;
  const z = 1.959963984540054;
  const p = correct / total;
  const d = 1 + z * z / total;
  const center = (p + z * z / (2 * total)) / d;
  const spread = z * Math.sqrt((p * (1 - p) + z * z / (4 * total)) / total) / d;
  return { low: Math.max(0, center - spread), high: Math.min(1, center + spread) };
}

type Prediction = { tier?: string; confidence?: number; probabilities?: Record<Tier, number>; status: Status };

function familyMetrics(items: readonly Scenario[], predictions: ReadonlyMap<string, Prediction>): Record<string, FamilyMetric> {
  const groups = new Map<string, Scenario[]>();
  for (const scenario of items) {
    const group = groups.get(scenario.family);
    if (group) group.push(scenario);
    else groups.set(scenario.family, [scenario]);
  }
  return Object.fromEntries([...groups].map(([family, rows]) => {
    const classified = rows.filter((scenario) => validPrediction(predictions.get(scenario.id)));
    const correct = classified.filter((scenario) => predictions.get(scenario.id)?.tier === scenario.goldTier).length;
    const available = classified.length;
    return [family, { eligible: rows.length, available, correct, accuracy: rows.length ? correct / rows.length : null, conditionalAccuracy: available ? correct / available : null }];
  }));
}

function emptyConfusion(): Record<Tier, Record<Tier, number>> {
  return Object.fromEntries(TIERS.map((gold) => [gold, Object.fromEntries(TIERS.map((tier) => [tier, 0]))])) as Record<Tier, Record<Tier, number>>;
}

function validPrediction(prediction: Prediction | undefined): prediction is Prediction & { tier: Tier } {
  return prediction?.status === "ok" && TIERS.includes(prediction.tier as Tier);
}

function recordConfidence(s: Scenario, p: Prediction, totals: { highConfidence: number; highConfidenceErrors: number }): void {
  if (p.confidence === undefined || p.confidence < HIGH_CONFIDENCE) return;
  totals.highConfidence++;
  if (p.tier !== s.goldTier) totals.highConfidenceErrors++;
}

function recordRouting(s: Scenario, tier: Tier, totals: { under: number; over: number }): void {
  if (TIERS.indexOf(tier) < TIERS.indexOf(s.goldTier)) totals.under++;
  if (TIERS.indexOf(tier) > TIERS.indexOf(s.goldTier)) totals.over++;
}

function recordPrediction(s: Scenario, p: Prediction, confusion: Record<Tier, Record<Tier, number>>, totals: { correct: number; highConfidence: number; highConfidenceErrors: number; under: number; over: number }): void {
  const tier = p.tier as Tier;
  confusion[s.goldTier][tier]++;
  if (tier === s.goldTier) totals.correct++;
  recordConfidence(s, p, totals);
  recordRouting(s, tier, totals);
}

function tierMetrics(confusion: Record<Tier, Record<Tier, number>>, items: readonly Scenario[]): Record<Tier, TierMetrics> {
  return Object.fromEntries(TIERS.map((tier) => {
    const correct = confusion[tier][tier];
    const predicted = TIERS.reduce((sum, gold) => sum + confusion[gold][tier], 0);
    const actual = items.filter((scenario) => scenario.goldTier === tier).length;
    return [tier, { correct, predicted, actual, precision: predicted ? correct / predicted : null, recall: actual ? correct / actual : null }];
  })) as Record<Tier, TierMetrics>;
}

function calibrationMetrics(rows: readonly Scenario[], predictions: ReadonlyMap<string, Prediction>): ClassificationMetrics["calibration"] {
  const samples = rows.flatMap((scenario) => {
    const prediction = predictions.get(scenario.id);
    return validPrediction(prediction) && prediction.probabilities ? [{ scenario, prediction }] : [];
  });
  if (!samples.length) return { samples: 0 };
  let brier = 0;
  let logLoss = 0;
  const bins = Array.from({ length: 10 }, () => ({ count: 0, probability: 0, correct: 0 }));
  for (const { scenario, prediction } of samples) {
    for (const tier of TIERS) brier += (prediction.probabilities![tier] - (tier === scenario.goldTier ? 1 : 0)) ** 2;
    logLoss += -Math.log(Math.max(1e-15, prediction.probabilities![scenario.goldTier]));
    const bin = bins[Math.min(9, Math.floor(prediction.probabilities![prediction.tier] * 10))];
    bin.count++;
    bin.probability += prediction.probabilities![prediction.tier];
    if (prediction.tier === scenario.goldTier) bin.correct++;
  }
  const ece = bins.reduce((sum, bin) => bin.count ? sum + (bin.count / samples.length) * Math.abs(bin.correct / bin.count - bin.probability / bin.count) : sum, 0);
  return { samples: samples.length, brier: brier / samples.length, logLoss: logLoss / samples.length, expectedCalibrationError: ece };
}

function unavailableMetrics(items: readonly Scenario[], predictions: ReadonlyMap<string, Prediction>): { byTier: Record<Tier, number>; byStatus: ClassificationMetrics["unavailableByStatus"] } {
  const byTier = Object.fromEntries(TIERS.map((tier) => [tier, 0])) as Record<Tier, number>;
  const byStatus: ClassificationMetrics["unavailableByStatus"] = { abstain: 0, invalid: 0, fallback: 0, context_insufficient: 0, missing: 0 };
  for (const scenario of items) {
    const prediction = predictions.get(scenario.id);
    if (validPrediction(prediction)) continue;
    byTier[scenario.goldTier]++;
    const status = prediction?.status === "ok" ? "invalid" : prediction?.status ?? "missing";
    byStatus[status]++;
  }
  return { byTier, byStatus };
}

function highConsequenceOutcomes(items: readonly Scenario[], predictions: ReadonlyMap<string, Prediction>): ClassificationMetrics["highConsequenceFrontierFalseNegatives"] {
  const eligible = items.filter((scenario) => scenario.consequence === "high" && scenario.goldTier === "frontier");
  const available = eligible.filter((scenario) => validPrediction(predictions.get(scenario.id))).length;
  const count = eligible.filter((scenario) => {
    const prediction = predictions.get(scenario.id);
    return !validPrediction(prediction) || prediction.tier !== "frontier";
  }).length;
  return { count, denominator: eligible.length, eligible: eligible.length, available };
}

function boundaryOutcomes(items: readonly Scenario[], predictions: ReadonlyMap<string, Prediction>): ClassificationMetrics["boundaryOutcomes"] {
  const eligible = items.filter((scenario) => scenario.boundary === "beyond");
  const classified = eligible.filter((scenario) => validPrediction(predictions.get(scenario.id))).length;
  const contextInsufficient = eligible.filter((scenario) => predictions.get(scenario.id)?.status === "context_insufficient").length;
  return { eligible: eligible.length, classified, contextInsufficient, otherUnavailable: eligible.length - classified - contextInsufficient };
}

function summarize(items: readonly Scenario[], predictions: ReadonlyMap<string, Prediction>): ClassificationMetrics {
  const confusion = emptyConfusion();
  const totals = { correct: 0, highConfidence: 0, highConfidenceErrors: 0, under: 0, over: 0 };
  const validRows = items.filter((scenario) => validPrediction(predictions.get(scenario.id)));
  for (const scenario of validRows) recordPrediction(scenario, predictions.get(scenario.id)!, confusion, totals);
  const eligible = items.length;
  const available = validRows.length;
  const correct = totals.correct;
  const unavailable = unavailableMetrics(items, predictions);
  return {
    eligible, n: available, available, correct,
    accuracy: eligible ? correct / eligible : null,
    conditionalAccuracy: available ? correct / available : null,
    wilson95: wilson(correct, eligible),
    conditionalWilson95: wilson(correct, available),
    perTier: tierMetrics(confusion, items), perFamily: familyMetrics(items, predictions), confusionMatrix: confusion,
    unavailableByTier: unavailable.byTier, unavailableByStatus: unavailable.byStatus,
    highConsequenceFrontierFalseNegatives: highConsequenceOutcomes(items, predictions),
    highConfidenceErrors: { count: totals.highConfidenceErrors, denominator: totals.highConfidence },
    boundaryOutcomes: boundaryOutcomes(items, predictions),
    underRoute: totals.under, overRoute: totals.over, calibration: calibrationMetrics(validRows, predictions),
  };
}

function metricSet(scenarios: readonly Scenario[], predictions: ReadonlyMap<string, Prediction>): MetricSet {
  const eligible = scenarios.filter((scenario) => !scenario.unresolved);
  return { strictAdjudicated: summarize(eligible.filter((scenario) => scenario.adjudication === "adjudicated"), predictions), provisionalLabels: summarize(eligible.filter((scenario) => scenario.adjudication === "provisional"), predictions) };
}

function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * p) - 1)];
}

function knownTokenTotal(values: readonly (number | undefined)[]): number | null {
  const present = values.filter((value): value is number => value !== undefined);
  // The maximum trial count times the per-trial token limit is below MAX_SAFE_INTEGER.
  return present.length ? present.reduce((sum, value) => sum + value, 0) : null;
}

function knownCostMicros(values: readonly (number | undefined)[]): bigint | null {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length ? present.reduce((sum, value) => sum + BigInt(microUsd(value)), 0n) : null;
}

function reportUsd(micros: bigint | null): number | null {
  if (micros === null) return null;
  // At 2^33 USD, binary64 spacing exceeds one micro-USD. Round down to ten
  // micro-USD for display there; spacing stays below that through the $40B limit.
  if (micros >= BigInt(2 ** 33 * MICROS_PER_USD)) return Number(micros / 10n) / (MICROS_PER_USD / 10);
  return Number(micros) / MICROS_PER_USD;
}

function disagreeingIds(scenarios: readonly Scenario[], armTrials: readonly Trial[]): string[] {
  const outcomes = new Map<string, Set<string>>();
  for (const trial of armTrials) {
    const values = outcomes.get(trial.scenarioId) ?? new Set<string>();
    values.add(`${trial.status}:${trial.tier ?? ""}`);
    outcomes.set(trial.scenarioId, values);
  }
  return scenarios.filter((scenario) => (outcomes.get(scenario.id)?.size ?? 0) > 1).map((scenario) => scenario.id);
}

function summarizeObservations(scenarios: readonly Scenario[], armTrials: readonly Trial[], trialCount: number): NonNullable<ArmReport["observations"]> {
  const statuses: Status[] = ["ok", "abstain", "invalid", "fallback", "context_insufficient"];
  const byStatus = Object.fromEntries(statuses.map((status) => [status, armTrials.filter((trial) => trial.status === status).length])) as Record<Status, number>;
  const latencies = armTrials.flatMap((trial) => trial.latencyMs === undefined ? [] : [trial.latencyMs]);
  const inputTokens = armTrials.map((trial) => trial.inputTokens);
  const outputTokens = armTrials.map((trial) => trial.outputTokens);
  const costs = armTrials.map((trial) => trial.costUsd);
  const disagreeingScenarioIds = disagreeingIds(scenarios, armTrials);
  const perTrial = Array.from({ length: trialCount }, (_, index) => {
    const trial = index + 1;
    const predictions = new Map(armTrials.filter((entry) => entry.trial === trial).map((entry) => [entry.scenarioId, entry]));
    return { trial, metrics: metricSet(scenarios, predictions) };
  });
  return {
    total: armTrials.length,
    byStatus,
    requestCount: armTrials.length,
    cacheHits: armTrials.filter((trial) => trial.cacheHit).length,
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), coverage: latencies.length },
    inputTokens: { knownTotal: knownTokenTotal(inputTokens), coverage: inputTokens.filter((value) => value !== undefined).length },
    outputTokens: { knownTotal: knownTokenTotal(outputTokens), coverage: outputTokens.filter((value) => value !== undefined).length },
    costUsd: { knownTotal: reportUsd(knownCostMicros(costs)), coverage: costs.filter((value) => value !== undefined).length },
    trialDisagreement: disagreeingScenarioIds.length,
    disagreeingScenarioIds,
    perTrial,
  };
}

function assertCompleteTrials(scenarios: readonly Scenario[], trials: readonly Trial[], trialCount: number): void {
  const expected = scenarios.length * 2 * trialCount;
  if (trials.length !== expected) throw new Error("judgments do not cover every selected scenario and trial");
  const keys = new Set(trials.map((entry) => `${entry.scenarioId}/${entry.arm}/${entry.trial}`));
  for (const scenario of scenarios) for (const arm of ["prompt_only", "bounded_context"] as const) for (let trial = 1; trial <= trialCount; trial++) {
    if (!keys.has(`${scenario.id}/${arm}/${trial}`)) throw new Error("judgments do not cover every selected scenario, arm, and declared trial");
  }
}

interface ArmOutcome { id: string; beforeCorrect: boolean; afterCorrect: boolean }

function compareScenario(s: Scenario, before: ReadonlyMap<string, Prediction>, after: ReadonlyMap<string, Prediction>): ArmOutcome | undefined {
  if (s.unresolved) return undefined;
  const a = before.get(s.id);
  const b = after.get(s.id);
  return {
    id: s.id,
    beforeCorrect: validPrediction(a) && a.tier === s.goldTier,
    afterCorrect: validPrediction(b) && b.tier === s.goldTier,
  };
}

function compareArms(scenarios: readonly Scenario[], cohort: LabelCohort, trial: number, from: string, to: string, before: ReadonlyMap<string, Prediction>, after: ReadonlyMap<string, Prediction>): Impact {
  const outcomes = scenarios.flatMap((scenario) => {
    const outcome = compareScenario(scenario, before, after);
    return outcome ? [outcome] : [];
  });
  const improvedIds = outcomes.filter((outcome) => !outcome.beforeCorrect && outcome.afterCorrect).map((outcome) => outcome.id);
  const regressedIds = outcomes.filter((outcome) => outcome.beforeCorrect && !outcome.afterCorrect).map((outcome) => outcome.id);
  const compared = outcomes.length;
  const correctBefore = outcomes.filter((outcome) => outcome.beforeCorrect).length;
  const correctAfter = outcomes.filter((outcome) => outcome.afterCorrect).length;
  return { cohort, trial, from, to, compared, correctBefore, correctAfter, accuracyBefore: compared ? correctBefore / compared : null, accuracyAfter: compared ? correctAfter / compared : null, improvedIds, regressedIds };
}

function effectiveBaseline(): { sha256: string; predict: (prompt: string) => string } {
  const issues: string[] = [];
  const rules = compileRules(DEFAULT_RULES, (message) => issues.push(message));
  if (issues.length || rules.length !== DEFAULT_RULES.length) throw new Error("baseline policy is not fully verifiable");
  const defaultTier = "general";
  const sha256 = createHash("sha256").update(JSON.stringify({ rules: rules.map(({ re, model }) => ({ pattern: re.source, flags: re.flags, model })), defaultTier })).digest("hex");
  return { sha256, predict: (prompt) => classifyCompiled(prompt, rules) ?? defaultTier };
}

function baselineArms(scenarios: readonly Scenario[], baseline: (prompt: string) => string): { arms: EvaluationReport["arms"]; predictions: Map<string, Map<string, Prediction>> } {
  const arms: EvaluationReport["arms"] = {};
  const predictions = new Map<string, Map<string, Prediction>>();
  for (const arm of ["current_prompt_rules", "retain_incumbent"] as const) {
    const entries = new Map(scenarios.map((s) => [s.id, { status: "ok" as const, tier: arm === "retain_incumbent" ? s.context.incumbentTier : baseline(s.prompt) }]));
    predictions.set(arm, entries);
    arms[arm] = metricSet(scenarios, entries);
  }
  return { arms, predictions };
}

function recordClassifierArm(scenarios: readonly Scenario[], arm: "prompt_only" | "bounded_context", trials: readonly Trial[], trialCount: number): { report: ArmReport; predictions: Map<string, Prediction> } {
  const armTrials = trials.filter((trial) => trial.arm === arm);
  const headlineTrial = 1;
  const predictions = new Map<string, Prediction>(armTrials.filter((trial) => trial.trial === headlineTrial).map((trial) => [trial.scenarioId, trial]));
  return { report: { ...metricSet(scenarios, predictions), headlineTrial, observations: summarizeObservations(scenarios, armTrials, trialCount) }, predictions };
}

function validatePairMembership(scenarios: readonly Scenario[]): void {
  for (const members of groupPairs(scenarios).values()) {
    if (members.length !== 2 || members.some((scenario) => scenario.split !== members[0].split)) throw new Error("each contrast pair must contain exactly two scenarios from one split");
  }
}

function groupPairs(scenarios: readonly Scenario[]): Map<string, Scenario[]> {
  const pairs = new Map<string, Scenario[]>();
  for (const scenario of scenarios) {
    const group = pairs.get(scenario.pairId);
    if (group) group.push(scenario);
    else pairs.set(scenario.pairId, [scenario]);
  }
  return pairs;
}

function selectedTrialTier(trial: Trial | undefined): Tier | undefined {
  if (trial?.status !== "ok") return undefined;
  return TIERS.find((tier) => tier === trial.tier);
}

function pairTrial(first: ReadonlyMap<string, Trial>, members: readonly Scenario[], arm: string, trial: number, distinctGold: boolean): PairResult["trials"][number] {
  const eligible = members.filter((scenario) => !scenario.unresolved);
  const predictions = eligible.flatMap((scenario) => {
    const tier = selectedTrialTier(first.get(`${scenario.id}/${arm}/${trial}`));
    return tier === undefined ? [] : [tier];
  });
  return { trial, eligibleCount: eligible.length, predictionCount: predictions.length, distinguishesLabels: distinctGold && predictions.length === eligible.length && new Set(predictions).size > 1 };
}

function assessPairs(scenarios: readonly Scenario[], trials: readonly Trial[], arm: "prompt_only" | "bounded_context", trialCount: number): PairResult[] {
  const byTrial = new Map(trials.map((trial) => [`${trial.scenarioId}/${trial.arm}/${trial.trial}`, trial]));
  return [...groupPairs(scenarios)].map(([pairId, members]) => {
    const resolved = members.filter((scenario) => !scenario.unresolved);
    const distinctGold = new Set(resolved.map((scenario) => scenario.goldTier)).size > 1;
    return {
      pairId,
      distinctGold,
      samePrompt: members.every((scenario) => scenario.prompt === members[0].prompt),
      adjudicatedGold: resolved.length === members.length && resolved.every((scenario) => scenario.adjudication === "adjudicated"),
      trials: Array.from({ length: trialCount }, (_, index) => pairTrial(byTrial, members, arm, index + 1, distinctGold)),
    };
  });
}

function pairErrors(pairs: readonly PairResult[], trialCount: number, promptMatch?: boolean, adjudicatedOnly = false, provisionalOnly = false): { count: number; denominator: number } {
  const judgedPairs = pairs.filter((pair) => pair.distinctGold && (promptMatch === undefined || pair.samePrompt === promptMatch) && (!adjudicatedOnly || pair.adjudicatedGold) && (!provisionalOnly || !pair.adjudicatedGold));
  return { count: judgedPairs.reduce((sum, pair) => sum + pair.trials.filter((trial) => !trial.distinguishesLabels).length, 0), denominator: judgedPairs.length * trialCount };
}

function predictionsForTrial(trials: readonly Trial[], arm: "prompt_only" | "bounded_context", trialNumber: number): Map<string, Prediction> {
  return new Map(trials.filter((trial) => trial.arm === arm && trial.trial === trialNumber).map((trial) => [trial.scenarioId, trial]));
}

function compareAllArms(scenarios: readonly Scenario[], trials: readonly Trial[], baselines: ReadonlyMap<string, Map<string, Prediction>>, trialCount: number): Impact[] {
  return Array.from({ length: trialCount }, (_, index) => {
    const trial = index + 1;
    const prompt = predictionsForTrial(trials, "prompt_only", trial);
    const context = predictionsForTrial(trials, "bounded_context", trial);
    return (["strictAdjudicated", "provisionalLabels"] as const).flatMap((cohort) => {
      const label = cohort === "strictAdjudicated" ? "adjudicated" : "provisional";
      const rows = scenarios.filter((scenario) => scenario.adjudication === label);
      return [
        compareArms(rows, cohort, trial, "current_prompt_rules", "bounded_context", baselines.get("current_prompt_rules")!, context),
        compareArms(rows, cohort, trial, "retain_incumbent", "bounded_context", baselines.get("retain_incumbent")!, context),
        compareArms(rows, cohort, trial, "prompt_only", "bounded_context", prompt, context),
      ];
    });
  }).flat();
}

function withinKnownCap(knownMicros: bigint | null, knownCostCount: number, costCount: number, budgetUsd: number): boolean | null {
  if (knownMicros === null) return null;
  if (knownMicros > BigInt(microUsd(budgetUsd))) return false;
  return knownCostCount === costCount ? true : null;
}

function buildPairReport(scenarios: readonly Scenario[], judgments: Judgments, trials: readonly Trial[], predictions: ReadonlyMap<string, Map<string, Prediction>>, contextInsufficient: number, beyond: number): NonNullable<EvaluationReport["paired"]> {
  const trialCount = judgments.conditions.trialCount;
  const promptPairs = assessPairs(scenarios, trials, "prompt_only", trialCount);
  const contextPairs = assessPairs(scenarios, trials, "bounded_context", trialCount);
  const costs = trials.map((trial) => trial.costUsd);
  const knownMicros = knownCostMicros(costs);
  const knownCostCount = costs.filter((cost) => cost !== undefined).length;
  const costCount = costs.length;
  const budgetAssessment = { declaredUsd: judgments.conditions.budgetUsd, knownUsdLowerBound: reportUsd(knownMicros), knownCostCount, costCount, withinKnownCap: withinKnownCap(knownMicros, knownCostCount, costCount, judgments.conditions.budgetUsd) };
  return { comparedScenarios: scenarios.length, trialCount, conditions: judgments.conditions, budgetAssessment, pairDiscrimination: { promptOnly: promptPairs, boundedContext: contextPairs }, contextInsufficientCount: contextInsufficient, beyondBoundaryCount: beyond, allLabelCohortsPairErrors: { promptOnly: pairErrors(promptPairs, trialCount), boundedContext: pairErrors(contextPairs, trialCount) }, provisionalPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, undefined, false, true), boundedContext: pairErrors(contextPairs, trialCount, undefined, false, true) }, provisionalSamePromptPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, true, false, true), boundedContext: pairErrors(contextPairs, trialCount, true, false, true) }, provisionalWordingChangedPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, false, false, true), boundedContext: pairErrors(contextPairs, trialCount, false, false, true) }, allLabelCohortsSamePromptPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, true), boundedContext: pairErrors(contextPairs, trialCount, true) }, allLabelCohortsWordingChangedPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, false), boundedContext: pairErrors(contextPairs, trialCount, false) }, adjudicatedPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, undefined, true), boundedContext: pairErrors(contextPairs, trialCount, undefined, true) }, adjudicatedSamePromptPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, true, true), boundedContext: pairErrors(contextPairs, trialCount, true, true) }, adjudicatedWordingChangedPairErrors: { promptOnly: pairErrors(promptPairs, trialCount, false, true), boundedContext: pairErrors(contextPairs, trialCount, false, true) }, impact: compareAllArms(scenarios, trials, predictions, trialCount) };
}

function selectedTrials(scenarios: readonly Scenario[], judgments: Judgments): Trial[] {
  const ids = new Set(scenarios.map((scenario) => scenario.id));
  const trials = judgments.trials.filter((trial) => ids.has(trial.scenarioId));
  if (trials.length !== judgments.trials.length) throw new Error("judgments include scenarios outside selected split");
  assertCompleteTrials(scenarios, trials, judgments.conditions.trialCount);
  trials.forEach(validateTrialMeasurements);
  return trials;
}

function corpusDigest(scenarios: readonly Scenario[]): string {
  return createHash("sha256").update(JSON.stringify(scenarios)).digest("hex");
}

interface PublicLabels { scenario: Map<string, string>; pair: Map<string, string>; family: Map<string, string> }

function aliases(values: readonly string[], prefix: string): Map<string, string> {
  const labels = new Map<string, string>();
  for (const value of values) if (!labels.has(value)) labels.set(value, `${prefix}-${String(labels.size + 1).padStart(3, "0")}`);
  return labels;
}

function publicLabels(scenarios: readonly Scenario[]): PublicLabels {
  return {
    scenario: aliases(scenarios.map((scenario) => scenario.id), "scenario"),
    pair: aliases(scenarios.map((scenario) => scenario.pairId), "pair"),
    family: aliases(scenarios.map((scenario) => scenario.family), "family"),
  };
}

function publicLabel(labels: Map<string, string>, value: string): string {
  const label = labels.get(value);
  if (!label) throw new Error("report label mapping is incomplete");
  return label;
}

function redactMetrics(metrics: ClassificationMetrics, families: Map<string, string>): ClassificationMetrics {
  return { ...metrics, perFamily: Object.fromEntries(Object.entries(metrics.perFamily).map(([family, value]) => [publicLabel(families, family), value])) };
}

function redactMetricSet(metrics: MetricSet, families: Map<string, string>): MetricSet {
  return { strictAdjudicated: redactMetrics(metrics.strictAdjudicated, families), provisionalLabels: redactMetrics(metrics.provisionalLabels, families) };
}

function redactArm(arm: ArmReport, labels: PublicLabels): ArmReport {
  const { observations } = arm;
  const metrics = redactMetricSet(arm, labels.family);
  if (!observations) return metrics;
  return { ...metrics, headlineTrial: arm.headlineTrial, observations: {
    ...observations,
    disagreeingScenarioIds: observations.disagreeingScenarioIds.map((id) => publicLabel(labels.scenario, id)),
    perTrial: observations.perTrial.map((entry) => ({ trial: entry.trial, metrics: redactMetricSet(entry.metrics, labels.family) })),
  } };
}

function redactReport(report: EvaluationReport, labels: PublicLabels): EvaluationReport {
  const arms = Object.fromEntries(Object.entries(report.arms).map(([name, arm]) => [name, redactArm(arm!, labels)])) as EvaluationReport["arms"];
  if (!report.paired) return { ...report, arms };
  const redactPairs = (pairs: PairResult[]) => pairs.map((pair) => ({ ...pair, pairId: publicLabel(labels.pair, pair.pairId) }));
  const redactImpacts = (impacts: Impact[]) => impacts.map((impact) => ({ ...impact, improvedIds: impact.improvedIds.map((id) => publicLabel(labels.scenario, id)), regressedIds: impact.regressedIds.map((id) => publicLabel(labels.scenario, id)) }));
  return { ...report, arms, paired: { ...report.paired, pairDiscrimination: { promptOnly: redactPairs(report.paired.pairDiscrimination.promptOnly), boundedContext: redactPairs(report.paired.pairDiscrimination.boundedContext) }, impact: redactImpacts(report.paired.impact) } };
}

function validateMeasuredSubset(scenarios: readonly Scenario[], sourceCorpus: readonly Scenario[]): void {
  const sourceRows = new Map<string, string>();
  for (const scenario of sourceCorpus) {
    if (sourceRows.has(scenario.id)) throw new Error("source corpus has duplicate scenario IDs");
    sourceRows.set(scenario.id, JSON.stringify(scenario));
  }
  if (scenarios.some((scenario) => sourceRows.get(scenario.id) !== JSON.stringify(scenario))) throw new Error("selected scenarios do not match hashed corpus");
}

export function buildReport(scenarios: readonly Scenario[], judgments?: Judgments, sourceCorpus: readonly Scenario[] = scenarios): EvaluationReport {
  if (judgments) requiredConditions(judgments.conditions);
  if (sourceCorpus.some((scenario) => scenario.split === "heldout")) throw new Error("held-out data is not admitted by the preparation scorer");
  validatePairMembership(scenarios);
  validateMeasuredSubset(scenarios, sourceCorpus);
  const corpusSha256 = corpusDigest(sourceCorpus);
  if (judgments && judgments.corpusSha256 !== corpusSha256) throw new Error("judgments corpus digest does not match measured corpus");
  const splitCounts = Object.fromEntries([...new Set(scenarios.map((scenario) => scenario.split))].sort().map((split) => [split, scenarios.filter((scenario) => scenario.split === split).length]));
  const unresolvedLabels = scenarios.filter((scenario) => scenario.unresolved).length;
  const contextInsufficient = scenarios.filter((scenario) => scenario.contextSufficiency.startsWith("insufficient")).length;
  const beyond = scenarios.filter((scenario) => scenario.boundary === "beyond").length;
  const effective = effectiveBaseline();
  const baseline = baselineArms(scenarios, effective.predict);
  let paired: EvaluationReport["paired"];
  if (judgments) {
    const trials = selectedTrials(scenarios, judgments);
    for (const arm of ["prompt_only", "bounded_context"] as const) {
      const result = recordClassifierArm(scenarios, arm, trials, judgments.conditions.trialCount);
      baseline.predictions.set(arm, result.predictions);
      baseline.arms[arm] = result.report;
    }
    paired = buildPairReport(scenarios, judgments, trials, baseline.predictions, contextInsufficient, beyond);
  }
  const corpus = { scenarios: scenarios.length, sha256: corpusSha256, provisionalLabels: scenarios.filter((scenario) => scenario.adjudication === "provisional").length, adjudicatedLabels: scenarios.filter((scenario) => scenario.adjudication === "adjudicated").length, unresolvedLabels, contextInsufficient, beyondInputBoundary: beyond };
  const report: EvaluationReport = { evaluation: "D07 preparation; not qualification", criteriaVersion: "classifier-context-v1", baselinePolicy: { name: "verified DEFAULT_RULES + general default", sha256: effective.sha256 }, splitCounts, corpus, confidenceErrorThreshold: HIGH_CONFIDENCE, arms: baseline.arms, paired };
  return redactReport(report, publicLabels(scenarios));
}

function usage(): never {
  console.error("Usage: node scripts/classifier-context-evaluation.ts [--corpus path] [--split dev|selection] [--judgments path]");
  process.exit(2);
}

interface Options { corpus: string; split: "dev" | "selection"; judgments?: string; help?: boolean }

function requiredArgument(args: readonly string[], index: number): string {
  const value = args[index];
  if (!value || value.startsWith("--")) usage();
  return value;
}

function parseOptions(args: readonly string[]): Options {
  const options: Options = { corpus: CORPUS, split: "dev" };
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--corpus": options.corpus = requiredArgument(args, ++i); break;
      case "--split": options.split = requiredArgument(args, ++i) as Options["split"]; break;
      case "--judgments": options.judgments = requiredArgument(args, ++i); break;
      case "--help": return { ...options, help: true };
      default: usage();
    }
  }
  if (options.split !== "dev" && options.split !== "selection") usage();
  return options;
}

export function main(argv = process.argv.slice(2)): void {
  const options = parseOptions(argv);
  if (options.help) { console.log("Offline D07 preparation scorer. No provider calls. Held-out evaluation not supported."); return; }
  const corpus = readCorpus(options.corpus);
  const corpusSha256 = corpusDigest(corpus);
  const scenarios = corpus.filter((scenario) => scenario.split === options.split);
  if (!scenarios.length) throw new Error(`no scenarios in split ${options.split}`);
  const judgments = options.judgments ? readJudgments(options.judgments, corpusSha256) : undefined;
  console.log(JSON.stringify(buildReport(scenarios, judgments, corpus), null, 2));
}

if (import.meta.main) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : "evaluation failed"); process.exitCode = 1; }
}
