// Deterministic coverage for ui-smoke process-group cleanup. The cleanup logic
// lives in scripts/ui-smoke.py; tests exercise it through python3 subprocesses
// so they stay close to the real runtime and do not require Pillow.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function runPy(script, args = []) {
  return execFileSync("python3", ["-B", "-c", script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
}

const LOAD = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
`;

describe("ui-smoke process-group cleanup", () => {
  it("normal-exit control: leader exits on SIGTERM with no descendants", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
proc = subprocess.Popen([sys.executable, "-B", "-c", "import signal,sys,time; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); time.sleep(30)"], preexec_fn=os.setsid)
pgid = os.getpgid(proc.pid)
time.sleep(0.1)
ok, detail = ui.stop_process_group(proc, pgid, term_timeout=2, kill_timeout=2)
alive = ui.process_group_empty(pgid)
print(json.dumps({"ok": ok, "detail": detail, "alive": alive, "rc": proc.poll()}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.equal(result.alive, true, out);
    assert.notEqual(result.rc, null, out);
  });

  it("stops a same-group descendant when leader exits on SIGTERM", () => {
    const childPidFile = mkdtempSync(join(tmpdir(), "ui-smoke-cleanup-"));
    const pidFile = join(childPidFile, "child.pid");
    try {
      const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
pid_file = sys.argv[2]
child_code = r"""
import os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(sys.argv[1], "w") as f:
    f.write(str(os.getpid()))
    f.flush()
time.sleep(60)
"""
leader_code = r"""
import os, signal, subprocess, sys, time
pid_file = sys.argv[1]
subprocess.Popen([sys.executable, "-B", "-c", sys.argv[2], pid_file])
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
time.sleep(60)
"""
proc = subprocess.Popen([sys.executable, "-B", "-c", leader_code, pid_file, child_code], preexec_fn=os.setsid)
pgid = os.getpgid(proc.pid)
for _ in range(100):
    if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:
        break
    time.sleep(0.05)
child_pid = int(open(pid_file).read().strip())
ok, detail = ui.stop_process_group(proc, pgid, term_timeout=2, kill_timeout=2)
time.sleep(0.1)
group_empty = ui.process_group_empty(pgid)
try:
    os.kill(child_pid, 0)
    child_alive = True
except ProcessLookupError:
    child_alive = False
except PermissionError:
    child_alive = True
print(json.dumps({"ok": ok, "detail": detail, "group_empty": group_empty, "child_alive": child_alive, "child_pid": child_pid}))
`, [join(ROOT, "scripts", "ui-smoke.py"), pidFile]);
      const result = JSON.parse(out.trim());
      assert.equal(result.ok, true, out);
      assert.equal(result.group_empty, true, out);
      assert.equal(result.child_alive, false, out);
    } finally {
      rmSync(childPidFile, { recursive: true, force: true });
    }
  });

  it("escalates when leader ignores SIGTERM", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
proc = subprocess.Popen([sys.executable, "-B", "-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"], preexec_fn=os.setsid)
pgid = os.getpgid(proc.pid)
time.sleep(0.1)
ok, detail = ui.stop_process_group(proc, pgid, term_timeout=0.5, kill_timeout=2)
group_empty = ui.process_group_empty(pgid)
print(json.dumps({"ok": ok, "detail": detail, "group_empty": group_empty, "rc": proc.poll()}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.equal(result.group_empty, true, out);
    assert.notEqual(result.rc, null, out);
  });

  it("preserves fixture when cleanup cannot verify group is empty", () => {
    const out = runPy(`
${LOAD}
import json, os, shutil, signal, subprocess, sys, tempfile, time
ui = module

# Synthetic case: leader exits, but group-empty probe reports non-empty.
# This exercises the preserve-on-failure contract without relying on an
# unkillable process (SIGKILL cannot be ignored).
fixture = tempfile.TemporaryDirectory(prefix="ui-smoke-preserve-")
proc = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(30)"], preexec_fn=os.setsid)
pgid = os.getpgid(proc.pid)
real_empty = ui.process_group_empty
ui.process_group_empty = lambda _pgid: False
try:
    ok, detail = ui.stop_process_group(proc, pgid, term_timeout=0.2, kill_timeout=0.2)
finally:
    ui.process_group_empty = real_empty
    try:
        os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass

preserved = False
if not ok:
    fixture._finalizer.detach()
    preserved = os.path.isdir(fixture.name)
    shutil.rmtree(fixture.name, ignore_errors=True)
else:
    fixture.cleanup()
print(json.dumps({"ok": ok, "detail": detail, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /survived in process group/);
    assert.equal(result.preserved, true, out);
  });

  it("treats an already-empty pgid as clean (no stale-group signal)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
proc = subprocess.Popen([sys.executable, "-B", "-c", "raise SystemExit(0)"], preexec_fn=os.setsid)
pgid = os.getpgid(proc.pid)
proc.wait(timeout=2)
# Wait until group is gone.
for _ in range(100):
    if ui.process_group_empty(pgid):
        break
    time.sleep(0.02)
ok, detail = ui.stop_process_group(proc, pgid, term_timeout=0.5, kill_timeout=0.5)
print(json.dumps({"ok": ok, "detail": detail, "empty": ui.process_group_empty(pgid)}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.equal(result.empty, true, out);
  });

  it("documents escaped-session limit: descendant in new session is not in original pgid", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ui-smoke-escaped-"));
    const pidFile = join(tmp, "escaped.pid");
    try {
      const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
pid_file = sys.argv[2]
escaped_code = r"""
import os, signal, sys, time
os.setsid()
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(sys.argv[1], "w") as f:
    f.write(str(os.getpid()))
    f.flush()
time.sleep(60)
"""
leader_code = r"""
import os, signal, subprocess, sys, time
subprocess.Popen([sys.executable, "-B", "-c", sys.argv[2], sys.argv[1]])
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
time.sleep(60)
"""
proc = subprocess.Popen([sys.executable, "-B", "-c", leader_code, pid_file, escaped_code], preexec_fn=os.setsid)
pgid = os.getpgid(proc.pid)
for _ in range(100):
    if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:
        break
    time.sleep(0.05)
escaped_pid = int(open(pid_file).read().strip())
ok, detail = ui.stop_process_group(proc, pgid, term_timeout=2, kill_timeout=2)
time.sleep(0.1)
try:
    os.kill(escaped_pid, 0)
    escaped_alive = True
except ProcessLookupError:
    escaped_alive = False
except PermissionError:
    escaped_alive = True
# Cleanup the escaped descendant so test doesn't leak.
try:
    os.kill(escaped_pid, signal.SIGKILL)
except Exception:
    pass
print(json.dumps({"ok": ok, "detail": detail, "escaped_alive": escaped_alive}))
`, [join(ROOT, "scripts", "ui-smoke.py"), pidFile]);
      const result = JSON.parse(out.trim());
      // The original process group becomes empty; helper reports ok.
      assert.equal(result.ok, true, out);
      // But escaped-session descendant is outside our pgid - stated limit.
      assert.equal(result.escaped_alive, true, out);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
