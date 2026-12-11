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

export function escapeDimoutId(value: string, max = 256): string {
  const bounded = value.length > max ? value.slice(0, max - 1) + "…" : value;
  // Escape rather than replace unsafe characters; distinct canonical IDs
  // must remain distinguishable in the bounded agent report.
  return bounded.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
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

export function dimoutRuleLine(rule: DimoutRuleLineInput): string {
  return `${escapeDimoutId(rule.tier)} · ${rule.state}: ${ruleDetail(rule)}${thresholdText(rule.threshold)}${windowFactsText(rule.windowFacts)}${omittedWindowText(rule.omittedWindowFacts)}`;
}

function ruleDetail(rule: DimoutRuleLineInput): string {
  const cause = rule.reason === "missing_fact" ? rule.acquisitionReason ?? rule.reason : rule.reason;
  const detail = rule.state === "pressure" ? "Allowance pressure." : rule.state === "healthy" ? "Above threshold." : dimoutReasonText(cause);
  const extra = rule.acquisitionReason && cause !== rule.acquisitionReason ? ` Acquisition: ${dimoutReasonText(rule.acquisitionReason)}` : "";
  return `${detail}${extra}`;
}

function thresholdText(threshold?: number): string {
  return threshold === undefined ? "" : ` Threshold: ${percent(threshold)}.`;
}

function windowFactsText(facts: DimoutRuleLineInput["windowFacts"]): string {
  const readings = (facts ?? []).map(({ windowId, remainingRatio }) => `${escapeDimoutId(windowId, 64)}=${percent(remainingRatio)}`).join(", ");
  return readings ? ` Windows: ${readings}.` : "";
}

function omittedWindowText(omitted?: number): string {
  return omitted ? ` ${omitted} more window(s) omitted.` : "";
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 10_000) / 100}%`;
}
