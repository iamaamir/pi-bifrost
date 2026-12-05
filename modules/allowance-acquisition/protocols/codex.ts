import type { ReportedAllowanceWindow } from "../../economics/publication.ts";

const WINDOW_IDS = new Map([[18_000, "5h"], [604_800, "weekly"]]);
const MAX_WINDOWS = 2;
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

function windowFrom(value: unknown, observedAt: number): ReportedAllowanceWindow | undefined {
  if (!record(value)) return;
  const id = windowId(value.limit_window_seconds);
  const used = usedPercent(value.used_percent);
  const resetsAt = resetMillis(value.reset_at, observedAt);
  if (!id) return;
  if (used === undefined) return;
  if (resetsAt === undefined) return;
  return { id, remaining: (100 - used) / 100, resetsAt };
}

function accountMatches(payload: Record<string, unknown>, expectedAccountId: string | undefined): boolean {
  return Boolean(expectedAccountId) && payload.account_id === expectedAccountId;
}

function appendWindow(value: unknown, observedAt: number, seen: Set<string>, windows: ReportedAllowanceWindow[]): boolean {
  const window = windowFrom(value, observedAt);
  if (!window) return false;
  if (seen.has(window.id)) return false;
  if (windows.length >= MAX_WINDOWS) return false;
  seen.add(window.id);
  windows.push(window);
  return true;
}

function decodeWindows(rate: Record<string, unknown>, observedAt: number): readonly ReportedAllowanceWindow[] {
  const windows: ReportedAllowanceWindow[] = [];
  const seen = new Set<string>();
  for (const value of [rate.primary_window, rate.secondary_window]) {
    if (value == null) continue;
    if (!appendWindow(value, observedAt, seen, windows)) return [];
  }
  return windows;
}

/** Decode only explicit Codex default-family windows; unknown peers stay unknown. */
export function decodeCodexUsage(payload: unknown, observedAt: number, expectedAccountId?: string): readonly ReportedAllowanceWindow[] {
  if (!record(payload) || !record(payload.rate_limit) || !accountMatches(payload, expectedAccountId)) return [];
  return decodeWindows(payload.rate_limit, observedAt);
}

export const codexWindowIds = Object.freeze(["5h", "weekly"]);
