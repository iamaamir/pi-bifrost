import { pathToFileURL } from "node:url";
import {
  BIFROST_COMMAND_OPTIONS,
  bifrostModePhrase,
  commandSurface,
  type CommandSpec,
} from "../modules/commands/catalog.ts";

type MenuState = { enabled: boolean; pinned: boolean };

export type SurfaceRow = {
  readonly value: string;
  readonly description: string;
  readonly argumentHint: string | null;
  readonly group: "state" | "common" | "other";
  readonly inert: boolean;
  readonly note: string | null;
};

const GROUP_LABELS = {
  state: "State toggles",
  common: "Common",
  other: "Everything else",
} as const;

function readSpec(spec: CommandSpec): Pick<SurfaceRow, "value" | "description" | "argumentHint"> {
  return {
    value: spec.value,
    description: spec.description,
    argumentHint: spec.argumentHint ?? null,
  };
}

export function buildCommandSurface(state: MenuState): SurfaceRow[] {
  return commandSurface(state).map(({ spec, group, inert, note }) => ({
    ...readSpec(spec),
    group,
    inert,
    note,
  }));
}

function escapeCell(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("<", "`<")
    .replaceAll(">", ">`");
}

function commandCell(row: SurfaceRow): string {
  const hint = row.argumentHint ? ` ${row.argumentHint}` : "";
  return `\`/bifrost ${row.value}${hint}\``;
}

export function renderMarkdown(rows: readonly SurfaceRow[], state: MenuState): string {
  const lines = [
    `Bifrost command surface — routing ${bifrostModePhrase(state)}`,
    `${BIFROST_COMMAND_OPTIONS.length} commands. Order matches the /bifrost dashboard; grouping is editorial.`,
    "",
    "Open the surface by typing /bifrost and pressing enter.",
  ];
  const groups: Array<SurfaceRow["group"]> = ["state", "common", "other"];
  for (const group of groups) {
    const groupRows = rows.filter((row) => row.group === group);
    if (groupRows.length === 0) continue;
    lines.push(
      "",
      `## ${GROUP_LABELS[group]}`,
      "",
      "| Command | Description | Note |",
      "|---|---|---|",
    );
    for (const row of groupRows) {
      lines.push(
        `| ${commandCell(row)} | ${escapeCell(row.description)} | ${row.note ?? ""} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderJson(rows: readonly SurfaceRow[], state: MenuState): string {
  return `${JSON.stringify(
    {
      state: { enabled: state.enabled, pinned: state.pinned },
      total: BIFROST_COMMAND_OPTIONS.length,
      groups: (["state", "common", "other"] as const).map((group) => ({
        group,
        label: GROUP_LABELS[group],
        rows: rows.filter((row) => row.group === group),
      })),
    },
    null,
    2,
  )}\n`;
}

const USAGE =
  "usage: command-surface [--json] [--enabled=true|false] [--pinned=true|false]";

function parseBooleanFlag(name: "enabled" | "pinned", value: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`invalid --${name} value: ${value}\n${USAGE}`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let json = false;
  const state: MenuState = { enabled: true, pinned: false };
  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("--enabled=")) {
      state.enabled = parseBooleanFlag("enabled", arg.slice("--enabled=".length));
      continue;
    }
    if (arg.startsWith("--pinned=")) {
      state.pinned = parseBooleanFlag("pinned", arg.slice("--pinned=".length));
      continue;
    }
    throw new Error(`unknown flag: ${arg}\n${USAGE}`);
  }

  const rows = buildCommandSurface(state);
  const output = json ? renderJson(rows, state) : renderMarkdown(rows, state);
  process.stdout.write(output);
}

const invokedAsScript = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

if (invokedAsScript) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "command-surface failed");
    process.exitCode = 1;
  });
}
