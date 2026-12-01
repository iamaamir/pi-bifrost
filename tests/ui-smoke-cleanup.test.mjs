// Deterministic coverage for ui-smoke process-group cleanup. Tests exercise
// production helpers in scripts/ui-smoke.py through python3 subprocesses so
// they run without Pillow and stay close to the real POSIX runtime.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function runPy(script, args = [], timeout = 30000) {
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

function supervised(childPy, afterReadyPy) {
  return `
${LOAD}
import json, os, socket, subprocess, sys, time
ui = module
child = ${childPy}
cmd = [sys.executable, "-B", "-c", child]
parent_fd_s, child_fd_s = socket.socketpair()
os.set_inheritable(parent_fd_s.fileno(), False)
os.set_inheritable(child_fd_s.fileno(), True)
pfd = os.dup(parent_fd_s.fileno())
cfd = os.dup(child_fd_s.fileno())
parent_fd_s.close(); child_fd_s.close()
try:
    proc = subprocess.Popen(
        [sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps(cmd), str(cfd)],
        start_new_session=True,
        pass_fds=(cfd,),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
finally:
    try:
        os.close(cfd)
    except OSError:
        pass
ready = ui._wait_supervisor_ready(proc, pfd, 5.0)
pgid = os.getpgid(proc.pid)
owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc, control_fd=pfd)
rem = ready.get("_remaining")
if isinstance(rem, (bytes, bytearray)) and rem:
    owner.control_buffer = bytearray(rem)
${afterReadyPy}
`;
}

describe("ui-smoke process-group cleanup", () => {
  it("normal-exit control: owned group empties and sentinel is released (AX-16)", () => {
    const out = runPy(supervised(String.raw`r"""
import os, signal, time
# Cooperative child exits on SIGTERM promptly.
signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
print("ready", flush=True)
time.sleep(30)
"""`, `
# Deterministic readiness: wait for at least supervisor+child in group.
for _ in range(200):
    members = ui.process_group_members(pgid)
    if members and any(pid != proc.pid for pid in members):
        break
    time.sleep(0.02)
members = ui.process_group_members(pgid)
assert members is not None and any(pid != proc.pid for pid in members), members
ok, detail = ui.stop_process_group(owner, term_timeout=4, kill_timeout=3)
sent_ok, sent_detail = ui.release_process_group_owner(owner)
members_after = ui.process_group_members(pgid, sentinel_pid=None)
empty = members_after is not None and len(members_after) == 0
print(json.dumps({"ok": ok, "detail": detail, "sent_ok": sent_ok, "sent_detail": sent_detail, "empty": empty}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.equal(result.sent_ok, true, out);
    assert.equal(result.empty, true, out);
  });

  it("stops same-group descendant when leader exits on SIGTERM", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ui-smoke-desc-"));
    const pidFile = join(tmp, "child.pid");
    const pyFile = join(tmp, "run.py");
    try {
      const py = [
        'import importlib.util, json, os, signal, socket, subprocess, sys, time',
        'spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[1])',
        'ui = importlib.util.module_from_spec(spec)',
        'sys.modules["ui_smoke"] = ui',
        'spec.loader.exec_module(ui)',
        `pid_file = r'''${pidFile}'''`,
        'child = r"""',
        'import os, signal, subprocess, sys, time',
        `pid_file = r'''${pidFile}'''`,
        "child_code = r'''",
        'import os, signal, sys, time',
        'signal.signal(signal.SIGTERM, signal.SIG_IGN)',
        'with open(sys.argv[1], "w") as f:',
        '    f.write(str(os.getpid()))',
        '    f.flush()',
        'time.sleep(60)',
        "'''",
        'subprocess.Popen([sys.executable, "-B", "-c", child_code, pid_file])',
        'signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))',
        'time.sleep(60)',
        '"""',
        'cmd = [sys.executable, "-B", "-c", child]',
        'pfd_s, cfd_s = socket.socketpair()',
        'os.set_inheritable(pfd_s.fileno(), False); os.set_inheritable(cfd_s.fileno(), True)',
        'pfd = os.dup(pfd_s.fileno()); cfd = os.dup(cfd_s.fileno())',
        'pfd_s.close(); cfd_s.close()',
        'try:',
        '    proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps(cmd), str(cfd)], start_new_session=True, pass_fds=(cfd,), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
        'finally:',
        '    try: os.close(cfd)',
        '    except OSError: pass',
        'ready = ui._wait_supervisor_ready(proc, pfd, 5.0)',
        'pgid = os.getpgid(proc.pid)',
        'owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc, control_fd=pfd)',
        'rem = ready.get("_remaining")',
        'if isinstance(rem, (bytes, bytearray)) and rem: owner.control_buffer = bytearray(rem)',
        'for _ in range(200):',
        '    if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:',
        '        break',
        '    time.sleep(0.05)',
        'child_pid = int(open(pid_file).read().strip())',
        'ok, detail = ui.stop_process_group(owner, term_timeout=2, kill_timeout=3)',
        'sent_ok, _ = ui.release_process_group_owner(owner)',
        'time.sleep(0.1)',
        'try:',
        '    os.kill(child_pid, 0); child_alive = True',
        'except ProcessLookupError:',
        '    child_alive = False',
        'except PermissionError:',
        '    child_alive = True',
        'print(json.dumps({"ok": ok, "detail": detail, "sent_ok": sent_ok, "child_alive": child_alive}))',
      ].join('\n');
      writeFileSync(pyFile, py);
      const out = execFileSync("python3", ["-B", pyFile, join(ROOT, "scripts", "ui-smoke.py")], { cwd: ROOT, encoding: "utf8", timeout: 120000 });
      const result = JSON.parse(out.trim());
      assert.equal(result.ok, true, out);
      assert.equal(result.sent_ok, true, out);
      assert.equal(result.child_alive, false, out);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("escalates when leader ignores SIGTERM", () => {
    const childPy = String.raw`r"""
import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(60)
"""`;
    const out = runPy(supervised(childPy, `
for _ in range(200):
    members = ui.process_group_members(pgid)
    if members and any(pid != proc.pid for pid in members):
        break
    time.sleep(0.02)
ok, detail = ui.stop_process_group(owner, term_timeout=0.5, kill_timeout=3)
sent_ok, _ = ui.release_process_group_owner(owner)
members_after = ui.process_group_members(pgid, sentinel_pid=None)
empty = members_after is not None and len(members_after) == 0
print(json.dumps({"ok": ok, "detail": detail, "sent_ok": sent_ok, "empty": empty}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.equal(result.sent_ok, true, out);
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

  it("does not attempt external destructive signaling when supervisor control fails (AX-01/AX-17)", () => {
    const childPy = String.raw`r"""import time; time.sleep(60)"""`;
    const out = runPy(supervised(childPy, `
for _ in range(200):
    members = ui.process_group_members(pgid)
    if members and any(pid != proc.pid for pid in members):
        break
    time.sleep(0.02)
calls = []
real_killpg = os.killpg
real_kill = os.kill
os.killpg = lambda p, s: calls.append(("killpg", int(p), int(s))) or real_killpg(p, s)
os.kill = lambda p, s: calls.append(("kill", int(p), int(s))) or real_kill(p, s)
real_cmd = ui.send_supervisor_command
def broken_cmd(owner, command, timeout=ui.CONTROL_TIMEOUT):
    if isinstance(command, dict) and command.get("cmd") == "cleanup":
        raise ui.SupervisorControlError("simulated control failure")
    return real_cmd(owner, command, timeout=timeout)
ui.send_supervisor_command = broken_cmd
try:
    ok, detail = ui.stop_process_group(owner, term_timeout=0.2, kill_timeout=0.2)
finally:
    ui.send_supervisor_command = real_cmd
    os.killpg = real_killpg
    os.kill = real_kill
    # test-only teardown: supervisor still alive, ask it to clean up.
    try:
        ui.stop_process_group(owner, term_timeout=1, kill_timeout=2)
    except Exception:
        pass
    try:
        ui.release_process_group_owner(owner)
    except Exception:
        pass
# Filter out any kills directed at sentinel pid by release/teardown internals? none expected.
external = [c for c in calls if c[0] == "killpg" or (c[0] == "kill" and c[1] != proc.pid)]
print(json.dumps({"ok": ok, "detail": detail, "external": external}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /supervisor control failed|supervisor cleanup failed/);
    assert.deepEqual(result.external, [], `expected no external destructive signals, got ${out}`);
  });

  it("production cleanup preserves fixture on failed verification (AX-03/AX-04)", () => {
    const out = runPy(`
${LOAD}
import json, os, tempfile, shutil
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-preserve-"))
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
class FakeOwner:
    pass
try:
    err = None
    cause = None
    try:
        ui.cleanup_capture(
            owner=FakeOwner(),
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

  it("supervisor unavailable: control failure preserves fixture and no external killpg (AX-01)", () => {
    const out = runPy(`
${LOAD}
import json, os, signal, tempfile, shutil
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-unavail-"))
class FakeSentinel:
    pid = 999999
    def poll(self):
        return 1  # already exited
class FakeOwner:
    pgid = 999999
    sentinel = FakeSentinel()
    control_fd = None
    control_buffer = bytearray()
calls = []
real_killpg = os.killpg
real_kill = os.kill
os.killpg = lambda p, s: calls.append(("killpg", int(p), int(s)))
os.kill = lambda p, s: calls.append(("kill", int(p), int(s)))
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=FakeOwner(),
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
    os.killpg = real_killpg
    os.kill = real_kill
    shutil.rmtree(tmp_path, ignore_errors=True)
external = [c for c in calls if c[0] == "killpg"]
print(json.dumps({"err": err, "preserved": preserved, "external_killpg": external}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err || "", /cleanup failed|supervisor/);
    assert.equal(result.preserved, true, out);
    assert.deepEqual(result.external_killpg, [], out);
  });

  it("control channel EOF/failure is reported and fixture preserved (AX-01/AX-17)", () => {
    const childPy = String.raw`r"""import time; time.sleep(60)"""`;
    const out = runPy(supervised(childPy, `
tmp_path = __import__("tempfile").mkdtemp(prefix="ui-smoke-eof-")
from pathlib import Path
tmp_path = Path(tmp_path)
# Close control fd to simulate EOF from parent perspective; supervisor still alive.
try:
    os.close(owner.control_fd)
except OSError:
    pass
owner.control_fd = None
err = None
try:
    ui.cleanup_capture(owner=owner, master=None, stop=None, tmp_path=tmp_path, name="synthetic", body_error=None)
except Exception as e:
    err = str(e)
preserved = tmp_path.exists()
# Test-only emergency teardown: only signal if the supervisor still owns the PGID.
# This is not the production cleanup path under test.
try:
    if proc.poll() is None and os.getpgid(proc.pid) == pgid:
        os.killpg(pgid, signal.SIGKILL)
except Exception:
    pass
try:
    proc.wait(timeout=2)
except Exception:
    pass
__import__("shutil").rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "preserved": preserved}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err || "", /supervisor|control|cleanup failed/);
    assert.equal(result.preserved, true, out);
  });

  it("supervisor control timeout is reported and fixture preserved (AX-01/AX-17)", () => {
    const childPy = String.raw`r"""import time; time.sleep(60)"""`;
    const out = runPy(supervised(childPy, `
from pathlib import Path
tmp_path = Path(__import__("tempfile").mkdtemp(prefix="ui-smoke-timeout-"))
real_send = ui.send_supervisor_command
def slow_send(owner, command, timeout=ui.CONTROL_TIMEOUT):
    if isinstance(command, dict) and command.get("cmd") == "cleanup":
        raise ui.SupervisorControlError("supervisor control acknowledgment timed out")
    return real_send(owner, command, timeout=timeout)
ui.send_supervisor_command = slow_send
err = None
try:
    ui.cleanup_capture(owner=owner, master=None, stop=None, tmp_path=tmp_path, name="synthetic", body_error=None)
except Exception as e:
    err = str(e)
preserved = tmp_path.exists()
ui.send_supervisor_command = real_send
try:
    ui.stop_process_group(owner, term_timeout=1, kill_timeout=2)
except Exception:
    pass
try:
    ui.release_process_group_owner(owner)
except Exception:
    pass
__import__("shutil").rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "preserved": preserved}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err || "", /timed out|supervisor/);
    assert.equal(result.preserved, true, out);
  });

  it("PGID reuse after supervisor termination does not redirect external signal (AX-01)", () => {
    const childPy = String.raw`r"""import time; time.sleep(60)"""`;
    const out = runPy(supervised(childPy, `
# Kill supervisor abruptly to simulate termination/reuse window; control channel will break.
calls = []
real_killpg = os.killpg
real_kill = os.kill
os.killpg = lambda p, s: calls.append(("killpg", int(p), int(s))) or None
os.kill = lambda p, s: calls.append(("kill", int(p), int(s))) or None
try:
    os.kill(proc.pid, signal.SIGKILL)
except Exception:
    pass
try:
    proc.wait(timeout=2)
except Exception:
    pass
# Make ownership look stale/unavailable.
owner.control_fd = None
try:
    ok, detail = ui.stop_process_group(owner, term_timeout=0.2, kill_timeout=0.2)
finally:
    os.killpg = real_killpg
    os.kill = real_kill
    # Test-only emergency teardown: only signal if supervisor still owns PGID.
    try:
        if proc.poll() is None and os.getpgid(proc.pid) == pgid:
            os.killpg(pgid, signal.SIGKILL)
    except Exception:
        pass
external = [c for c in calls if c[0] == "killpg"]
print(json.dumps({"ok": ok, "detail": detail, "external_killpg": external}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.deepEqual(result.external_killpg, [], out);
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
            release_owner=lambda _o: (False, "sentinel did not terminate after shutdown command"),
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
    assert.equal(result.truncated_record, null, out);
    assert.equal(result.empty_sentinel_alive, null, out);
    assert.equal(result.missing_sentinel, null, out);
    assert.equal(result.invalid_pid_zero, null, out);
    assert.equal(result.enum_fail, null, out);
    assert.equal(result.rc_nonzero_group_gone_sentinel_alive, null, out);
    assert.equal(result.rc_nonzero_but_group_alive, null, out);
  });

  it("invalid membership evidence prevents cleanup success (AX-14)", () => {
    const out = runPy(`
${LOAD}
import json, tempfile, shutil
from pathlib import Path
ui = module
tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-ax14-"))
real_members = ui.process_group_members
ui.process_group_members = lambda *a, **k: None
class FakeOwner:
    pgid = 999
    class sentinel:
        pid = 42
        @staticmethod
        def poll():
            return None
    control_fd = None
    control_buffer = bytearray()
try:
    err = None
    try:
        ui.cleanup_capture(
            owner=FakeOwner(),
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
    ui.process_group_members = real_members
    shutil.rmtree(tmp_path, ignore_errors=True)
print(json.dumps({"err": err, "preserved": preserved}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err || "", /membership could not be verified|cleanup failed|supervisor/);
    assert.equal(result.preserved, true, out);
  });

  it("identity-safe pidfd kill uses handle-bound signal, not numeric os.kill (AX-15)", () => {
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
real_getpgid = os.getpgid
real_owned = ui.process_group_owned
real_kill = os.kill
real_close = os.close
real_open = builtins.open
calls = []
opened = {"fd": 100}
os.pidfd_open = lambda pid, flags=0: opened["fd"]
os.getpgid = lambda pid: 99 if pid == 43 else real_getpgid(pid)
ui.process_group_owned = lambda o: True
signal.pidfd_send_signal = lambda fd, sig, siginfo=None, flags=0: calls.append(("pidfd_send", fd, int(sig)))
os.kill = lambda pid, sig: calls.append(("kill", pid, int(sig)))
closed = []
os.close = lambda fd: closed.append(fd) if fd == opened["fd"] else real_close(fd)
builtins.open = lambda path, *a, **k: io.StringIO("Pid:\\t43\\n") if path == f"/proc/self/fdinfo/{opened['fd']}" else real_open(path, *a, **k)
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    builtins.open = real_open
    os.close = real_close
    os.kill = real_kill
    ui.process_group_owned = real_owned
    os.getpgid = real_getpgid
    if real_pidfd_open is None and hasattr(os, "pidfd_open"): delattr(os, "pidfd_open")
    elif real_pidfd_open is not None: os.pidfd_open = real_pidfd_open
    if real_pidfd_send is None and hasattr(signal, "pidfd_send_signal"): delattr(signal, "pidfd_send_signal")
    elif real_pidfd_send is not None: signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls, "closed": closed}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true, out);
    assert.deepEqual(result.calls, [["pidfd_send", 100, 9]], out);
    assert.deepEqual(result.closed, [100], out);
  });

  it("pidfd unavailable: identity-safe kill fails closed with no numeric fallback (AX-15)", () => {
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
if hasattr(os, "pidfd_open"): delattr(os, "pidfd_open")
if hasattr(signal, "pidfd_send_signal"): delattr(signal, "pidfd_send_signal")
try:
    ok, detail = ui.identity_safe_kill(43, signal.SIGKILL, owner)
finally:
    os.kill = real_kill
    if real_pidfd_open is not None: os.pidfd_open = real_pidfd_open
    if real_pidfd_send is not None: signal.pidfd_send_signal = real_pidfd_send
print(json.dumps({"ok": ok, "detail": detail, "calls": calls}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /identity-safe process signaling unavailable/);
    assert.deepEqual(result.calls, [], out);
  });

  it("pidfd handle verification failure: no unsafe fallback, handle closed (AX-15)", () => {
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

  it("original process terminates after handle acquisition: reports termination, no numeric kill (AX-15)", () => {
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

  it("fails when termination escalation reports unavailable/failed without verified empty (AX-17)", () => {
    const childPy = String.raw`r"""
import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(60)
"""`;
    const out = runPy(supervised(childPy, `
for _ in range(200):
    members = ui.process_group_members(pgid)
    if members and any(pid != proc.pid for pid in members):
        break
    time.sleep(0.02)
real_send = ui.send_supervisor_command
def fail_cleanup(owner, command, timeout=ui.CONTROL_TIMEOUT):
    if isinstance(command, dict) and command.get("cmd") == "cleanup":
        # Simulate supervisor reporting escalation failure.
        return {"ok": False, "detail": "escalation failed: identity-safe escalation unavailable on this platform"}
    return real_send(owner, command, timeout=timeout)
ui.send_supervisor_command = fail_cleanup
try:
    ok, detail = ui.stop_process_group(owner, term_timeout=0.2, kill_timeout=0.2)
finally:
    ui.send_supervisor_command = real_send
    try:
        ui.send_supervisor_command = real_send
        ui.stop_process_group(owner, term_timeout=1, kill_timeout=2)
    except Exception:
        pass
    try:
        ui.release_process_group_owner(owner)
    except Exception:
        pass
print(json.dumps({"ok": ok, "detail": detail}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /supervisor cleanup failed|identity-safe escalation unavailable|escalation failed/);
  });

  it("supervisor_cleanup reports control-channel exceptions (AX-17 unit)", () => {
    const out = runPy(`
${LOAD}
import json
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel(), control_fd=3)
ui.process_group_owned = lambda o: True
ui.send_supervisor_command = lambda *a, **k: (_ for _ in ()).throw(ui.SupervisorControlError("boom"))
ok, detail = ui.supervisor_cleanup(owner, term_timeout=0.1, kill_timeout=0.1)
print(json.dumps({"ok": ok, "detail": detail}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /supervisor control failed|boom/);
  });

  it("send_supervisor_command rejects missing ok acknowledgment (AX-17 unit)", () => {
    const out = runPy(`
${LOAD}
import json, os, socket, threading, time
ui = module
parent, child = socket.socketpair()
os.set_blocking(child.fileno(), True)
def responder():
    try:
        data = b""
        while b"\\n" not in data:
            chunk = child.recv(4096)
            if not chunk:
                return
            data += chunk
        child.sendall(b'{"detail":"no ok"}\\n')
    except Exception:
        pass
threading.Thread(target=responder, daemon=True).start()
try:
    class FakeSentinel:
        pid = 42
        def poll(self):
            return None
    owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel(), control_fd=parent.fileno())
    err = None
    try:
        ui.send_supervisor_command(owner, {"cmd":"cleanup"}, timeout=2)
    except Exception as e:
        err = str(e)
    print(json.dumps({"err": err}))
finally:
    try: parent.close()
    except OSError: pass
    try: child.close()
    except OSError: pass
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.match(result.err || "", /missing ok|invalid supervisor response/);
  });

  it("release_process_group_owner fails when sentinel termination cannot be verified (AX-13 unit)", () => {
    const out = runPy(`
${LOAD}
import json
ui = module
class FakeSentinel:
    pid = 42
    def poll(self):
        return None
    def wait(self, timeout=None):
        return 0
owner = ui.ProcessGroupOwner(pgid=99, sentinel=FakeSentinel(), control_fd=3)
ui.send_supervisor_command = lambda *a, **k: {"ok": True, "detail": "shutdown"}
ui.close_process_group_control = lambda o: setattr(o, "control_fd", None)
ok, detail = ui.release_process_group_owner(owner)
print(json.dumps({"ok": ok, "detail": detail}))
`, [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /termination could not be verified/);
  });

  it("control-channel write/ack failures are surfaced, not reported as success (AX-17)", () => {
    const childPy = String.raw`r"""import time; time.sleep(60)"""`;
    const out = runPy(supervised(childPy, `
real_send = ui.send_supervisor_command
def write_fail(owner, command, timeout=ui.CONTROL_TIMEOUT):
    if isinstance(command, dict) and command.get("cmd") == "cleanup":
        raise ui.SupervisorControlError("supervisor control write failed: broken pipe")
    return real_send(owner, command, timeout=timeout)
ui.send_supervisor_command = write_fail
try:
    ok, detail = ui.stop_process_group(owner, term_timeout=0.2, kill_timeout=0.2)
finally:
    ui.send_supervisor_command = real_send
    try:
        ui.stop_process_group(owner, term_timeout=1, kill_timeout=2)
    except Exception:
        pass
    try:
        ui.release_process_group_owner(owner)
    except Exception:
        pass
print(json.dumps({"ok": ok, "detail": detail}))
`), [join(ROOT, "scripts", "ui-smoke.py")]);
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, false, out);
    assert.match(result.detail, /write failed|broken pipe|supervisor control failed/);
  });

  it("documents escaped-session limit (AX-01 contract limit)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ui-smoke-escaped-"));
    const pidFile = join(tmp, "escaped.pid");
    const pyFile = join(tmp, "run.py");
    try {
      const py = [
        'import importlib.util, json, os, signal, socket, subprocess, sys, time',
        'spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[1])',
        'ui = importlib.util.module_from_spec(spec)',
        'sys.modules["ui_smoke"] = ui',
        'spec.loader.exec_module(ui)',
        `pid_file = r'''${pidFile}'''`,
        'child = r"""',
        'import os, signal, subprocess, sys, time',
        `pid_file = r'''${pidFile}'''`,
        "escaped_code = r'''",
        'import os, signal, sys, time',
        'os.setsid()',
        'signal.signal(signal.SIGTERM, signal.SIG_IGN)',
        'with open(sys.argv[1], "w") as f:',
        '    f.write(str(os.getpid())); f.flush()',
        'time.sleep(60)',
        "'''",
        'subprocess.Popen([sys.executable, "-B", "-c", escaped_code, pid_file])',
        'signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))',
        'time.sleep(60)',
        '"""',
        'cmd = [sys.executable, "-B", "-c", child]',
        'pfd_s, cfd_s = socket.socketpair()',
        'os.set_inheritable(pfd_s.fileno(), False); os.set_inheritable(cfd_s.fileno(), True)',
        'pfd = os.dup(pfd_s.fileno()); cfd = os.dup(cfd_s.fileno())',
        'pfd_s.close(); cfd_s.close()',
        'try:',
        '    proc = subprocess.Popen([sys.executable, "-B", "-c", ui.PI_WRAPPER, json.dumps(cmd), str(cfd)], start_new_session=True, pass_fds=(cfd,), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
        'finally:',
        '    try: os.close(cfd)',
        '    except OSError: pass',
        'ready = ui._wait_supervisor_ready(proc, pfd, 5.0)',
        'pgid = os.getpgid(proc.pid)',
        'owner = ui.ProcessGroupOwner(pgid=pgid, sentinel=proc, control_fd=pfd)',
        'rem = ready.get("_remaining")',
        'if isinstance(rem, (bytes, bytearray)) and rem: owner.control_buffer = bytearray(rem)',
        'for _ in range(200):',
        '    if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:',
        '        break',
        '    time.sleep(0.05)',
        'escaped_pid = int(open(pid_file).read().strip())',
        'ok, detail = ui.stop_process_group(owner, term_timeout=2, kill_timeout=2)',
        'sent_ok, _ = ui.release_process_group_owner(owner)',
        'time.sleep(0.1)',
        'try:',
        '    os.kill(escaped_pid, 0); escaped_alive = True',
        'except ProcessLookupError:',
        '    escaped_alive = False',
        'except PermissionError:',
        '    escaped_alive = True',
        'try:',
        '    os.kill(escaped_pid, signal.SIGKILL)',
        'except Exception:',
        '    pass',
        'print(json.dumps({"ok": ok, "detail": detail, "sent_ok": sent_ok, "escaped_alive": escaped_alive}))',
      ].join('\n');
      writeFileSync(pyFile, py);
      const out = execFileSync("python3", ["-B", pyFile, join(ROOT, "scripts", "ui-smoke.py")], { cwd: ROOT, encoding: "utf8", timeout: 120000 });
      const result = JSON.parse(out.trim());
      assert.equal(result.ok, true, out);
      assert.equal(result.sent_ok, true, out);
      assert.equal(result.escaped_alive, true, out);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
