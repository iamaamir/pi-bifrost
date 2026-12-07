/** Domain-neutral, passive evidence and bounded report composition. */
type Fact = string | number | boolean;
const statuses = ["available", "partial", "unavailable", "unknown", "disabled", "truncated"] as const;
export type Evidence = { source: string; status: typeof statuses[number]; reason?: string; facts?: Readonly<Record<string, Fact>> };
export const unavailable = (source: string, reason = "source_unavailable"): Evidence => ({ source, status: "unavailable", reason });

export function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/u.test(value);
}

function boundedScope<Scope extends Readonly<Record<string, string | undefined>>>(request: Scope): Partial<Scope> | undefined {
  const fields: Record<string, string> = {};
  let count = 0;
  for (const key in request) {
    if (!Object.hasOwn(request, key)) continue;
    const value = request[key];
    if (value === undefined) continue;
    if (++count > 3 || !identifier(key) || !identifier(value)) return undefined;
    if (["version", "observedAt", "generation", "evidence"].includes(key)) return undefined;
    fields[key] = value;
  }
  return fields as Partial<Scope>;
}

function validTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function diagnosticReport<Scope extends Readonly<Record<string, string | undefined>>>(request: Scope, observedAt: number, generation: number | undefined, evidence: readonly Evidence[]) {
  const scope = boundedScope(request);
  const fields: Partial<Scope> = scope ?? {};
  const report = { ...fields, version: 1, observedAt: validTime(observedAt) ? observedAt : undefined,
    generation: generation !== undefined && validTime(generation) ? generation : undefined };
  if (!scope) return { ...report, evidence: [unavailable("report", "scope_limit")] };
  if (evidence.length > 32) return { ...report, evidence: [unavailable("report", "record_limit")] };
  if (!evidence.every(validEvidence)) return { ...report, evidence: [unavailable("report", "output_limit")] };
  const result = { ...report, evidence: evidence.map(projectEvidence) };
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 16_384) return { ...report, evidence: [unavailable("report", "output_limit")] };
  return result;
}

function validEvidence(entry: Evidence): boolean {
  if (!identifier(entry.source) || !statuses.includes(entry.status)) return false;
  if (entry.reason !== undefined && !identifier(entry.reason)) return false;
  let count = 0;
  for (const key in entry.facts) {
    if (!Object.hasOwn(entry.facts!, key)) continue;
    if (++count > 32 || !identifier(key) || !validFact(entry.facts![key]!)) return false;
  }
  return true;
}

function projectEvidence(entry: Evidence): Evidence {
  return { source: entry.source, status: entry.status, reason: entry.reason,
    facts: entry.facts ? { ...entry.facts } : undefined };
}

function validFact(value: Fact): boolean {
  return typeof value === "string" ? identifier(value) : typeof value === "boolean" || Number.isFinite(value);
}
