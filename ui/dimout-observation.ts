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

/** Stable reason codes stay in inspection; user-facing text belongs here. */
const REASON_TEXT: Readonly<Record<string, string>> = {
  "allowance.scope_unsupported": "Automatic acquisition is unsupported for this scope. Ask your agent to configure manual allowance facts.",
  "allowance.unsupported_provider": "Automatic acquisition is unsupported for this scope. Ask your agent to configure manual allowance facts.",
  "allowance.unsupported_host": "Automatic acquisition is unsupported on this host. Ask your agent to configure manual allowance facts.",
  "allowance.unsupported_binding": "Automatic acquisition is unsupported for this binding. Ask your agent to configure manual allowance facts.",
  "allowance.scope_mixed_consumers": "Automatic acquisition requires Dimout-only Economics. Use manual allowance facts.",
  "allowance.scope_explicit_source_order": "The configured source order excludes automatic acquisition. Use manual allowance facts.",
  "allowance.scope_source_capacity": "No space for an automatic allowance source. Ask your agent to check the configuration.",
  "allowance.scope_observer_fault": "Allowance acquisition failed. Check diagnostics or use manual allowance facts.",
  "allowance.observer_fault": "Allowance acquisition failed. Check diagnostics or use manual allowance facts.",
  "allowance.sample_expired": "Allowance evidence expired. A fresh reading is required.",
  "stale_fact": "Allowance evidence expired. A fresh reading is required.",
  "allowance.metadata_unavailable": "No usable allowance metadata in the last response. Waiting for fresh evidence.",
  "allowance.attribution_unavailable": "Cannot verify the allowance response. Waiting for fresh evidence.",
  "allowance.publication_unavailable": "Allowance evidence was not accepted. Check diagnostics.",
  "missing_fact": "Waiting for usable allowance evidence.",
  "conflicting_fact": "Allowance facts conflict. Ask your agent to check the sources.",
  "insufficient_authority": "Allowance facts do not meet the configured authority.",
  "invalid_fact": "Allowance evidence is invalid. Ask your agent to check the facts.",
  "unsupported_fact": "Allowance evidence is unsupported. Check the configured scope.",
};

export function dimoutReasonText(reason: string): string {
  return Object.hasOwn(REASON_TEXT, reason) ? REASON_TEXT[reason]! : "Check allowance evidence in inspect.";
}

export function isActionableAcquisitionLimit(reason: string): boolean {
  return reason.startsWith("allowance.unsupported_") ||
    ["allowance.scope_unsupported", "allowance.scope_mixed_consumers", "allowance.scope_explicit_source_order", "allowance.scope_source_capacity"].includes(reason);
}

export function escapeDimoutId(value: string, max = 256): string {
  const bounded = value.length > max ? value.slice(0, max - 1) + "…" : value;
  // Escape rather than replace unsafe characters; distinct canonical IDs
  // must remain distinguishable in the bounded agent report.
  return bounded.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}


export function dimoutRuleLine(rule: { tier: string; state: string; reason: string; acquisitionReason?: string }): string {
  const cause = rule.reason === "missing_fact" ? rule.acquisitionReason ?? rule.reason : rule.reason;
  const detail = rule.state === "pressure" ? "Allowance pressure." : rule.state === "healthy" ? "Above threshold." : dimoutReasonText(cause);
  const extra = rule.acquisitionReason && cause !== rule.acquisitionReason ? ` Acquisition: ${dimoutReasonText(rule.acquisitionReason)}` : "";
  return `${escapeDimoutId(rule.tier)} · ${rule.state}: ${detail}${extra}`;
}
