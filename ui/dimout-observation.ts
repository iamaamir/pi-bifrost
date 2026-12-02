import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { DimoutObservationEvidence } from "../modules/dimout/projection.ts";
import { progressBar } from "./progress-bar.ts";

/** Use the same monotonic precision for remaining allowance and threshold. */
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
  const scope = widgetId(evidence.scopeRef, "scope: see agent");
  const window = widgetId(evidence.windowId, "window: see agent");
  const source = widgetId(evidence.sourceId, "see agent");
  const warningBar = progressBar({ fg: (color, text) => theme.fg(color === "accent" ? "warning" : "dim", text) },
    { value: evidence.ratio, max: 1, width: 12, label: `${allowancePercent(evidence.ratio)} left` });
  return [
    theme.fg("warning", theme.bold("! Dimout · Allowance pressure")) + theme.fg("muted", " · Observe"),
    theme.fg("muted", `${scope} · ${window} · ${allowancePercent(evidence.threshold)} threshold`),
    ...warningBar.render(36).map((line) => line.trimEnd()),
    `${alternativeCount} eligible alternative${alternativeCount === 1 ? "" : "s"}${omitted > 0 ? ` (${omitted} not listed; ask agent)` : ""}`,
    ...(alternatives.length ? [alternatives.slice(0, 2).join(" · ")] : []),
    ...(alternatives.length > 2 ? [alternatives.slice(2, 4).join(" · ")] : []),
    theme.fg("muted", `Source: ${source}/${evidence.authority} · Fresh at evaluation`),
    "Model selection unchanged.",
    'Ask your agent: "Preview protection for approval."',
  ];
}
