import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BIFROST_COMMAND_OPTIONS,
  bifrostModePhrase,
  commandSurface,
  type CommandSpec,
} from "../modules/commands/catalog.ts";
import {
  buildRows,
  commandCell,
  renderJson,
  renderMarkdown,
  main,
  type SurfaceRow,
} from "../scripts/command-surface.ts";

// The three group labels are a contract in both renderers: they are the
// markdown headings and the JSON `groups[].label`.
const GROUP_LABELS = ["State toggles", "Common", "Everything else"] as const;

// All four states: the reflected pairs sort actionable-first, so the output
// differs by state and both flags have to reach the rows.
const STATES = [
  { enabled: true, pinned: false },
  { enabled: true, pinned: true },
  { enabled: false, pinned: false },
  { enabled: false, pinned: true },
];

function captureRun(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => {
    chunks.push(parts.join(" "));
  };
  return Promise.resolve(run()).then(
    () => {
      console.log = original;
      return chunks.join("\n");
    },
    (error: unknown) => {
      console.log = original;
      throw error;
    },
  );
}

function commandCellOrder(markdown: string): string[] {
  return [...markdown.matchAll(/^\| (`.+`)/gm)].map((match) => match[1]);
}

// Splits one rendered table row into its cells. Asserting the cell count, not
// just that the text is present, is what catches an unescaped pipe: the pipe
// turns into a fourth column and every cell after it shifts left.
function cellsOf(row: string): string[] {
  assert.ok(row.startsWith("| ") && row.endsWith(" |"), `not a table row: ${row}`);
  return row
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

// The rendered row for one command. Matched on the cell's own opening so a value
// that carries an argument hint is still found.
function rowFor(markdown: string, value: string): string {
  const row = markdown
    .split("\n")
    .find((line) => line.startsWith(`| \`/bifrost ${value}`));
  assert.ok(row, `no rendered row for ${value}`);
  return row;
}

describe("command-surface cli", () => {
  it("defaults to routing on, unpinned", async () => {
    const out = await captureRun(() => main(["--json"]));
    const parsed = JSON.parse(out);
    assert.deepEqual(parsed.state, { enabled: true, pinned: false });
    assert.equal(
      parsed.groups[0].rows.slice(0, 4).map((r: { value: string }) => r.value).join(","),
      "off,on,pin,unpin",
    );
  });

  it("honours both state flags", async () => {
    const out = await captureRun(() => main(["--json", "--enabled=false", "--pinned=true"]));
    const parsed = JSON.parse(out);
    assert.deepEqual(parsed.state, { enabled: false, pinned: true });
    assert.equal(
      parsed.groups[0].rows.slice(0, 4).map((r: { value: string }) => r.value).join(","),
      "on,off,unpin,pin",
    );
  });

  it("reads --pinned=false as false, not as any value that is not true", async () => {
    const out = await captureRun(() => main(["--json", "--pinned=false"]));
    const parsed = JSON.parse(out);
    assert.deepEqual(parsed.state, { enabled: true, pinned: false });
    assert.match(out, /"pinned": false/);
    // The state also has to reach the rows, or a flag could be parsed and then
    // dropped before the surface was built.
    assert.equal(
      parsed.groups[0].rows.slice(0, 4).map((r: { value: string }) => r.value).join(","),
      "off,on,pin,unpin",
    );
  });

  it("applies each state combination", async () => {
    const cases: Array<[typeof STATES[number], string[]]> = [
      [STATES[0], []],
      [STATES[1], ["--pinned=true"]],
      [STATES[2], ["--enabled=false"]],
      [STATES[3], ["--enabled=false", "--pinned=true"]],
    ];
    for (const [state, args] of cases) {
      const out = await captureRun(() => main(["--json", ...args]));
      const parsed = JSON.parse(out);
      assert.deepEqual(parsed.state, state);
      const expected = state.enabled
        ? (state.pinned ? "off,on,unpin,pin" : "off,on,pin,unpin")
        : (state.pinned ? "on,off,unpin,pin" : "on,off,pin,unpin");
      assert.equal(
        parsed.groups[0].rows.slice(0, 4).map((r: { value: string }) => r.value).join(","),
        expected,
      );
    }
  });

  it("emits markdown by default", async () => {
    const out = await captureRun(() => main([]));
    assert.match(out, /^Bifrost command surface/);
    assert.match(out, /## State toggles/);
  });

  it("rejects an unknown flag", async () => {
    await assert.rejects(() => main(["--nope"]), /unknown flag/);
  });

  // `--enabled=no` used to mean enabled. Reading every value that is not "false"
  // as true turned a typo into a silent state flip, while USAGE promised only
  // true or false.
  it("rejects a flag value that is neither true nor false", async () => {
    for (const flag of ["--enabled", "--pinned"]) {
      await assert.rejects(() => main([`${flag}=yes`]), /invalid value for/, `${flag}=yes`);
      await assert.rejects(() => main([`${flag}=`]), /invalid value for/, `${flag} with no value`);
    }
  });
});

describe("buildRows", () => {
  it("returns every registry value exactly once", () => {
    const rows = buildRows({ enabled: true, pinned: false });
    assert.deepEqual(
      rows.map((r) => r.spec.value).sort(),
      BIFROST_COMMAND_OPTIONS.map((c) => c.value).sort(),
    );
  });

  it("keeps init's parenthetical in the description with no note", () => {
    const init = buildRows({ enabled: true, pinned: false }).find((r) => r.spec.value === "init")!;
    assert.equal(init.spec.description, "Refresh model catalog and save setup (pass -f to probe)");
    assert.equal(init.note, null);
  });

  it("marks exactly the no-op member of each reflected pair", () => {
    for (const state of STATES) {
      for (const row of buildRows(state)) {
        if (!row.spec.reflects) {
          assert.equal(row.inert, false);
          assert.equal(row.note, null);
          continue;
        }
        const expected = row.spec.reflects.sets === state[row.spec.reflects.state];
        assert.equal(row.inert, expected);
        assert.equal(row.note, expected ? row.spec.reflects.note : null);
      }
    }
    const byValue = new Map(buildRows({ enabled: true, pinned: false }).map((r) => [r.spec.value, r]));
    assert.equal(byValue.get("on")!.inert, true);
    assert.equal(byValue.get("on")!.note, "already on");
    assert.equal(byValue.get("off")!.inert, false);
    assert.equal(byValue.get("off")!.note, null);
    assert.equal(byValue.get("unpin")!.inert, true);
    assert.equal(byValue.get("unpin")!.note, "already unpinned");
    assert.equal(byValue.get("pin")!.inert, false);
    assert.equal(byValue.get("pin")!.note, null);
  });
});

describe("renderMarkdown", () => {
  const state = { enabled: true, pinned: false };
  const rows = buildRows(state);

  it("renders command order identical to the catalog for all four states", () => {
    for (const current of STATES) {
      const currentRows = buildRows(current);
      const markdown = renderMarkdown(currentRows, current);
      // Compare whole command cells, not bare values: values contain spaces
      // (`classifier status`) and two of them carry an argument hint, so a
      // value-only capture would either truncate or leave the hint attached.
      const order = commandCellOrder(markdown);
      const expected = currentRows.map((row) => commandCell(row));
      assert.deepEqual(order, expected);
    }
  });

  it("shows every command exactly once", () => {
    const markdown = renderMarkdown(rows, state);
    for (const row of rows) {
      const occurrences = markdown.split(commandCell(row)).length - 1;
      assert.equal(occurrences, 1, `${row.spec.value} appeared ${occurrences} times`);
    }
  });

  it("renders a three-column row with an empty Note cell when there is no note", () => {
    const markdown = renderMarkdown(rows, state);
    assert.match(markdown, /^\| `\/bifrost on` \| Enable routing \| already on \|$/m);
    // "m" plus the ^…$ anchors are load-bearing: \s+ spans newlines, so an
    // unanchored version of this assertion still matches when the Note column
    // is dropped entirely and the next row's cells line up across the
    // boundary.
    assert.match(markdown, /^\| `\/bifrost off` \| Disable routing \| *\|$/m);
  });

  it("keeps init's parenthetical in the description column", () => {
    assert.match(
      renderMarkdown(rows, state),
      /Refresh model catalog and save setup \(pass -f to probe\)/,
    );
  });

  it("interpolates the count from the registry", () => {
    assert.match(
      renderMarkdown(rows, state),
      // "m" is load-bearing: the count is on line two, not at the string start.
      new RegExp(`^${BIFROST_COMMAND_OPTIONS.length} commands\\.`, "m"),
    );
  });

  it("states the /bifrost entry point", () => {
    assert.match(renderMarkdown(rows, state), /typing \/bifrost and pressing enter/);
  });

  it("emits one three-column header per group and nothing else in the header row", () => {
    const lines = renderMarkdown(rows, state).split("\n");
    // Asserted whole rather than by regex: a fourth column appended to the
    // header still matches every `contains`-shaped check, and a markdown
    // table takes its shape from the header, so an extra column there
    // misaligns every data row too.
    assert.deepEqual(
      lines.filter((line) => line.startsWith("| Command")),
      GROUP_LABELS.map(() => "| Command | Description | Note |"),
    );
    assert.deepEqual(
      lines.filter((line) => line.startsWith("|---")),
      GROUP_LABELS.map(() => "|---|---|---|"),
    );
  });

  it("escapes pipes and wraps angle brackets", () => {
    const first = rows[0]!;
    const modified: SurfaceRow[] = [{ ...first, spec: { ...first.spec, description: "a | b <c>" } }];
    const markdown = renderMarkdown(modified, state);
    assert.match(markdown, /a \\\| b `<c>`/);
    // The hint rides inside the command cell's own code span, which is what
    // keeps a bare `<prompt>` from parsing as a raw HTML tag.
    assert.match(renderMarkdown(rows, state), /`\/bifrost preview \[--offline\] \[--trace\] \[--json\] <prompt>`/);
  });

  it("escapes a backslash so it cannot escape the next character", () => {
    const first = rows[0]!;
    const modified: SurfaceRow[] = [{ ...first, spec: { ...first.spec, description: "a \\ b" } }];
    assert.match(renderMarkdown(modified, state), /a \\\\ b/);
  });

  it("escapes a pipe in the note so the row stays three columns", () => {
    const probe: CommandSpec = {
      value: "pipe note",
      description: "probe with a pipe in its note",
      reflects: { state: "pinned", sets: true, note: "already pinned | see docs" },
    };
    const probeRows = commandSurface({ enabled: true, pinned: true }, [probe, ...BIFROST_COMMAND_OPTIONS]);
    const markdown = renderMarkdown(probeRows, { enabled: true, pinned: true });
    const cells = cellsOf(rowFor(markdown, "pipe note"));
    assert.equal(cells.length, 3);
    assert.equal(cells[0], "`/bifrost pipe note`");
    assert.equal(cells[1], "probe with a pipe in its note");
    assert.equal(cells[2], "already pinned \\| see docs");
  });

  it("escapes a pipe in the argument hint so the code span stays one cell", () => {
    const probe: CommandSpec = {
      value: "pipe hint",
      description: "probe with a pipe in its hint",
      argumentHint: "--json | tee <prompt>",
    };
    const probeRows = commandSurface({ enabled: true, pinned: false }, [probe, ...BIFROST_COMMAND_OPTIONS]);
    const markdown = renderMarkdown(probeRows, { enabled: true, pinned: false });
    const cells = cellsOf(rowFor(markdown, "pipe hint"));
    assert.equal(cells.length, 3);
    // Only the pipe is escaped: the hint sits inside the cell's code span,
    // where `<prompt>` is already safe and backtick-wrapping it would show
    // the backticks literally.
    assert.equal(cells[0], "`/bifrost pipe hint --json \\| tee <prompt>`");
    assert.equal(cells[2], "");
  });

  it("puts a menu:common probe in Common and a bare probe in Everything else", () => {
    const commonProbe: CommandSpec = { value: "zeta common", description: "probe in the common group", menu: "common" };
    const bareProbe: CommandSpec = { value: "alpha bare", description: "probe in the tail group" };
    const probeRows = commandSurface({ enabled: true, pinned: false }, [commonProbe, bareProbe, ...BIFROST_COMMAND_OPTIONS]);
    const markdown = renderMarkdown(probeRows, { enabled: true, pinned: false });
    const common = markdown.split("## Common")[1].split("## Everything else")[0];
    const tail = markdown.split("## Everything else")[1];
    assert.match(common, /zeta common/);
    assert.doesNotMatch(common, /alpha bare/);
    assert.match(tail, /alpha bare/);
    assert.doesNotMatch(tail, /zeta common/);
  });
});

describe("renderJson", () => {
  const state = { enabled: true, pinned: false };
  const rows = buildRows(state);

  it("labels every group with the same words the markdown headings use", () => {
    const parsed = JSON.parse(renderJson(rows, state));
    assert.deepEqual(
      parsed.groups.map((g: { label: string }) => g.label),
      GROUP_LABELS,
    );
    // Both renderers read the same list, so the headings cannot disagree
    // with the labels asserted above.
    const markdown = renderMarkdown(rows, state);
    for (const label of GROUP_LABELS) {
      assert.match(markdown, new RegExp(`^## ${label}$`, "m"));
    }
  });

  it("emits explicit fields with a null hint where the catalog has none", () => {
    const parsed = JSON.parse(renderJson(rows, state));
    const all = parsed.groups.flatMap(
      (g: { rows: Array<Record<string, unknown>> }) => g.rows,
    ) as Array<Record<string, unknown>>;
    for (const row of all) {
      assert.deepEqual(Object.keys(row).sort(), ["argumentHint", "description", "inert", "note", "value"]);
    }
    assert.equal(all.find((row) => row["value"] === "off")!["argumentHint"], null);
    assert.equal(
      all.find((row) => row["value"] === "preview")!["argumentHint"],
      "[--offline] [--trace] [--json] <prompt>",
    );
  });

  it("emits state, total and the same rows", () => {
    const parsed = JSON.parse(renderJson(rows, state));
    assert.deepEqual(parsed.state, state);
    assert.equal(parsed.total, BIFROST_COMMAND_OPTIONS.length);
    assert.deepEqual(
      parsed.groups.flatMap((g: { rows: Array<{ value: string }> }) => g.rows.map((r) => r.value)).sort(),
      BIFROST_COMMAND_OPTIONS.map((c) => c.value).sort(),
    );
  });

  it("uses null for an absent note and carries the note for a no-op", () => {
    const parsed = JSON.parse(renderJson(rows, state));
    const allRows = parsed.groups.flatMap(
      (g: { rows: Array<Record<string, unknown>> }) => g.rows,
    ) as Array<Record<string, unknown>>;
    const byValue = new Map(allRows.map((r) => [String(r["value"]), r]));
    assert.equal(byValue.get("off")!["note"], null);
    assert.equal(byValue.get("off")!["inert"], false);
    assert.equal(byValue.get("on")!["note"], "already on");
    assert.equal(byValue.get("on")!["inert"], true);
    assert.equal(
      byValue.get("init")!["description"],
      BIFROST_COMMAND_OPTIONS.find((c) => c.value === "init")!.description,
    );
  });
});

describe("routing mode phrase", () => {
  it("matches the header phrase in all four states", () => {
    for (const state of STATES) {
      const expected = bifrostModePhrase(state);
      assert.match(
        renderMarkdown(buildRows(state), state),
        new RegExp(`^Bifrost command surface — routing ${expected}$`, "m"),
      );
    }
  });
});
