import type { ClassifierConfig } from "../config.ts";
import type { EffectiveBackend } from "../classifier-detection.ts";
import type { ClassificationResult } from "../classification-pipeline.ts";
import type { ClassifierMetricsState } from "../classifier-metrics.ts";
import { CLASSIFIER_BACKEND_IDS } from "../classifier-backends.ts";

// ── Classifier test report ────────────────────────────────────
//
// Pure presentation: builds the `/bifrost classifier test` report lines from
// typed inputs. No host effects and no credential acquisition — credential
// provenance arrives on the request-bound attempt from its owning backend.
// Presentation lives in ui/ per modules/pi/README.md; the adapter holds
// executable bindings and effects only.

export type ClassifierTestReportInput = {
  classifier: ClassifierConfig | undefined;
  result: ClassificationResult;
  /** Optional aggregate snapshots accepted for existing report callers; never used as request facts. */
  before?: ClassifierMetricsState;
  after?: ClassifierMetricsState;
  effectiveBackend?: EffectiveBackend;
  mode?: "prompt" | "context";
  requestId?: string;
  contextReason?: string;
  elapsedMs?: number;
  tiers?: readonly string[];
  budgets?: { readonly totalTimeoutMs?: number; readonly timeoutMs?: number; readonly maxAttempts?: number; readonly fallback?: string };
};

function formatProbability(value: number): string {
  return String(Number(value.toFixed(4)));
}

/** The only report projection of attempt facts; missing correlation is not a match. */
function requestBoundResult(input: ClassifierTestReportInput): ClassificationResult {
  const { result, requestId } = input;
  const attempt = result.classifierAttempt;
  if (!attempt || (!input.mode && requestId === undefined) || (requestId !== undefined && attempt.requestId === requestId)) return result;
  const termination = result.diagnosticTermination;
  return {
    ...result,
    classifierAttempt: undefined,
    ...(termination ? { diagnosticTermination: { reason: termination.reason } } : {}),
  };
}

function probabilitiesOf(input: ClassifierTestReportInput, backend: string): string {
  const judgment = judgmentOf(input);
  const accepted = judgment?.backend === backend ? judgment.probabilities : undefined;
  const attempt = input.result.classifierAttempt;
  const rejected = attempt?.backend === backend ? attempt.rejectedProbabilities : undefined;
  const vector = accepted ?? rejected;
  if (!vector) return "unknown";
  const tiers = input.tiers ?? Object.keys(vector);
  const parts = tiers.flatMap((tier) => {
    const probability = vector[tier];
    return typeof probability === "number" ? [`${tier}=${formatProbability(probability)}`] : [];
  });
  return parts.length === tiers.length && parts.length > 0 ? parts.join(" ") : "unknown";
}

function backendOf(input: ClassifierTestReportInput): string {
  return (
    input.effectiveBackend?.backend ??
    input.classifier?.backend ??
    CLASSIFIER_BACKEND_IDS.prompt
  );
}

function backendLabelOf(input: ClassifierTestReportInput, backend: string): string {
  const effective = input.effectiveBackend;
  return effective?.auto ? `auto: ${backend} (${effective.reason})` : backend;
}

function judgmentOf(input: ClassifierTestReportInput) {
  return input.result.kind === "classified" ? input.result.judgment : undefined;
}

// A rejected judgment still names the tier it proposed. Aggregate metric
// deltas are never authoritative evidence for a single request.
function observedTierOf(input: ClassifierTestReportInput, backend: string): string | undefined {
  const judgment = judgmentOf(input);
  if (judgment?.backend === backend) return judgment.tier;
  const attempt = input.result.classifierAttempt;
  return attempt?.backend === backend ? attempt.tier : undefined;
}

function observedConfidenceOf(input: ClassifierTestReportInput, backend: string): string {
  const judgment = judgmentOf(input);
  const accepted = judgment?.backend === backend ? judgment.confidence : undefined;
  if (accepted !== undefined) return String(accepted);
  const attempt = input.result.classifierAttempt;
  const attempted = attempt?.backend === backend ? attempt.confidence : undefined;
  if (attempted !== undefined) return String(attempted);
  return "unknown";
}

// A rejected attempt's model belongs to the model that produced it, which may be
// auto-resolved from the catalog and differ from configured values.
function modelOf(input: ClassifierTestReportInput, backend: string): string | undefined {
  const judgment = judgmentOf(input);
  if (judgment?.backend === backend) return judgment.model;
  const attempt = input.result.classifierAttempt;
  const attemptedModel = attempt?.backend === backend ? attempt.model : undefined;
  return attemptedModel;
}

function configuredModelOf(input: ClassifierTestReportInput, backend: string): string | undefined {
  const raw = input.classifier?.model;
  const configured = Array.isArray(raw) ? raw.join(", ") : raw;
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    return input.classifier?.typesafe?.model;
  }
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) {
    return input.classifier?.piNative?.model;
  }
  return configured;
}

function thresholdLabel(input: ClassifierTestReportInput, backend: string): string {
  if (backend === CLASSIFIER_BACKEND_IDS.prompt) return "not applicable";
  return String(input.classifier?.minConfidence ?? 0.8);
}

function conditionalLines(backend: string, input: ClassifierTestReportInput): string[] {
  const lines: string[] = [];
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    lines.push(`credential: ${input.result.classifierAttempt?.credentialSource ?? "unknown"}`);
  }
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) {
    lines.push("credential: unknown (Pi-owned)");
  }
  return lines;
}

function reasonOf(input: ClassifierTestReportInput, backend: string, accepted: boolean): string {
  const { result } = input;
  if (accepted) return "accepted";
  if (result.diagnosticTermination) return result.diagnosticTermination.reason;
  const attempt = result.classifierAttempt;
  if (attempt?.backend === backend) return attempt.outcome;
  return result.classificationOutcome ?? "unknown";
}

function modeLabel(mode: "prompt" | "context"): string {
  return mode === "context" ? "synthetic context" : "synthetic prompt only";
}

const OUTCOME_LABELS: Readonly<Record<string, string>> = {
  low_confidence: "did not meet its confidence threshold",
  timeout: "timed out",
  auth: "authentication was rejected",
  network: "could not connect",
  rate_limited: "was rate limited",
  http: "returned an HTTP error",
  invalid_response: "returned an invalid response",
  missing_key: "has no configured credential",
  missing_catalog: "has no available classifier model",
  unsupported: "is unsupported in this environment",
  circuit_open: "its circuit is open",
  aborted: "was cancelled",
  context_denied: "was denied before sending",
  success: "returned no usable tier",
};

const FALLBACK_LABELS: Readonly<Record<string, string>> = {
  prompt: "prompt classifier",
  regex: "regex",
  default: "default tier",
  none: "no fallback",
};

function sendCountLabel(sends: number | undefined): string {
  if (sends === undefined) return "";
  return sends === 1 ? " (1 send)" : ` (${sends} sends)`;
}

function revokedVerdict(sends: number | undefined): string {
  const count = sends === undefined ? " (send count unknown)" : sendCountLabel(sends);
  return `Discarded: authority changed${count}; judgment not used`;
}

function deniedVerdict(sends: number | undefined): string {
  const prefix = sends === 0 ? "Not sent: context denied" : "Context denied";
  const count = sends === undefined ? " (send count unknown)" : sendCountLabel(sends);
  return `${prefix}${count} — check classifier status, or run /bifrost classifier test for a prompt-only check`;
}

function terminationVerdict(
  termination: NonNullable<ClassifierTestReportInput["result"]["diagnosticTermination"]>,
  attempt: ClassifierTestReportInput["result"]["classifierAttempt"],
): string {
  const sends = attempt?.delegatedSends ?? termination.sends;
  if (termination.reason === "authority_revoked") return revokedVerdict(sends);
  if (termination.reason === "context_denied") return deniedVerdict(sends);
  if (termination.reason === "direct_stage_absent") return "Not sent: no direct classifier stage is configured";
  if (termination.reason === "direct_error") return "Direct classifier failed — no route was taken";
  if (termination.reason === "no_attempt_regex") return "Not sent: a direct model rule matched before the classifier";
  return "Not sent: no tiers are configured";
}

function fallbackKindOf(result: ClassificationResult): string {
  return result.kind === "fallback" ? "default" : result.classifierAttempt?.fallbackKind ?? "none";
}

function usedLabel(input: ClassifierTestReportInput): string {
  const { result } = input;
  if (result.kind === "unclassified") return "no route was taken";
  return `used ${result.tier} (${FALLBACK_LABELS[fallbackKindOf(result)] ?? "fallback"})`;
}

function rejectedVerdict(input: ClassifierTestReportInput, backend: string): string {
  const attempt = input.result.classifierAttempt;
  const proposed = observedTierOf(input, backend) ?? "unknown";
  const used = usedLabel(input);
  if (attempt?.backend === backend && attempt.outcome === "low_confidence") {
    return `Rejected: ${proposed} at ${attempt.confidence ?? "unknown"} (threshold ${thresholdLabel(input, backend)}) — ${used}`;
  }
  const why = attempt?.backend === backend ? (OUTCOME_LABELS[attempt.outcome] ?? attempt.outcome) : "no judgment was accepted";
  return `Rejected: ${proposed} — ${why} — ${used}`;
}

function verdictOf(
  input: ClassifierTestReportInput,
  backend: string,
  accepted: boolean,
  judgment: ReturnType<typeof judgmentOf>,
): string {
  const { result } = input;
  if (result.diagnosticTermination) return terminationVerdict(result.diagnosticTermination, result.classifierAttempt);
  if (accepted) return `Accepted: ${judgment?.tier ?? "unknown"}`;
  if (!result.classifierAttempt && result.classificationOutcome === "deadline") return `Classifier deadline exceeded — ${usedLabel(input)}`;
  if (!result.classifierAttempt) return `No confirmed classifier judgment — ${usedLabel(input)}`;
  return rejectedVerdict(input, backend);
}

function finalLines(
  input: ClassifierTestReportInput,
  judgment: ReturnType<typeof judgmentOf>,
  backend: string,
  testedModel: string | undefined,
): string[] {
  const { result } = input;
  const lines = [
    `final result: ${result.kind === "unclassified" ? "unclassified" : result.tier}`,
    `final source: ${result.kind === "classified" ? result.source : result.kind}`,
  ];
  if (judgment && judgment.backend !== backend) lines.push(`final backend: ${judgment.backend}`);
  if (judgment?.model && judgment.model !== testedModel) lines.push(`final model: ${judgment.model}`);
  return lines;
}

function elapsedLabel(elapsedMs: number | undefined): string {
  return elapsedMs === undefined ? "unknown" : `${Math.round(elapsedMs)} ms`;
}

function observedLabel(value: string | number | undefined): string {
  return String(value ?? "unknown (not observed)");
}

function contextReasonLabel(input: ClassifierTestReportInput): string {
  if (input.contextReason) return input.contextReason;
  if (input.mode === "prompt") return "not applicable";
  return input.result.diagnosticTermination?.reason ?? "unknown (not observed)";
}

function budgetsLabel(input: ClassifierTestReportInput): string {
  const budgets = input.budgets;
  if (!budgets) return "budgets: unknown (not observed)";
  const total = budgets.totalTimeoutMs === undefined ? "none configured" : `${budgets.totalTimeoutMs} ms`;
  const transport = budgets.timeoutMs === undefined ? "transport-specific" : `${budgets.timeoutMs} ms`;
  return `budgets (configured): total deadline ${total}, backend timeout ${transport}, attempts ${budgets.maxAttempts ?? "unknown"}, fallback ${budgets.fallback ?? "unknown"}`;
}

function diagnosticLines(input: ClassifierTestReportInput): string[] {
  if (!input.mode) return [];
  const attempt = input.result.classifierAttempt;
  const sends = attempt?.delegatedSends ?? input.result.diagnosticTermination?.sends;
  const correlation = input.requestId ?? attempt?.requestId;
  const elapsed = elapsedLabel(input.elapsedMs);
  return [
    "",
    `history: ${observedLabel(attempt?.historyObservation)}`,
    `delegated sends: ${sends ?? "unknown"}`,
    `elapsed: ${elapsed}`,
    `correlation: ${correlation ?? "unknown"}`,
    "cache: bypassed (diagnostic)",
    `context reason: ${contextReasonLabel(input)}`,
    `transport: ${observedLabel(attempt?.backend)}`,
    `transport trace: ${observedLabel(attempt?.traceId)}`,
    `attempts: ${observedLabel(attempt?.attempts)}`,
    budgetsLabel(input),
    "usage: unknown (not observed)",
  ];
}

function configuredModelLine(input: ClassifierTestReportInput, backend: string, testedModel: string | undefined): string[] {
  const configuredModel = configuredModelOf(input, backend);
  if (!configuredModel || configuredModel === testedModel) return [];
  return [`configured model: ${configuredModel}`];
}

export function buildClassifierTestReport(raw: ClassifierTestReportInput): string[] {
  const input = { ...raw, result: requestBoundResult(raw) };
  const { result } = input;
  const backend = backendOf(input);
  const judgment = judgmentOf(input);
  const accepted = result.kind === "classified" && judgment?.backend === backend;
  const testedModel = modelOf(input, backend);
  return [
    verdictOf(input, backend, accepted, judgment),
    ...(input.mode ? [
      `mode: ${modeLabel(input.mode)}`,
      "scope: classifier transport test only; no real Auto history or generation",
      "",
    ] : []),
    `backend: ${backendLabelOf(input, backend)}`,
    `model: ${testedModel ?? "unknown"}`,
    ...configuredModelLine(input, backend, testedModel),
    `proposed: ${observedTierOf(input, backend) ?? "unknown"}`,
    `confidence: ${observedConfidenceOf(input, backend)}`,
    `threshold: ${thresholdLabel(input, backend)}`,
    `probabilities: ${probabilitiesOf(input, backend)}`,
    `accepted: ${accepted ? "yes" : "no"}`,
    ...(accepted ? [] : [`reason: ${reasonOf(input, backend, accepted)}`]),
    ...finalLines(input, judgment, backend, testedModel),
    ...diagnosticLines(input),
    `classifier fallback: ${fallbackKindOf(result)}`,
    ...conditionalLines(backend, input),
  ];
}
