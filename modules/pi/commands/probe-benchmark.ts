import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProbeResult } from "../../../probe.ts";
import type { PreviewTierDisplay } from "../../../ui/preview-report.ts";
import { REPORT_NONE, reportFooter, reportHeader, reportIndented, reportRow, reportRows } from "../../../ui/report-format.ts";
import { log as logNotice } from "../../../ui/notice.ts";
import { setBifrostStatus } from "../../../ux-status.ts";
import type { BifrostState } from "../state.ts";
import { clearBifrostWidgets, log, syncBifrostModeStatus, uiBusy, uiDone, uiOutput, uiResult } from "./host-ops.ts";

// Pi adapter handlers for the probe result rendering and /bifrost benchmark.
// They own the host effects (widgets, notices, result emission); probe transport
// stays in probe.ts and tier resolution stays with resolveTierDisplay in the
// root adapter, injected by the caller.

/** The state subset the benchmark handler reads. */
export type BenchmarkState = Pick<
  BifrostState,
  | "config"
  | "enabled"
  | "pinned"
  | "economicPolicyValid"
  | "dimoutPolicy"
  | "getClassifierEnablementForSession"
  | "getPipeline"
>;

/** Tier display, owned by the root adapter and injected here. */
export type BenchmarkTierDisplay = (
  tier: string,
) => PreviewTierDisplay;

/**
 * Same precondition as `parsePreviewArgs`: `args` carries the `benchmark`
 * subcommand word, which `BENCHMARK_SUB.length` characters are removed before
 * the default prompt is substituted.
 */
const BENCHMARK_SUB = "benchmark";

const DEFAULT_BENCHMARK_PROMPT =
  "Write a short Python function to reverse a string and explain it briefly.";

export function renderProbeResults(
  ctx: ExtensionContext,
  results: ProbeResult[],
  path: string,
  persisted: boolean,
): void {
  const ok = results.filter((r) => r.status === "ok");
  const errs = results.filter((r) => r.status === "error");
  const timeouts = results.filter((r) => r.status === "timeout");
  const skipped = results.filter((r) => r.status === "skipped");

  const lines = [
    reportHeader(`probe results (${results.length} models)`),
    ...reportRows(
      [
        ["  ok", String(ok.length)],
        ["  error", String(errs.length)],
        ["  timeout", String(timeouts.length)],
        ["  skipped", String(skipped.length)],
      ],
      { align: true },
    ),
    "",
  ];

  if (errs.length > 0) {
    lines.push("errors:");
    for (const e of errs.slice(0, 10)) {
      lines.push(reportIndented(`${e.provider}/${e.model} — error`));
    }
    if (errs.length > 10) lines.push(reportIndented(`... and ${errs.length - 10} more`));
  }

  if (timeouts.length > 0) {
    lines.push("timeouts:");
    for (const t of timeouts) {
      lines.push(reportIndented(`${t.provider}/${t.model}`));
    }
  }

  lines.push(
    "",
    persisted ? `full results → ${path}` : "Current probe results could not be saved.",
  );
  uiOutput(ctx, lines);

  renderProbeNotice(ctx, ok.length, results.length, path, persisted);
}

/** Rich notices are TUI-only; every other mode uses the plain command log. */
function usesNoticeEntry(ctx: ExtensionContext): boolean {
  return ctx.hasUI && ctx.mode === "tui";
}

function renderProbeNotice(
  ctx: ExtensionContext,
  okCount: number,
  total: number,
  path: string,
  persisted: boolean,
): void {
  if (okCount < total) {
    const message = persisted
      ? `${okCount}/${total} models responded. Check ${path} for details.`
      : `${okCount}/${total} models responded. Current probe results could not be saved.`;
    if (usesNoticeEntry(ctx)) logNotice(ctx, "Probe", message, "warning");
    else log(ctx, message, "warning");
    return;
  }
  if (okCount === 0) return;
  const message = persisted
    ? `All ${okCount} models responded successfully.`
    : `All ${okCount} models responded successfully. Current probe results could not be saved.`;
  if (usesNoticeEntry(ctx)) logNotice(ctx, "Probe", message, persisted ? "success" : "warning");
  else log(ctx, message, persisted ? "info" : "warning");
}

function tierLines(tierName: string, display: PreviewTierDisplay): string[] {
  const lines = [reportIndented(`${tierName} (${display.strategy} → ${display.selectedTier ?? REPORT_NONE}):`)];
  if (display.fallbackReason !== undefined && display.fallbackReason !== "") lines.push(reportIndented(`fallback: ${display.fallbackReason}`, 2));
  lines.push(...display.requestedCandidateLines.map((line) => reportIndented(line, 2)));
  if (
    display.fallbackCandidateLines.length > 0 &&
    display.defaultTier !== undefined && display.defaultTier !== "" &&
    display.defaultTier !== tierName
  ) {
    lines.push(reportIndented(`fallback candidates (${display.defaultTier}):`, 2));
    lines.push(...display.fallbackCandidateLines.map((line) => reportIndented(line, 2)));
  }
  return lines;
}

export async function handleBenchmark(
  args: string,
  ctx: ExtensionContext,
  state: BenchmarkState,
  resolveTierDisplay: BenchmarkTierDisplay,
): Promise<void> {
  const prompt = args.slice(BENCHMARK_SUB.length).trim() || DEFAULT_BENCHMARK_PROMPT;
  const categories = Object.keys(state.config.models ?? {});

  if (categories.length === 0) {
    log(ctx, "no categories configured; run /bifrost init first", "warning");
    return;
  }

  clearBifrostWidgets(ctx);
  setBifrostStatus(ctx, "benchmarking prompt...", "accent");
  uiBusy(ctx, "Classifying benchmark prompt...");
  let classification;
  try {
    classification = await state.getPipeline(ctx).classify(prompt);
  } finally {
    uiDone(ctx);
    syncBifrostModeStatus(ctx, state);
  }
  const tier = classification.kind !== "unclassified" ? classification.tier : undefined;
  const source = classification.kind === "classified" ? classification.source : "fallback";

  const lines = [
    reportHeader("benchmark"),
    reportRow("prompt", prompt),
    reportRow("tier", tier ?? REPORT_NONE),
    reportRow("source", source),
    "per-tier selection:",
  ];

  for (const tierName of categories) lines.push(...tierLines(tierName, resolveTierDisplay(tierName)));

  lines.push(reportFooter());
  await uiResult(ctx, "Bifrost benchmark", lines);
}
