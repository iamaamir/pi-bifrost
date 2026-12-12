import type { ReportedAllowanceWindow } from "../../economics/publication.ts";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{1,16}$/.test(value)) return;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function date(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 64 || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface LegacyAllowance {
  readonly window: ReportedAllowanceWindow;
  readonly limit: number;
  readonly used: number;
}

function legacyWindow(value: Record<string, unknown>, observedAt: number): LegacyAllowance | undefined {
  const limit = count(value["limit"]);
  const used = count(value["used"]);
  if (limit === undefined || used === undefined || limit <= 0 || used > limit) return;
  if (value["remaining"] !== undefined && count(value["remaining"]) !== limit - used) return;
  const resetsAt = date(value["resetTime"]);
  if (resetsAt === undefined || resetsAt <= observedAt) return;
  return { window: { id: "weekly", remaining: (limit - used) / limit, resetsAt }, limit, used };
}

function weeklyMatches(value: unknown, legacy: LegacyAllowance): boolean {
  return record(value) && date(value["reset_time"]) === legacy.window.resetsAt
    && value["used_ratio"] === legacy.used / legacy.limit;
}

/** Accept weekly usage only when both reported representations agree exactly. */
export function decodeKimiUsage(payload: unknown, observedAt: number): readonly ReportedAllowanceWindow[] {
  if (!record(payload) || !record(payload["usage"]) || !record(payload["usages"])) return [];
  const legacy = legacyWindow(payload["usage"], observedAt);
  if (!legacy || !weeklyMatches(payload["usages"]["limit_7d"], legacy)) return [];
  return [legacy.window];
}

export const kimiWindowIds = Object.freeze(["weekly"]);
