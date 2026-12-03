import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { DimoutObservationEvidence } from "../modules/dimout/projection.ts";
import { progressBar } from "./progress-bar.ts";

/** Keep small positive allowances distinct from zero. */
function allowancePercent(ratio: number): string {
  const percent = ratio * 100;
  if (percent > 0 && percent < 0.01) return "<0.01%";
  return `${Number(percent.toFixed(2))}%`;
}

function widgetId(value: string, fallback: string): string {
  return /^[A-Za-z0-9._:/-]{1,24}$/.test(value) ? value : fallback;
}

export function dimoutWidgetLines(
  theme: ExtensionUIContext["theme"],
  evidence: DimoutObservationEvidence,
  alternativeIds: readonly string[],
  alternativeCount: number,
): string[] {
  // Show only complete, safe identifiers. Exact escaped IDs remain in inspect.
  const alternatives = alternativeIds.filter((id) => /^[A-Za-z0-9._:/-]{1,24}$/.test(id));
  const omitted = alternativeCount - alternatives.length;
  const window = widgetId(evidence.windowId, "window: see agent");
  const warningBar = progressBar({ fg: (color, text) => theme.fg(color === "accent" ? "warning" : "dim", text) },
    { value: evidence.ratio, max: 1, width: 12, label: `${allowancePercent(evidence.ratio)} left · ${window}` });
  return [
    theme.fg("warning", theme.bold("! Bifrost · Allowance pressure")),
    ...warningBar.render(60).map((line) => line.trimEnd()),
    theme.fg("muted", `Alternatives (${alternativeCount}): ${alternatives.join(" · ") || "see agent"}${omitted > 0 ? ` (${omitted} not listed; ask agent)` : ""}`),
    "Dimout did not change selection. Ask your agent to preview protection for approval.",
  ];
}
