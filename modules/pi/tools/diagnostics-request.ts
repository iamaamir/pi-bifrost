import { identifier } from "../../diagnostics/report.ts";

export const subjects = ["summary", "reliability", "classifier", "economics", "affinity", "inventory", "history"] as const;
type Subject = typeof subjects[number];
export type Request = { subject: Subject; provider?: string; model?: string; tier?: string };

function validSelectors(raw: Record<string, unknown>, subject: Subject): boolean {
  if ([raw.provider, raw.model, raw.tier].some(value => value !== undefined && !identifier(value))) return false;
  if (subject === "reliability") return typeof raw.provider === "string" && !raw.provider.includes("/") && raw.tier === undefined;
  if (subject === "economics") return typeof raw.tier === "string" && raw.provider === undefined && raw.model === undefined;
  return raw.provider === undefined && raw.model === undefined && raw.tier === undefined;
}

export function parseRequest(value: unknown): Request | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  for (const key in raw) {
    if (Object.hasOwn(raw, key) && !["subject", "provider", "model", "tier"].includes(key)) return undefined;
  }
  const subject = raw.subject === undefined ? "summary" : raw.subject;
  if (!subjects.includes(subject as Subject) || !validSelectors(raw, subject as Subject)) return undefined;
  return { subject: subject as Subject, provider: raw.provider as string | undefined,
    model: raw.model as string | undefined, tier: raw.tier as string | undefined };
}
