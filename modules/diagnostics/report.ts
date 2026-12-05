/** Passive, host-independent diagnostic request and report boundary. */
export const subjects = ["summary", "reliability", "classifier", "economics", "affinity", "inventory", "history"] as const;
export type Subject = typeof subjects[number];
export type Request = { subject: Subject; provider?: string; model?: string; tier?: string };
export type Fact = string | number | boolean;
export type Evidence = { source: string; status: "available" | "partial" | "unavailable" | "unknown" | "disabled" | "truncated"; reason?: string; facts?: Readonly<Record<string, Fact>> };
export const unavailable = (source: string, reason = "source_unavailable"): Evidence => ({ source, status: "unavailable", reason });
export function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/u.test(value);
}
export function parseRequest(value: unknown): Request | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some(key => !["subject", "provider", "model", "tier"].includes(key))) return undefined;
  const subject = raw.subject ?? "summary";
  if (!subjects.includes(subject as Subject)) return undefined;
  const selectors = [raw.provider, raw.model, raw.tier];
  if (selectors.some(item => item !== undefined && !identifier(item))) return undefined;
  if (subject === "reliability") {
    if (typeof raw.provider !== "string" || raw.provider.includes("/") || raw.tier !== undefined) return undefined;
  } else if (subject === "economics") {
    if (typeof raw.tier !== "string" || raw.provider !== undefined || raw.model !== undefined) return undefined;
  } else if (selectors.some(item => item !== undefined)) return undefined;
  return { subject: subject as Subject, provider: raw.provider as string | undefined, model: raw.model as string | undefined, tier: raw.tier as string | undefined };
}
export function diagnosticReport(request: Request, observedAt: number, generation: number | undefined, evidence: readonly Evidence[]) {
  const report = { version: 1, subject: request.subject, provider: request.provider, model: request.model, tier: request.tier, observedAt, generation, evidence };
  if (evidence.length > 32) return { ...report, evidence: [unavailable("report", "record_limit")] };
  const safe = evidence.every(entry => validEvidence(entry));
  if (!safe || new TextEncoder().encode(JSON.stringify(report)).byteLength > 16_384) return { ...report, evidence: [unavailable("report", "output_limit")] };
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
