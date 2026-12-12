import type { ReportedAllowanceWindow } from "../../economics/publication.ts";

const WINDOW_IDS = new Map([[18_000, "5h"], [604_800, "weekly"]]);
const MAX_RESET_SECONDS = 8_640_000_000_000;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function windowId(value: unknown): string | undefined {
  return typeof value === "number" ? WINDOW_IDS.get(value) : undefined;
}

function usedPercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function safeResetSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_RESET_SECONDS;
}

function isFutureReset(resetsAt: number, observedAt: number): boolean {
  return Number.isSafeInteger(resetsAt) && resetsAt > observedAt && resetsAt <= 8.64e15;
}

function resetMillis(value: unknown, observedAt: number): number | undefined {
  if (!safeResetSeconds(value)) return;
  const resetsAt = value * 1000;
  return isFutureReset(resetsAt, observedAt) ? resetsAt : undefined;
}

function remainingRatio(used: number): number {
  if (used === 0) return 1;
  const decimal = used.toString();
  const [coefficient = decimal, exponent = "0"] = decimal.split("e");
  const [whole = coefficient, fraction = ""] = coefficient.split(".");
  const places = fraction.length - Number(exponent);
  const scale = 10n ** BigInt(Math.max(0, places));
  const reported = BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, -places));
  // Decimal subtraction must preserve equality at an inclusive configured threshold.
  const remaining = 100n * scale - reported;
  return Number(`0.${remaining.toString().padStart(Math.max(0, places) + 2, "0")}`);
}

function windowFrom(value: unknown, observedAt: number): ReportedAllowanceWindow | undefined {
  if (!record(value)) return;
  const id = windowId(value["limit_window_seconds"]);
  const used = usedPercent(value["used_percent"]);
  const resetsAt = resetMillis(value["reset_at"], observedAt);
  if (id === undefined) return;
  if (used === undefined) return;
  if (resetsAt === undefined) return;
  return { id, remaining: remainingRatio(used), resetsAt };
}

function accountMatches(payload: Record<string, unknown>, expectedAccountId: string | undefined): boolean {
  return expectedAccountId !== undefined && expectedAccountId.length > 0 && payload["account_id"] === expectedAccountId;
}

function appendWindow(value: unknown, observedAt: number, seen: Set<string>, windows: ReportedAllowanceWindow[]): boolean {
  if (!record(value)) return true;
  const id = windowId(value["limit_window_seconds"]);
  if (id === undefined) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const window = windowFrom(value, observedAt);
  if (window) windows.push(window);
  return true;
}

function decodeWindows(rate: Record<string, unknown>, observedAt: number): readonly ReportedAllowanceWindow[] {
  const windows: ReportedAllowanceWindow[] = [];
  const seen = new Set<string>();
  for (const value of [rate["primary_window"], rate["secondary_window"]]) {
    if (value == null) continue;
    if (!appendWindow(value, observedAt, seen, windows)) return [];
  }
  return windows;
}

/** Decode only explicit Codex default-family windows; unknown peers stay unknown. */
export function decodeCodexUsage(payload: unknown, observedAt: number, expectedAccountId?: string): readonly ReportedAllowanceWindow[] {
  if (!record(payload) || !record(payload["rate_limit"]) || !accountMatches(payload, expectedAccountId)) return [];
  return decodeWindows(payload["rate_limit"], observedAt);
}

export const codexWindowIds = Object.freeze(["5h", "weekly"]);
