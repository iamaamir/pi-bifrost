import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "../state.ts";
import type { ClassifierConfig } from "../../../config.ts";
import type { EffectiveBackend } from "../../../classifier-detection.ts";
import type { ClassificationResult } from "../../../classification-pipeline.ts";
import type { ClassifierMetricsState } from "../../../classifier-metrics.ts";
import {
  CLASSIFIER_BACKEND_IDS,
  TYPE_SAFE_MODEL,
} from "../../../classifier-backends.ts";
import { classifierConfigErrors } from "../../../config.ts";
import { resolveTypeSafeApiKey, type TypeSafeCredentialSource } from "../../../typesafe-classifier.ts";
import {
  classifierEnablementFor,
  clearBifrostWidgets,
  log,
  syncBifrostModeStatus,
  uiBusy,
  uiDone,
  uiResult,
} from "./host-ops.ts";

// Pi adapter for the /bifrost classifier surface. handleClassifierTest is a
// self-contained host handler; buildClassifierTestReport is the pure report
// builder it renders (re-exported from commands.ts for compatibility). The
// choose flow stays with the init/bootstrap persistence owner until #235.

export async function handleClassifierTest(
  ctx: ExtensionContext,
  state: BifrostState,
): Promise<void> {
  const classifier = state.config.classifier;
  const enablement = classifierEnablementFor(state, ctx);
  if (enablement.runtimeStateIssue) {
    log(
      ctx,
      "Classifier is paused because runtime state is invalid. Repair .pi/bifrost-state.json: it must be a JSON object, and enabled and classifierEnabled must be booleans if present. Then run /bifrost reload.",
      "error",
    );
    return;
  }
  if (!enablement.enabled) {
    log(ctx, "Classifier is disabled; run /bifrost classifier on first", "warning");
    return;
  }
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const errors = classifierConfigErrors(state.config, effective.backend, true);
  if (errors.length > 0) {
    log(ctx, `Classifier test blocked by configuration errors: ${errors.join(" ")}`, "error");
    return;
  }
  const before = state.classifierMetricsStore.snapshot();
  clearBifrostWidgets(ctx);
  uiBusy(ctx, "Testing classifier backend...");
  const prompt = `Assess this small bounded request for tier selection. Verification nonce ${Date.now()}.`;
  let result;
  try {
    result = await state.classifyForSession(ctx, prompt, ctx.signal);
  } finally {
    uiDone(ctx);
    syncBifrostModeStatus(ctx, state);
  }
  const after = state.classifierMetricsStore.snapshot();
  const credential =
    effective.backend === CLASSIFIER_BACKEND_IDS.typesafe
      ? resolveTypeSafeApiKey().source
      : undefined;
  await uiResult(
    ctx,
    "Classifier test",
    buildClassifierTestReport({
      classifier,
      result,
      before,
      after,
      credential,
      effectiveBackend: effective,
    }),
  );
}

function increasedMetric(
  after: Readonly<Record<string, number>>,
  before: Readonly<Record<string, number>>,
): string | undefined {
  return Object.entries(after).find(([key, count]) => count > (before[key] ?? 0))?.[0];
}

type ReportInput = {
  classifier: ClassifierConfig | undefined;
  result: ClassificationResult;
  before: ClassifierMetricsState;
  after: ClassifierMetricsState;
  credential?: TypeSafeCredentialSource;
  effectiveBackend?: EffectiveBackend;
};

function backendOf(input: ReportInput): string {
  return (
    input.effectiveBackend?.backend ??
    input.classifier?.backend ??
    CLASSIFIER_BACKEND_IDS.prompt
  );
}

function backendLabelOf(input: ReportInput, backend: string): string {
  const effective = input.effectiveBackend;
  return effective?.auto ? `auto: ${backend} (${effective.reason})` : backend;
}

function judgmentOf(input: ReportInput) {
  return input.result.kind === "classified" ? input.result.judgment : undefined;
}

// A rejected judgment still names the tier it proposed. Prefer that over the
// metrics delta, which is absent whenever metrics are disabled.
function observedTierOf(input: ReportInput, backend: string): string | undefined {
  const judgment = judgmentOf(input);
  if (judgment?.backend === backend) return judgment.tier;
  const attempt = input.result.classifierAttempt;
  const attemptedTier = attempt?.backend === backend ? attempt.tier : undefined;
  return attemptedTier ?? increasedMetric(input.after.tiers, input.before.tiers);
}

function observedConfidenceOf(input: ReportInput, backend: string): string {
  const judgment = judgmentOf(input);
  const accepted = judgment?.backend === backend ? judgment.confidence : undefined;
  if (accepted !== undefined) return String(accepted);
  const attempt = input.result.classifierAttempt;
  const attempted = attempt?.backend === backend ? attempt.confidence : undefined;
  if (attempted !== undefined) return String(attempted);
  return increasedMetric(input.after.confidenceBands, input.before.confidenceBands) ?? "n/a";
}

// A rejected attempt's model belongs to the model that produced it, which may be
// auto-resolved from the catalog and differ from configured values.
function modelOf(input: ReportInput, backend: string): string | undefined {
  const judgment = judgmentOf(input);
  if (judgment?.backend === backend) return judgment.model;
  const attempt = input.result.classifierAttempt;
  const attemptedModel = attempt?.backend === backend ? attempt.model : undefined;
  if (attemptedModel !== undefined) return attemptedModel;
  const raw = input.classifier?.model;
  const configured = Array.isArray(raw) ? raw.join(", ") : raw;
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    return input.classifier?.typesafe?.model ?? TYPE_SAFE_MODEL;
  }
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) {
    return input.classifier?.piNative?.model ?? "auto-pick";
  }
  return configured;
}

function conditionalLines(backend: string, input: ReportInput): string[] {
  const { credential, before, after } = input;
  const lines: string[] = [];
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    lines.push(`credential: ${credential ?? "missing"}`);
  }
  if (backend !== CLASSIFIER_BACKEND_IDS.prompt && after.total > before.total) {
    lines.push(`outcome: ${increasedMetric(after.outcomes, before.outcomes) ?? "recorded"}`);
  }
  return lines;
}

export function buildClassifierTestReport(input: ReportInput): string[] {
  const { result, before, after } = input;
  const backend = backendOf(input);
  const judgment = judgmentOf(input);
  const accepted = result.kind === "classified" && judgment?.backend === backend;
  return [
    "--- classifier test ---",
    `backend: ${backendLabelOf(input, backend)}`,
    `model: ${modelOf(input, backend) ?? "none"}`,
    `backend result: ${observedTierOf(input, backend) ?? "none"}`,
    `confidence: ${observedConfidenceOf(input, backend)}`,
    `accepted: ${accepted ? "yes" : "no"}`,
    `final result: ${result.kind === "unclassified" ? "unclassified" : result.tier}`,
    `final source: ${result.kind === "classified" ? result.source : result.kind}`,
    `final backend: ${judgment?.backend ?? "none"}`,
    `final model: ${judgment?.model ?? "none"}`,
    `metric delta: +${Math.max(0, after.total - before.total)} observation(s)`,
    `classifier fallback: ${result.classifierAttempt?.fallbackKind ?? "none"}`,
    ...conditionalLines(backend, input),
    "-----------------------",
  ];
}
