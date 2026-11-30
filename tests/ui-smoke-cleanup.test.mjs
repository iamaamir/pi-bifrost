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
import os, signal, time
signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
time.sleep(30)
"""
cmd = [sys.executable, "-B", "-c", child]
proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, __import__("json").dumps(cmd)], start_new_session=True)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc)
for _ in range(100):
    members = ui.process_group_members(pgid)
    if members and any(pid != proc.pid for pid in members):
        break
    time.sleep(0.02)
ok, detail = ui.stop_process_group(owner, term_timeout=4, kill_timeout=2)
pidfd_available = hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")
if not ok and not pidfd_available:
    try:
        os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
ui.release_process_group_owner(owner)
time.sleep(0.1)
empty = ui.process_group_members(pgid) == set()
print(json.dumps({"ok": ok, "detail": detail, "empty": empty, "pidfd_available": pidfd_available}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    if (result.pidfd_available) {
      assert.equal(result.ok, true, out);
      assert.equal(result.empty, true, out);
    } else {
      // macOS/non-pidfd: escalation unavailable; normal-exit should not need it,
      // but if timing causes escalation, fail-closed is correct. Require group empty.
      assert.equal(result.empty, true, out);
      if (!result.ok) {
        assert.match(result.detail, /identity-safe escalation unavailable/);
      }
    }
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
pidfd_available = hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")
if not ok and not pidfd_available:
    # Test-only teardown: platform limitation path, clean up owned group.
    try:
        os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
ui.release_process_group_owner(owner)
time.sleep(0.1)
try:
    os.kill(child_pid, 0)
    child_alive = True
except ProcessLookupError:
    child_alive = False
except PermissionError:
    child_alive = True
print(json.dumps({"ok": ok, "detail": detail, "child_alive": child_alive, "pidfd_available": pidfd_available}))
`, [join(ROOT, "scripts", "ui-smoke.py"), pidFile]);
      const result = JSON.parse(out.trim());
      if (result.pidfd_available) {
        assert.equal(result.ok, true, out);
        assert.equal(result.child_alive, false, out);
      } else {
        // Platform limitation: pidfd unavailable, escalation must fail closed.
        assert.equal(result.ok, false, out);
        assert.match(result.detail, /identity-safe escalation unavailable/);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("escalates when leader ignores SIGTERM", () => {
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
ok, detail = ui.stop_process_group(owner, term_timeout=0.5, kill_timeout=2)
pidfd_available = hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")
if not ok and not pidfd_available:
    try:
        os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
ui.release_process_group_owner(owner)
time.sleep(0.1)
empty = ui.process_group_members(pgid) == set()
print(json.dumps({"ok": ok, "detail": detail, "empty": empty, "pidfd_available": pidfd_available}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    if (result.pidfd_available) {
      assert.equal(result.ok, true, out);
      assert.equal(result.empty, true, out);
    } else {
      // Platform limitation: pidfd unavailable, escalation must fail closed.
      assert.equal(result.ok, false, out);
      assert.match(result.detail, /identity-safe escalation unavailable/);
    }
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
            release_owner=lambda _o: (True, "ok"),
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
            release_owner=lambda _o: (True, "ok"),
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
ui.signal_process_group = lambda owner, sig, include_sentinel=False: (True, "disabled") if sig == signal.SIGKILL else real_signal_group(owner, sig, include_sentinel=include_sentinel)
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
    return True, "ok"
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

  it("cleanup_capture requires verified sentinel shutdown (AX-13 success)", () => {
    const out = runPy(`
${LOAD}
import json, os, tempfile, shutil, threading
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-ax13-ok-"))
r, w = os.pipe()
try:
    err = None
    ui.cleanup_capture(
        owner=object(),
        master=r,
        stop=threading.Event(),
        tmp_path=tmp_path,
        name="synthetic",
        body_error=None,
        stop_group=lambda _o: (True, "desc ok"),
        release_owner=lambda _o: (True, "sentinel terminated"),
    )
    master_closed = False
    try:
        os.close(r)
    except OSError:
        master_closed = True
    with __import__("contextlib").suppress(OSError):
        os.close(w)
    exists = tmp_path.exists()
finally:
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"master_closed": master_closed, "exists": exists}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.master_closed, true, out);
    assert.equal(result.exists, false, out);
  });

  it("cleanup_capture preserves fixture when sentinel release raises (AX-13)", () => {
    const out = runPy(`
${LOAD}
import json, os, tempfile, shutil, threading
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-ax13-raise-"))
r, w = os.pipe()
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=object(),
            master=r,
            stop=threading.Event(),
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
            stop_group=lambda _o: (True, "desc ok"),
            release_owner=lambda _o: (_ for _ in ()).throw(RuntimeError("sentinel boom")),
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
print(json.dumps({"err": err, "master_closed": master_closed, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /sentinel shutdown not verified|sentinel release exception/);
    assert.equal(result.master_closed, true, out);
    assert.equal(result.preserved, true, out);
  });

  it("cleanup_capture preserves fixture when sentinel wait cannot verify (AX-13)", () => {
    const out = runPy(`
${LOAD}
import json, os, tempfile, shutil, threading
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-ax13-wait-"))
r, w = os.pipe()
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=object(),
            master=r,
            stop=threading.Event(),
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
            stop_group=lambda _o: (True, "desc ok"),
            release_owner=lambda _o: (False, "sentinel did not terminate after SIGKILL"),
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
print(json.dumps({"err": err, "master_closed": master_closed, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /sentinel shutdown not verified/);
    assert.equal(result.master_closed, true, out);
    assert.equal(result.preserved, true, out);
  });

  it("cleanup_capture preserves fixture when sentinel termination cannot be verified (AX-13)", () => {
    const out = runPy(`
${LOAD}
import json, os, tempfile, shutil, threading
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-ax13-unverified-"))
r, w = os.pipe()
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=object(),
            master=r,
            stop=threading.Event(),
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
            stop_group=lambda _o: (True, "desc ok"),
            release_owner=lambda _o: (False, "sentinel termination could not be verified"),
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
print(json.dumps({"err": err, "master_closed": master_closed, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /sentinel shutdown not verified/);
    assert.equal(result.master_closed, true, out);
    assert.equal(result.preserved, true, out);
  });

  it("rejects malformed and inconsistent membership evidence (AX-14)", () => {
    const out = runPy(`
${LOAD}
import json, os, subprocess
ui = module
real_run = subprocess.run
class R:
    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
cases = {}
def run_case(name, stdout, returncode=0, sentinel_pid=42):
    subprocess.run = lambda *a, **k: R(returncode=returncode, stdout=stdout)
    cases[name] = ui.process_group_members(99, sentinel_pid=sentinel_pid)
try:
    run_case("valid", "42\\n43\\n")
    run_case("sentinel_only", "42\\n")
    run_case("malformed_pid", "42\\nabc\\n")
    run_case("malformed_pgid", "42\\n43 99\\n")
    run_case("truncated_record", "42\\n43\\x00\\n")
    run_case("empty_sentinel_alive", "", returncode=0)
    run_case("missing_sentinel", "43\\n44\\n")
    run_case("invalid_pid_zero", "42\\n0\\n")
    subprocess.run = lambda *a, **k: (_ for _ in ()).throw(OSError("boom"))
    cases["enum_fail"] = ui.process_group_members(99, sentinel_pid=42)
    subprocess.run = lambda *a, **k: R(returncode=1, stdout="")
    os.killpg = lambda *a, **k: (_ for _ in ()).throw(ProcessLookupError())
    cases["rc_nonzero_group_gone_sentinel_alive"] = ui.process_group_members(99, sentinel_pid=42)
    subprocess.run = lambda *a, **k: R(returncode=1, stdout="42\\n43\\n")
    os.killpg = lambda *a, **k: None
    cases["rc_nonzero_but_group_alive"] = ui.process_group_members(99, sentinel_pid=42)
finally:
    subprocess.run = real_run
norm = {}
for k,v in cases.items():
    norm[k] = sorted(v) if isinstance(v,set) else v
print(json.dumps(norm))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.deepEqual(result.valid, [42, 43], out);
    assert.deepEqual(result.sentinel_only, [42], out);
    assert.equal(result.malformed_pid, null, out);
    assert.equal(result.malformed_pgid, null, out);
    assert.equal(result.truncated_record, null, out);
    assert.equal(result.empty_sentinel_alive, null, out);
    assert.equal(result.missing_sentinel, null, out);
    assert.equal(result.invalid_pid_zero, null, out);
    assert.equal(result.enum_fail, null, out);
    assert.equal(result.rc_nonzero_group_gone_sentinel_alive, null, out);
    assert.equal(result.rc_nonzero_but_group_alive, null, out);
  });

  it("invalid membership evidence prevents fixture deletion through cleanup_capture (AX-14)", () => {
    const out = runPy(`
${LOAD}
import json, tempfile, shutil, os, subprocess
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-ax14-"))
real_run = subprocess.run
real_owned = ui.process_group_owned
class R:
    def __init__(self, returncode=0, stdout=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = ""
# malformed output while sentinel known alive
subprocess.run = lambda *a, **k: R(stdout="garbage\\n")
ui.process_group_owned = lambda owner: True
try:
    err = None
    try:
        owner_obj = ui.ProcessGroupOwner(pgid=999999, sentinel=type("S", (), {"pid": 42, "poll": lambda self=None: None})())
        ui.cleanup_capture(
            owner=owner_obj,
            master=None,
            stop=None,
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
            stop_group=lambda _o: ui.stop_process_group(_o, term_timeout=0.05, kill_timeout=0.05),
            release_owner=lambda _o: (True, "ok"),
        )
    except Exception as e:
        err = str(e)
    preserved = tmp_path.exists()
finally:
    subprocess.run = real_run
    ui.process_group_owned = real_owned
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /membership could not be verified|cleanup failed/);
    assert.equal(result.preserved, true, out);
  });

  it("identity-safe kill uses pidfd handle and not numeric os.kill fallback (AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal
ui = module
calls = []
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_pidfd_open = getattr(os, "pidfd_open", None)
real_pidfd_send = getattr(signal, "pidfd_send_signal", None)
real_getpgid = os.getpgid
real_owned = ui.process_group_owned
real_kill = os.kill
opened = {"fd": 100}
os.pidfd_open = lambda pid, flags=0: opened["fd"]
os.getpgid = lambda pid: 99 if pid == 43 else real_getpgid(pid)
ui.process_group_owned = lambda o: True
signal.pidfd_send_signal = lambda fd, sig, siginfo=None, flags=0: calls.append(("pidfd_send", fd, int(sig)))
os.kill = lambda pid, sig: calls.append(("kill", pid, int(sig)))
real_close = os.close
closed = []
os.close = lambda fd: closed.append(fd) if fd == opened["fd"] else real_close(fd)
# provide fdinfo
import builtins, io
real_open = builtins.open
def fake_open(path, *a, **k):
    if path == f"/proc/self/fdinfo/{opened['fd']}":
        return io.StringIO("Pid:\\t43\\n")
    return real_open(path, *a, **k)
builtins.open = fake_open
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    builtins.open = real_open
    os.close = real_close
    os.kill = real_kill
    ui.process_group_owned = real_owned
    os.getpgid = real_getpgid
    if real_pidfd_open is None:
        if hasattr(os, "pidfd_open"):
            delattr(os, "pidfd_open")
    else:
        os.pidfd_open = real_pidfd_open
    if real_pidfd_send is None:
        if hasattr(signal, "pidfd_send_signal"):
            delattr(signal, "pidfd_send_signal")
    else:
        signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls, "closed": closed}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.deepEqual(result.calls, [["pidfd_send", 100, 9]], out);
    assert.deepEqual(result.closed, [100], out);
  });

  it("identity-safe kill fails closed when pidfd unavailable (AX-05/AX-01)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_pidfd_open = getattr(os, "pidfd_open", None)
real_pidfd_send = getattr(signal, "pidfd_send_signal", None)
calls = []
real_kill = os.kill
os.kill = lambda pid, sig: calls.append((pid, int(sig)))
if hasattr(os, "pidfd_open"):
    delattr(os, "pidfd_open")
if hasattr(signal, "pidfd_send_signal"):
    delattr(signal, "pidfd_send_signal")
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    os.kill = real_kill
    if real_pidfd_open is not None:
        os.pidfd_open = real_pidfd_open
    if real_pidfd_send is not None:
        signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /identity-safe process signaling unavailable/);
    assert.deepEqual(result.calls, [], out);
  });

  it("identity-safe kill handles pidfd acquisition failure without unsafe fallback (AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_pidfd_open = getattr(os, "pidfd_open", None)
real_pidfd_send = getattr(signal, "pidfd_send_signal", None)
calls = []
real_kill = os.kill
os.kill = lambda pid, sig: calls.append((pid, int(sig)))
os.pidfd_open = lambda pid, flags=0: (_ for _ in ()).throw(OSError("nope"))
signal.pidfd_send_signal = lambda *a, **k: calls.append(("pidfd_send",))
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    os.kill = real_kill
    if real_pidfd_open is None:
        if hasattr(os, "pidfd_open"): delattr(os, "pidfd_open")
    else:
        os.pidfd_open = real_pidfd_open
    if real_pidfd_send is None:
        if hasattr(signal, "pidfd_send_signal"): delattr(signal, "pidfd_send_signal")
    else:
        signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /pidfd_open failed/);
    assert.deepEqual(result.calls, [], out);
  });

  it("identity-safe kill treats terminated-after-acquire as safe, no numeric kill (AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, io, builtins
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_pidfd_open = getattr(os, "pidfd_open", None)
real_pidfd_send = getattr(signal, "pidfd_send_signal", None)
real_getpgid, real_owned, real_kill, real_close, real_open = os.getpgid, ui.process_group_owned, os.kill, os.close, builtins.open
calls = []
os.pidfd_open = lambda pid, flags=0: 100
os.getpgid = lambda pid: 99
ui.process_group_owned = lambda o: True
signal.pidfd_send_signal = lambda *a, **k: (_ for _ in ()).throw(ProcessLookupError())
os.kill = lambda pid, sig: calls.append(("kill", pid, int(sig)))
os.close = lambda fd: None if fd == 100 else real_close(fd)
builtins.open = lambda path, *a, **k: io.StringIO("Pid:\\t43\\n") if path == "/proc/self/fdinfo/100" else real_open(path, *a, **k)
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    builtins.open, os.close, os.kill = real_open, real_close, real_kill
    ui.process_group_owned, os.getpgid = real_owned, real_getpgid
    if real_pidfd_open is None and hasattr(os, "pidfd_open"): delattr(os, "pidfd_open")
    elif real_pidfd_open is not None: os.pidfd_open = real_pidfd_open
    if real_pidfd_send is None and hasattr(signal, "pidfd_send_signal"): delattr(signal, "pidfd_send_signal")
    elif real_pidfd_send is not None: signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.match(result.detail, /already terminated/);
    assert.deepEqual(result.calls, [], out);
  });

  it("identity-safe kill refuses when handle resolves to non-owned group (AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, io, builtins
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_pidfd_open = getattr(os, "pidfd_open", None)
real_pidfd_send = getattr(signal, "pidfd_send_signal", None)
real_getpgid, real_owned, real_kill, real_close, real_open = os.getpgid, ui.process_group_owned, os.kill, os.close, builtins.open
calls = []
os.pidfd_open = lambda pid, flags=0: 100
os.getpgid = lambda pid: 77  # not in owned group
ui.process_group_owned = lambda o: True
signal.pidfd_send_signal = lambda *a, **k: calls.append(("pidfd_send",))
os.kill = lambda pid, sig: calls.append(("kill", pid, int(sig)))
os.close = lambda fd: None if fd == 100 else real_close(fd)
builtins.open = lambda path, *a, **k: io.StringIO("Pid:\\t43\\n") if path == "/proc/self/fdinfo/100" else real_open(path, *a, **k)
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    builtins.open, os.close, os.kill = real_open, real_close, real_kill
    ui.process_group_owned, os.getpgid = real_owned, real_getpgid
    if real_pidfd_open is None and hasattr(os, "pidfd_open"): delattr(os, "pidfd_open")
    elif real_pidfd_open is not None: os.pidfd_open = real_pidfd_open
    if real_pidfd_send is None and hasattr(signal, "pidfd_send_signal"): delattr(signal, "pidfd_send_signal")
    elif real_pidfd_send is not None: signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /not in owned process group/);
    assert.deepEqual(result.calls, [], out);
  });

  it("membership verification failure prevents signaling and cleanup success (AX-05/AX-14)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, subprocess, sys, time
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_owned = ui.process_group_owned
real_members = ui.process_group_members
calls = []
real_killpg = os.killpg
os.killpg = lambda *a, **k: calls.append(("killpg",))
ui.process_group_owned = lambda o: True
ui.process_group_members = lambda *a, **k: None
try:
    ok, detail = ui.signal_process_group(owner, signal.SIGKILL, include_sentinel=False)
finally:
    ui.process_group_owned = real_owned
    ui.process_group_members = real_members
    os.killpg = real_killpg
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /membership could not be verified/);
    assert.deepEqual(result.calls, [], out);
  });

  it("pidfd unavailable: cleanup fails closed and fixture preserved (AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, tempfile, shutil
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-nopidfd-"))
real_pidfd_open = getattr(os, "pidfd_open", None)
real_pidfd_send = getattr(signal, "pidfd_send_signal", None)
if hasattr(os, "pidfd_open"):
    delattr(os, "pidfd_open")
if hasattr(signal, "pidfd_send_signal"):
    delattr(signal, "pidfd_send_signal")
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_owned = ui.process_group_owned
real_members = ui.process_group_members
ui.process_group_owned = lambda o: True
ui.process_group_members = lambda pgid, sentinel_pid=None: {42, 43}
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=owner,
            master=None,
            stop=None,
            tmp_path=tmp_path,
            name="synthetic",
            body_error=None,
            stop_group=lambda _o: ui.stop_process_group(_o, term_timeout=0.05, kill_timeout=0.05),
            release_owner=lambda _o: (True, "ok"),
        )
    except Exception as e:
        err = str(e)
    preserved = tmp_path.exists()
finally:
    ui.process_group_owned = real_owned
    ui.process_group_members = real_members
    if real_pidfd_open is not None:
        os.pidfd_open = real_pidfd_open
    if real_pidfd_send is not None:
        signal.pidfd_send_signal = real_pidfd_send
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err, /identity-safe escalation unavailable|identity-safe process signaling unavailable|cleanup failed/);
    assert.equal(result.preserved, true, out);
  });

  it("identity handle verification raises: no unsafe fallback, handle closed (AX-05)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, io, builtins
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel())
real_pidfd_open = getattr(os, "pidfd_open", None)
real_pidfd_send = getattr(signal, "pidfd_send_signal", None)
real_getpgid, real_owned, real_kill, real_close, real_open = os.getpgid, ui.process_group_owned, os.kill, os.close, builtins.open
calls = []
closed = []
os.pidfd_open = lambda pid, flags=0: 100
os.getpgid = lambda pid: (_ for _ in ()).throw(OSError("bad getpgid"))
ui.process_group_owned = lambda o: True
signal.pidfd_send_signal = lambda *a, **k: calls.append(("pidfd_send",))
os.kill = lambda pid, sig: calls.append(("kill", pid, int(sig)))
os.close = lambda fd: closed.append(fd) if fd == 100 else real_close(fd)
builtins.open = lambda path, *a, **k: io.StringIO("Pid:\\t43\\n") if path == "/proc/self/fdinfo/100" else real_open(path, *a, **k)
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    builtins.open, os.close, os.kill = real_open, real_close, real_kill
    ui.process_group_owned, os.getpgid = real_owned, real_getpgid
    if real_pidfd_open is None and hasattr(os, "pidfd_open"): delattr(os, "pidfd_open")
    elif real_pidfd_open is not None: os.pidfd_open = real_pidfd_open
    if real_pidfd_send is None and hasattr(signal, "pidfd_send_signal"): delattr(signal, "pidfd_send_signal")
    elif real_pidfd_send is not None: signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls, "closed": closed}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /getpgid failed|could not be verified/);
    assert.deepEqual(result.calls, [], out);
    assert.deepEqual(result.closed, [100], out);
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
