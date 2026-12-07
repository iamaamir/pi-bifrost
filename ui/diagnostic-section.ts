import type { Evidence } from "../modules/diagnostics/contracts.ts";
import type { ExpandableRow } from "./expandable-rows.ts";

/** Shared presentation only. Consumers supply evidence status and existing rows. */
export function diagnosticSection(row: ExpandableRow, status: Evidence["status"], readAt: number): ExpandableRow {
  const date = new Date(readAt);
  return {
    ...row,
    children: [
      ...(row.children ?? []),
      { id: row.id + "-evidence-status", label: "Evidence: " + status },
      { id: row.id + "-read-at", label: "Read at: " + (Number.isNaN(date.getTime()) ? "unknown" : date.toISOString()) },
    ],
  };
}
