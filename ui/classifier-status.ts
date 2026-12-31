import type { ClassifierBackend } from "../classifier-backends.ts";
import type { ClassifierEnablement, ClassifierReadiness } from "../runtime-state.ts";
import type { SummaryBlock, SummaryPanelContent } from "./summary-panel.ts";
import type { Evidence } from "../modules/diagnostics/contracts.ts";

/** Effective direct-classifier transport, already resolved by the handler. */
export interface ClassifierBackendFacts {
  readonly name: ClassifierBackend;
  readonly auto: boolean;
  /** Detection reason, or "explicit config"; only shown when `auto`. */
  readonly reason: string;
  readonly model?: string;
  readonly endpoint?: string;
  readonly method?: string;
  readonly minConfidence?: number;
  readonly credential?: string;
  readonly fallback?: string;
  readonly fallbackModel?: string;
}

/** Persisted aggregates; absent for backends that keep no metrics. */
export interface ClassifierActivityFacts {
  readonly observations: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly averageLatencyMs?: number;
  /** Transport attempts behind the average; a fallback can make it exceed observations. */
  readonly attempts?: number;
}

/** Everything the status command knows before presentation decides layout. */
export interface ClassifierStatusFacts {
  /** Passed through from the runtime rather than copied field by field. */
  readonly enablement: ClassifierEnablement;
  /** Why configured state takes precedence; present with a legacy conflict. */
  readonly conflictNote?: string;
  readonly configured: boolean;
  readonly readiness: ClassifierReadiness;
  readonly backend: ClassifierBackendFacts;
  readonly contextEvidence?: readonly Evidence[];
  readonly errors?: readonly string[];
  readonly activity?: ClassifierActivityFacts;
}

function onOff(value: boolean): string {
  return value ? "On" : "Off";
}

/** A row appears only when its value exists, so callers list settings declaratively. */
function row(label: string, value: string | undefined): SummaryBlock[] {
  return value ? [{ kind: "row", label, value }] : [];
}

function statusValue(facts: ClassifierStatusFacts): string {
  return `${onOff(facts.enablement.enabled)} · ${facts.readiness} (${facts.enablement.source})`;
}

function backendLabel(backend: ClassifierBackendFacts): string {
  return backend.auto ? `auto: ${backend.name} (${backend.reason})` : backend.name;
}

function outcomeSummary(outcomes: Readonly<Record<string, number>>): string {
  const entries = Object.entries(outcomes).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? entries.map(([outcome, count]) => `${outcome} ${count}`).join(" · ") : "none recorded";
}

/** Label the sample size, so the average cannot read as one observation. */
function averageLatency(activity: ClassifierActivityFacts): string | undefined {
  if (activity.averageLatencyMs === undefined) return undefined;
  const { attempts } = activity;
  return attempts ? `${activity.averageLatencyMs} ms (${attempts} ${attempts === 1 ? "attempt" : "attempts"})` : `${activity.averageLatencyMs} ms`;
}

function activityBlocks(activity: ClassifierActivityFacts | undefined): SummaryBlock[] {
  if (!activity) return [];
  return [
    ...row("Activity", `${activity.observations} observations (persisted aggregate)`),
    ...row("Outcomes", outcomeSummary(activity.outcomes)),
    ...row("Average latency", averageLatency(activity)),
  ];
}

const historyReasons: Readonly<Record<string, string>> = {
  recipient_inactive: "select a supported classifier",
  routing_inactive: "run /bifrost on and /bifrost unpin, then select Auto or use interactive physical TUI",
  physical_model: "select Auto or use interactive physical TUI",
  child_agent: "not used by child agents",
  classifier_inactive: "enable classification",
  classifier_config_invalid: "fix classifier configuration and reload",
  typesafe_credential_missing: "sign in to TypeSafe or set its API key",
  native_recipient_floating: "select a native classifier model",
  native_api_not_observed: "complete an Auto user turn; interactive physical TUI also eligible",
  native_api_unsupported: "select a supported native classifier",
  native_adapter_unqualified: "select a qualified native adapter",
  session_not_observed: "start an Auto user turn; interactive physical TUI also eligible",
  input_provenance_ambiguous: "prompt-only for this Pi session; restart Pi to restore physical history",
};

function unavailableHistory(current: Evidence | undefined): string {
  const reason = historyReasons[current?.reason ?? "session_not_observed"] ?? "check classifier settings";
  if (current?.facts?.availability === "inactive") return "Configured on; inactive: " + reason;
  return (current?.facts?.configured === true ? "Configured on; not yet observed: " : "Unknown: ") + reason;
}

function floatingRecipientHistory(current: Evidence | undefined): string {
  const reason = historyReasons[current?.reason ?? "session_not_observed"] ?? "check classifier settings";
  return (current?.facts?.configured === true ? "Configured on; floating recipient: " : "Floating recipient: ") + reason;
}

export function historySummary(current: Evidence | undefined): string {
  const availability = current?.facts?.availability;
  if (availability === "off") return "Off (prompt only)";
  if (availability === "eligible") {
    const limit = current?.facts?.maxExchanges ?? 3;
    const observation = current?.reason === "native_api_last_observed" ? "; last observed adapter" : "";
    const scope = ["Auto", "physical routing"][Number(current?.facts?.scope === "eligible_physical")];
    return `Eligible on ${scope} (up to ${limit} settled exchanges${observation})`;
  }
  if (current?.reason === "native_recipient_floating") return floatingRecipientHistory(current);
  return unavailableHistory(current);
}

function blockedHistory(facts: NonNullable<Evidence["facts"]>): string {
  if (facts.delegatedHistory === "included") return "History delegated; later send blocked";
  return facts.history === "captured" ? "History captured; send blocked" : "Send blocked";
}

function historyUse(facts: NonNullable<Evidence["facts"]>): string {
  if (facts.guard === "blocked") return blockedHistory(facts);
  if (facts.delegatedHistory === "included") return "History delegated";
  if (facts.delegatedHistory === "prompt-only") return "Prompt only delegated";
  if (facts.history === "captured") return "History captured; send unobserved";
  if (facts.history === "omitted") return "History omitted; send unobserved";
  return "Not observed";
}

export function lastHistorySummary(last: Evidence | undefined): string {
  const facts = last?.facts;
  if (!facts) return "Not observed";
  const freshness = facts.freshness === "current" ? "" : "Historical: ";
  const outcome = typeof facts.outcome === "string" ? "; classifier " + facts.outcome.replaceAll("_", " ") : "";
  return freshness + historyUse(facts) + outcome;
}

function contextBlocks(evidence: readonly Evidence[] | undefined): SummaryBlock[] {
  const current = evidence?.find(item => item.source === "classifier_context");
  const last = evidence?.find(item => item.source === "classifier_context_last");
  if (!current) return [];
  const witness = current.facts?.witness;
  return [
    ...row("History", historySummary(current)),
    ...row("Previous exchange", witness === "settled" ? "Settled" : "Not ready"),
    ...row("Last decision", lastHistorySummary(last)),
    ...lastContextDetails(last),
  ];
}

function lastContextDetails(last: Evidence | undefined): SummaryBlock[] {
  const facts = last?.facts;
  if (!facts) return [];
  return [
    ...row("Last recipient", [facts.model, facts.nativeApi].filter(Boolean).join(" · ")),
    ...row("Last classification", [facts.classification, facts.classificationBackend].filter(Boolean).join(" · ")),
  ];
}

function diagnosticBlocks(facts: ClassifierStatusFacts): SummaryBlock[] {
  const blocks: SummaryBlock[] = [];
  const conflict = facts.enablement.legacyConflict;
  if (conflict) {
    blocks.push({
      kind: "message",
      tone: "warning",
      text: `Legacy saved classifierEnabled=${conflict.saved} conflicts with configured=${conflict.configured}${facts.conflictNote ? `; ${facts.conflictNote}` : ""}`,
    });
  }
  if (facts.enablement.runtimeStateIssue) {
    blocks.push({
      kind: "message",
      tone: "error",
      text: `Classification is paused because .pi/bifrost-state.json is unreadable or invalid (${facts.enablement.runtimeStateIssue}). Repair it as a JSON object with boolean enabled and classifierEnabled fields if present, then run /bifrost reload.`,
    });
  }
  for (const error of facts.errors ?? []) blocks.push({ kind: "message", tone: "error", text: error });
  return blocks;
}

/**
 * Build the classifier status panel. Rows are declarative: a new classifier
 * setting becomes one `kind: "row"` entry, and absent fields simply omit their
 * row, so the panel and headless text never drift apart.
 */
export function classifierStatusPanel(facts: ClassifierStatusFacts): SummaryPanelContent {
  const { backend } = facts;
  const settings: SummaryBlock[] = [
    { kind: "row", label: "Configured", value: onOff(facts.configured) },
    { kind: "row", label: "Backend", value: backendLabel(backend) },
    ...row("Model", backend.model),
    ...row("Endpoint", backend.endpoint),
    ...row("Method", backend.method),
    ...row("Minimum confidence", backend.minConfidence === undefined ? undefined : String(backend.minConfidence)),
    ...row("Credential", backend.credential),
    ...row("Fallback", backend.fallback),
    ...row("Fallback model", backend.fallbackModel),
  ];
  const activity = activityBlocks(facts.activity);
  return {
    title: "Bifrost · classifier status",
    blocks: [
      { kind: "row", label: "Status", value: statusValue(facts) },
      ...diagnosticBlocks(facts),
      { kind: "spacing" },
      ...settings,
      ...contextBlocks(facts.contextEvidence),
      ...(activity.length ? [{ kind: "spacing" } as const, ...activity] : []),
    ],
  };
}
