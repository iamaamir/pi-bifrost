import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const runner = join(process.cwd(), "scripts/run-ui-tests.py");

test("UI discovery sorts test files, ignores helpers, and propagates failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-ui-discovery-"));
  try {
    const run = () => spawnSync("python3", [runner, dir], { encoding: "utf8" });
    assert.notEqual(run().status, 0);
    writeFileSync(join(dir, "helper.py"), "raise Exception('helper executed')\n");
    writeFileSync(join(dir, "b.test.py"), "raise SystemExit(7)\n");
    writeFileSync(join(dir, "a.test.py"), "print('first')\n");
    writeFileSync(join(dir, "c.test.py"), "print('unexpected')\n");
    const result = run();
    assert.equal(result.status, 7);
    assert.match(result.stdout, /Running a\.test\.py\s+first\s+Running b\.test\.py/);
    assert.doesNotMatch(result.stdout, /unexpected|helper/);

    writeFileSync(join(dir, "b.test.py"), "print('second')\n");
    const success = run();
    assert.equal(success.status, 0);
    assert.match(success.stdout, /Running a\.test\.py\s+first\s+Running b\.test\.py\s+second\s+Running c\.test\.py\s+unexpected/);
    assert.doesNotMatch(success.stdout, /helper/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture shards partition the suite and propagate a failing shard", () => {
  // The shard join must fail closed: a shard that dies stops its survivors and
  // its exit code becomes the suite's. The stub child proves both halves, and
  // the outer timeout catches a join that waits on a survivor instead.
  const script = `
import sys
sys.dont_write_bytecode = True
import importlib.util, tempfile
spec = importlib.util.spec_from_file_location("ui_smoke", "scripts/ui-smoke.py")
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
names = list(range(50))
count = 4
slices = [names[index::count] for index in range(count)]
assert sorted(name for part in slices for name in part) == names, "shards must partition the capture list"
assert len(set(tuple(part) for part in slices)) == count
stub = tempfile.NamedTemporaryFile("w", suffix=".py", delete=False)
stub.write("import os, sys, time; i = int(os.environ['BIFROST_UI_SHARD_INDEX']); sys.exit(3) if i == 0 else time.sleep(30)")
stub.close()
module.__file__ = stub.name
try:
    code = module.run_shards(2, module.threading.Event())
finally:
    module.os.unlink(stub.name)
assert code == 3, code
print("shard-ok")
`;
  const run = spawnSync("python3", ["-c", script], { encoding: "utf8", cwd: process.cwd(), timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /shard-ok/);
});

test("shard parent cancellation and launch failure allow child cleanup", () => {
  const script = `
import sys
sys.dont_write_bytecode = True
import importlib.util, os, pathlib, signal, subprocess, tempfile, threading, time
spec = importlib.util.spec_from_file_location("ui_smoke", "scripts/ui-smoke.py")
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    stub = root / "shard.py"
    stub.write_text("import pathlib, signal, sys, time\\nroot = pathlib.Path(__file__).parent\\ndef stop(*_):\\n    (root / 'cleaned').touch()\\n    sys.exit(0)\\nsignal.signal(signal.SIGTERM, stop)\\n(root / 'ready').touch()\\ntime.sleep(10)\\n")
    module.__file__ = str(stub)
    def ready():
        deadline = time.monotonic() + 5
        while not (root / "ready").exists():
            assert time.monotonic() < deadline, "shard did not start"
            time.sleep(0.01)
    cancel = module.CaptureStop()
    previous = signal.signal(signal.SIGTERM, cancel.request_stop)
    def interrupt():
        ready()
        os.kill(os.getpid(), signal.SIGTERM)
    trigger = threading.Thread(target=interrupt)
    trigger.start()
    try:
        assert module.run_shards(1, cancel) != 0, "cancelled parent returned success"
        assert (root / "cleaned").exists(), "child cleanup did not run"
    finally:
        trigger.join(timeout=6)
        signal.signal(signal.SIGTERM, previous)
    (root / "ready").unlink()
    (root / "cleaned").unlink()
    original = subprocess.Popen
    children = []
    def launch(*args, **kwargs):
        if children:
            ready()
            raise OSError("synthetic shard launch failure")
        child = original(*args, **kwargs)
        children.append(child)
        return child
    module.subprocess.Popen = launch
    try:
        try:
            module.run_shards(2, threading.Event())
            raise AssertionError("launch failure hidden")
        except OSError as error:
            assert str(error) == "synthetic shard launch failure"
        assert (root / "cleaned").exists(), "launch failure killed child before cleanup"
        assert children[0].poll() is not None, "child not reaped"
    finally:
        module.subprocess.Popen = original
    # A shard ignoring SIGTERM must still be reaped within a bounded wait.
    (root / "ready").unlink()
    stub.write_text("import pathlib, signal, time\\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\\n(pathlib.Path(__file__).parent / 'ready').touch()\\ntime.sleep(10)\\n")
    stubborn = original([sys.executable, str(stub)])
    try:
        ready()
        module.SHARD_STOP_TIMEOUT = 0.1
        module.stop_shards([stubborn])
        assert stubborn.poll() == -signal.SIGKILL, "uncooperative shard survived"
    finally:
        if stubborn.poll() is None:
            stubborn.kill()
        stubborn.wait(timeout=3)
print("cleanup-ok")
`;
  const run = spawnSync("python3", ["-c", script], { encoding: "utf8", cwd: process.cwd(), timeout: 25000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /cleanup-ok/);
});

test("UI discovery wrappers include the four existing checks", () => {
  const dir = join(process.cwd(), "scripts/ui-tests");
  const wrappers = {
    "01-smoke.test.py": "ui-smoke.py",
    "02-probe-cancel.test.py": "test-probe-cancel-tui.py",
    "03-init-cancel.test.py": "test-init-cancel-tui.py",
    "04-server-process.test.py": "test-tui-server-process.py",
  };
  const discovered = readdirSync(dir).filter((name) => name.endsWith(".test.py"));
  for (const [wrapper, target] of Object.entries(wrappers)) {
    assert.ok(discovered.includes(wrapper), `${wrapper} is discoverable`);
    assert.ok(readFileSync(join(dir, wrapper), "utf8").includes(`runpy.run_path(str(scripts / "${target}"), run_name="__main__")`), `${wrapper} runs ${target}`);
  }
});
