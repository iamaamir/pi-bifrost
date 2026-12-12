import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BIFROST_COMMAND_OPTIONS, commandSurface } from "../modules/commands/catalog.ts";
import {
  buildCommandSurface,
  main,
  renderJson,
  renderMarkdown,
} from "../scripts/command-surface.ts";

function captureStdout(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  return run().finally(() => {
    process.stdout.write = original;
  }).then(() => chunks.join(""));
}

describe("buildCommandSurface", () => {
  it("returns every registry command exactly once", () => {
    const rows = buildCommandSurface({ enabled: true, pinned: false });
    assert.deepEqual(
      rows.map((row) => row.value).sort(),
      BIFROST_COMMAND_OPTIONS.map((command) => command.value).sort(),
    );
  });

  it("reads descriptions and hints from the registry", () => {
    const rows = buildCommandSurface({ enabled: true, pinned: false });
    for (const row of rows) {
      const spec = BIFROST_COMMAND_OPTIONS.find((command) => command.value === row.value);
      assert.ok(spec, `missing spec for ${row.value}`);
      assert.equal(row.description, spec.description);
      assert.equal(row.argumentHint, spec.argumentHint ?? null);
    }
  });

  it("preserves dashboard order for all four explicit states", () => {
    for (const state of [
      { enabled: true, pinned: false },
      { enabled: true, pinned: true },
      { enabled: false, pinned: false },
      { enabled: false, pinned: true },
    ]) {
      assert.deepEqual(
        buildCommandSurface(state).map((row) => row.value),
        commandSurface(state).map(({ spec }) => spec.value),
        JSON.stringify(state),
      );
    }
  });

  it("marks only the no-op reflected members for the selected state", () => {
    const rows = buildCommandSurface({ enabled: true, pinned: false });
    const byValue = new Map(rows.map((row) => [row.value, row]));
    assert.deepEqual([byValue.get("off")?.inert, byValue.get("off")?.note], [false, null]);
    assert.deepEqual([byValue.get("on")?.inert, byValue.get("on")?.note], [true, "already on"]);
    assert.deepEqual([byValue.get("pin")?.inert, byValue.get("pin")?.note], [false, null]);
    assert.deepEqual([byValue.get("unpin")?.inert, byValue.get("unpin")?.note], [true, "already unpinned"]);
  });
});

describe("renderMarkdown", () => {
  const state = { enabled: true, pinned: false };
  const rows = buildCommandSurface(state);
  const markdown = renderMarkdown(rows, state);

  it("states mode, count, and entry point", () => {
    assert.match(markdown, /^Bifrost command surface — routing on$/m);
    assert.match(markdown, new RegExp(`^${BIFROST_COMMAND_OPTIONS.length} commands\\.`, "m"));
    assert.match(markdown, /Open the surface by typing \/bifrost and pressing enter\./);
  });

  it("renders all groups and every command once", () => {
    assert.match(markdown, /^## State toggles$/m);
    assert.match(markdown, /^## Common$/m);
    assert.match(markdown, /^## Everything else$/m);
    for (const command of BIFROST_COMMAND_OPTIONS) {
      const hint = command.argumentHint ? ` ${command.argumentHint}` : "";
      const cell = `\`/bifrost ${command.value}${hint}\``;
      assert.equal(markdown.split(cell).length - 1, 1, cell);
    }
  });

  it("keeps descriptions bare and puts inert notes in the note column", () => {
    assert.match(markdown, /^\| `\/bifrost off` \| Disable routing \|  \|$/m);
    assert.match(markdown, /^\| `\/bifrost on` \| Enable routing \| already on \|$/m);
    assert.match(markdown, /^\| `\/bifrost init` \| Refresh model catalog and save setup \(pass -f to probe\) \|  \|$/m);
  });

  it("preserves command order for all four states", () => {
    for (const current of [
      { enabled: true, pinned: false },
      { enabled: true, pinned: true },
      { enabled: false, pinned: false },
      { enabled: false, pinned: true },
    ]) {
      const output = renderMarkdown(buildCommandSurface(current), current);
      const order = [...output.matchAll(/^\| `\/bifrost (.+?)` \|/gm)].map((match) => match[1]);
      const expected = commandSurface(current).map(({ spec }) => {
        const hint = spec.argumentHint ? ` ${spec.argumentHint}` : "";
        return `${spec.value}${hint}`;
      });
      assert.deepEqual(order, expected, JSON.stringify(current));
    }
  });

  it("escapes pipes and wraps angle brackets in code spans", () => {
    const output = renderMarkdown([
      { ...rows[0], description: "a | b <c>", argumentHint: "<x|y>" },
    ], state);
    assert.match(output, /a \\\| b `<c>`/);
    assert.match(output, /`\/bifrost off `<x\\|y>`/);
  });
});

describe("renderJson", () => {
  it("emits state, total, groups, and null notes", () => {
    const state = { enabled: false, pinned: true };
    const parsed = JSON.parse(renderJson(buildCommandSurface(state), state)) as {
      state: { enabled: boolean; pinned: boolean };
      total: number;
      groups: Array<{ group: string; label: string; rows: Array<{ value: string; inert: boolean; note: string | null }> }>;
    };
    assert.deepEqual(parsed.state, state);
    assert.equal(parsed.total, BIFROST_COMMAND_OPTIONS.length);
    assert.deepEqual(parsed.groups.map((group) => group.group), ["state", "common", "other"]);
    const stateRows = parsed.groups[0].rows;
    assert.deepEqual(stateRows.slice(0, 4).map((row) => [row.value, row.inert, row.note]), [
      ["on", false, null],
      ["off", true, "already off"],
      ["unpin", false, null],
      ["pin", true, "already pinned"],
    ]);
  });

  it("includes every command exactly once", () => {
    const parsed = JSON.parse(renderJson(buildCommandSurface({ enabled: true, pinned: false }), { enabled: true, pinned: false })) as {
      groups: Array<{ rows: Array<{ value: string }> }>;
    };
    const values = parsed.groups.flatMap((group) => group.rows.map((row) => row.value)).sort();
    assert.deepEqual(values, BIFROST_COMMAND_OPTIONS.map((command) => command.value).sort());
  });
});

describe("command-surface cli", () => {
  it("defaults to enabled=true pinned=false and prints markdown", async () => {
    const out = await captureStdout(() => main([]));
    assert.match(out, /^Bifrost command surface — routing on$/m);
    assert.match(out, /^\| `\/bifrost off` \| Disable routing \|  \|$/m);
  });

  it("prints JSON with explicit state flags", async () => {
    const out = await captureStdout(() => main(["--json", "--enabled=false", "--pinned=true"]));
    const parsed = JSON.parse(out) as { state: { enabled: boolean; pinned: boolean } };
    assert.deepEqual(parsed.state, { enabled: false, pinned: true });
  });

  it("emits JSON only when --json is selected", async () => {
    const out = await captureStdout(() => main(["--enabled=false", "--pinned=false", "--json"]));
    assert.equal(out.trimStart().startsWith("{"), true);
    JSON.parse(out);
  });

  it("rejects unknown flags", async () => {
    await assert.rejects(() => main(["--nope"]), /unknown flag: --nope/);
  });

  it("rejects invalid boolean values", async () => {
    await assert.rejects(() => main(["--enabled=maybe"]), /invalid --enabled value: maybe/);
  });
});
