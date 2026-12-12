import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, sliceByColumn } from "@earendil-works/pi-tui";
import { ExpandableRows, type ExpandableRow } from "./expandable-rows.ts";
import type { CostReportData, CostTotals } from "../cost-report.ts";
import { wrapApprovalLines } from "../config-approval.ts";
import { hasText } from "./report-format.ts";
import { renderPanel } from "./panel.ts";

type CostTheme = Pick<ExtensionContext["ui"]["theme"], "fg">;

function cost(usage: CostTotals): string {
  if (!usage.count || usage.count === usage.unknownCost) return "unavailable";
  const known = `$${usage.cost.toFixed(6)}`;
  return usage.unknownCost ? `${known} known + unknown (${usage.unknownCost} unpriced)` : known;
}

function summary(usage: CostTotals, malformed = 0): string {
  return `${cost(usage)}${malformed ? " + unknown" : ""}${usage.incomplete ? " · partial" : ""}`;
}

function details(id: string, usage: CostTotals): ExpandableRow[] {
  const suffix = usage.usageValid ? "" : " (partial)";
  return [
    { id: `${id}-records`, label: `${usage.count} records${usage.unknownCost ? ` · ${usage.unknownCost} cost unavailable` : ""}` },
    { id: `${id}-input`, label: `Input ${usage.input.toLocaleString()} · Output ${usage.output.toLocaleString()}${suffix}` },
    { id: `${id}-cache`, label: `Provider cache read ${usage.cacheRead.toLocaleString()} · write ${usage.cacheWrite.toLocaleString()}${suffix}` },
  ];
}

function modelRow(id: string, model: string, usage: CostTotals): ExpandableRow {
  return { id, label: model, detail: cost(usage), children: details(id, usage) };
}

function about(): ExpandableRow {
  return { id: "about", label: "About these numbers", children: [
    { id: "about-scope", label: "Requests follow user messages. Some activity can fall outside them." },
    { id: "about-history", label: "History can include copied forks and other branches." },
    { id: "about-estimate", label: "Costs are estimates, not bills. Zero does not prove usage is free." },
    { id: "about-routing", label: "Routing reasons are unavailable. Classifier and probe costs can be missing." },
    { id: "about-savings", label: "Savings are unknown without a baseline." },
  ] };
}

function requestRows(data: CostReportData): ExpandableRow[] {
  const groups = data.activeBranch.groups.map((group, index) => {
    const id = `request-${index}`;
    return { id, label: `Request ${index + 1}* · ${group.totals.count} records`, detail: cost(group.totals), children: group.responses.map((response, n) => modelRow(`${id}-model-${n}`, response.model, response.usage)) };
  }).reverse();
  const rows: ExpandableRow[] = [...groups];
  if (data.unassigned.count) rows.push(modelRow("unassigned", "Unassigned assistant usage", data.unassigned));
  rows.push(...data.activeBranch.auxiliary.map(({ label, usage }, n) => modelRow(`other-${n}`, `Other: ${label}`, usage)));
  rows.push(about());
  return rows;
}

function modelRows(data: CostReportData): ExpandableRow[] {
  return [...data.activeBranch.responses.map(({ model, usage }, n) => modelRow(`model-${n}`, model, usage)),
    ...data.activeBranch.auxiliary.map(({ label, usage }, n) => modelRow(`other-${n}`, `Other: ${label}`, usage)), about()];
}

export function formatCostText(data: CostReportData): string[] {
  const lines = ["Session usage · Pi-recorded estimates", `Current branch: ${summary(data.activeBranch.totals, data.activeBranch.malformed)}`, `All retained: ${summary(data.allRetained.totals)}`, "", "Requests (derived from user-message boundaries)"];
  const append = (rows: readonly ExpandableRow[], depth = 0) => {
    for (const row of rows) {
      lines.push(`${"  ".repeat(depth)}${row.label}${hasText(row.detail) ? ` · ${row.detail}` : ""}`);
      if (row.children) append(row.children, depth + 1);
    }
  };
  append(requestRows(data).filter((row) => row.id !== "about"));
  lines.push("", "Models (current branch)");
  append(data.activeBranch.responses.map(({ model, usage }, n) => modelRow(`model-${n}`, model, usage)));
  lines.push("");
  append([about()]);
  return lines;
}

export class CostView {
  private view: "requests" | "models" = "requests";
  private readonly requests: ExpandableRows;
  private readonly models: ExpandableRows;
  private readonly data: CostReportData;
  private readonly size: () => { columns: number; rows: number };
  private readonly theme: CostTheme;
  private readonly done: () => void;
  private readonly requestRender: () => void;
  private bodyHeight = 1;

  constructor(data: CostReportData, size: () => { columns: number; rows: number }, theme: CostTheme, done: () => void, requestRender: () => void) {
    this.data = data; this.size = size; this.theme = theme; this.done = done; this.requestRender = requestRender;
    const available = () => ({ ...this.size(), rows: this.bodyHeight + 2 });
    this.requests = new ExpandableRows(requestRows(data), theme, available, () => {}, requestRender);
    this.models = new ExpandableRows(modelRows(data), theme, available, () => {}, requestRender);
  }

  invalidate(): void { this.requests.invalidate(); this.models.invalidate(); }

  render(width: number): string[] {
    const contentWidth = Math.max(0, width - 4);
    return renderPanel(this.renderContent(contentWidth), width, this.theme);
  }

  private renderContent(width: number): string[] {
    const fit = (text: string) => sliceByColumn(text, 0, Math.max(0, width), true);
    if (width < 20 || this.size().rows < 9) return [fit("Resize terminal · Esc closes")];
    const selected = this.view === "requests" ? this.requests : this.models;
    const header = ["Session usage · Pi-recorded estimates", `Current branch  ${summary(this.data.activeBranch.totals, this.data.activeBranch.malformed)}`, `All retained    ${summary(this.data.allRetained.totals)}`, this.view === "requests" ? "[Requests]  Models" : " Requests  [Models]"].flatMap((line) => wrapApprovalLines(line, width));
    const footer = wrapApprovalLines("↑↓ move · Enter expand · Tab view · Esc close", width);
    this.bodyHeight = Math.floor(this.size().rows * 0.8) - header.length - footer.length - 4;
    if (this.bodyHeight < 1) return [fit("Resize terminal · Esc closes")];
    return [...header.map((line, index) => index === 0 ? this.theme.fg("accent", line) : line), ...selected.render(width), ...footer];
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { this.done(); return; }
    if (matchesKey(data, "tab")) { this.view = this.view === "requests" ? "models" : "requests"; this.requestRender(); return; }
    (this.view === "requests" ? this.requests : this.models).handleInput(data);
  }
}

export async function showCostView(ctx: ExtensionContext, data: CostReportData): Promise<boolean> {
  if (!ctx.hasUI || ctx.mode !== "tui") return false;
  await ctx.ui.custom<undefined>((tui, theme, _keys, done) => new CostView(data, () => tui.terminal, theme, () => done(undefined), () => tui.requestRender()),
    { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "top-center", margin: 1 } });
  return true;
}
