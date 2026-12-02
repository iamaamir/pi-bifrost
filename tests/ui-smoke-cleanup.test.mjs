// Cleanup coverage for the PTY smoke harness. The capture's owned process
// group must be stopped before its fixture is removed, and any group that
// cannot be verified must keep the fixture. Each case drives the real helpers
// in `scripts/ui-smoke.py` with real processes; nothing here needs Pillow, Pi,
// or the fake provider.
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
import { execFileSync } from "node:child_process";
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
import importlib.util, json, os, shutil, signal, subprocess, sys, tempfile, time
from contextlib import suppress

spec = importlib.util.spec_from_file_location("ui_smoke", sys.argv[1] + "/scripts/ui-smoke.py")
ui = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = ui
spec.loader.exec_module(ui)

CHILD = sys.argv[2]


def alive(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return False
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

/** Run a driver with the production module and return its JSON result. */
function runDriver(driver, childSource, { args = [], timeout = 60_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ui-smoke-driver-"));
  try {
    const child = join(dir, "child.py");
    writeFileSync(child, childSource);
    const output = execFileSync("python3", ["-B", "-c", `${PRELUDE}\n${driver}`, ROOT, child, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      timeout,
    });
    const line = output.trim().split("\n").filter(Boolean).at(-1);
    return JSON.parse(line);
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

const LEADER_EXITS_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
leader_marker = os.path.join(workspace, "leader")
child_marker = os.path.join(workspace, "child")
capture = None
try:
    capture = launch(workspace, leader_marker, child_marker)
    leader = wait_file(leader_marker)
    descendant = wait_file(child_marker)
    result = ui.cleanup_capture(workspace, capture)
    capture = None
    leader_gone = wait_gone(leader)
    descendant_gone = wait_gone(descendant)
    print(json.dumps({
        "ok": result.ok,
        "escalated": result.escalated,
        "detail": result.detail,
        "leader_gone": leader_gone,
        "descendant_gone": descendant_gone,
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
// real PID reuse is forced on a shared host. Nothing may be signaled, the
// process must still be running afterwards, and the fixture must be preserved.
const UNATTRIBUTABLE_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    original = ui.os.getpgid
    def unattributable(pid):
        raise OSError("identity unavailable")
    ui.os.getpgid = unattributable
    try:
        result = ui.stop_capture(capture)
    finally:
        ui.os.getpgid = original
    survived = alive(leader)
    preserved = os.path.exists(workspace)
    # The anchor is untouched and attribution works again: the owned group can
    # still be stopped without any raw PID signal.
    final = ui.stop_capture(capture)
    print(json.dumps({
        "first_ok": result.ok,
        "detail": result.detail,
        "leader_survived": survived,
        "preserved": preserved,
        "teardown_ok": final.ok,
        "leader_gone": wait_gone(leader),
    }))
finally:
    teardown(workspace, capture)
`;

// The write fails while the anchor is positively alive: no EOF reaches it, so
// the group has not been stopped by the fail-safe when the result is read.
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
    result = ui.stop_capture(capture)
    survived = alive(leader)
    preserved = os.path.exists(workspace)
    capture.control = real_control
    final = ui.stop_capture(capture)
    with suppress(OSError):
        os.close(broken_control)
    print(json.dumps({
        "ok": result.ok,
        "detail": result.detail,
        "leader_survived": survived,
        "preserved": preserved,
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

const NEVER_STARTED_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
ui.cleanup_capture(workspace, None)
print(json.dumps({"removed": not os.path.exists(workspace)}))
`;

// A post-spawn ownership-check failure must not kill the only cleanup authority
// or report the launch as never-started: the returned capture keeps ownership.
const LAUNCH_OWNERSHIP_FAULT_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
try:
    original = ui.os.getpgid
    def unattributable(pid):
        raise OSError("identity unavailable")
    ui.os.getpgid = unattributable
    try:
        capture = launch(workspace, marker)
        owned = capture.owned
    finally:
        ui.os.getpgid = original
    leader = wait_file(marker)
    alive_after_launch = alive(leader)
    anchor_alive = capture.anchor.poll() is None
    result = ui.cleanup_capture(workspace, capture)
    capture = None
    print(json.dumps({
        "owned": owned,
        "alive_after_launch": alive_after_launch,
        "anchor_alive": anchor_alive,
        "ok": result.ok,
        "leader_gone": wait_gone(leader),
        "fixture_removed": not os.path.exists(workspace),
    }))
finally:
    teardown(workspace, capture)
`;

// A caller-level failure after launch (the reader thread cannot start) must run
// the same verified cleanup, not leave the group running or the fixture behind.
const CALLER_FAULT_DRIVER = `
import threading as real_threading
import types

workspace_path = {}
original_mkdtemp = tempfile.mkdtemp

def recording_mkdtemp(*args, **kwargs):
    path = original_mkdtemp(*args, **kwargs)
    workspace_path["path"] = path
    return path

prepared = {}

def fake_spawn(log_path, cwd, agent_dir, provider="fake", model="healthy", enable_tools=False, size=(80, 24)):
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
    def __init__(self, *args, **kwargs):
        pass
    def start(self):
        raise RuntimeError("thread start failed")

ui.tempfile.mkdtemp = recording_mkdtemp
ui.write_agent_fixture = lambda *args, **kwargs: None
ui.fake_stats = lambda port: {"attempts": {}, "stats": []}
ui.FAKE_PORT = 1
ui.spawn_pi = fake_spawn
ui.threading = types.SimpleNamespace(Event=real_threading.Event, Thread=BrokenThread)

error = None
try:
    ui.capture("startup", True)
except RuntimeError as exc:
    error = str(exc)
finally:
    ui.tempfile.mkdtemp = original_mkdtemp

workspace = workspace_path["path"]
print(json.dumps({
    "error": error,
    "leader_gone": wait_gone(prepared["leader"]) if prepared.get("leader") else None,
    "fixture_removed": not os.path.exists(workspace),
}))
`;

describe("ui-smoke capture cleanup", () => {
  it("stops the group and removes the fixture on a cooperative exit", () => {
    const result = runDriver(COOPERATIVE_EXIT_DRIVER, NORMAL_CHILD);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.escalated, false, "a cooperative exit must not need SIGKILL");
    assert.equal(result.leader_gone, true);
    assert.equal(result.fixture_removed, true);
  });

  it("escalates when a same-group descendant ignores SIGTERM after the leader exits", () => {
    const result = runDriver(LEADER_EXITS_DRIVER, LEADER_EXITS_DESCENDANT_IGNORES);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.escalated, true, "a descendant ignoring SIGTERM must trigger SIGKILL");
    assert.equal(result.leader_gone, true);
    assert.equal(result.descendant_gone, true, "the owned descendant must not outlive cleanup");
    assert.equal(result.fixture_removed, true, "the fixture is removed only after verified cleanup");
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
    assert.equal(result.first_ok, false);
    assert.match(result.detail, /owner is not verifiable/);
    assert.equal(result.leader_survived, true, "an unattributable group must not be signaled");
    assert.equal(result.preserved, true);
    assert.equal(result.teardown_ok, true, "the untouched anchor can still stop the group");
    assert.equal(result.leader_gone, true);
  });

  it("reports a failed command write and preserves the fixture", () => {
    const result = runDriver(COMMAND_WRITE_FAILURE_DRIVER, STUBBORN_LEADER);
    assert.equal(result.ok, false);
    assert.match(result.detail, /command channel failed/);
    assert.equal(result.leader_survived, true, "a write failure is not a group shutdown");
    assert.equal(result.preserved, true);
    assert.equal(result.teardown_ok, true);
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

  it("removes the fixture for a capture that never started", () => {
    const result = runDriver(NEVER_STARTED_DRIVER, NORMAL_CHILD);
    assert.equal(result.removed, true);
  });

  it("keeps ownership when the launch ownership check fails", () => {
    const result = runDriver(LAUNCH_OWNERSHIP_FAULT_DRIVER, NORMAL_CHILD);
    assert.equal(result.owned, false, "the failed check is reported, not raised");
    assert.equal(result.alive_after_launch, true, "a started process must not be reported as never-started");
    assert.equal(result.anchor_alive, true, "the cleanup authority must survive the check");
    assert.equal(result.ok, true, "the group is stopped before the fixture is removed");
    assert.equal(result.leader_gone, true);
    assert.equal(result.fixture_removed, true);
  });

  it("stops the launched group when the caller fails after launch", () => {
    const result = runDriver(CALLER_FAULT_DRIVER, NORMAL_CHILD);
    assert.equal(result.error, "thread start failed");
    assert.equal(result.leader_gone, true, "a post-launch caller failure must not leak the group");
    assert.equal(result.fixture_removed, true);
  });
});
