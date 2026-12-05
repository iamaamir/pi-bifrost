/** Domain-neutral, passive evidence and bounded report composition. */
type Fact = string | number | boolean;
export type Evidence = { source: string; status: "available" | "partial" | "unavailable" | "unknown" | "disabled" | "truncated"; reason?: string; facts?: Readonly<Record<string, Fact>> };
export const unavailable = (source: string, reason = "source_unavailable"): Evidence => ({ source, status: "unavailable", reason });

export function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/u.test(value);
}
export function diagnosticReport<Scope extends Readonly<Record<string, string | undefined>>>(request: Scope, observedAt: number, generation: number | undefined, evidence: readonly Evidence[]) {
  const report = { ...request, version: 1, observedAt, generation, evidence };
  if (evidence.length > 32) return { ...report, evidence: [unavailable("report", "record_limit")] };
  if (!evidence.every(validEvidence)) return { ...report, evidence: [unavailable("report", "output_limit")] };
  if (new TextEncoder().encode(JSON.stringify(report)).byteLength > 16_384) return { ...report, evidence: [unavailable("report", "output_limit")] };
  return report;
}

function validEvidence(entry: Evidence): boolean {
  if (!identifier(entry.source) || (entry.reason !== undefined && !identifier(entry.reason))) return false;
  const facts = Object.entries(entry.facts ?? {});
  if (facts.length > 32) return false;
  return facts.every(([key, value]) => identifier(key) && validFact(value));
}

function validFact(value: Fact): boolean {
  return typeof value === "string" ? identifier(value) : typeof value === "boolean" || Number.isFinite(value);
}
