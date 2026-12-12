import { identifier } from "../../diagnostics/report.ts";

export const subjects = ["summary", "reliability", "classifier", "economics", "affinity", "inventory", "history"] as const;
type Subject = typeof subjects[number];
export type Request = { subject: Subject; provider?: string | undefined; model?: string | undefined; tier?: string | undefined };

function validSelectors(raw: Record<string, unknown>, subject: Subject): boolean {
  if ([raw["provider"], raw["model"], raw["tier"]].some(value => value !== undefined && !identifier(value))) return false;
  if (subject === "reliability") return typeof raw["provider"] === "string" && !raw["provider"].includes("/") && raw["tier"] === undefined;
  if (subject === "economics") return typeof raw["tier"] === "string" && raw["provider"] === undefined && raw["model"] === undefined;
  return raw["provider"] === undefined && raw["model"] === undefined && raw["tier"] === undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function selector(value: unknown): string | undefined {
  return identifier(value) ? value : undefined;
}

export function parseRequest(value: unknown): Request | undefined {
  if (!record(value)) return undefined;
  const raw = value;
  for (const key in raw) {
    if (Object.hasOwn(raw, key) && !["subject", "provider", "model", "tier"].includes(key)) return undefined;
  }
  const claimed = raw["subject"] === undefined ? "summary" : raw["subject"];
  const subject = subjects.find((candidate) => candidate === claimed);
  if (subject === undefined || !validSelectors(raw, subject)) return undefined;
  return { subject, provider: selector(raw["provider"]), model: selector(raw["model"]), tier: selector(raw["tier"]) };
}
