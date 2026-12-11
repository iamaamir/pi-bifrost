import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendRecord,
  collectFunctions,
  computeCrap,
  coverageFor,
  displayPath,
  gitState,
  makeRecord,
  readHistory,
  renderTrend,
  resolveOptions,
  summarize,
  targetFiles,
} from "../scripts/crap-report.mjs";

function sampleRows() {
  return [
    { location: "a.ts:1", name: "bad", complexity: 12, coverage: 0, crap: 156 },
    { location: "b.ts:2", name: "ok", complexity: 3, coverage: 90, crap: 3 },
    { location: "c.ts:3", name: "borderline", complexity: 6, coverage: 90, crap: 6.1 },
  ];
}

test("the default CRAP inventory includes nested runtime TS and excludes module tests", () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-crap-inventory-"));
  try {
    mkdirSync(join(root, "modules", "alpha", "tests", "fixtures"), { recursive: true });
    mkdirSync(join(root, "modules", "alpha", "nested"), { recursive: true });
    mkdirSync(join(root, "modules", "beta"), { recursive: true });
    const body = "export const value = 1;\n";
    writeFileSync(join(root, "a.ts"), body);
    writeFileSync(join(root, "modules/alpha/widget.ts"), body);
    writeFileSync(join(root, "modules/alpha/nested/deep.ts"), body);
    writeFileSync(join(root, "modules/beta/thing.ts"), body);
    writeFileSync(join(root, "modules/alpha/tests/widget.test.ts"), body);
    writeFileSync(join(root, "modules/alpha/tests/fixtures/helper.ts"), body);
    writeFileSync(join(root, "skip.d.ts"), "declare const x: number;\n");
    assert.deepEqual(targetFiles([], root).map((file) => file.slice(root.length + 1).replaceAll("\\", "/")).sort(), [
      "a.ts", "modules/alpha/nested/deep.ts", "modules/alpha/widget.ts", "modules/beta/thing.ts",
    ]);
    assert.deepEqual(targetFiles(["explicit.ts"], root), [join(root, "explicit.ts")],
      "explicit file arguments still win over discovery");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CRAP formula matches the published metric", () => {
  // Minimum score: complexity 1, fully covered.
  assert.equal(computeCrap(1, 100), 1);
  // Complexity 5 with zero coverage lands exactly on the threshold of 30.
  assert.equal(computeCrap(5, 0), 30);
  // The metric's documented example: complexity 10 needs about 42%
  // coverage to drop below 30, but 41% leaves it above.
  assert.ok(computeCrap(10, 42) < 30);
  assert.ok(computeCrap(10, 41) > 30);
  // More coverage can never raise the score.
  assert.ok(computeCrap(8, 90) < computeCrap(8, 50));
});

const SNIPPET = `
function greet(name: string) {
  if (name && name.length > 0) {
    return "hi " + name;
  } else {
    return "hi";
  }
}
const outer = (x: number) => {
  if (x > 0) return 1;
  const inner = (y: number) => {
    if (y) return 1;
    if (y > 2) return 2;
    if (y > 3) return 3;
    return 0;
  };
  return inner(x);
};
`;

test("options fall back to built-in defaults", () => {
  const options = resolveOptions([], {});
  assert.equal(options.threshold, 30);
  assert.equal(options.coverage, "coverage/coverage-final.json");
  assert.equal(options.failAbove, null);
  assert.equal(options.showAll, false);
  assert.deepEqual(options.files, []);
  assert.deepEqual(options.sources, {
    threshold: "default",
    failAbove: "default",
    coverage: "default",
    history: "default",
  });
});

test("package.json crap block overrides defaults", () => {
  const options = resolveOptions([], {
    threshold: 55,
    coverage: "build/cov.json",
    failAbove: 60,
  });
  assert.equal(options.threshold, 55);
  assert.equal(options.coverage, "build/cov.json");
  assert.equal(options.failAbove, 60);
  assert.deepEqual(options.sources, {
    threshold: "package.json",
    failAbove: "package.json",
    coverage: "package.json",
    history: "default",
  });
});

test("CLI flags override the package.json crap block", () => {
  const options = resolveOptions(["--threshold", "10", "--fail-above", "5", "a.ts"], {
    threshold: 55,
    coverage: "build/cov.json",
    failAbove: 60,
  });
  assert.equal(options.threshold, 10);
  assert.equal(options.failAbove, 5);
  assert.equal(options.coverage, "build/cov.json"); // config still applies where no flag exists
  assert.deepEqual(options.files, ["a.ts"]);
  assert.equal(options.sources.threshold, "cli");
});

test("a null failAbove config value means no gate", () => {
  const options = resolveOptions([], { failAbove: null });
  assert.equal(options.failAbove, null);
  assert.equal(options.sources.failAbove, "default");
});

test("invalid configuration fails with a clear error", () => {
  assert.throws(() => resolveOptions([], { threshold: "abc" }), /finite number/);
  assert.throws(() => resolveOptions([], { threshold: 0 }), /greater than 0/);
  assert.throws(() => resolveOptions([], { coverage: "" }), /non-empty string/);
  assert.throws(() => resolveOptions(["--nope"], {}), /Unknown flag/);
  assert.throws(() => resolveOptions(["--threshold"], {}), /expects a number/);
});

test("displayPath shortens in-tree paths and keeps outside paths absolute", () => {
  assert.equal(displayPath("/repo/src/a.ts", "/repo"), "src/a.ts");
  assert.equal(displayPath("/repo/a.ts", "/repo"), "a.ts");
  // A path outside the working directory stays absolute instead of
  // rendering as "../../..", which would hide where the code lives.
  assert.equal(displayPath("/elsewhere/a.ts", "/repo"), "/elsewhere/a.ts");
});

test("summarize counts flagged functions and finds the worst one", () => {
  const summary = summarize(sampleRows(), 30);
  assert.equal(summary.functions, 3);
  assert.equal(summary.flagged, 1);
  assert.equal(summary.percentFlagged, 33.3);
  assert.equal(summary.max, 156);
  assert.equal(summary.worst, "a.ts:1 bad");
  assert.deepEqual(summarize([], 30), {
    functions: 0,
    flagged: 0,
    percentFlagged: 0,
    max: 0,
    worst: null,
  });
});

test("makeRecord captures the revision, threshold and counts", () => {
  const { runId: _runId, attempt: _attempt, ...record } = makeRecord(sampleRows(), 30, {
    at: "2026-01-02T03:04:05.000Z",
    revision: "abc1234",
    dirty: false,
  });
  assert.deepEqual(record, {
    at: "2026-01-02T03:04:05.000Z",
    revision: "abc1234",
    dirty: false,
    threshold: 30,
    coverageKind: "statement",
    functions: 3,
    flagged: 1,
    percentFlagged: 33.3,
    max: 156,
    worst: "a.ts:1 bad",
  });
  assert.equal(makeRecord(sampleRows(), 30, { revision: "abc1234", dirty: null }).dirty, null,
    "unknown Git cleanliness must survive snapshot creation");
});

test("a snapshot from a dirty tree is marked in the trend", () => {
  const clean = { at: "2026-01-01T00:00:00.000Z", revision: "aaaaaaa", dirty: false, threshold: 30, functions: 10, flagged: 2, percentFlagged: 20, max: 40 };
  const dirty = { at: "2026-01-02T00:00:00.000Z", revision: "bbbbbbb", dirty: true, threshold: 30, functions: 10, flagged: 1, percentFlagged: 10, max: 40 };
  const trend = renderTrend([clean, dirty], 30);
  assert.match(trend, /aaaaaaa\s/);
  assert.match(trend, /bbbbbbb\*/);
  assert.match(trend, /recorded with uncommitted changes/);
  // A clean history carries no warning.
  assert.doesNotMatch(renderTrend([clean], 30), /uncommitted/);
});

test("an empty history renders guidance instead of a table", () => {
  assert.match(renderTrend([], 30), /No CRAP history yet/);
});

test("renderTrend shows per-snapshot rows and the overall direction", () => {
  const records = [
    { at: "2026-01-01T00:00:00.000Z", revision: "aaaaaaa", threshold: 30, functions: 100, flagged: 20, percentFlagged: 20, max: 500 },
    { at: "2026-02-01T00:00:00.000Z", revision: "bbbbbbb", threshold: 30, functions: 110, flagged: 14, percentFlagged: 12.7, max: 480 },
    { at: "2026-03-01T00:00:00.000Z", revision: "ccccccc", threshold: 30, functions: 120, flagged: 16, percentFlagged: 13.3, max: 470 },
  ];
  const trend = renderTrend(records, 30);
  const lines = trend.split("\n");
  assert.match(lines[0], /CRAP trend \(threshold 30\)/);
  assert.match(lines[4], /2026-01-01 00:00\s+aaaaaaa\?\s+30\s+100\s+20\s+20%/);
  assert.match(lines[5], /-6/); // 20 -> 14 is an improvement
  assert.match(lines[6], /\+2/); // 14 -> 16 is a drift
  assert.match(trend, /20 → 16 \(-4\), improving\./);
});

test("renderTrend warns when thresholds differ across snapshots", () => {
  const base = {
    at: "2026-01-01T00:00:00.000Z",
    revision: "aaaaaaa",
    dirty: false,
    functions: 10,
    flagged: 2,
    percentFlagged: 20,
    max: 40,
  };
  const mixed = renderTrend(
    [
      { ...base, threshold: 30 },
      { ...base, at: "2026-01-02T00:00:00.000Z", threshold: 55 },
    ],
    30,
  );
  assert.match(mixed, /different thresholds \(30, 55\)/);
  // A consistent threshold carries no warning.
  assert.doesNotMatch(
    renderTrend([{ ...base, threshold: 30 }], 30),
    /different thresholds/,
  );
});

test("renderTrend reports a drift as drifting up", () => {
  const records = [
    { at: "2026-01-01T00:00:00.000Z", revision: "a", threshold: 30, functions: 10, flagged: 1, percentFlagged: 10, max: 40 },
    { at: "2026-01-02T00:00:00.000Z", revision: "b", threshold: 30, functions: 10, flagged: 3, percentFlagged: 30, max: 90 },
  ];
  assert.match(renderTrend(records, 30), /1 → 3 \(\+2\), drifting up\./);
});

test("records append to and read back from a history file", () => {
  const dir = mkdtempSync(join(tmpdir(), "crap-history-"));
  const file = join(dir, "nested", "crap-history.jsonl");
  assert.deepEqual(readHistory(file), []); // missing file reads as empty

  const first = makeRecord(sampleRows(), 30, { at: "2026-01-01T00:00:00.000Z", revision: "a" });
  const second = makeRecord(sampleRows(), 25, { at: "2026-01-02T00:00:00.000Z", revision: "b" });
  appendRecord(file, first);
  appendRecord(file, second);

  const records = readHistory(file);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], first);
  assert.equal(records[1].threshold, 25);
  // One snapshot per line, so the file stays diff-friendly and append-only.
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2);
});

test("an unreadable history line fails with a clear error", () => {
  const dir = mkdtempSync(join(tmpdir(), "crap-history-bad-"));
  const file = join(dir, "crap-history.jsonl");
  writeFileSync(file, '{"at":"2026-01-01T00:00:00.000Z","flagged":1}\nnot json\n');
  assert.throws(() => readHistory(file), /unreadable history line/);
});

test("history defaults to the docs path and can be reconfigured", () => {
  assert.equal(resolveOptions([], {}).history, "docs/quality/crap-history.jsonl");
  assert.equal(
    resolveOptions([], { history: "custom/history.jsonl" }).history,
    "custom/history.jsonl",
  );
  assert.throws(() => resolveOptions([], { history: "" }), /non-empty string/);
});

const HISTORY_FLAGS = ["--record", "--trend"];

for (const flag of HISTORY_FLAGS) {
  test(`${flag} is accepted and is off by default`, () => {
    const options = resolveOptions([flag], {});
    assert.equal(options[flag.slice(2)], true);
    const defaults = resolveOptions([], {});
    assert.equal(defaults[flag.slice(2)], false);
  });
}

test("complexity counts decision points but not nested functions", () => {
  const functions = collectFunctions(SNIPPET, "snippet.ts");
  const byName = new Map(functions.map((f) => [f.name, f]));
  // greet: one if + one && => 3.
  assert.equal(byName.get("greet").complexity, 3);
  // outer: one if; the inner arrow's three ifs belong to inner, not outer.
  assert.equal(byName.get("outer").complexity, 2);
  assert.equal(byName.get("inner").complexity, 4);
});

test("coverage is attributed only to a function's own statements", () => {
  const functions = collectFunctions(SNIPPET, "snippet.ts");
  const outer = functions.find((f) => f.name === "outer");
  const inner = functions.find((f) => f.name === "inner");

  // Fake istanbul entry: outer's own if (missed) plus two statements
  // inside inner (one hit, one missed).
  const statementMap = {
    a: { start: { line: outer.startLine + 1, column: 0 }, end: { line: outer.startLine + 1, column: 10 } },
    b: { start: { line: inner.startLine + 1, column: 0 }, end: { line: inner.startLine + 1, column: 10 } },
    c: { start: { line: inner.startLine + 2, column: 0 }, end: { line: inner.startLine + 2, column: 10 } },
  };
  const entry = { statementMap, s: { a: 0, b: 5, c: 0 } };

  // Inner statements must not count toward outer: outer has only its
  // own missed statement => 0% coverage.
  assert.equal(coverageFor(entry, outer), 0);
  // Inner sees both of its statements, one covered => 50%.
  assert.equal(coverageFor(entry, inner), 50);
  // A file with no coverage data stays unknown (scored conservatively).
  assert.equal(coverageFor(null, outer), null);
});

test("logical assignments add one decision each", () => {
  const [fn] = collectFunctions("function f(a,b,c){ a ||= 1; b &&= 2; c ??= 3; }");
  assert.equal(fn.complexity, 4);
});

test("same-line siblings and equal-end nested arrows retain own coverage", () => {
  const [left, right, outer, inner] = collectFunctions(
    "const left = () => 1; const right = () => 2; const outer = () => () => 3;",
  );
  const loc = (start, end) => ({ start: { line: 1, column: start }, end: { line: 1, column: end } });
  const entry = { statementMap: { left: loc(13, 20), right: loc(36, 43), inner: loc(65, 72) }, s: { left: 0, right: 1, inner: 1 } };
  assert.equal(coverageFor(entry, left), 0);
  assert.equal(coverageFor(entry, right), 100);
  assert.equal(coverageFor(entry, outer), null);
  assert.equal(coverageFor(entry, inner), 100);
});

test("missing coverage stays unknown; genuine empty body is fully covered", () => {
  const [nonempty, empty] = collectFunctions("function nonempty() { return 1; } function empty() {}");
  assert.equal(coverageFor({ statementMap: {}, s: {} }, nonempty), null);
  assert.equal(coverageFor({ statementMap: {}, s: {} }, empty), 100);
  assert.equal(coverageFor({ statementMap: { x: { start: { line: 1 } } }, s: { x: 0 } }, nonempty), null);
  assert.equal(coverageFor(null, nonempty), null);
});

test("empty functions with parameter initializers need measured coverage", () => {
  const [plain, initialized] = collectFunctions("function plain() {}\nfunction initialized(x = 1) {}");
  const loc = { start: { line: 2, column: 25 }, end: { line: 2, column: 26 } };
  assert.equal(coverageFor({ statementMap: {}, s: {} }, plain), 100);
  assert.equal(coverageFor({ statementMap: {}, s: {} }, initialized), null);
  assert.equal(coverageFor({ statementMap: { a: loc }, s: { a: 0 } }, initialized), 0);
  assert.equal(coverageFor({ statementMap: { a: loc }, s: { a: 1 } }, initialized), 100);
});

test("git status failure records unknown cleanliness", () => {
  const result = { "rev-parse": { status: 0, stdout: "a".repeat(40) + "\n" }, status: { status: 1, stdout: "" } };
  const state = gitState((_cmd, args) => result[args[0]]);
  assert.deepEqual(state, { revision: "a".repeat(40), dirty: null });
  assert.match(renderTrend([{ at: "2026-01-01", revision: state.revision, dirty: state.dirty, threshold: 30, functions: 1, flagged: 0, max: 1 }], 30), /unknown working-tree status/);
  assert.deepEqual(gitState(() => ({ status: 1, stdout: "" })), { revision: "unknown", dirty: null });
  assert.deepEqual(gitState(() => { throw new Error("no git"); }), { revision: "unknown", dirty: null });
});

test("real c8 maps empty declarations and same-line functions without false credit", () => {
  const root = mkdtempSync(join(tmpdir(), "bifrost-crap-c8-"));
  try {
    const file = join(root, "sample.mjs");
    const coverageDir = join(root, "coverage");
    const source = "if (false) {\n  function empty() {}\n}\nexport const left = () => 1; export const right = () => 2;\nright();\n";
    writeFileSync(file, source);
    const c8 = fileURLToPath(new URL("../node_modules/c8/bin/c8.js", import.meta.url));
    // c8 defaults its temp directory to NODE_V8_COVERAGE. Point the fixture at
    // its own path so a child c8 cannot race the outer coverage run's temp dir.
    const env = { ...process.env, NODE_V8_COVERAGE: join(coverageDir, "tmp") };
    const run = spawnSync(process.execPath, [c8, "--reporter=json", `--reports-dir=${coverageDir}`, process.execPath, file], { encoding: "utf8", cwd: root, env });
    assert.equal(run.status, 0, run.stderr);
    const entry = Object.values(JSON.parse(readFileSync(join(coverageDir, "coverage-final.json"), "utf8")))[0];
    assert.ok(entry, "real c8 entry exists");
    const emptyStatement = Object.entries(entry.statementMap).find(([, loc]) => loc.start.line === 2);
    assert.ok(emptyStatement, "c8 maps the empty declaration");
    assert.equal(entry.s[emptyStatement[0]], 0, "c8 maps it as uncovered");
    const functions = collectFunctions(source, file);
    assert.equal(coverageFor(entry, functions.find((fn) => fn.name === "empty")), 100);
    // c8 uses a whole-line declaration for both siblings; neither owns it.
    assert.equal(coverageFor(entry, functions.find((fn) => fn.name === "left")), null);
    assert.equal(coverageFor(entry, functions.find((fn) => fn.name === "right")), null);
    const tsFile = join(root, "sample.ts");
    writeFileSync(tsFile, source);
    // Drive the actual CLI with real c8 coverage for this exact TS file.
    const tsCoverage = spawnSync(process.execPath, [c8, "--reporter=json", `--reports-dir=${coverageDir}`, process.execPath, tsFile], { encoding: "utf8", cwd: root, env });
    assert.equal(tsCoverage.status, 0, tsCoverage.stderr);
    writeFileSync(join(root, "package.json"), JSON.stringify({ crap: { coverage: join(coverageDir, "coverage-final.json") } }));
    const cli = fileURLToPath(new URL("../scripts/crap-report.mjs", import.meta.url));
    const invoke = (threshold) => spawnSync(process.execPath, [cli, "--all", "--fail-above", String(threshold), tsFile], { encoding: "utf8", cwd: root });
    const failed = invoke(1);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /100%\s+\S+:2\s+empty\s*$/m);
    assert.match(failed.stdout, /\?\s+\S+:4\s+left\s*$/m);
    assert.match(failed.stdout, /\?\s+\S+:4\s+right\s*$/m);
    assert.match(failed.stderr, /FAIL: 2 function\(s\)/);
    const passed = invoke(2);
    assert.equal(passed.status, 0, passed.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("complexityOf scores loops, switches, catch, and ternaries", () => {
  const source = `
function demo(items: string[], flag: boolean) {
  try {
    for (const item of items) {
      if (item === "a") continue;
    }
    while (flag) break;
    switch (items[0]) {
      case "x":
        break;
      case "y":
        break;
      default:
        break;
    }
    return flag ? 1 : 0;
  } catch {
    return -1;
  }
}
`;
  const fn = collectFunctions(source, "demo.ts").find(
    (f) => f.name === "demo",
  );
  // 1 + for + if + while + 2 cases + ternary + catch = 8.
  assert.equal(fn.complexity, 8);
});
