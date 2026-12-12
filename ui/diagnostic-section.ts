import type { Evidence } from "../modules/diagnostics/contracts.ts";
import type { ExpandableRow } from "./expandable-rows.ts";

export interface DiagnosticSectionInput {
  readonly row: ExpandableRow;
  readonly evidence: Evidence;
  readonly domainState?: string;
  readonly observedAt: number;
}

function timestamp(value: number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}

function appendOptionalRow(children: ExpandableRow[], id: string, label: string, value: string | undefined): void {
  if (value !== undefined && value !== "") children.push({ id, label: label + value });
}

/** Shared presentation only. Status, source, state and limitation come from domain-owned evidence. */
export function diagnosticSection(input: DiagnosticSectionInput): ExpandableRow {
  const { row, evidence, domainState, observedAt } = input;
  const children = [...(row.children ?? []),
    { id: row.id + "-evidence-status", label: "Evidence: " + evidence.status },
    { id: row.id + "-evidence-source", label: "Source: " + evidence.source }];
  appendOptionalRow(children, row.id + "-domain-state", "State: ", domainState);
  appendOptionalRow(children, row.id + "-evidence-reason", "Reason: ", evidence.reason);
  if (evidence.sourceObservedAt !== undefined) children.push({ id: row.id + "-source-observed", label: "Source observed: " + timestamp(evidence.sourceObservedAt) });
  children.push({ id: row.id + "-read-at", label: "Read at: " + timestamp(observedAt) });
  return { ...row, children };
}
