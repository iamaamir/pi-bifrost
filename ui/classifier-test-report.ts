import type { ClassifierConfig } from "../config.ts";
import type { EffectiveBackend } from "../classifier-detection.ts";
import type { ClassificationResult } from "../classification-pipeline.ts";
import type { ClassifierMetricsState } from "../classifier-metrics.ts";
import type { TypeSafeCredentialSource } from "../typesafe-classifier.ts";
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
  before: ClassifierMetricsState;
  after: ClassifierMetricsState;
  credential?: TypeSafeCredentialSource;
  effectiveBackend?: EffectiveBackend;
  mode?: "prompt" | "context";
  requestId?: string;
  elapsedMs?: number;
  tiers?: readonly string[];
};

function formatProbability(value: number): string {
  return String(Number(value.toFixed(4)));
}

function attemptBelongsToRequest(attempt: ClassifierTestReportInput["result"]["classifierAttempt"], requestId: string | undefined): boolean {
  if (!attempt?.requestId) return true;
  if (!requestId) return true;
  return attempt.requestId === requestId;
}

function probabilitiesOf(input: ClassifierTestReportInput, backend: string): string {
  const judgment = judgmentOf(input);
  const accepted = judgment?.backend === backend ? judgment.probabilities : undefined;
  const attempt = input.result.classifierAttempt;
  // A foreign attempt's vector must never print as this request's facts.
  const rejected = attemptBelongsToRequest(attempt, input.requestId) && attempt?.backend === backend ? attempt.rejectedProbabilities : undefined;
  const vector = accepted ?? rejected;
  if (!vector) return "unknown";
  const tiers = input.tiers ?? Object.keys(vector);
  if (tiers.some((tier) => typeof vector[tier] !== "number")) return "unknown";
  const parts = tiers.map((tier) => `${tier}=${formatProbability(vector[tier])}`);
  return parts.length ? parts.join(" ") : "unknown";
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
  const { credential } = input;
  const lines: string[] = [];
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    lines.push(`credential: ${input.result.classifierAttempt?.credentialSource ?? credential ?? "unknown"}`);
  }
  if (backend === CLASSIFIER_BACKEND_IDS.piNative && input.result.classifierAttempt?.credentialSource) {
    lines.push(`credential: ${input.result.classifierAttempt.credentialSource} (Pi-owned)`);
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
  if (termination.reason === "no_attempt_regex") return "Not sent: a direct model rule matched before the classifier";
  return "Not sent: no tiers are configured";
}

function usedLabel(input: ClassifierTestReportInput): string {
  const { result } = input;
  if (result.kind === "unclassified") return "no route was taken";
  return `used ${result.tier} (${FALLBACK_LABELS[result.classifierAttempt?.fallbackKind ?? "none"] ?? "fallback"})`;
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

function diagnosticLines(input: ClassifierTestReportInput): string[] {
  if (!input.mode) return [];
  const attempt = input.result.classifierAttempt;
  const sends = attempt?.delegatedSends ?? input.result.diagnosticTermination?.sends;
  const correlation = attempt?.requestId ?? attempt?.traceId ?? input.requestId;
  const elapsed = elapsedLabel(input.elapsedMs);
  return [
    "",
    `history: ${attempt?.historyObservation ?? "unknown (not observed)"}`,
    `delegated sends: ${sends ?? "unknown"}`,
    `elapsed: ${elapsed}`,
    `correlation: ${correlation ?? "unknown"}`,
    "cache: bypassed (diagnostic)",
  ];
}

function configuredModelLine(input: ClassifierTestReportInput, backend: string, testedModel: string | undefined): string[] {
  const configuredModel = configuredModelOf(input, backend);
  if (!configuredModel || configuredModel === testedModel) return [];
  return [`configured model: ${configuredModel}`];
}

export function buildClassifierTestReport(input: ClassifierTestReportInput): string[] {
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
    `classifier fallback: ${result.classifierAttempt?.fallbackKind ?? "none"}`,
    ...conditionalLines(backend, input),
  ];
}
