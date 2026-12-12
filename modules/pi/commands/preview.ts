import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BIFROST_JSON_PREFIX,
  buildPreviewFailure,
  buildPreviewReport,
  buildTracePreview,
  parsePreviewArgs,
  renderPreviewFailureReport,
  renderPreviewReport,
  renderTracePreview,
  serializePreviewReport,
  type BifrostPreviewReport,
  type PreviewFlags,
  type PreviewTierDisplay,
} from "../../../ui/preview-report.ts";
import {
  buildRouteDecisionSummary,
  type ClassificationResult,
  type RouteDecisionSummary,
} from "../../../classification-pipeline.ts";
import { buildTierResolutionOptions, type RoutedModelResolution } from "../../../routing.ts";
import type { DimoutIntent } from "../../dimout/projection.ts";
import { PREVIEW_SUB } from "../../commands/catalog.ts";
import { parseInlineOverride } from "../../../inline-override.ts";
import type { BifrostConfig } from "../../../config.ts";
import { setBifrostStatus } from "../../../ux-status.ts";
import type { BifrostState } from "../state.ts";
import {
  classifierEnablementFor,
  clearBifrostWidgets,
  log,
  syncBifrostModeStatus,
  uiBusy,
  uiDone,
  uiResult,
} from "./host-ops.ts";

// Pi adapter handlers for /bifrost preview. They own the host effects:
// classification through the session pipeline, status/busy widgets and result
// emission. The machine-readable report types, builders and renderers stay in
// ui/preview-report.ts. Tier resolution stays with resolveTierDisplay in the
// root command adapter (shared with benchmark) and is injected by the caller, so
// this module never imports back from commands.ts (no circular dependency).

/** The subset of BifrostState the preview handlers read. */
export type PreviewState = Readonly<
  Pick<
    BifrostState,
    | "config"
    | "configGeneration"
    | "enabled"
    | "pinned"
    | "dimoutPolicy"
    | "tierPolicyValid"
    | "economicPolicyValid"
    | "reliabilityV2ConfigValid"
    | "affinityConfigValid"
    | "classifyForSession"
    | "getClassifierEnablementForSession"
    | "isBootstrapSelectionActive"
  >
>;

/** Tier display plus the resolution the trace view needs. */
type Display = PreviewTierDisplay & { readonly resolution: RoutedModelResolution };

/** Tier resolution and display, owned by the root adapter and injected here. */
export type ResolveTierDisplay = (
  tier: string,
  intrinsicOrigin: string,
  dimoutIntent: DimoutIntent,
) => Display;

/**
 * Write the one machine-readable line for a preview, successful or not. The
 * pure report module builds and serializes; the adapter owns this stderr effect.
 */
function emitPreviewReport(report: BifrostPreviewReport): void {
  console.error(`${BIFROST_JSON_PREFIX}${serializePreviewReport(report)}`);
}

function emitTrace(summary: RouteDecisionSummary, classifierReady: boolean): void {
  console.error(`${BIFROST_JSON_PREFIX}${JSON.stringify(buildTracePreview(summary, classifierReady))}`);
}

function traceSummaryForOutcome(outcome: "usage" | "config_invalid"): RouteDecisionSummary {
  return {
    version: 1,
    kind: "route-decision",
    outcome,
    error: outcome,
    classification: { source: "unclassified" },
  };
}

/** `--trace` output for a summary: JSON goes to stderr, text to the host. */
async function emitTraceOnly(
  ctx: ExtensionContext,
  summary: RouteDecisionSummary,
  json: boolean,
  classifierReady: boolean,
): Promise<void> {
  if (json) emitTrace(summary, classifierReady);
  else await uiResult(ctx, "Bifrost route trace", renderTracePreview(buildTracePreview(summary, classifierReady)));
}

function hasInvalidRoutingConfig(state: PreviewState): boolean {
  return (
    state.tierPolicyValid === false ||
    state.economicPolicyValid === false ||
    state.reliabilityV2ConfigValid === false ||
    state.affinityConfigValid === false
  );
}

/** The config/session snapshot the dimout decision was taken against is still current. */
function dimoutSnapshotCurrent(
  state: PreviewState,
  config: BifrostConfig,
  generation: number | undefined,
  ctx: ExtensionContext,
): boolean {
  return (
    state.config === config &&
    state.configGeneration === generation &&
    state.enabled &&
    !state.pinned &&
    ctx.signal?.aborted !== true
  );
}

function previewDimoutIntent(
  state: PreviewState,
  config: BifrostConfig,
  generation: number | undefined,
  classification: ClassificationResult,
  ctx: ExtensionContext,
): DimoutIntent {
  if (state.isBootstrapSelectionActive?.(ctx) === true) return "bypass";
  if (!dimoutSnapshotCurrent(state, config, generation, ctx)) return "bypass";
  return classification.kind === "classified" &&
    classification.source !== "inline" &&
    Object.hasOwn(config.models ?? {}, classification.tier)
    ? "automatic_classified_tier"
    : "bypass";
}

async function classifyPreviewInput(
  state: PreviewState,
  ctx: ExtensionContext,
  prompt: string,
  offline?: true,
): Promise<ClassificationResult> {
  const forcedTier =
    state.dimoutPolicy && parseInlineOverride(prompt, state.config.models).forcedTier;
  return forcedTier !== undefined && forcedTier !== ""
    ? { kind: "classified", tier: forcedTier, source: "inline" }
    : state.classifyForSession(ctx, prompt, ctx.signal, offline === undefined ? {} : { offline });
}

/** An unclassified prompt: emit the failure line or the trace, then warn. */
async function reportUnclassified(
  ctx: ExtensionContext,
  prompt: string,
  classification: Extract<ClassificationResult, { kind: "unclassified" }>,
  flags: PreviewFlags,
  classifierReady: boolean,
): Promise<void> {
  if (flags.trace) {
    await emitTraceOnly(ctx, buildRouteDecisionSummary(classification), flags.json, classifierReady);
    return;
  }
  const failure = buildPreviewFailure(prompt, "unclassified", classification.classifierAttempt);
  if (flags.json) {
    emitPreviewReport(failure);
  } else if (classification.classifierAttempt) {
    await uiResult(ctx, "Bifrost preview", renderPreviewFailureReport(failure));
  }
  log(ctx, "no tier matched", "warning");
}

/** Without a prompt, a machine caller still gets its line; the host gets usage text. */
function reportMissingPrompt(ctx: ExtensionContext, flags: PreviewFlags, classifierReady: boolean): void {
  // A consumer that scans for the marker needs a parseable outcome even when
  // there is nothing to route.
  if (flags.json && flags.trace) emitTrace(traceSummaryForOutcome("usage"), classifierReady);
  else if (flags.json) emitPreviewReport(buildPreviewFailure(flags.prompt, "usage"));
  const modifiers = `${flags.offline ? "--offline " : ""}${flags.trace ? "--trace " : ""}`;
  log(ctx, `usage: /bifrost preview ${modifiers}${flags.json ? "--json " : ""}<prompt>`, "warning");
}

async function reportInvalidConfig(
  ctx: ExtensionContext,
  flags: PreviewFlags,
): Promise<void> {
  if (flags.trace) await emitTraceOnly(ctx, traceSummaryForOutcome("config_invalid"), flags.json, false);
  else if (flags.json) emitPreviewReport(buildPreviewFailure(flags.prompt, "config_invalid"));
  log(
    ctx,
    "Preview is unavailable because a configuration source is invalid. Run /bifrost validate and repair the reported source.",
    "error",
  );
}

/** Drop explicitly-undefined optional maps so the resolution options stay exact. */
function tierResolutionConfig(config: BifrostConfig): Parameters<typeof buildTierResolutionOptions>[1] {
  const { models, categoryStrategies, ...rest } = config;
  return {
    ...rest,
    ...(models !== undefined ? { models } : {}),
    ...(categoryStrategies !== undefined ? { categoryStrategies } : {}),
  };
}

/** Resolve the tier, then emit trace or the standard report. */
async function reportClassified(
  ctx: ExtensionContext,
  state: PreviewState,
  prompt: string,
  classification: Exclude<ClassificationResult, { kind: "unclassified" }>,
  flags: PreviewFlags,
  classifierReady: boolean,
  resolveTierDisplay: ResolveTierDisplay,
  dimoutIntent: DimoutIntent,
): Promise<void> {
  const display = resolveTierDisplay(
    classification.tier,
    classification.kind === "classified" && classification.source === "inline"
      ? "explicit_tier"
      : "automatic",
    dimoutIntent,
  );
  if (flags.trace) {
    const options = buildTierResolutionOptions(classification.tier, tierResolutionConfig(state.config));
    const summary = buildRouteDecisionSummary(classification, { resolution: display.resolution, options });
    await emitTraceOnly(ctx, summary, flags.json, classifierReady);
    return;
  }
  const report = buildPreviewReport({ prompt, classification, display });
  if (flags.json) {
    emitPreviewReport(report);
    return;
  }
  await uiResult(ctx, "Bifrost preview", renderPreviewReport(report));
}

export async function handlePreview(
  args: string,
  ctx: ExtensionContext,
  state: PreviewState,
  resolveTierDisplay: ResolveTierDisplay,
): Promise<void> {
  const flags = parsePreviewArgs(args, PREVIEW_SUB);
  const classifierReady = classifierEnablementFor(state, ctx).enabled && flags.offline !== true;
  if (!flags.prompt) return reportMissingPrompt(ctx, flags, classifierReady);

  clearBifrostWidgets(ctx);
  if (hasInvalidRoutingConfig(state)) return reportInvalidConfig(ctx, flags);
  if (flags.trace && classifierReady) {
    log(ctx, "Preview may send the prompt to the configured classifier", "warning");
  }

  // Snapshot after the status/busy calls, as the former inline handler did.
  setBifrostStatus(ctx, "previewing prompt...", "accent");
  uiBusy(ctx, "Classifying preview prompt...");
  const config = state.config;
  const generation = state.configGeneration;
  let classification: ClassificationResult;
  try {
    classification = await classifyPreviewInput(state, ctx, flags.prompt, flags.offline);
  } finally {
    uiDone(ctx);
    syncBifrostModeStatus(ctx, state);
  }
  if (classification.kind === "unclassified") {
    return reportUnclassified(ctx, flags.prompt, classification, flags, classifierReady);
  }
  await reportClassified(
    ctx,
    state,
    flags.prompt,
    classification,
    flags,
    classifierReady,
    resolveTierDisplay,
    previewDimoutIntent(state, config, generation, classification, ctx),
  );
}
