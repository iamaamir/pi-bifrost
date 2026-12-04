import type { ReportedAllowanceWindow } from "../../economics/publication.ts";

const slots = ["primary", "secondary"] as const;
const fields = ["used-percent", "window-minutes", "reset-at"] as const;
const windows = [{ duration: "300", id: "5h" }, { duration: "10080", id: "weekly" }] as const;
type Slot = typeof slots[number];
type Field = typeof fields[number];

function headerName(slot: Slot, field: Field): string {
  return `x-codex-${slot}-${field}`;
}

function windowId(duration: string | undefined): string | undefined {
  return windows.find((window) => window.duration === duration)?.id;
}

export const codexHeaderNames = Object.freeze(slots.flatMap((slot) => fields.map((field) => headerName(slot, field))));
export const codexWindowIds = Object.freeze(windows.map((window) => window.id));

/** Default-family provider advice only; never infer a model/account or named meter. */
export function decodeCodexAllowanceHeaders(headers: Record<string, string>, observedAt: number): readonly ReportedAllowanceWindow[] {
  const primary = headers[headerName("primary", "window-minutes")], secondary = headers[headerName("secondary", "window-minutes")];
  if (primary === secondary && windowId(primary) !== undefined) return [];
  const windows: ReportedAllowanceWindow[] = [];
  for (const slot of slots) {
    const window = decodeWindow(headers, slot, observedAt);
    if (window) windows.push(window);
  }
  return windows;
}

function remainingRatio(used: string | undefined): number | undefined {
  if (typeof used !== "string" || !/^(?:0|[1-9]\d?|100)(?:\.\d{1,6})?$/.test(used)) return;
  const [whole, fraction = ""] = used.split(".");
  const scale = 10 ** fraction.length;
  const scaled = Number(whole) * scale + Number(fraction);
  return scaled > 100 * scale ? undefined : (100 * scale - scaled) / (100 * scale);
}

function resetDeadline(reset: string | undefined, observedAt: number): number | undefined {
  if (typeof reset !== "string" || !/^[1-9]\d{0,12}$/.test(reset)) return;
  const deadline = Number(reset) * 1000;
  return Number.isSafeInteger(deadline) && deadline <= 8.64e15 && deadline > observedAt ? deadline : undefined;
}

function decodeWindow(headers: Record<string, string>, slot: Slot, observedAt: number): ReportedAllowanceWindow | undefined {
  const remaining = remainingRatio(headers[headerName(slot, "used-percent")]);
  const resetsAt = resetDeadline(headers[headerName(slot, "reset-at")], observedAt);
  const duration = headers[headerName(slot, "window-minutes")];
  const id = windowId(duration);
  return remaining !== undefined && resetsAt !== undefined && id ? { id, remaining, resetsAt } : undefined;
}
