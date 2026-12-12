/** Domain-neutral, passive evidence and bounded report composition. */
import { statuses, type Evidence } from "./contracts.ts";
export type { Evidence } from "./contracts.ts";
export const unavailable = (source: string, reason = "source_unavailable"): Evidence => ({ source, status: "unavailable", reason });

const utf8 = new TextEncoder();

export function identifier(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 256) return false;
  if (utf8.encode(value).byteLength > 256) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/u.test(value);
}

function validScopeSource(request: unknown): boolean {
  return request !== null && typeof request === "object" && !Array.isArray(request);
}

function boundedScope<Scope extends Readonly<Record<string, string | undefined>>>(request: Scope): Partial<Scope> | undefined {
  if (!validScopeSource(request)) return undefined;
  const fields: Partial<Scope> = {};
  Object.setPrototypeOf(fields, null);
  let count = 0;
  for (const key in request) {
    if (!Object.hasOwn(request, key)) continue;
    const value = request[key];
    if (value === undefined) continue;
    if (++count > 3 || !identifier(key) || !identifier(value)) return undefined;
    if (["version", "observedAt", "generation", "evidence"].includes(key)) return undefined;
    Object.defineProperty(fields, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return fields;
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

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validEvidence(entry: unknown): entry is Evidence {
  if (!record(entry) || !identifier(entry["source"])) return false;
  if (!statuses.some((status) => status === entry["status"])) return false;
  const reason = entry["reason"];
  const observedAt = entry["sourceObservedAt"];
  if (reason !== undefined && !identifier(reason)) return false;
  if (observedAt !== undefined && (typeof observedAt !== "number" || !validTime(observedAt))) return false;
  return validFacts(entry["facts"]);
}

function validFacts(facts: unknown): boolean {
  if (facts === undefined) return true;
  if (!record(facts)) return false;
  let count = 0;
  for (const key in facts) {
    if (!Object.hasOwn(facts, key)) continue;
    if (++count > 32 || !identifier(key) || !validFact(facts[key])) return false;
  }
  return true;
}

function projectEvidence(entry: Evidence): Evidence {
  return { source: entry.source, status: entry.status,
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.sourceObservedAt === undefined ? {} : { sourceObservedAt: entry.sourceObservedAt }),
    ...(entry.facts === undefined ? {} : { facts: { ...entry.facts } }) };
}

function validFact(value: unknown): boolean {
  return typeof value === "string" ? identifier(value) : typeof value === "boolean" || Number.isFinite(value);
}

function byteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

function rejectedEvidence(entry: unknown): Evidence {
  let source = "unknown";
  let reason = "invalid_record";
  try {
    if (!record(entry)) return unavailable(source, "invalid_source");
    const claimedSource = entry["source"];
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
    try { projected = validEvidence(entry) ? projectEvidence(entry) : rejectedEvidence(entry); }
    catch { projected = rejectedEvidence(entry); }
    bytes += byteLength(JSON.stringify(projected)) + (result.length ? 1 : 0);
    if (bytes > 16_384) return undefined;
    result.push(projected);
  }
  return result;
}
