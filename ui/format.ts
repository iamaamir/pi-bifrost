/** Render a timestamp as ISO text, or `unknown` for an invalid value. */
export function formatDiagnosticTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}
