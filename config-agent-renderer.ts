import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ConfigAgentToolResult } from "./config-agent.ts";

const MAX_COLLAPSED_WARNINGS = 3;
const MAX_COLLAPSED_CHANGES = 4;
const MAX_COLLAPSED_TIERS = 4;

type ResultRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ResultRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasCommonResultFields(result: ResultRecord): boolean {
  return typeof result.status === "string" && Array.isArray(result.notes)
    && result.notes.every((note) => typeof note === "string");
}

function isIssueList(value: unknown): boolean {
  return Array.isArray(value) && value.every((issue) => isRecord(issue)
    && (issue.severity === "error" || issue.severity === "warning") && typeof issue.message === "string");
}

function isChangeList(value: unknown): boolean {
  return Array.isArray(value) && value.every((change) => isRecord(change) && typeof change.field === "string");
}

function isInspectResult(result: ResultRecord): boolean {
  return Array.isArray(result.layers) && isIssueList(result.issues)
    && isRecord(result.routing) && typeof result.routing.enabled === "boolean";
}

function isInspectPathResult(result: ResultRecord): boolean {
  return typeof result.path === "string" && typeof result.state === "string"
    && isRecord(result.origin) && isRecord(result.value) && isRecord(result.runtime)
    && Array.isArray(result.overridden) && isIssueList(result.issues)
    && typeof result.omittedIssues === "number";
}

function isCheckResult(result: ResultRecord): boolean {
  return typeof result.source === "string" && typeof result.writeEligible === "boolean"
    && isChangeList(result.nestedChanges) && isIssueList(result.issues);
}

function isPreviewResult(result: ResultRecord): boolean {
  return typeof result.source === "string" && Array.isArray(result.tiers)
    && result.tiers.every((tier) => isRecord(tier) && typeof tier.tier === "string")
    && isIssueList(result.issues);
}

function isApplyResult(result: ResultRecord): boolean {
  return isChangeList(result.nestedChanges) && isIssueList(result.issues)
    && typeof result.applied === "boolean" && typeof result.reloaded === "boolean"
    && typeof result.verified === "boolean";
}

function isConfigAgentResult(value: unknown): value is ConfigAgentToolResult {
  if (!isRecord(value) || !hasCommonResultFields(value)) return false;
  switch (value.operation) {
    case "inspect": return isInspectResult(value);
    case "inspect-path": return isInspectPathResult(value);
    case "check": return isCheckResult(value);
    case "preview": return isPreviewResult(value);
    case "apply": return isApplyResult(value);
    default: return false;
  }
}

function singleLine(value: string): string {
  return value.replace(/\r\n|\r|\n/g, "\\n");
}

function sourceLabel(source: string | null | undefined): string | undefined {
  switch (source) {
    case "project": return "Project config";
    case "workspace": return "Workspace config";
    case "user": return "User config";
    default: return undefined;
  }
}

function changeLabel(change: { field: string }): string {
  return singleLine(change.field.replace(/^\//u, "").replaceAll("/", " · ")) || "Configuration";
}

function warningLines(result: ConfigAgentToolResult): string[] {
  const issues = "issues" in result ? result.issues : [];
  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  const warningNotes = "notes" in result
    ? result.notes.filter((note) => note.startsWith("Warning: ")).map((message) => ({ message }))
    : [];
  const rows = [
    ...errors.map((issue) => ({ marker: "✗", message: issue.message, error: true })),
    ...warnings.map((issue) => ({ marker: "!", message: issue.message, error: false })),
    ...warningNotes.map((issue) => ({ marker: "!", message: issue.message, error: false })),
  ];
  const shown = rows.slice(0, MAX_COLLAPSED_WARNINGS);
  const lines = shown.map(({ marker, message, error }) => `${marker} ${error ? "Error" : "Warning"}  ${singleLine(message)}`);
  if (rows.length > shown.length) lines.push(`! ${rows.length - shown.length} more warning/error(s); expand for details`);
  return lines;
}

type ConfigInspectResult = Extract<ConfigAgentToolResult, { operation: "inspect" }>;
type ConfigInspectPathResult = Extract<ConfigAgentToolResult, { operation: "inspect-path" }>;
type ConfigCheckResult = Extract<ConfigAgentToolResult, { operation: "check" }>;
type ConfigPreviewResult = Extract<ConfigAgentToolResult, { operation: "preview" }>;
type ConfigApplyResult = Extract<ConfigAgentToolResult, { operation: "apply" }>;

function inspectSummary(result: ConfigInspectResult): string[] {
  const lines = [result.status === "ok" ? "✓ Configuration inspected" : "! Configuration needs attention"];
  if (result.status === "ok") {
    lines.push(`  Bifrost       ${result.routing.enabled ? "Enabled" : "Disabled"}`);
    lines.push(`  Default tier  ${singleLine(result.routing.defaultTier ?? "Not set")}`);
    if (result.routing.strategy) lines.push(`  Strategy      ${result.routing.strategy}`);
    lines.push(`  Layers        ${result.layers.length} configuration sources`);
  }
  return lines;
}

function inspectPathOriginText(origin: ConfigInspectPathResult["origin"]): string {
  switch (origin.kind) {
    case "none": return "None";
    case "default": return "Default";
    case "layer": return `Layer ${origin.layer}`;
    case "mixed": return `Mixed (${origin.sources.join(", ")})`;
  }
}

function inspectPathSummary(result: ConfigInspectPathResult): string[] {
  const title = result.status === "ok"
    ? "✓ Configuration path inspected"
    : result.state === "unknown_path"
      ? "✗ Unknown configuration path"
      : "✗ Path inspection failed";
  const lines = [
    title,
    `  Path          ${singleLine(result.path || "(empty)")}`,
    `  State         ${result.state}`,
  ];
  if (result.status === "ok") {
    lines.push(`  Origin        ${inspectPathOriginText(result.origin)}`);
    lines.push(`  Runtime       ${result.runtime.availability === "available" ? "Available" : "Unavailable"}`);
  } else if (result.reason) {
    lines.push(`  Reason        ${singleLine(result.reason)}`);
  }
  return lines;
}

function checkSummary(result: ConfigCheckResult): string[] {
  const ready = result.status === "ok" && result.writeEligible;
  const lines = [ready ? "✓ Valid · ready to apply" : result.status === "ok" ? "✓ Valid · no write needed" : "✗ Check blocked"];
  lines.push(`  Scope         ${sourceLabel(result.source) ?? "Configuration"}`);
  const changes = result.nestedChanges;
  if (changes.length === 0) lines.push("  Changes       None");
  else {
    lines.push(`  Changes       ${changes.length} setting${changes.length === 1 ? "" : "s"}`);
    for (const change of changes.slice(0, MAX_COLLAPSED_CHANGES)) lines.push(`                ${changeLabel(change)}`);
    if (changes.length > MAX_COLLAPSED_CHANGES) lines.push(`                ${changes.length - MAX_COLLAPSED_CHANGES} more; expand for details`);
  }
  return lines;
}

function previewSummary(result: ConfigPreviewResult): string[] {
  const lines = [result.status === "ok" ? "✓ Offline preview complete" : "✗ Preview blocked"];
  lines.push(`  Scope         ${sourceLabel(result.source) ?? "Configuration"}`);
  lines.push("  Network       Disabled · no prompts sent");
  for (const tier of result.tiers.slice(0, MAX_COLLAPSED_TIERS)) {
    const selected = tier.selected ? ` → ${singleLine(tier.selectedTier ?? tier.tier)}: ${singleLine(tier.selected)}` : " → no model selected";
    lines.push(`  ${singleLine(tier.requestedTier ?? tier.tier)}${selected}`);
  }
  if (result.tiers.length > MAX_COLLAPSED_TIERS) lines.push(`  ${result.tiers.length - MAX_COLLAPSED_TIERS} more tier results; expand for details`);
  return lines;
}

function applyStatus(result: ConfigApplyResult): string {
  if (result.applied && result.reloaded && result.verified) return "✓ Saved, reloaded and verified";
  if (result.applied && result.reloaded) return "! Saved and reloaded; activation not verified";
  if (result.applied) return "! Saved, but not active";
  if (result.status === "stale") return "! Proposal is stale · nothing was written";
  if (result.status === "cancelled") return "! Apply cancelled · nothing was written";
  return result.status === "ok" ? "✓ No changes needed" : "✗ Apply did not complete";
}

function applyNextStep(result: ConfigApplyResult): string | undefined {
  if (result.applied && !result.reloaded) return "Run /bifrost reload and check for errors.";
  if (result.applied && !result.verified) return "Run /bifrost inspect to verify active configuration.";
  if (!result.applied && result.status === "stale") return "Run check again, then apply the fresh proposal.";
  if (!result.applied && result.status === "cancelled") return "Nothing changed; apply again only if still wanted.";
  return undefined;
}

function applySummary(result: ConfigApplyResult): string[] {
  const lines = [applyStatus(result)];
  const source = sourceLabel(result.source);
  if (source) lines.push(`  Scope         ${source}`);
  const changes = result.nestedChanges;
  if (changes.length > 0) lines.push(`  Changes       ${changes.length} setting${changes.length === 1 ? "" : "s"}`);
  for (const change of changes.slice(0, MAX_COLLAPSED_CHANGES)) lines.push(`                ${changeLabel(change)}`);
  if (changes.length > MAX_COLLAPSED_CHANGES) lines.push(`                ${changes.length - MAX_COLLAPSED_CHANGES} more; expand for details`);
  const nextStep = applyNextStep(result);
  if (nextStep) lines.push(`  Next          ${nextStep}`);
  return lines;
}

function operationSummary(result: ConfigAgentToolResult): string[] {
  switch (result.operation) {
    case "inspect": return inspectSummary(result);
    case "inspect-path": return inspectPathSummary(result);
    case "check": return checkSummary(result);
    case "preview": return previewSummary(result);
    case "apply": return applySummary(result);
  }
}

function resultSummary(result: ConfigAgentToolResult): string[] {
  const lines = [...operationSummary(result), ...warningLines(result)];
  const visibleNotes = result.notes.filter((note) => !note.startsWith("Warning: "));
  for (const note of visibleNotes.slice(0, 2)) lines.push(`  Note          ${singleLine(note)}`);
  if (visibleNotes.length > 2) lines.push(`  ${visibleNotes.length - 2} more notes; expand for details`);
  lines.push("", "Expand for full report");
  return lines;
}

export function configAgentResultSummary(details: unknown): string[] | undefined {
  return isConfigAgentResult(details) ? resultSummary(details) : undefined;
}

type ResultRenderer = NonNullable<ToolDefinition["renderResult"]>;
type ResultTheme = Parameters<ResultRenderer>[2];

function outputLines(input: {
  text: string;
  summary: string[] | undefined;
  expanded: boolean;
  partial: boolean;
  isError: boolean;
}): string[] {
  if (input.partial) return ["Bifrost config · working…"];
  if (input.expanded || !input.summary) {
    if (input.text) return input.text.split("\n");
    return [input.isError ? "Tool failed" : "No report available"];
  }
  return input.summary;
}

function styleOutputLine(input: {
  line: string;
  index: number;
  partial: boolean;
  isError: boolean;
  theme: ResultTheme;
}): string {
  const { line, index, partial, isError, theme } = input;
  if (index === 0 && !partial) return theme.fg(isError ? "error" : "accent", theme.bold(line));
  if (line.startsWith("✓")) return theme.fg("success", line);
  if (line.startsWith("✗")) return theme.fg("error", line);
  if (line.startsWith("!")) return theme.fg("warning", line);
  if (line.startsWith("Expand for")) return theme.fg("muted", line);
  return line;
}

export const renderConfigAgentResult: ResultRenderer = (result, options, theme) => {
  const text = result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const summary = configAgentResultSummary(result.details);
  const lines = outputLines({
    text,
    summary,
    expanded: options.expanded,
    partial: options.isPartial === true,
    isError: result.isError === true,
  });
  const container = new Container();
  container.addChild(new Spacer(1));
  container.addChild(new Text(lines.map((line, index) => styleOutputLine({
    line, index, partial: options.isPartial === true, isError: result.isError === true, theme,
  })).join("\n"), 0, 0));
  return container;
};
