import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Text, Box, mixColors } from "@earendil-works/pi-tui";

export type NoticeLevel = "info" | "success" | "warning" | "error";

type BifrostNotice = {
  title: string;
  message: string;
  level: NoticeLevel;
  /** Collapsed detail lines. */
  details?: string[];
  /** Full detail lines shown when the entry is expanded (ctrl+o). */
  expandedDetails?: string[];
};

type NoticeEntry = Omit<BifrostNotice, "message"> & { message?: string | null };

function isOptionalLines(value: unknown): value is string[] | undefined {
  return value === undefined || (Array.isArray(value) && value.every((line: unknown) => typeof line === "string"));
}

function isNoticeEntry(value: unknown): value is NoticeEntry {
  if (value === null || typeof value !== "object" || !("title" in value) || !("level" in value)) return false;
  return typeof value.title === "string"
    && (value.level === "info" || value.level === "success" || value.level === "warning" || value.level === "error")
    && (!("message" in value) || value.message === undefined || value.message === null || typeof value.message === "string")
    && (!("details" in value) || isOptionalLines(value.details))
    && (!("expandedDetails" in value) || isOptionalLines(value.expandedDetails));
}

let entryApi: ExtensionAPI | undefined;

export function registerBifrostNotices(pi: ExtensionAPI) {
  if (typeof pi.registerEntryRenderer !== "function" || typeof pi.appendEntry !== "function") return;
  entryApi = pi;

  pi.registerEntryRenderer("bifrost-notice", (entry, options, theme) => {
    const data: unknown = entry.data;
    if (!isNoticeEntry(data)) throw new TypeError("Invalid Bifrost notice entry");
    const expanded = options.expanded === true;

    const styles = {
      info: { icon: "○", color: "muted" },
      success: { icon: "✓", color: "success" },
      warning: { icon: "!", color: "warning" },
      error: { icon: "✗", color: "error" },
    } as const;

    const style = styles[data.level];
    const base = theme.colors.toolPendingBg;

    const intensity = {
      info: 0,
      success: 0.1,
      warning: 0.1,
      error: 0.18,
    } as const;

    const bg = mixColors(base, theme.colors[style.color], intensity[data.level]);

    const box = new Box(1, 0.2, (text) => theme.style(text, { bg }));

    const lines = [
      theme.fg("dim", "bifrost") +
        " " +
        theme.fg(style.color, style.icon) +
        " " +
        theme.fg(style.color, theme.bold(data.title)),
    ];

    const expandable = data.expandedDetails !== undefined;
    const bodyLines =
      data.expandedDetails !== undefined && expanded ? data.expandedDetails : data.details;

    const message = data.message?.trim();
    if (message !== undefined && message !== "") {
      lines.push(theme.fg("muted", message));
    }
    for (const detail of bodyLines ?? []) {
      lines.push(theme.fg("dim", `  ${detail}`));
    }
    if (expandable && !expanded) {
      lines.push(theme.fg("muted", `(${options.keyHint("app.tools.expand", "to expand")})`));
    }

    box.addChild(new Text(lines.join("\n"), 0, 0));

    return box;
  });
}

export function log(
  ctx: ExtensionContext,
  title: string,
  message: string,
  level: NoticeLevel = "info",
  details?: string[],
  expandedDetails?: string[],
): void {
  if (ctx.mode === "tui" && ctx.hasUI && entryApi) {
    try {
      entryApi.appendEntry("bifrost-notice", {
        title,
        message,
        level,
        ...(details ? { details } : {}),
        ...(expandedDetails ? { expandedDetails } : {}),
      } satisfies BifrostNotice);
      return;
    } catch {
      /* no session to attach the entry to; fall through to notify */
    }
  }
  // Fallbacks stay compact: notify is a toast and headless already prints the
  // full per-model table via uiOutput.
  const flat = (details?.length ?? 0) > 0 ? `${message}\n${details?.join("\n") ?? ""}` : message;
  if (ctx.hasUI) {
    ctx.ui.notify(`${title}: ${flat}`, level === "success" ? "info" : level);
    return;
  }

  // Headless notices go to stderr like every other Bifrost diagnostic: stdout
  // may carry the caller's own machine-readable output.
  const output = `[bifrost] ${title}: ${flat}`;
  ({ info: console.error, success: console.error, warning: console.warn, error: console.error })[
    level
  ](output);
}
