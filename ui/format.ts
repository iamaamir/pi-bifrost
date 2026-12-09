/** Render a timestamp as ISO text, or `unknown` for an invalid value. */
export function formatDiagnosticTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}

/**
 * Render a filesystem path on one line. Backslashes double so output escapes
 * cannot be confused with literal backslashes; newlines and other control
 * characters cannot split the status line or reach the terminal raw.
 */
export function displayPath(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(
      /[\u0000-\u001f\u007f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}
