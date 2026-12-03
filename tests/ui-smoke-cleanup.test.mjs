// Cleanup coverage for the PTY smoke harness. The capture's owned process
// group must be stopped before its fixture is removed, and any group that
// cannot be verified must keep the fixture. Each case drives the real helpers
// in `scripts/ui-smoke.py` with real processes. The provider controls also
// start the shipped fake server; none of these cases needs Pillow or Pi.
//
// Ownership rules this suite follows itself: teardown never signals a marker
// PID. In-group children are stopped through the production anchor, and the
// deliberately escaped child gets a private EOF channel, so a reused numeric
// identifier can never receive a signal from a test.
//
// Stated limits exercised below: cleanup controls only the anchor's own session
// and process group. A descendant that starts a new session (`setsid`) is
// outside it and survives; the escaped-session case asserts that explicitly so
// the limit stays visible rather than implied.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Shared by every driver. Loading the module by path exercises the shipped
// helpers instead of a copy, and every driver tears down its own resources
// through ownership, not through a historical PID.
const PRELUDE = String.raw`
import importlib.util, json, os, pathlib, shutil, signal, subprocess, sys, tempfile, time
from contextlib import suppress

spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[1] + "/scripts/ui-smoke.py")
ui = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = ui
spec.loader.exec_module(ui)

CHILD = sys.argv[2]


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        # Permission failure or another unknown identity is not proof of exit.
        return True
    stat = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
    return not stat.stdout.strip().startswith("Z")


def wait_gone(pid, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not alive(pid):
            return True
        time.sleep(0.02)
    return False


def wait_file(path, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if os.path.exists(path):
            text = open(path).read().strip()
            if text:
                return int(text)
        time.sleep(0.02)
    raise AssertionError("marker was not written: " + path)


def closed(fd):
    try:
        os.fstat(fd)
    except OSError:
        return True
    return False


def launch(workspace, *args, extra_fds=()):
    return ui.spawn_anchor(
        [sys.executable, CHILD, *[str(arg) for arg in args]],
        (subprocess.DEVNULL,) * 3,
        cwd=str(workspace),
        env=os.environ.copy(),
        pass_fds=tuple(extra_fds),
    )


def teardown(workspace, capture):
    if capture is not None:
        ui.stop_capture(capture)
        for fd in (capture.control, capture.master):
            if fd is not None and fd >= 0:
                with suppress(OSError):
                    os.close(fd)
    shutil.rmtree(workspace, ignore_errors=True)
`;

// Exits on SIGTERM and publishes readiness after installing that handler, so a
// test cannot race the handler installation.
const NORMAL_CHILD = `
import os, signal, sys, time

signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
with open(sys.argv[1], "w") as marker:
    marker.write(str(os.getpid()))
while True:
    time.sleep(0.05)
`;

const STUBBORN_LEADER = `
import os, signal, sys, time

signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(sys.argv[1], "w") as marker:
    marker.write(str(os.getpid()))
while True:
    time.sleep(0.05)
`;

// The issue's reproduction: the leader exits on SIGTERM while a same-group
// descendant ignores it. The descendant publishes readiness itself, after
// installing SIG_IGN.
const LEADER_EXITS_DESCENDANT_IGNORES = `
import os, signal, sys, time

signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
child = os.fork()
if child == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open(sys.argv[2], "w") as marker:
        marker.write(str(os.getpid()))
    while True:
        time.sleep(0.05)
with open(sys.argv[1], "w") as marker:
    marker.write(str(os.getpid()))
while True:
    time.sleep(0.05)
`;

// The escaped-session limit: the descendant becomes its own session and group
// leader, which puts it outside the capture's owned group. It stops on EOF from
// a private control channel instead of a PID signal, so teardown stays
// ownership-preserving.
const ESCAPED_DESCENDANT = `
import os, select, signal, sys, time

control = int(sys.argv[3])
child = os.fork()
if child == 0:
    os.setsid()
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open(sys.argv[2], "w") as marker:
        marker.write(str(os.getpid()))
    while True:
        ready, _, _ = select.select([control], [], [], 0.05)
        if ready:
            os._exit(0)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(sys.argv[1], "w") as marker:
    marker.write(str(os.getpid()))
while True:
    time.sleep(0.05)
`;

// A controlled stand-in for an anchor that exits without sweeping its group, so
// the group can outlive its owner. The stubborn child keeps the group populated
// but is hidden from the pre-exit scans by the driver, modelling a member that
// only becomes visible after the anchor has exited.
const EXITING_LEADER = `
import os, select, signal, sys, time

control = int(sys.argv[1])
child_control = int(sys.argv[2])
child = os.fork()
if child == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open(sys.argv[4], "w") as marker:
        marker.write(str(os.getpid()))
    while True:
        ready, _, _ = select.select([child_control], [], [], 0.05)
        if ready:
            os._exit(0)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(sys.argv[3], "w") as marker:
    marker.write(str(os.getpid()))
while True:
    data = os.read(control, 1)
    if not data or data == b"k":
        os._exit(0)
`;

/** Run a driver with the production module and return its JSON result and stderr. */
function runDriver(driver, childSource, { args = [], timeout = 60_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ui-smoke-driver-"));
  try {
    const child = join(dir, "child.py");
    writeFileSync(child, childSource);
    const run = spawnSync("python3", ["-B", "-c", `${PRELUDE}\n${driver}`, ROOT, child, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      timeout,
    });
    if (run.status !== 0) {
      throw new Error(`driver failed (${run.status}): ${run.stderr || run.stdout}`);
    }
    const line = (run.stdout || "").trim().split("\n").filter(Boolean).at(-1);
    return { ...JSON.parse(line), stderr: run.stderr || "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const COOPERATIVE_EXIT_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    result = ui.cleanup_capture(workspace, capture)
    capture = None
    print(json.dumps({
        "ok": result.ok,
        "escalated": result.escalated,
        "detail": result.detail,
        "leader_gone": wait_gone(leader),
        "fixture_removed": not os.path.exists(workspace),
    }))
finally:
    teardown(workspace, capture)
`;

// Records each command as it is sent, with the process liveness observed at
// that moment. This is the TERM witness: both processes must be alive when
// SIGTERM is sent, and the leader must already be gone while the descendant is
// still alive when SIGKILL is sent. `drop-term` is the discriminating control:
// it removes the anchor's own sweep, which cleanup cannot otherwise detect
// because the SIGKILL escalation still stops the group.
const LEADER_EXITS_DRIVER = `
mode = sys.argv[3] if len(sys.argv) > 3 else "sweep"
if mode == "drop-term":
    ui.ANCHOR = ui.ANCHOR.replace("sweep(signal.SIGTERM)", "pass")
    assert "sweep(signal.SIGTERM)" not in ui.ANCHOR
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
leader_marker = os.path.join(workspace, "leader")
child_marker = os.path.join(workspace, "child")
capture = None
try:
    capture = launch(workspace, leader_marker, child_marker)
    leader = wait_file(leader_marker)
    descendant = wait_file(child_marker)
    real_send = ui.send_anchor_command
    observed = []
    def recording(capture_, command):
        observed.append({
            "command": command.decode(),
            "leader_alive": alive(leader),
            "descendant_alive": alive(descendant),
        })
        return real_send(capture_, command)
    ui.send_anchor_command = recording
    try:
        result = ui.cleanup_capture(workspace, capture)
    finally:
        ui.send_anchor_command = real_send
    capture = None
    print(json.dumps({
        "ok": result.ok,
        "escalated": result.escalated,
        "detail": result.detail,
        "observed": observed,
        "leader_gone": wait_gone(leader),
        "descendant_gone": wait_gone(descendant),
        "fixture_removed": not os.path.exists(workspace),
    }))
finally:
    teardown(workspace, capture)
`;

const STUBBORN_LEADER_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    result = ui.cleanup_capture(workspace, capture)
    capture = None
    leader_gone = wait_gone(leader)
    print(json.dumps({
        "ok": result.ok,
        "escalated": result.escalated,
        "detail": result.detail,
        "leader_gone": leader_gone,
        "fixture_removed": not os.path.exists(workspace),
    }))
finally:
    teardown(workspace, capture)
`;

// Ownership cannot be attributed (the identifier-reuse case), injected so no
// real PID reuse is forced on a shared host. This drives the real
// `cleanup_capture` boundary: it must refuse success, keep the fixture and
// report its path, and the parent must not signal anything. The anchor's own
// EOF fail-safe still stops the group after the channel closes.
const UNATTRIBUTABLE_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    original_getpgid = ui.os.getpgid
    original_kill = ui.os.kill
    original_killpg = ui.os.killpg
    signals = []
    def unattributable(pid):
        raise OSError("identity unavailable")
    def record_kill(pid, sig):
        signals.append(("kill", pid, int(sig)))
    def record_killpg(pgid, sig):
        signals.append(("killpg", pgid, int(sig)))
    ui.os.getpgid = unattributable
    ui.os.kill = record_kill
    ui.os.killpg = record_killpg
    try:
        error = None
        try:
            ui.cleanup_capture(workspace, capture)
        except RuntimeError as exc:
            error = str(exc)
    finally:
        ui.os.getpgid = original_getpgid
        ui.os.kill = original_kill
        ui.os.killpg = original_killpg
    preserved = os.path.exists(workspace)
    capture = None
    print(json.dumps({
        "error": error,
        "preserved": preserved,
        "signals": signals,
        "leader_gone": wait_gone(leader),
    }))
finally:
    teardown(workspace, capture)
`;

// The write fails while the anchor is positively alive: no EOF reaches it, so
// the group is untouched when the failure is reported. The real channel is kept
// aside and used afterwards as the owned recovery path.
const COMMAND_WRITE_FAILURE_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    real_control = capture.control
    read_end, broken_control = os.pipe()
    os.close(read_end)
    capture.control = broken_control
    error = None
    try:
        ui.cleanup_capture(workspace, capture)
    except RuntimeError as exc:
        error = str(exc)
    survived = alive(leader)
    preserved = os.path.exists(workspace)
    broken_closed = closed(broken_control)
    capture.control = real_control
    final = ui.stop_capture(capture)
    print(json.dumps({
        "error": error,
        "leader_survived": survived,
        "preserved": preserved,
        "broken_closed": broken_closed,
        "teardown_ok": final.ok,
        "leader_gone": wait_gone(leader),
    }))
finally:
    teardown(workspace, capture)
`;

// Closing the channel is the anchor's documented fail-safe: it stops its own
// group. Whether cleanup observes a failed write or an unattributable owner is
// an interleaving, so both details are valid and both must preserve.
const EOF_SHUTDOWN_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    os.close(capture.control)
    capture.control = -1
    error = None
    try:
        ui.cleanup_capture(workspace, capture)
    except RuntimeError as exc:
        error = str(exc)
    preserved = os.path.exists(workspace)
    capture = None
    print(json.dumps({
        "error": error,
        "preserved": preserved,
        "leader_gone": wait_gone(leader),
    }))
finally:
    teardown(workspace, capture)
`;

// Unverifiable membership and a reported survivor must both refuse success and
// keep the fixture, while the anchor's channel close still stops the group.
const MEMBERSHIP_FAULT_DRIVER = `
mode = sys.argv[3]
ui.TERM_TIMEOUT = 0.2
ui.KILL_TIMEOUT = 0.3
ui.group_members = (lambda pgid: None) if mode == "unknown" else (lambda pgid: [424242])
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    error = None
    try:
        ui.cleanup_capture(workspace, capture)
    except RuntimeError as exc:
        error = str(exc)
    preserved = os.path.exists(workspace)
    leader_gone = wait_gone(leader)
    print(json.dumps({
        "error": error,
        "preserved": preserved,
        "leader_gone": leader_gone,
    }))
finally:
    teardown(workspace, capture)
`;

// A child that is only visible after the anchor has exited. The pre-exit scans
// are fooled, so only the post-exit confirmation scan can refuse success.
const LATE_MEMBER_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
leader_marker = os.path.join(workspace, "leader")
child_marker = os.path.join(workspace, "child")
control_read, control_write = os.pipe()
child_read, child_write = os.pipe()
capture = None
try:
    leader = subprocess.Popen(
        [sys.executable, CHILD, str(control_read), str(child_read), leader_marker, child_marker],
        cwd=workspace,
        env=os.environ.copy(),
        start_new_session=True,
        pass_fds=(control_read, child_read),
    )
    leader_pid = wait_file(leader_marker)
    stubborn = wait_file(child_marker)
    capture = ui.CaptureProcess(anchor=leader, pgid=leader_pid, control=control_write, master=None, owned=True)
    real_members = ui.group_members
    real_stop_anchor = ui.stop_anchor
    revealed = {"value": False}
    def hiding(pgid):
        members = real_members(pgid)
        if members is None or revealed["value"]:
            return members
        return [pid for pid in members if pid != stubborn]
    def revealing_stop_anchor(capture_):
        ok = real_stop_anchor(capture_)
        revealed["value"] = True
        return ok
    ui.group_members = hiding
    ui.stop_anchor = revealing_stop_anchor
    try:
        error = None
        try:
            ui.cleanup_capture(workspace, capture)
        except RuntimeError as exc:
            error = str(exc)
    finally:
        ui.group_members = real_members
        ui.stop_anchor = real_stop_anchor
    preserved = os.path.exists(workspace)
    stubborn_alive = alive(stubborn)
    os.close(child_write)
    child_write = -1
    stubborn_exited = wait_gone(stubborn)
    print(json.dumps({
        "error": error,
        "preserved": preserved,
        "stubborn_alive": stubborn_alive,
        "stubborn_exited": stubborn_exited,
    }))
finally:
    if capture is not None and capture.control >= 0:
        with suppress(OSError):
            os.close(capture.control)
    for fd in (child_write, child_read, control_read):
        if fd is not None and fd >= 0:
            with suppress(OSError):
                os.close(fd)
    shutil.rmtree(workspace, ignore_errors=True)
`;

const ESCAPED_SESSION_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
leader_marker = os.path.join(workspace, "leader")
child_marker = os.path.join(workspace, "child")
control_read, control_write = os.pipe()
capture = None
try:
    capture = launch(workspace, leader_marker, child_marker, control_read, extra_fds=(control_read,))
    pgid = capture.pgid
    leader = wait_file(leader_marker)
    escaped = wait_file(child_marker)
    result = ui.cleanup_capture(workspace, capture)
    escaped_alive = alive(escaped)
    escaped_group = None
    with suppress(OSError):
        escaped_group = os.getpgid(escaped)
    # Owned shutdown channel, not a signal: EOF ends the escaped process.
    os.close(control_write)
    control_write = -1
    escaped_exited = wait_gone(escaped)
    capture = None
    print(json.dumps({
        "ok": result.ok,
        "leader_gone": wait_gone(leader),
        "escaped_alive": escaped_alive,
        "escaped_exited": escaped_exited,
        "escaped_outside_group": escaped_group is not None and escaped_group != pgid,
        "fixture_removed": not os.path.exists(workspace),
    }))
finally:
    for fd in (control_write, control_read):
        if fd is not None and fd >= 0:
            with suppress(OSError):
                os.close(fd)
    teardown(workspace, capture)
`;

const MEMBERSHIP_SCAN_DRIVER = `
live = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
dead = subprocess.Popen([sys.executable, "-c", "pass"], start_new_session=True)
try:
    live_members = ui.group_members(live.pid)
    deadline = time.monotonic() + 5
    dead_members = None
    while time.monotonic() < deadline:
        dead_members = ui.group_members(dead.pid)
        if dead_members == []:
            break
        time.sleep(0.02)
    print(json.dumps({
        "live_pid": live.pid,
        "live_members": live_members,
        "dead_members": dead_members,
    }))
finally:
    live.kill()
    live.wait()
    dead.wait()
`;

// The supported-platform limit: without a usable `ps`, membership cannot be
// verified, so cleanup has no truthful success result to report.
const MEMBERSHIP_PLATFORM_FAULT_DRIVER = `
original = ui.subprocess.run

def unavailable(command, *args, **kwargs):
    if command and command[0] == "ps":
        raise FileNotFoundError("ps is unavailable")
    return original(command, *args, **kwargs)

ui.subprocess.run = unavailable
print(json.dumps({"members": ui.group_members(os.getpid())}))
`;

// A successful but unusable snapshot (undecodable or empty) must not read as an
// empty group: cleanup must fail closed and still keep its descriptor and
// fixture contract.
const INVALID_SNAPSHOT_DRIVER = `
mode = sys.argv[3]
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    control_fd = capture.control
    original_run = ui.subprocess.run
    def broken(command, *args, **kwargs):
        if command and command[0] == "ps":
            if mode == "decode":
                raise UnicodeDecodeError("utf-8", b"\\xff", 0, 1, "invalid start byte")
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")
        return original_run(command, *args, **kwargs)
    ui.subprocess.run = broken
    try:
        error = None
        try:
            ui.cleanup_capture(workspace, capture)
        except RuntimeError as exc:
            error = str(exc)
    finally:
        ui.subprocess.run = original_run
    preserved = os.path.exists(workspace)
    control_closed = closed(control_fd)
    capture = None
    print(json.dumps({
        "error": error,
        "preserved": preserved,
        "control_closed": control_closed,
        "leader_gone": wait_gone(leader),
    }))
finally:
    teardown(workspace, capture)
`;

// The launch boundary owns the PTY: a successful start keeps the master for the
// caller and closes the parent's slave, while a launch that raised closes both.
// The stub is the launch itself; the PTY is real, so descriptor ownership is
// what is measured.
const SPAWN_PI_DESCRIPTOR_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
agent_dir = pathlib.Path(workspace) / ".pi" / "agent"
log = pathlib.Path(workspace) / "pi.log"
ui.PI = sys.executable
seen = {}


def launch_ok(command, stdio, **kwargs):
    seen["slave"] = stdio[0]
    seen["master"] = kwargs["master"]
    return ui.CaptureProcess(
        anchor=None, pgid=os.getpid(), control=-1, master=kwargs["master"], owned=True
    )


def open_fds():
    probe = "/proc/self/fd" if os.path.exists("/proc/self/fd") else "/dev/fd"
    return len(os.listdir(probe))


try:
    ui.spawn_anchor = launch_ok
    before = open_fds()
    masters = []
    slaves_open = []
    first = ui.spawn_pi(log, pathlib.Path(workspace), agent_dir, fake_port=1)
    slave_closed = closed(seen["slave"])
    master_retained = first.master == seen["master"] and not closed(first.master)
    for _ in range(16):
        masters.append(ui.spawn_pi(log, pathlib.Path(workspace), agent_dir, fake_port=1).master)
        slaves_open.append(not closed(seen["slave"]))
    growth = open_fds() - before

    def launch_fails(command, stdio, **kwargs):
        seen["fail_slave"] = stdio[0]
        seen["fail_master"] = kwargs["master"]
        raise RuntimeError("exec failed")

    ui.spawn_anchor = launch_fails
    error = None
    try:
        ui.spawn_pi(log, pathlib.Path(workspace), agent_dir, fake_port=1)
    except RuntimeError as exc:
        error = str(exc)
    failure_closed = closed(seen["fail_slave"]) and closed(seen["fail_master"])
    for fd in masters:
        with suppress(OSError):
            os.close(fd)
    with suppress(OSError):
        os.close(first.master)
    print(json.dumps({
        "slave_closed": slave_closed,
        "master_retained": master_retained,
        "slaves_leaked": slaves_open.count(True),
        "fd_growth": growth,
        "error": error,
        "failure_closed": failure_closed,
    }))
finally:
    shutil.rmtree(workspace, ignore_errors=True)
`;

// An unexpected exception inside stopping must be converted into the normal
// failure result: descriptors closed, fixture preserved, path reported.
const STOP_EXCEPTION_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
read_end, control = os.pipe()
os.close(read_end)
capture = ui.CaptureProcess(anchor=None, pgid=12345, control=control, master=None, owned=True)
original = ui.stop_capture
def exploding(capture_):
    raise ValueError("stop exploded")
ui.stop_capture = exploding
try:
    error = None
    try:
        ui.cleanup_capture(workspace, capture)
    except RuntimeError as exc:
        error = str(exc)
finally:
    ui.stop_capture = original
preserved = os.path.exists(workspace)
print(json.dumps({
    "error": error,
    "preserved": preserved,
    "control_closed": closed(control),
}))
shutil.rmtree(workspace, ignore_errors=True)
`;

const NEVER_STARTED_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
ui.cleanup_capture(workspace, None)
print(json.dumps({"removed": not os.path.exists(workspace)}))
`;

// A caller-level failure after launch (the reader thread cannot start) must run
// the same verified cleanup, not leave the group running or the fixture behind.
// OUT is redirected so this never touches the real screenshot log.
const CALLER_FAULT_DRIVER = `
import threading as real_threading
import types

workspace_path = {}
out_dir = tempfile.mkdtemp(prefix="ui-smoke-out-")
original_out = ui.OUT
original_mkdtemp = tempfile.mkdtemp
ui.OUT = pathlib.Path(out_dir)

def recording_mkdtemp(*args, **kwargs):
    path = original_mkdtemp(*args, **kwargs)
    workspace_path["path"] = path
    return path

prepared = {}

def fake_spawn(log_path, cwd, agent_dir, provider="fake", model="healthy", enable_tools=False, size=(80, 24), *, fake_port):
    marker = os.path.join(str(cwd), "leader")
    capture = ui.spawn_anchor(
        [sys.executable, CHILD, marker],
        (subprocess.DEVNULL,) * 3,
        cwd=str(cwd),
        env=os.environ.copy(),
        master=os.open(os.devnull, os.O_RDONLY),
    )
    prepared["capture"] = capture
    prepared["leader"] = wait_file(marker)
    return capture

class BrokenThread:
    ident = None
    def __init__(self, *args, **kwargs):
        pass
    def start(self):
        raise RuntimeError("thread start failed")

ui.tempfile.mkdtemp = recording_mkdtemp
ui.write_agent_fixture = lambda *args, **kwargs: None
ui.fake_stats = lambda port: {"attempts": {}, "stats": []}
ui.start_fake_provider = lambda workspace, cancel: (None, 1)
ui.spawn_pi = fake_spawn
ui.threading = types.SimpleNamespace(Event=real_threading.Event, Thread=BrokenThread)

error = None
try:
    ui.capture("startup", True)
except RuntimeError as exc:
    error = str(exc)
finally:
    ui.tempfile.mkdtemp = original_mkdtemp
    ui.OUT = original_out
    shutil.rmtree(out_dir, ignore_errors=True)

workspace = workspace_path["path"]
print(json.dumps({
    "error": error,
    "leader_gone": wait_gone(prepared["leader"]) if prepared.get("leader") else None,
    "fixture_removed": not os.path.exists(workspace),
}))
`;

// Persistent attribution failure through the real `capture` boundary: the
// launched child must not read as never-started, the fixture must be preserved,
// and its path must be reported.
const PERSISTENT_OWNERSHIP_FAULT_DRIVER = `
mode = sys.argv[3] if len(sys.argv) > 3 else "attribution"

workspace_path = {}
out_dir = tempfile.mkdtemp(prefix="ui-smoke-out-")
original_out = ui.OUT
original_getpgid = ui.os.getpgid
original_mkdtemp = tempfile.mkdtemp
ui.OUT = pathlib.Path(out_dir)

def recording_mkdtemp(*args, **kwargs):
    path = original_mkdtemp(*args, **kwargs)
    workspace_path["path"] = path
    return path

def unattributable(pid):
    if mode == "interrupt":
        prepared["leader"] = wait_file(os.path.join(workspace_path["path"], "leader"))
        raise KeyboardInterrupt("launch interrupted")
    raise OSError("identity unavailable")

prepared = {}

def fake_spawn(log_path, cwd, agent_dir, provider="fake", model="healthy", enable_tools=False, size=(80, 24), *, fake_port):
    marker = os.path.join(str(cwd), "leader")
    command = [sys.executable, CHILD, marker]
    if mode == "exec":
        bad = pathlib.Path(cwd) / "not-executable"
        bad.write_text("not an executable")
        bad.chmod(0o644)
        command = [str(bad)]
    capture = ui.spawn_anchor(
        command,
        (subprocess.DEVNULL,) * 3,
        cwd=str(cwd),
        env=os.environ.copy(),
    )
    prepared["capture"] = capture
    if mode != "exec":
        prepared["leader"] = wait_file(marker)
    return capture

ui.tempfile.mkdtemp = recording_mkdtemp
ui.write_agent_fixture = lambda *args, **kwargs: None
ui.fake_stats = lambda port: {"attempts": {}, "stats": []}
ui.start_fake_provider = lambda workspace, cancel: (None, 1)
ui.spawn_pi = fake_spawn
if mode != "exec":
    ui.os.getpgid = unattributable

error = None
try:
    try:
        ui.capture("startup", True)
    except (RuntimeError, KeyboardInterrupt) as exc:
        error = str(exc)
finally:
    ui.os.getpgid = original_getpgid
    ui.tempfile.mkdtemp = original_mkdtemp
    ui.OUT = original_out
    shutil.rmtree(out_dir, ignore_errors=True)

workspace = workspace_path["path"]
preserved = os.path.exists(workspace)
leader_gone = wait_gone(prepared["leader"]) if prepared.get("leader") else None
anchor_gone = prepared["capture"].anchor.poll() is not None if prepared.get("capture") else None
shutil.rmtree(workspace, ignore_errors=True)
print(json.dumps({
    "error": error,
    "fixture": workspace,
    "preserved": preserved,
    "leader_gone": leader_gone,
    "anchor_gone": anchor_gone,
}))
`;

const LIVENESS_PERMISSION_DRIVER = `
original = os.kill
def denied(pid, signum):
    raise PermissionError("identity inaccessible")
def missing(pid, signum):
    raise ProcessLookupError("identity missing")
try:
    os.kill = denied
    denied_alive = alive(12345)
    os.kill = missing
    missing_alive = alive(12345)
finally:
    os.kill = original
print(json.dumps({"denied_alive": denied_alive, "missing_alive": missing_alive}))
`;


// Real provider and descriptor controls. No Pi or Pillow needed.
const ISOLATED_PROVIDER_DRIVER = String.raw`
import threading, urllib.request
first = second = None
with tempfile.TemporaryDirectory(prefix="ui-provider-proof-") as directory:
    root = pathlib.Path(directory)
    a, b = root / "a", root / "b"
    a.mkdir()
    b.mkdir()
    cancel = threading.Event()
    old_port = os.environ.get("PORT")
    try:
        # The occupied inherited port must not select the second provider.
        first, port_a = ui.start_fake_provider(a, cancel)
        os.environ["PORT"] = str(port_a)
        second, port_b = ui.start_fake_provider(b, cancel)
        assert port_a != port_b
        ui.set_generation_gate(port_a, "hold", "healthy")
        body = json.dumps({"model": "healthy", "messages": [{"role": "user", "content": "test"}]}).encode()
        def generate(port):
            request = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=body,
                                             headers={"content-type": "application/json"})
            with urllib.request.urlopen(request, timeout=5) as response:
                response.read()
        errors = []
        def held():
            try:
                generate(port_a)
            except BaseException as exc:
                errors.append(str(exc))
        thread = threading.Thread(target=held)
        thread.start()
        try:
            ui.wait_for_model_attempts(port_a, {}, ("healthy",), timeout=3, cancel=cancel)
            assert ui.fake_stats(port_b)["attempts"] == {}
            generate(port_b)
            assert ui.fake_stats(port_b)["attempts"] == {"healthy": 1}
            assert ui.fake_stats(port_a)["attempts"] == {"healthy": 1}
            assert not ui.fake_stats(port_a)["stats"][0]["completed"]
            assert ui.fake_stats(port_b)["stats"][0]["completed"]
            home = a / "home"
            home.mkdir()
            guard = ui.pi_test_environment(home, home, port_a)
            request = "fetch(process.argv[1]).then(response=>process.exitCode=response.ok?0:1).catch(()=>process.exitCode=1)"
            own = subprocess.run(["node", "-e", request, f"http://127.0.0.1:{port_a}/v1/models"],
                                 env=guard, capture_output=True, timeout=5)
            assert own.returncode == 0
            assert ui.fake_stats(port_a)["catalogRequests"] == 1
            result = subprocess.run(["node", "-e", request, f"http://127.0.0.1:{port_b}/v1/models"],
                                    env=guard, capture_output=True, timeout=5)
            assert result.returncode != 0
            assert (home / "test-network-violations.log").read_text()
            assert ui.fake_stats(port_b)["catalogRequests"] == 0
        finally:
            ui.set_generation_gate(port_a, "release", "healthy")
            thread.join(timeout=6)
        assert not thread.is_alive() and not errors, errors
        assert ui.fake_stats(port_a)["stats"][0]["completed"]
    finally:
        if old_port is None:
            os.environ.pop("PORT", None)
        else:
            os.environ["PORT"] = old_port
        for proc in (second, first):
            if proc is not None:
                ui.stop_process(proc)
    print(json.dumps({"distinct": port_a != port_b, "reaped": all(p.poll() is not None and p.stdout.closed for p in (first, second))}))
`;

const BOUNDED_IO_DRIVER = String.raw`
import threading, pty
master, slave = pty.openpty()
stop = threading.Event()
cancel = threading.Event()
try:
    os.set_blocking(master, False)
    thread = threading.Thread(target=ui.reader, args=(master, stop), daemon=True)
    thread.start()
    assert ui.retire_reader(thread, stop), "quiet retained slave must not prevent retirement"
    assert not thread.is_alive()
    assert not closed(master)
    # Fill a nonblocking descriptor with no consumer. The same bounded send
    # helper used by the PTY must observe cancellation while waiting to write.
    blocked_read, blocked_write = os.pipe()
    os.set_blocking(blocked_write, False)
    try:
        while True:
            try:
                os.write(blocked_write, b"x" * 4096)
            except BlockingIOError:
                break
        original_select = ui.select.select
        entered = []
        def select_then_cancel(readers, writers, errors, timeout):
            result = original_select(readers, writers, errors, timeout)
            if writers == [blocked_write]:
                assert not result[1], "full pipe unexpectedly writable"
                entered.append(True)
                cancel.set()
            return result
        ui.select.select = select_then_cancel
        try:
            try:
                ui.send(blocked_write, "not admitted", cancel=cancel)
                raise AssertionError("cancelled write succeeded")
            except ui.CaptureCancelled:
                pass
            assert entered == [True], "cancellation must happen in write readiness wait"
        finally:
            ui.select.select = original_select
    finally:
        os.close(blocked_read)
        os.close(blocked_write)
    os.close(master)
    master = None
    read_fd, write_fd = os.pipe()
    try:
        # Exercise the original two-argument API used by the four other TUI drivers.
        assert os.get_blocking(write_fd)
        ui.send(write_fd, "peer")
        assert os.get_blocking(write_fd), "legacy caller retains its descriptor mode"
        assert os.read(read_fd, 4) == b"peer"
    finally:
        os.close(read_fd)
        os.close(write_fd)
finally:
    if master is not None:
        os.close(master)
    os.close(slave)
print(json.dumps({"retired": True, "cancelled": True}))
`;

const READINESS_FAULT_DRIVER = String.raw`
import threading
with tempfile.TemporaryDirectory(prefix="ui-provider-readiness-") as directory:
    root = pathlib.Path(directory)
    server = root / "fake.mjs"
    original = ui.FAKE_SERVER
    real_popen = ui.subprocess.Popen
    real_read = os.read
    children = []
    def record(*args, **kwargs):
        child = real_popen(*args, **kwargs)
        children.append(child)
        return child
    ui.subprocess.Popen = record
    ui.FAKE_SERVER = server
    try:
        server.write_text('process.stdout.write(JSON.stringify({port:true})+"\\n");setInterval(()=>{},1000);')
        try:
            ui.start_fake_provider(root, threading.Event())
            raise AssertionError("invalid readiness accepted")
        except ValueError:
            pass
        assert children[-1].poll() is not None and children[-1].stdout.closed
        server.write_text('process.stdout.write("{");setInterval(()=>{},1000);')
        cancel = threading.Event()
        saw_partial = []
        def read_then_cancel(fd, size):
            data = real_read(fd, size)
            if data == b"{" and fd == children[-1].stdout.fileno():
                saw_partial.append(True)
                cancel.set()
            return data
        os.read = read_then_cancel
        try:
            ui.start_fake_provider(root, cancel)
            raise AssertionError("partial readiness accepted")
        except RuntimeError as error:
            assert "cancelled" in str(error)
        assert saw_partial == [True]
        assert children[-1].poll() is not None and children[-1].stdout.closed
    finally:
        os.read = real_read
        ui.FAKE_SERVER = original
        ui.subprocess.Popen = real_popen
        for child in children:
            if child.poll() is None:
                ui.stop_process(child)
    print(json.dumps({"count": len(children), "reaped": all(child.poll() is not None and child.stdout.closed for child in children)}))
`;

const FRESH_OUTPUT_DRIVER = String.raw`
with tempfile.TemporaryDirectory(prefix="ui-output-proof-") as directory:
    ui.OUT = pathlib.Path(directory)
    paths = ui.capture_outputs("dimout-observe")
    assert len(paths) == 4
    for path in paths[:-1]:
        path.write_text("evidence")
    try:
        ui.validate_capture_output("dimout-observe")
        raise AssertionError("missing extra PNG accepted")
    except AssertionError as error:
        assert "missing or empty capture output" in str(error)
    paths[-1].write_text("evidence")
    ui.validate_capture_output("dimout-observe")
    print(json.dumps({"missing_rejected": True, "count": len(paths)}))
`;

const BATCH_ADMISSION_DRIVER = String.raw`
import threading
from pathlib import Path
from contextlib import suppress

original_capture = ui.run_capture
names = ["first", "second", "third", "fourth"]
specs = [(name,) for name in names]
started = []
settled = []
active = 0
peak = 0
lock = threading.Lock()
barrier = threading.Barrier(2)
stop = threading.Event()

def successful(spec, cancel):
    global active, peak
    name = spec[0]
    with lock:
        started.append(name)
        active += 1
        peak = max(peak, active)
        if name in ("third", "fourth"):
            assert set(settled) >= {"first", "second"}
    try:
        barrier.wait(timeout=5)
        return ui.OUT / (name + ".png")
    finally:
        with lock:
            active -= 1
            settled.append(name)

ui.run_capture = successful
assert ui.run_captures(specs, stop, workers=2) == [ui.OUT / (n + ".png") for n in names]
assert peak == 2 and active == 0
assert set(settled) == set(names)

started.clear()
settled.clear()
stop.clear()
for failing_name in ("first", "second"):
    started.clear()
    settled.clear()
    stop.clear()
    peer_started = threading.Event()
    observed = []
    def failing(spec, cancel):
        name = spec[0]
        started.append(name)
        try:
            if name == failing_name:
                assert peer_started.wait(5)
                raise AssertionError("injected capture failure")
            peer_started.set()
            observed.append(cancel.wait(5))
            ui.check_cancel(cancel)
        finally:
            settled.append(name)

    ui.run_capture = failing
    try:
        ui.run_captures(specs, stop, workers=2)
    except AssertionError as error:
        assert str(error) == "injected capture failure"
    else:
        raise AssertionError("failure did not propagate")
    assert observed == [True], "peer must observe cancellation before timeout"
    assert stop.is_set()
    assert set(started) == set(settled) == {"first", "second"}

# A pre-existing stop must prevent even the first allocation.
started.clear()
try:
    ui.run_captures(specs, stop, workers=2)
except RuntimeError:
    pass
else:
    raise AssertionError("pre-cancelled batch did not fail")
assert started == []
stop.clear()
# Extra outputs must not collide with any other capture's canonical outputs.
try:
    ui.run_captures([("dimout-observe",), ("dimout-observe-expired",)], stop, workers=2)
except AssertionError as error:
    assert "duplicate capture output" in str(error)
else:
    raise AssertionError("overlapping output names were admitted")
assert started == []
ui.run_capture = original_capture
print(json.dumps({"peak": peak, "stopped": True, "settled": sorted(settled)}))
`;

const SIGNAL_OUTPUT_DRIVER = String.raw`
import signal, threading
cancel = ui.CaptureStop()
previous = signal.signal(signal.SIGTERM, cancel.request_stop)
try:
    # Deliver the actual handler while the main thread holds Event's condition.
    # Calling Event.set from the handler would deadlock the bounded driver.
    with cancel._cond:
        os.kill(os.getpid(), signal.SIGTERM)
    assert cancel.is_set()
    try:
        ui.pause(cancel, 1)
    except ui.CaptureCancelled:
        pass
    else:
        raise AssertionError("signal stop was ignored")
finally:
    signal.signal(signal.SIGTERM, previous)
with tempfile.TemporaryDirectory(prefix="ui-first-output-") as directory:
    path = pathlib.Path(directory) / "capture.ansi.log"
    path.touch()
    original_pause = ui.pause
    called = []
    def publish(cancel, seconds):
        called.append(True)
        path.write_text("first frame")
    ui.pause = publish
    try:
        ui.wait_for_output(path, timeout=1, cancel=threading.Event())
        assert called == [True]
    finally:
        ui.pause = original_pause
    path.write_text("")
    try:
        ui.wait_for_output(path, timeout=0.02, cancel=threading.Event())
    except AssertionError as error:
        assert "missing or empty capture output" in str(error)
    else:
        raise AssertionError("empty startup accepted")
print(json.dumps({"signal": True, "output": True}))
`;

describe("ui-smoke capture cleanup", () => {
  it("records a signal without taking the event lock and waits for actual first output", () => {
    const result = runDriver(SIGNAL_OUTPUT_DRIVER, NORMAL_CHILD);
    assert.equal(result.signal, true);
    assert.equal(result.output, true);
  });

  it("bounds fixed batches and settles admitted peers before stopping admissions", () => {
    const result = runDriver(BATCH_ADMISSION_DRIVER, NORMAL_CHILD);
    assert.equal(result.peak, 2);
    assert.equal(result.stopped, true);
    assert.deepEqual(result.settled, ["first", "second"]);
    assert.match(result.stderr, /injected capture failure/);
  });

  it("isolates held generation state, counters and exact network origin between providers", () => {
    const result = runDriver(ISOLATED_PROVIDER_DRIVER, NORMAL_CHILD);
    assert.equal(result.distinct, true);
    assert.equal(result.reaped, true);
  });

  it("rejects malformed and interrupted partial readiness and reaps both providers", () => {
    const result = runDriver(READINESS_FAULT_DRIVER, NORMAL_CHILD);
    assert.equal(result.count, 2);
    assert.equal(result.reaped, true);
  });

  it("retires a quiet PTY reader before closing the descriptor and cancels input", () => {
    const result = runDriver(BOUNDED_IO_DRIVER, NORMAL_CHILD);
    assert.equal(result.retired, true);
    assert.equal(result.cancelled, true);
  });

  it("rejects a missing additional Dimout capture output", () => {
    const result = runDriver(FRESH_OUTPUT_DRIVER, NORMAL_CHILD);
    assert.equal(result.missing_rejected, true);
    assert.equal(result.count, 4);
  });

  it("stops the group and removes the fixture on a cooperative exit", () => {
    const result = runDriver(COOPERATIVE_EXIT_DRIVER, NORMAL_CHILD);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.escalated, false, "a cooperative exit must not need timeout escalation");
    assert.equal(result.leader_gone, true);
    assert.equal(result.fixture_removed, true);
  });

  it("sends SIGTERM to a live descendant, then escalates after the leader exits", () => {
    const result = runDriver(LEADER_EXITS_DRIVER, LEADER_EXITS_DESCENDANT_IGNORES);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.escalated, true, "a descendant ignoring SIGTERM must trigger SIGKILL");
    assert.deepEqual(result.observed.map((entry) => entry.command), ["t", "k"]);
    assert.equal(result.observed[0].leader_alive, true, "SIGTERM must arrive while the leader is alive");
    assert.equal(result.observed[0].descendant_alive, true, "SIGTERM must arrive while the descendant is alive");
    assert.equal(result.observed[1].leader_alive, false, "the leader must exit on SIGTERM before SIGKILL");
    assert.equal(result.observed[1].descendant_alive, true, "the descendant must survive SIGTERM to require SIGKILL");
    assert.equal(result.leader_gone, true);
    assert.equal(result.descendant_gone, true, "the owned descendant must not outlive cleanup");
    assert.equal(result.fixture_removed, true, "the fixture is removed only after verified cleanup");
  });

  it("requires the anchor's own SIGTERM, not only the command sequence", () => {
    const result = runDriver(LEADER_EXITS_DRIVER, LEADER_EXITS_DESCENDANT_IGNORES, { args: ["drop-term"] });
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(result.observed.map((entry) => entry.command), ["t", "k"]);
    assert.equal(result.observed[1].leader_alive, true, "control: without an anchor-side SIGTERM the leader is alive before SIGKILL");
    assert.equal(result.leader_gone, true, "SIGKILL still stops the group");
    assert.equal(result.descendant_gone, true);
  });

  it("escalates when the leader itself ignores SIGTERM", () => {
    const result = runDriver(STUBBORN_LEADER_DRIVER, STUBBORN_LEADER);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.escalated, true);
    assert.equal(result.leader_gone, true);
    assert.equal(result.fixture_removed, true);
  });

  it("does not signal an unattributable group and preserves the fixture", () => {
    const result = runDriver(UNATTRIBUTABLE_DRIVER, STUBBORN_LEADER);
    assert.match(result.error, /owner is not verifiable/);
    assert.match(result.error, /fixture preserved at/);
    assert.deepEqual(result.signals, [], "the parent must not signal an unattributable group");
    assert.equal(result.preserved, true);
    assert.equal(result.leader_gone, true, "the anchor's EOF fail-safe still stops its own group");
  });

  it("reports a failed command write, preserves the fixture and recovers through the owned channel", () => {
    const result = runDriver(COMMAND_WRITE_FAILURE_DRIVER, STUBBORN_LEADER);
    assert.match(result.error, /command channel failed/);
    assert.match(result.error, /fixture preserved at/);
    assert.equal(result.leader_survived, true, "a write failure is not a group shutdown");
    assert.equal(result.preserved, true);
    assert.equal(result.broken_closed, true, "the broken channel is closed even on failure");
    assert.equal(result.teardown_ok, true, "the retained real channel still stops the group");
    assert.equal(result.leader_gone, true);
  });

  it("stops the group through the anchor when the channel closes", () => {
    const result = runDriver(EOF_SHUTDOWN_DRIVER, STUBBORN_LEADER);
    assert.match(result.error, /command channel failed|owner is not verifiable/);
    assert.equal(result.preserved, true);
    assert.equal(result.leader_gone, true, "the anchor's EOF fail-safe stops its own group");
  });

  it("preserves the fixture when membership cannot be verified", () => {
    const result = runDriver(MEMBERSHIP_FAULT_DRIVER, STUBBORN_LEADER, { args: ["unknown"] });
    assert.match(result.error, /membership could not be verified/);
    assert.equal(result.preserved, true);
    assert.equal(result.leader_gone, true);
  });

  it("preserves the fixture when a member survives cleanup", () => {
    const result = runDriver(MEMBERSHIP_FAULT_DRIVER, STUBBORN_LEADER, { args: ["survivor"] });
    assert.match(result.error, /survived cleanup: \[424242\]/);
    assert.equal(result.preserved, true);
  });

  it("refuses success when a member is only visible after the anchor exits", () => {
    const result = runDriver(LATE_MEMBER_DRIVER, EXITING_LEADER);
    assert.match(result.error, /remained after the anchor exited/);
    assert.equal(result.preserved, true);
    assert.equal(result.stubborn_alive, true, "the late member was not signaled by the parent");
    assert.equal(result.stubborn_exited, true, "teardown uses the child's own EOF channel");
  });

  it("does not stop a descendant that escaped to its own session", () => {
    const result = runDriver(ESCAPED_SESSION_DRIVER, ESCAPED_DESCENDANT);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.leader_gone, true);
    assert.equal(result.escaped_outside_group, true, "the fixture must document the escaped-session limit");
    assert.equal(result.escaped_alive, true, "cleanup cannot reach a descendant outside the owned group");
    assert.equal(result.escaped_exited, true, "teardown uses the child's own EOF channel, not a PID signal");
    assert.equal(result.fixture_removed, true);
  });

  it("reports live members and ignores terminated zombies", () => {
    const result = runDriver(MEMBERSHIP_SCAN_DRIVER, NORMAL_CHILD);
    assert.deepEqual(result.live_members, [result.live_pid]);
    assert.deepEqual(result.dead_members, []);
  });

  it("reports unverifiable membership when the platform scan is unavailable", () => {
    const result = runDriver(MEMBERSHIP_PLATFORM_FAULT_DRIVER, NORMAL_CHILD);
    assert.equal(result.members, null);
  });

  it("treats an undecodable process table as unverifiable and preserves the fixture", () => {
    const result = runDriver(INVALID_SNAPSHOT_DRIVER, STUBBORN_LEADER, { args: ["decode"] });
    assert.match(result.error, /membership could not be verified/);
    assert.equal(result.preserved, true);
    assert.equal(result.control_closed, true);
    assert.equal(result.leader_gone, true);
  });

  it("treats an empty process table as unverifiable and preserves the fixture", () => {
    const result = runDriver(INVALID_SNAPSHOT_DRIVER, STUBBORN_LEADER, { args: ["blank"] });
    assert.match(result.error, /membership could not be verified/);
    assert.equal(result.preserved, true);
    assert.equal(result.control_closed, true);
    assert.equal(result.leader_gone, true);
  });

  it("keeps the PTY master and closes the slave at the launch boundary", () => {
    const result = runDriver(SPAWN_PI_DESCRIPTOR_DRIVER, NORMAL_CHILD);
    assert.equal(result.slave_closed, true, "a successful launch must close the parent's slave");
    assert.equal(result.master_retained, true, "the caller owns the master after launch");
    assert.equal(result.slaves_leaked, 0, "repeated captures must not accumulate slaves");
    assert.equal(result.fd_growth, 17, "one retained master per capture, and no slave, may remain open");
    assert.equal(result.error, "exec failed");
    assert.equal(result.failure_closed, true, "a failed launch closes both PTY ends");
  });

  it("reports an unexpected stop failure instead of escaping it", () => {
    const result = runDriver(STOP_EXCEPTION_DRIVER, NORMAL_CHILD);
    assert.match(result.error, /capture stop failed: stop exploded/);
    assert.equal(result.preserved, true);
    assert.equal(result.control_closed, true);
  });

  it("removes the fixture for a capture that never started", () => {
    const result = runDriver(NEVER_STARTED_DRIVER, NORMAL_CHILD);
    assert.equal(result.removed, true);
  });

  it("stops the launched group when the caller fails after launch", () => {
    const result = runDriver(CALLER_FAULT_DRIVER, NORMAL_CHILD);
    assert.equal(result.error, "thread start failed");
    assert.equal(result.leader_gone, true, "a post-launch caller failure must not leak the group");
    assert.equal(result.fixture_removed, true);
  });

  it("preserves and reports the fixture when launch attribution never succeeds", () => {
    const result = runDriver(PERSISTENT_OWNERSHIP_FAULT_DRIVER, NORMAL_CHILD);
    assert.equal(result.error, "capture session anchor did not own its process group");
    assert.equal(result.preserved, true, "a started capture must not be treated as never-started");
    assert.ok(result.stderr.includes(result.fixture), "the preserved fixture path must be reported");
    assert.equal(result.leader_gone, true);
  });

  it("preserves the fixture and stops the group on interrupted launch", () => {
    const result = runDriver(PERSISTENT_OWNERSHIP_FAULT_DRIVER, NORMAL_CHILD, { args: ["interrupt"] });
    assert.equal(result.error, "launch interrupted");
    assert.equal(result.preserved, true);
    assert.ok(result.stderr.includes(result.fixture), "report the unverified fixture path");
    assert.equal(result.leader_gone, true, "closing the control channel requests the owned sweep");
  });

  it("reports a Pi exec failure and cleans up the returned capture", () => {
    const result = runDriver(PERSISTENT_OWNERSHIP_FAULT_DRIVER, NORMAL_CHILD, { args: ["exec"] });
    assert.match(result.error, /Pi launch failed:.*Permission denied/);
    assert.equal(result.preserved, false, "verified stop permits fixture removal");
    assert.equal(result.anchor_gone, true);
  });

  it("does not count permission failure as a stopped process", () => {
    const result = runDriver(LIVENESS_PERMISSION_DRIVER, NORMAL_CHILD);
    assert.equal(result.denied_alive, true);
    assert.equal(result.missing_alive, false);
  });
});
