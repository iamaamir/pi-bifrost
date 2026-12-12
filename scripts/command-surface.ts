import { pathToFileURL } from "node:url";
import { bifrostModePhrase, commandSurface } from "../modules/commands/catalog.ts";

// The catalog's row carries the spec, the group, the inert flag and the note;
// every rendered field is read from there.
export type SurfaceRow = ReturnType<typeof commandSurface>[number];
export type CommandModeState = Parameters<typeof commandSurface>[0];

const GROUP_LABELS = ["State toggles", "Common", "Everything else"] as const;

function tierOf(row: SurfaceRow): number {
  return row.group === "state" ? 0 : row.group === "common" ? 1 : 2;
}

function escapePipes(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function escapeCell(text: string): string {
  // Backticks around `<` and `>` are required: a bare `<prompt>` in a
  // description or note is parsed as a raw HTML tag in GitHub-flavored
  // markdown and renders as nothing.
  return escapePipes(text).replace(/</g, "`<").replace(/>/g, ">`");
}

export function commandCell(row: SurfaceRow): string {
  // Only pipes are escaped here. The cell's own backticks already protect
  // `<` and `>`, and backtick-wrapping an angle bracket would show the
  // backticks literally.
  const inner = `/bifrost ${row.spec.value}${row.spec.argumentHint ? ` ${row.spec.argumentHint}` : ""}`;
  return `\`${escapePipes(inner)}\``;
}

export function buildRows(state: CommandModeState): SurfaceRow[] {
  return commandSurface(state);
}

export function renderMarkdown(rows: readonly SurfaceRow[], state: CommandModeState): string {
  const lines = [
    `Bifrost command surface — routing ${bifrostModePhrase(state)}`,
    `${rows.length} commands. Order matches the /bifrost dashboard.`,
    "",
    "Open the surface by typing /bifrost and pressing enter.",
  ];
  for (let tier = 0; tier < GROUP_LABELS.length; tier += 1) {
    const tierRows = rows.filter((row) => tierOf(row) === tier);
    if (tierRows.length === 0) continue;
    lines.push("", `## ${GROUP_LABELS[tier]}`, "", "| Command | Description | Note |", "|---|---|---|");
    for (const row of tierRows) {
      lines.push(`| ${commandCell(row)} | ${escapeCell(row.spec.description)} | ${escapeCell(row.note ?? "")} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderJson(rows: readonly SurfaceRow[], state: CommandModeState): string {
  return `${JSON.stringify(
    {
      state: { enabled: state.enabled, pinned: state.pinned },
      total: rows.length,
      groups: GROUP_LABELS.map((label, tier) => ({
        label,
        rows: rows.filter((row) => tierOf(row) === tier).map((row) => ({
          value: row.spec.value,
          description: row.spec.description,
          argumentHint: row.spec.argumentHint ?? null,
          inert: row.inert,
          note: row.note,
        })),
      })),
    },
    null,
    2,
  )}\n`;
}

const USAGE = "usage: command-surface [--json] [--enabled=true|false] [--pinned=true|false]";

// Only the two values in USAGE are accepted; an empty value is as wrong as a
// misspelt one.
function booleanFlagValue(flag: string, value: string): boolean {
  if (value !== "true" && value !== "false") {
    throw new Error(`invalid value for ${flag}: ${JSON.stringify(value)}\n${USAGE}`);
  }
  return value === "true";
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let json = false;
  const state = { enabled: true, pinned: false };
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("--enabled="))
      state.enabled = booleanFlagValue("--enabled", arg.slice("--enabled=".length));
    else if (arg.startsWith("--pinned="))
      state.pinned = booleanFlagValue("--pinned", arg.slice("--pinned=".length));
    else throw new Error(`unknown flag: ${arg}\n${USAGE}`);
  }
  const rows = buildRows(state);
  console.log(json ? renderJson(rows, state).trimEnd() : renderMarkdown(rows, state).trimEnd());
}

// A hand-built file URL breaks on spaces, Windows drive letters and reserved
// characters, where the script would silently do nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "command-surface failed");
    process.exitCode = 1;
  });
}
