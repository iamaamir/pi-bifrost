// Deterministic coverage for ui-smoke process-group cleanup. Tests exercise
// production helpers in scripts/ui-smoke.py through python3 subprocesses so
// they run without Pillow and stay close to the real POSIX runtime.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function runPy(script, args = [], timeout = 20000) {
  return execFileSync("python3", ["-B", "-c", script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout,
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
  it("normal-exit control: owned group empties and sentinel is released", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
# Supervised group: sentinel wrapper + child that exits on SIGTERM.
child = r"""
import signal, sys, time
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
time.sleep(30)
"""
cmd = [sys.executable, "-B", "-c", child]
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, __import__("json").dumps(cmd)], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    members = ui.process_group_members(pgid)
    if any(pid != proc.pid for pid in members):
        break
    time.sleep(0.02)
ok, detail = ui.stop_process_group(owner, term_timeout=2, kill_timeout=2)
ui.release_process_group_owner(owner)
time.sleep(0.1)
empty = ui.process_group_members(pgid) == set()
print(json.dumps({"ok": ok, "detail": detail, "empty": empty}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.equal(result.empty, true, out);
  });

  it("stops same-group descendant when leader exits on SIGTERM", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ui-smoke-desc-"));
    const pidFile = join(tmp, "child.pid");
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
subprocess.Popen([sys.executable, "-B", "-c", sys.argv[2], sys.argv[1]])
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
time.sleep(60)
"""
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps([sys.executable, "-B", "-c", leader_code, pid_file, child_code])], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:
        break
    time.sleep(0.05)
child_pid = int(open(pid_file).read().strip())
ok, detail = ui.stop_process_group(owner, term_timeout=2, kill_timeout=2)
ui.release_process_group_owner(owner)
time.sleep(0.1)
try:
    os.kill(child_pid, 0)
    child_alive = True
except ProcessLookupError:
    child_alive = False
except PermissionError:
    child_alive = True
print(json.dumps({"ok": ok, "detail": detail, "child_alive": child_alive}))
`, [join(ROOT, "scripts", "ui-smoke.py"), pidFile]);
      const result = JSON.parse(out.trim());
      assert.equal(result.ok, true, out);
      assert.equal(result.child_alive, false, out);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("escalates when leader ignores SIGTERM", () => {
    const out = runPy(`
${LOAD}
import json, os, subprocess, sys, time
ui = module
child = r"""
import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(60)
"""
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps([sys.executable, "-B", "-c", child])], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    if len(ui.process_group_members(pgid)) > 1:
        break
    time.sleep(0.02)
ok, detail = ui.stop_process_group(owner, term_timeout=0.5, kill_timeout=2)
ui.release_process_group_owner(owner)
time.sleep(0.1)
empty = ui.process_group_members(pgid) == set()
print(json.dumps({"ok": ok, "detail": detail, "empty": empty}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.equal(result.empty, true, out);
  });

  it("fails safe when ownership is missing (AX-02)", () => {
    const out = runPy(`
${LOAD}
import json
ui = module
ok, detail = ui.stop_process_group(None)
print(json.dumps({"ok": ok, "detail": detail}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /ownership was not established/);
  });

  it("does not signal when ownership is lost (AX-01/AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
child = r"import time; time.sleep(60)"
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps([sys.executable, "-B", "-c", child])], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    if len(ui.process_group_members(pgid)) > 1:
        break
    time.sleep(0.02)

calls = []
real_killpg = os.killpg
real_kill = os.kill
def rec_killpg(p, sig):
    calls.append(("killpg", int(p), int(sig)))
    return real_killpg(p, sig)
def rec_kill(p, sig):
    calls.append(("kill", int(p), int(sig)))
    return real_kill(p, sig)
os.killpg = rec_killpg
os.kill = rec_kill
real_owned = ui.process_group_owned
ui.process_group_owned = lambda o: False
try:
    ok, detail = ui.stop_process_group(owner, term_timeout=0.2, kill_timeout=0.2)
finally:
    ui.process_group_owned = real_owned
    os.killpg = real_killpg
    os.kill = real_kill
    try:
        os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /ownership lost/);
    assert.deepEqual(result.calls, [], `expected no signals, got ${out}`);
  });

  it("production cleanup preserves fixture on failed verification (AX-03/AX-04)", () => {
    const out = runPy(`
${LOAD}
import json, os, tempfile, shutil
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-preserve-"))
try:
    ok = False
    err = None
    try:
        ui.cleanup_capture(
            owner=None,
            master=None,
            stop=None,
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
        )
    except Exception as e:
        err = str(e)
    preserved = tmp_path.exists()
finally:
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /fixture preserved/);
    assert.equal(result.preserved, true, out);
  });

  it("production cleanup preserves fixture and chains body error on cleanup exception (AX-03/AX-04)", () => {
    const out = runPy(`
${LOAD}
import json, tempfile, shutil
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-chain-"))
def boom(_owner):
    raise RuntimeError("boom")
body = ValueError("body")
try:
    err = None
    cause = None
    try:
        ui.cleanup_capture(
            owner=ui.ProcessGroupOwner(pgid=999999, sentinel=None),
            master=None,
            stop=None,
            tmp_path=tmp_path,
            name="synthetic",
            body_error=body,
            stop_group=boom,
            release_owner=lambda _o: None,
        )
    except Exception as e:
        err = str(e)
        cause = str(e.__cause__) if e.__cause__ else None
    preserved = tmp_path.exists()
finally:
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "cause": cause, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /cleanup exception: boom/);
    assert.equal(result.cause, "boom", out);
    assert.equal(result.preserved, true, out);
  });

  it("does not delete fixture when stop_group reports failure (AX-07 fault control)", () => {
    const out = runPy(`
${LOAD}
import json, tempfile, shutil
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-nodel-"))
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=None,
            master=None,
            stop=None,
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
            stop_group=lambda _owner: (False, "forced failure"),
            release_owner=lambda _o: None,
        )
    except Exception as e:
        err = str(e)
    preserved = tmp_path.exists()
finally:
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /forced failure/);
    assert.equal(result.preserved, true, out);
  });

  it("prevents signaling on identifier-reuse ownership mismatch (AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
child = r"import time; time.sleep(60)"
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps([sys.executable, "-B", "-c", child])], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    if len(ui.process_group_members(pgid)) > 1:
        break
    time.sleep(0.02)
calls = []
real_killpg, real_kill, real_getpgid = os.killpg, os.kill, os.getpgid
os.killpg = lambda p, s: calls.append(("killpg", int(p), int(s))) or real_killpg(p, s)
os.kill = lambda p, s: calls.append(("kill", int(p), int(s))) or real_kill(p, s)
# Simulate PGID reuse/identity mismatch: sentinel alive, but reports different pgid.
os.getpgid = lambda pid: (pgid + 1 if pid == owner.sentinel.pid else real_getpgid(pid))
try:
    ok, detail = ui.stop_process_group(owner, term_timeout=0.2, kill_timeout=0.2)
finally:
    os.killpg, os.kill, os.getpgid = real_killpg, real_kill, real_getpgid
    try:
        os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /ownership lost/);
    assert.deepEqual(result.calls, [], `expected no signals on reuse, got ${out}`);
  });

  it("fails when termination escalation is disabled (AX-07 fault control)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
child = r"""
import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(60)
"""
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps([sys.executable, "-B", "-c", child])], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    if len(ui.process_group_members(pgid)) > 1:
        break
    time.sleep(0.02)
real_signal_group = ui.signal_process_group
ui.signal_process_group = lambda owner, sig, include_sentinel=False: None if sig == signal.SIGKILL else real_signal_group(owner, sig, include_sentinel=include_sentinel)
try:
    ok, detail = ui.stop_process_group(owner, term_timeout=0.2, kill_timeout=0.2)
finally:
    ui.signal_process_group = real_signal_group
    try:
        os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass
print(json.dumps({"ok": ok, "detail": detail}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /survived|could not be verified/);
  });

  it("cleanup exception still closes master and releases owner (AX-04)", () => {
    const out = runPy(`
${LOAD}
import json, os, tempfile, shutil, threading
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-exc-"))
r, w = os.pipe()
released = {"value": False}
class FakeOwner:
    pass
owner = FakeOwner()
def release(_owner):
    released["value"] = True
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=owner,
            master=r,
            stop=threading.Event(),
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
            stop_group=lambda _o: (_ for _ in ()).throw(RuntimeError("boom")),
            release_owner=release,
        )
    except Exception as e:
        err = str(e)
    master_closed = False
    try:
        os.close(r)
    except OSError:
        master_closed = True
    with __import__("contextlib").suppress(OSError):
        os.close(w)
    preserved = tmp_path.exists()
finally:
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "master_closed": master_closed, "released": released["value"], "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /cleanup exception: boom/);
    assert.equal(result.master_closed, true, out);
    assert.equal(result.released, true, out);
    assert.equal(result.preserved, true, out);
  });

  it("documents escaped-session limit (AX-01 contract limit)", () => {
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
    f.write(str(os.getpid())); f.flush()
time.sleep(60)
"""
leader_code = r"""
import os, signal, subprocess, sys, time
subprocess.Popen([sys.executable, "-B", "-c", sys.argv[2], sys.argv[1]])
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
time.sleep(60)
"""
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps([sys.executable, "-B", "-c", leader_code, pid_file, escaped_code])], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:
        break
    time.sleep(0.05)
escaped_pid = int(open(pid_file).read().strip())
ok, detail = ui.stop_process_group(owner, term_timeout=2, kill_timeout=2)
ui.release_process_group_owner(owner)
time.sleep(0.1)
try:
    os.kill(escaped_pid, 0)
    escaped_alive = True
except ProcessLookupError:
    escaped_alive = False
except PermissionError:
    escaped_alive = True
try:
    os.kill(escaped_pid, signal.SIGKILL)
except Exception:
    pass
print(json.dumps({"ok": ok, "detail": detail, "escaped_alive": escaped_alive}))
`, [join(ROOT, "scripts", "ui-smoke.py"), pidFile]);
      const result = JSON.parse(out.trim());
      assert.equal(result.ok, true, out);
      assert.equal(result.escaped_alive, true, out);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
