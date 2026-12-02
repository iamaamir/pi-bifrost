// Cleanup coverage for the PTY smoke harness. The capture's owned process
// group must be stopped before its fixture is removed, and any group that
// cannot be verified must keep the fixture. Each case drives the real helpers
// in `scripts/ui-smoke.py` with real processes; nothing here needs Pillow, Pi,
// or the fake provider.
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
// helpers instead of a copy, and each driver tears down whatever it spawned
// even when an assertion or readiness wait fails.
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


def launch(workspace, *args):
    return ui.spawn_anchor(
        [sys.executable, CHILD, *[str(arg) for arg in args]],
        (subprocess.DEVNULL,) * 3,
        cwd=str(workspace),
        env=os.environ.copy(),
    )


def teardown(workspace, capture, *pids):
    for pid in pids:
        if pid and alive(pid):
            with suppress(OSError):
                os.kill(pid, signal.SIGKILL)
    if capture is not None:
        ui.stop_capture(capture)
        for fd in (capture.control, capture.master):
            if fd is not None:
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
// leader, which puts it outside the capture's owned group.
const ESCAPED_DESCENDANT = `
import os, signal, sys, time

child = os.fork()
if child == 0:
    os.setsid()
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open(sys.argv[2], "w") as marker:
        marker.write(str(os.getpid()))
    while True:
        time.sleep(0.05)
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

const NORMAL_EXIT_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
pids = []
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    pids.append(leader)
    os.kill(leader, signal.SIGTERM)
    leader_exited = wait_gone(leader)
    result = ui.cleanup_capture(workspace, capture)
    capture = None
    print(json.dumps({
        "ok": result.ok,
        "escalated": result.escalated,
        "detail": result.detail,
        "leader_exited": leader_exited,
        "leader_gone": not alive(leader),
        "fixture_removed": not os.path.exists(workspace),
    }))
finally:
    teardown(workspace, capture, *pids)
`;

const LEADER_EXITS_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
leader_marker = os.path.join(workspace, "leader")
child_marker = os.path.join(workspace, "child")
capture = None
pids = []
try:
    capture = launch(workspace, leader_marker, child_marker)
    leader = wait_file(leader_marker)
    descendant = wait_file(child_marker)
    pids.extend([leader, descendant])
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
    teardown(workspace, capture, *pids)
`;

const STUBBORN_LEADER_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
pids = []
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    pids.append(leader)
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
    teardown(workspace, capture, *pids)
`;

// The anchor exits before cleanup, so the group can no longer be attributed.
// Cleanup must report failure without signaling anything and keep the fixture.
const ANCHOR_GONE_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
pids = []
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    pids.append(leader)
    capture.anchor.kill()
    capture.anchor.wait(timeout=5)
    cleanup_error = None
    try:
        ui.cleanup_capture(workspace, capture)
    except RuntimeError as error:
        cleanup_error = str(error)
    survived = alive(leader)
    preserved = os.path.exists(workspace)
    print(json.dumps({
        "leader_survived": survived,
        "preserved": preserved,
        "cleanup_error": cleanup_error,
    }))
finally:
    teardown(workspace, capture, *pids)
`;

// A failed command channel is a fail-closed path: report the failure, keep the
// fixture. Closing the channel also asks the anchor to stop its own group.
const CONTROL_CLOSED_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
pids = []
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    pids.append(leader)
    os.close(capture.control)
    capture.control = -1
    cleanup_error = None
    try:
        ui.cleanup_capture(workspace, capture)
    except RuntimeError as error:
        cleanup_error = str(error)
    preserved = os.path.exists(workspace)
    print(json.dumps({
        "preserved": preserved,
        "cleanup_error": cleanup_error,
    }))
finally:
    teardown(workspace, capture, *pids)
`;

// Unverifiable membership and a reported survivor must both refuse success and
// keep the fixture, while still stopping what the owned group can stop.
const MEMBERSHIP_FAULT_DRIVER = `
mode = sys.argv[3]
ui.TERM_TIMEOUT = 0.2
ui.KILL_TIMEOUT = 0.3
ui.group_members = (lambda pgid: None) if mode == "unknown" else (lambda pgid: [424242])
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
marker = os.path.join(workspace, "leader")
capture = None
pids = []
try:
    capture = launch(workspace, marker)
    leader = wait_file(marker)
    pids.append(leader)
    cleanup_error = None
    try:
        ui.cleanup_capture(workspace, capture)
    except RuntimeError as error:
        cleanup_error = str(error)
    leader_gone = wait_gone(leader)
    preserved = os.path.exists(workspace)
    print(json.dumps({
        "leader_gone": leader_gone,
        "preserved": preserved,
        "cleanup_error": cleanup_error,
    }))
finally:
    teardown(workspace, capture, *pids)
`;

const ESCAPED_SESSION_DRIVER = `
workspace = tempfile.mkdtemp(prefix="ui-smoke-test-")
leader_marker = os.path.join(workspace, "leader")
child_marker = os.path.join(workspace, "child")
capture = None
pids = []
try:
    capture = launch(workspace, leader_marker, child_marker)
    pgid = capture.pgid
    leader = wait_file(leader_marker)
    escaped = wait_file(child_marker)
    pids.extend([leader, escaped])
    result = ui.cleanup_capture(workspace, capture)
    capture = None
    leader_gone = wait_gone(leader)
    escaped_alive = alive(escaped)
    escaped_group = None
    with suppress(OSError):
        escaped_group = os.getpgid(escaped)
    print(json.dumps({
        "ok": result.ok,
        "leader_gone": leader_gone,
        "escaped_alive": escaped_alive,
        "escaped_outside_group": escaped_group is not None and escaped_group != pgid,
        "fixture_removed": not os.path.exists(workspace),
    }))
finally:
    teardown(workspace, capture, *pids)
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

describe("ui-smoke capture cleanup", () => {
  it("stops the group and removes the fixture after a normal exit", () => {
    const result = runDriver(NORMAL_EXIT_DRIVER, NORMAL_CHILD);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.escalated, false, "a cooperative exit must not need SIGKILL");
    assert.equal(result.leader_exited, true, "the leader should exit on SIGTERM");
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

  it("fails closed without signaling when the group owner is gone", () => {
    const result = runDriver(ANCHOR_GONE_DRIVER, STUBBORN_LEADER);
    assert.match(result.cleanup_error, /owner is not verifiable/);
    assert.equal(result.leader_survived, true, "an unattributable group must not be signaled");
    assert.equal(result.preserved, true);
    assert.match(result.cleanup_error, /fixture preserved at/);
  });

  it("reports a failed command channel and preserves the fixture", () => {
    const result = runDriver(CONTROL_CLOSED_DRIVER, STUBBORN_LEADER);
    assert.match(result.cleanup_error, /command channel failed/);
    assert.equal(result.preserved, true);
    assert.match(result.cleanup_error, /fixture preserved at/);
  });

  it("preserves the fixture when membership cannot be verified", () => {
    const result = runDriver(MEMBERSHIP_FAULT_DRIVER, STUBBORN_LEADER, { args: ["unknown"] });
    assert.match(result.cleanup_error, /membership could not be verified/);
    assert.equal(result.leader_gone, true, "the owned group is still stopped");
    assert.equal(result.preserved, true);
  });

  it("preserves the fixture when a member survives cleanup", () => {
    const result = runDriver(MEMBERSHIP_FAULT_DRIVER, STUBBORN_LEADER, { args: ["survivor"] });
    assert.match(result.cleanup_error, /survived cleanup: \[424242\]/);
    assert.equal(result.preserved, true);
  });

  it("does not stop a descendant that escaped to its own session", () => {
    const result = runDriver(ESCAPED_SESSION_DRIVER, ESCAPED_DESCENDANT);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.leader_gone, true);
    assert.equal(result.escaped_outside_group, true, "the fixture must document the escaped-session limit");
    assert.equal(result.escaped_alive, true, "cleanup cannot reach a descendant outside the owned group");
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
});
