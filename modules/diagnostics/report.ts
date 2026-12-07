/** Domain-neutral, passive evidence and bounded report composition. */
import { statuses, type Evidence, type Fact } from "./contracts.ts";
export type { Evidence } from "./contracts.ts";
export const unavailable = (source: string, reason = "source_unavailable"): Evidence => ({ source, status: "unavailable", reason });

const utf8 = new TextEncoder();

export function identifier(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 256) return false;
  if (utf8.encode(value).byteLength > 256) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/u.test(value);
}

function validScopeSource(request: unknown): boolean {
  return !!request && typeof request === "object" && !Array.isArray(request);
}

function boundedScope<Scope extends Readonly<Record<string, string | undefined>>>(request: Scope): Partial<Scope> | undefined {
  if (!validScopeSource(request)) return undefined;
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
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
  if (!Array.isArray(evidence)) return { ...report, evidence: [unavailable("report", "invalid_record")] };
  if (evidence.length > 32) return { ...report, evidence: [unavailable("report", "record_limit")] };
  const projected = boundedEvidence(evidence, byteLength(JSON.stringify({ ...report, evidence: [] })));
  return { ...report, evidence: projected ?? [unavailable("report", "output_limit")] };
}

function validEvidence(entry: Evidence): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (!identifier(entry.source) || !statuses.includes(entry.status)) return false;
  if (entry.reason !== undefined && !identifier(entry.reason)) return false;
  if (entry.sourceObservedAt !== undefined && !validTime(entry.sourceObservedAt)) return false;
  return validFacts(entry.facts);
}

function validFacts(facts: Evidence["facts"]): boolean {
  if (facts === undefined) return true;
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) return false;
  let count = 0;
  for (const key in facts) {
    if (!Object.hasOwn(facts, key)) continue;
    if (++count > 32 || !identifier(key) || !validFact(facts[key]!)) return false;
  }
  return true;
}

function projectEvidence(entry: Evidence): Evidence {
  return { source: entry.source, status: entry.status, reason: entry.reason, sourceObservedAt: entry.sourceObservedAt,
    facts: entry.facts ? { ...entry.facts } : undefined };
}

function validFact(value: Fact): boolean {
  return typeof value === "string" ? identifier(value) : typeof value === "boolean" || Number.isFinite(value);
}

function byteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

function rejectedEvidence(entry: unknown): Evidence {
  let source = "unknown";
  let reason = "invalid_record";
  try {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return unavailable(source, "invalid_source");
    const claimedSource = (entry as Evidence).source;
    if (identifier(claimedSource)) source = claimedSource;
    else reason = "invalid_source";
  } catch { reason = "invalid_source"; }
  return unavailable(source, reason);
}

function boundedEvidence(evidence: readonly Evidence[], bytes: number): Evidence[] | undefined {
  const result: Evidence[] = [];
  for (let index = 0; index < evidence.length; index += 1) {
    let entry: unknown;
    try { entry = evidence[index]; } catch { entry = undefined; }
    let projected: Evidence;
    try { projected = validEvidence(entry as Evidence) ? projectEvidence(entry as Evidence) : rejectedEvidence(entry); }
    catch { projected = rejectedEvidence(entry); }
    bytes += byteLength(JSON.stringify(projected)) + (result.length ? 1 : 0);
    if (bytes > 16_384) return undefined;
    result.push(projected);
  }
  return result;
}
