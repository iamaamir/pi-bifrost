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
  const text = Object.hasOwn(REASON_TEXT, reason) ? REASON_TEXT[reason] : undefined;
  return text ?? "Check allowance evidence in inspect.";
}

export function escapeDimoutId(value: string, max = 256): string {
  const bounded = value.length > max ? value.slice(0, max - 1) + "…" : value;
  // Escape rather than replace unsafe characters; distinct canonical IDs
  // must remain distinguishable in the bounded agent report.
  return bounded.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) throw new TypeError("Expected a matched code point");
    return `\\u{${codePoint.toString(16)}}`;
  });
}

type DimoutRuleLineInput = {
  tier: string;
  state: string;
  reason: string;
  acquisitionReason?: string;
  threshold?: number;
  windowFacts?: readonly { windowId: string; remainingRatio: number }[];
  omittedWindowFacts?: number;
};

function acquisitionDetail(reason: string | undefined, cause: string): string {
  return reason !== undefined && reason !== "" && cause !== reason ? ` Acquisition: ${dimoutReasonText(reason)}` : "";
}

function ruleDetail(rule: DimoutRuleLineInput): string {
  const cause = rule.reason === "missing_fact" ? rule.acquisitionReason ?? rule.reason : rule.reason;
  let detail = dimoutReasonText(cause);
  if (rule.state === "pressure") detail = "Allowance pressure.";
  else if (rule.state === "healthy") detail = "Above threshold.";
  return `${detail}${acquisitionDetail(rule.acquisitionReason, cause)}`;
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 10_000) / 100}%`;
}

export function dimoutRuleLine(rule: DimoutRuleLineInput): string {
  const threshold = rule.threshold === undefined ? "" : ` Threshold: ${percent(rule.threshold)}.`;
  const readings = (rule.windowFacts ?? []).map(({ windowId, remainingRatio }) =>
    `${escapeDimoutId(windowId, 64)}=${percent(remainingRatio)}`).join(", ");
  const windows = readings ? ` Windows: ${readings}.` : "";
  const omitted = rule.omittedWindowFacts !== undefined && rule.omittedWindowFacts !== 0 && !Number.isNaN(rule.omittedWindowFacts)
    ? ` ${rule.omittedWindowFacts} more window(s) omitted.`
    : "";
  return `${escapeDimoutId(rule.tier)} · ${rule.state}: ${ruleDetail(rule)}${threshold}${windows}${omitted}`;
}
