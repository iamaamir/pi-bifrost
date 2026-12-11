// Deterministic coverage for the terminal-screen parser that renders Bifrost's
// UI snapshots. The parser is Python, so each case replays a small ANSI fixture
// through the real `scripts/ui-smoke.py` Screen class. Only image rendering
// needs Pillow, so these cases run on the documented `npm ci` setup; the UI
// smoke job installs Pillow separately for the snapshots themselves.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WIDTH = 12;

const RENDER = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[3])
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
screen = module.Screen(int(sys.argv[1]), int(sys.argv[2]))
screen.parse(sys.stdin.buffer.read().decode("utf-8", "replace"))
print("\\n".join(screen.lines()), end="")
`;

/** Replay ANSI bytes through a capture parser and return its rows. */
function render(ansi, height = 4, parser = join(ROOT, "scripts", "ui-smoke.py")) {
  return execFileSync("python3", ["-B", "-c", RENDER, String(WIDTH), String(height), parser], {
    cwd: ROOT, input: ansi, encoding: "utf8",
  }).split("\n");
}

/** A row padded to the terminal width, exactly how Pi emits a frame line. */
const padded = (text) => `${text}${" ".repeat(Math.max(0, WIDTH - text.length))}`;

/** One full frame: home the cursor, then emit both padded rows. */
const frame = `\x1b[H${"R".repeat(WIDTH)}\r\n${padded("anchor")}\r\n`;

describe("ui-smoke screen parser", () => {
  it("loads and parses without Pillow installed", () => {
    // `npm test` discovers this file on a machine that only ran `npm ci`, which
    // does not install Pillow. Importing the module must not require it.
    const script = `
import importlib.abc, importlib.util, sys
class BlockPillow(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name == "PIL" or name.startswith("PIL."):
            raise ModuleNotFoundError("No module named 'PIL'")
        return None
sys.meta_path.insert(0, BlockPillow())
sys.modules.pop("PIL", None)
spec = importlib.util.spec_from_file_location("ui_smoke", "scripts/ui-smoke.py")
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
screen = module.Screen(4, 2)
screen.parse("abcd")
print("|".join(screen.lines()), end="")
`;
    const rows = execFileSync("python3", ["-B", "-c", script], { cwd: ROOT, encoding: "utf8" });
    assert.equal(rows, "abcd|", "the parser must work with no image renderer installed");
  });

  it("requires grouped native notice text and rejects an obsolete allowance widget", () => {
    const script = `
import importlib.util, itertools, pathlib, sys, tempfile, threading
spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
clock = itertools.count(0, 9)
module.time.monotonic = lambda: next(clock)
module.Screen.draw = lambda self, path: None
with tempfile.TemporaryDirectory() as directory:
    module.OUT = pathlib.Path(directory)
    log = module.OUT / "frame.log"
    def capture(text, required, absent=()):
        log.write_text(text)
        return module.allowance_capture_frame(log, (60, 24), "assertion-control", required, threading.Event(), absent=absent)
    capture("general healthy", ("general healthy",), ("Bifrost · Allowance pressure",))
    capture("Dimout protection inactive for general, secondary\\r\\nAutomatic acquisition is unsupported for this binding.",
            ("Dimout protection inactive for general, secondary", "Automatic acquisition is unsupported for this binding."))
    for text, required, absent, expected in [
        ("general healthy\\r\\nBifrost · Allowance pressure", ("general healthy",), ("Bifrost · Allowance pressure",), "obsolete"),
        ("Normal routing continues.", ("Automatic acquisition is unsupported for this binding.",), (), "missing"),
    ]:
        try:
            capture(text, required, absent)
        except AssertionError as error:
            assert expected in str(error), str(error)
        else:
            raise AssertionError("capture accepted the injected " + expected + " state")
`;
    const parser = join(ROOT, "scripts", "ui-smoke.py");
    const check = (path) => execFileSync("python3", ["-B", "-c", script, path], { cwd: ROOT, encoding: "utf8", stdio: "pipe" });
    check(parser);
    const source = readFileSync(parser, "utf8");
    const guard = `    for value in absent:\n        if value in frame_text:\n            raise AssertionError(f"{name}: obsolete {value!r}: {frame_text}")\n`;
    assert.equal(source.split(guard).length, 2);
    const dir = mkdtempSync(join(tmpdir(), "bifrost-ui-absence-fault-"));
    try {
      const mutated = join(dir, "ui-smoke.py");
      writeFileSync(mutated, source.replace(guard, ""));
      assert.throws(() => check(mutated), (error) => {
        assert.equal(error.status, 1);
        assert.match(error.stderr.toString(), /AssertionError: capture accepted the injected obsolete state/);
        return true;
      });
      assert.equal(readFileSync(parser, "utf8"), source, "fault must leave the real smoke harness unchanged");
      check(parser);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects missing native picker and notice interaction witnesses", () => {
    const script = `
import importlib.util, pathlib, sys, tempfile
spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
notice = "Notice expansion fixture\\nMain message stays visible.\\n"
fixtures = [
    ("dashboard-scrolled", "→ /bifrost validate (12/27)", "(12/27)"),
    ("dashboard-selected", "Bifrost validate: validation (loaded effective config)", "Bifrost validate"),
    ("dashboard-cancelled", "picker-returned-control", "picker-returned-control"),
    ("notice-collapsed", notice + "Collapsed fixture summary (ctrl+o to expand)", "(ctrl+o to expand)"),
    ("notice-expanded", notice + "Expanded fixture detail", "Expanded fixture detail"),
]
with tempfile.TemporaryDirectory() as directory:
    module.OUT = pathlib.Path(directory)
    for name, good, witness in fixtures:
        path = module.OUT / (name + ".txt")
        path.write_text(good)
        module.validate_capture_assertions(name)
        path.write_text(good.replace(witness, ""))
        try:
            module.validate_capture_assertions(name)
        except AssertionError:
            pass
        else:
            raise AssertionError(name + " accepted its missing interaction witness")
`;
    execFileSync("python3", ["-B", "-c", script, join(ROOT, "scripts/ui-smoke.py")], { cwd: ROOT, stdio: "pipe" });
  });

  it("defers the wrap at the terminal edge", () => {
    const rows = render(`${"A".repeat(WIDTH)}\r\n${"B"}`);
    assert.equal(rows[0], "A".repeat(WIDTH));
    assert.equal(rows[1], "B", "the row after a full-width line keeps its place");
  });

  it("keeps a padded frame anchored across redraws", () => {
    // Pi redraws by homing the cursor and re-emitting padded rows. Eager
    // wrapping would add one blank row per padded row, so the anchor drifts.
    const rows = render(frame.repeat(4));
    assert.equal(rows[0], "R".repeat(WIDTH));
    assert.equal(rows[1], "anchor");
    assert.equal(rows[2], "");
  });

  it("fault control: an eager wrap moves the anchored row", () => {
    // The defect this guards against: wrapping as soon as the last column is
    // written. The mutation is applied to the production parser itself, so a
    // parser change that makes the anchor assertion insensitive shows up here
    // as a fault control that no longer goes RED.
    const source = readFileSync(join(ROOT, "scripts", "ui-smoke.py"), "utf8");
    const deferred = `        if self.col + 1 >= self.width:\n            self.col = self.width - 1\n            self.wrap_pending = True`;
    assert.ok(source.includes(deferred), "the deferred-wrap anchor must exist in the parser");
    const mutated = source.replace(deferred, `        if self.col + 1 >= self.width:\n            self.newline()`);
    const dir = mkdtempSync(join(tmpdir(), "bifrost-ui-fault-"));
    try {
      const parser = join(dir, "ui-smoke.py");
      writeFileSync(parser, mutated);
      // A taller screen keeps the redraws from scrolling, so the shifted row
      // is read directly instead of through a scroll offset.
      const rows = render(frame.repeat(4), 8, parser);
      assert.notEqual(rows[1], "anchor", "an eager wrap must move the anchored row");
      assert.equal(rows[2], "anchor", "the eager wrap pushes the anchor down one row");
      // The same fixture through the real parser keeps the anchor, so the
      // difference comes from the mutation and not from the fixture.
      assert.equal(render(frame.repeat(4), 8)[1], "anchor");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
