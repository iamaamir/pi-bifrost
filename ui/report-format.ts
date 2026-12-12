// Shared text-report primitives for command output.
//
// Command families repeat the same plain-text shape: a dashed header, `key:
// value` rows, indented detail lines and a dashed footer. This module owns that
// shape once so each family stops re-deriving its own padding and separator
// lengths. It is presentation only: no host effects, no state, no routing.
//
// The aligned row form reproduces the existing manual columns exactly (`ok:`
// padded, colon included, to the longest label plus one space), and every caller
// keeps its own footer length until it is deliberately migrated.

/** The one placeholder for a value that did not resolve. */
export const REPORT_NONE = "none";

/** Two spaces per indent level, the repo's established detail indent. */
const INDENT = "  ";

/** `--- title ---`, the section header used by every text report. */
export function reportHeader(title: string): string {
  return `--- ${title} ---`;
}

/** Width of the benchmark-style footer; callers pass an explicit length otherwise. */
const DEFAULT_FOOTER_WIDTH = 17;

/**
 * A run of dashes closing a report. The default width is the benchmark
 * convention; pass an explicit length to match another report's header while
 * it is being migrated.
 */
export function reportFooter(length = DEFAULT_FOOTER_WIDTH): string {
  return "-".repeat(length);
}

/** `label: value`, the unaligned row form (`prompt: fix the build`). */
export function reportRow(label: string, value: string): string {
  return `${label}: ${value}`;
}

/**
 * Rows as `label: value`, optionally padding the label (colon included) to the
 * longest one plus one space so values line up (`  ok:      N`). With no rows
 * the result is empty, so a caller can spread it unconditionally.
 */
export function reportRows(
  rows: ReadonlyArray<readonly [label: string, value: string]>,
  options: { readonly align?: boolean } = {},
): string[] {
  if (options.align !== true) return rows.map(([label, value]) => reportRow(label, value));
  const labelled = rows.map(([label, value]) => [`${label}:`, value] as const);
  const width = Math.max(0, ...labelled.map(([label]) => label.length));
  return labelled.map(([label, value]) => `${label.padEnd(width)} ${value}`);
}

/** Indent a line into a report body; `depth` counts two-space levels. */
export function reportIndented(line: string, depth = 1): string {
  return `${INDENT.repeat(depth)}${line}`;
}

/** A display value is present only when it contains text; whitespace is retained. */
export function hasText(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}
