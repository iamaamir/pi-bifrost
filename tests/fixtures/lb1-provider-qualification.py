"""Temporary Linux-only witness. The outer subreaper owns only this experiment.
No production source, existing #408 control, or delivery checkout is edited."""
import ctypes
import json
import os
from pathlib import Path
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time

REPO = Path(sys.argv[1])
OUTPUT = Path(sys.argv[2])
HEAD = "5c4447bdff2065b9f7dc8dd140fc168b7157ce16"
BASE = "a4ac35245480358379c7191eb5272083fb784cb0"
CONSUMER = "tests/integration/child-auto-inline.test.mjs"
OWNER = "tests/fixtures/http-pi-harness.mjs"
SERVER = "scripts/fake-provider-server.mjs"
FILES = [
    CONSUMER, OWNER, SERVER, "tests/fixtures/child-auto-inline-harness.mjs",
    "scripts/acceptance/core.mjs", "scripts/test-outbound-guard.cjs",
    "scripts/outbound-guard-lookup.cjs",
]
# PR_SET_CHILD_SUBREAPER: the independent experiment controller receives
# descendants orphaned by the cancelled test gate, including detached faults.
assert ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
assert hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")

def blob(ref, path):
    return subprocess.check_output(["git", "show", f"{ref}:{path}"], cwd=REPO)

def replace_once(source, old, new):
    assert source.count(old) == 1, old
    return source.replace(old, new)

cancelled = False
deadline = time.monotonic() + 120

def request_cancel(_signum, _frame):
    # Do not interrupt Popen or finally: retain creation handles and reap first.
    global cancelled
    cancelled = True

for name in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(name, request_cancel)

def check_cancel():
    if cancelled or time.monotonic() >= deadline:
        raise TimeoutError("qualification controller cancelled or deadline exceeded")

def until(predicate, seconds, detail):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        check_cancel()
        result = predicate()
        if result:
            return result
        time.sleep(.025)
    raise AssertionError(detail)

def children(pid):
    result = set()
    for thread in Path(f"/proc/{pid}/task").glob("*"):
        try:
            result.update(map(int, (thread / "children").read_text().split()))
        except (FileNotFoundError, ProcessLookupError):
            pass
    return result

def descendants(pid):
    result = set()
    pending = [pid]
    while pending:
        for child in children(pending.pop()):
            if child not in result:
                result.add(child)
                pending.append(child)
    return result

def exited(fd):
    return bool(select.select([fd], [], [], 0)[0])

def signal_handle(fd, name):
    try:
        signal.pidfd_send_signal(fd, name)
    except ProcessLookupError:
        pass

def listening(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=.15):
            return True
    except OSError:
        return False

def receipt(path):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None

def cleanup(gate, sentinel):
    # Gate and sentinel were directly created by this controller. Never signal
    # a process using a PID from an unverified receipt or a process-name scan.
    if gate is not None:
        if gate.poll() is None:
            gate.kill()
        gate.wait(timeout=5)
    deadline = time.monotonic() + 6
    while True:
        adopted = children(os.getpid()) - {sentinel.pid}
        if not adopted:
            return
        assert time.monotonic() < deadline, "owned experiment descendants not reaped"
        for pid in adopted:
            try:
                fd = os.pidfd_open(pid)
            except ProcessLookupError:
                continue
            try:
                if pid in children(os.getpid()):
                    signal_handle(fd, signal.SIGKILL)
                    try:
                        os.waitpid(pid, os.WNOHANG)
                    except ChildProcessError:
                        pass
            finally:
                os.close(fd)
        time.sleep(.025)

def stage(root, ref, mode):
    for path in FILES:
        # Research checkout must preserve the exact candidate source.
        assert (REPO / path).read_bytes() == blob(HEAD, path), path
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(blob(ref, path))
    consumer = root / CONSUMER
    source = consumer.read_text()
    call = ("startFakeServer()" if ref == BASE else "startFakeProviderServer()")
    error_record = 'writeFileSync(join(ROOT, "startup-error.json"), JSON.stringify({message: error.message, errors: error.errors?.map(e => e.message)}));'
    source = replace_once(source, f"    server = await {call};",
        f"    try {{ server = await {call}; }} catch (error) {{ {error_record} throw error; }}")
    barrier = '    writeFileSync(join(ROOT, "provider-ready.json"), JSON.stringify({owner: process.pid, pid: server.child.pid, port: server.port}));'
    if mode in ("gate", "direct", "controller"):
        barrier += '\n    await new Promise(resolve => setTimeout(resolve, 25_000));'
    source = replace_once(source, "    setFakePort(server.port);",
        "    setFakePort(server.port);\n" + barrier)
    source = replace_once(source,
        '  it("routes Auto inline tiers in child hosts without weakening physical identity",',
        '  it("qualification provider boundary", () => {});\n\n  it("routes Auto inline tiers in child hosts without weakening physical identity",')
    if mode == "cleanup":
        source = replace_once(source, "    if (server) await server.stop();",
            '    if (server) try { await server.stop(); } catch (error) { writeFileSync(join(ROOT, "cleanup-error.json"), JSON.stringify({message: error.message})); throw error; }')
        owner = root / OWNER
        text = owner.read_text()
        start = text.index("async function stopOwnedChild(")
        before, body = text[:start], text[start:]
        end = body.index("\n}\n") + 3
        stop, rest = body[:end], body[end:]
        for name in ("SIGTERM", "SIGKILL"):
            stop = replace_once(stop, f'try {{ child.kill("{name}"); }} catch {{ /* already gone */ }}',
                "/* qualification fault: signal denied */")
        owner.write_text(before + stop + rest)
    if mode == "startup":
        (root / SERVER).write_text("process.exit(7);\n")
    consumer.write_text(source)

def control(label, ref, mode, expect_escape=False):
    check_cancel()
    with tempfile.TemporaryDirectory(prefix="lb1-provider-") as tmp:
        root = Path(tmp)
        stage(root, ref, mode)
        sentinel = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(40)"], start_new_session=True)
        gate = None
        handles = []
        try:
            env = {**os.environ, "PORT": "0", "BIFROST_TEST_ALLOW_LOOPBACK": "1",
                   "BIFROST_TEST_NETWORK_VIOLATIONS": str(root / "network.log"),
                   "NODE_OPTIONS": "--require=" + str(root / "scripts/test-outbound-guard.cjs")}
            # A nested node --test must not inherit the parent test-worker marker.
            env.pop("NODE_TEST_CONTEXT", None)
            # Keep diagnostics even when staging or readiness fails.
            with OUTPUT.with_name(f"lb1-provider-{label}.log").open("wb") as log:
                gate = subprocess.Popen(["node", "--test", "--experimental-strip-types",
                    "--test-name-pattern=^explicit child host keeps Auto inline overrides qualification provider boundary$",
                    str(root / CONSUMER)], cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT,
                    start_new_session=True)
                check_cancel()
                result = {"label": label, "source": ref, "mode": mode}
                if mode in ("gate", "direct", "cleanup", "controller"):
                    def ready_or_failure():
                        assert gate.poll() is None, f"gate exited before readiness: {gate.returncode}; see {log.name}"
                        return receipt(root / "provider-ready.json")
                    ready = until(ready_or_failure, 12, "actual before hook did not reach readiness")
                    owner, pid, port = ready["owner"], ready["pid"], ready["port"]
                    assert owner in descendants(gate.pid) and pid in descendants(owner), "creation lineage must belong to this gate"
                    provider_fd, owner_fd = os.pidfd_open(pid), os.pidfd_open(owner)
                    handles.extend([provider_fd, owner_fd])
                    pgid = os.getpgid(pid)
                    assert listening(port) and not exited(provider_fd), "actual provider is not live"
                    result.update({"providerInGate": pgid == gate.pid, "ready": True})
                    if mode == "controller":
                        # Actual SIGTERM while the original detached provider is live.
                        assert pgid == pid and sentinel.poll() is None
                        os.kill(os.getpid(), signal.SIGTERM)
                        check_cancel()
                        raise AssertionError("controller admitted work after cancellation")
                    if mode == "cleanup":
                        error = until(lambda: receipt(root / "cleanup-error.json"), 15, "actual after hook did not report failure")
                        assert "fake provider must close before teardown completes" in error["message"], error
                        assert not exited(provider_fd) and listening(port), "fault must leave the provider alive before outer containment"
                        result["cleanupFailure"] = error["message"]
                        signal_handle(provider_fd, signal.SIGKILL)
                        assert gate.wait(timeout=10) != 0, "cleanup failure must fail the test"
                    else:
                        assert gate.poll() is None and os.getpgid(gate.pid) == gate.pid
                        if mode == "gate":
                            os.killpg(gate.pid, signal.SIGTERM)
                        else:
                            signal_handle(owner_fd, signal.SIGTERM)
                        assert gate.wait(timeout=12) != 0, "cancelled gate must fail"
                        # The same named settlement assertion in old/new cases.
                        try:
                            until(lambda: exited(provider_fd) and not listening(port), 3,
                                  "ordinary provider listener and process must settle on cancellation")
                        except AssertionError as error:
                            assert expect_escape and pgid == pid and listening(port) and not exited(provider_fd), str(error)
                            result["settlement"] = "RED: " + str(error)
                        else:
                            assert not expect_escape and pgid == gate.pid
                            result["settlement"] = "GREEN"
                else:
                    code = gate.wait(timeout=15)
                    if mode == "startup":
                        error = receipt(root / "startup-error.json")
                        assert code != 0 and error and "fake provider exited before startup" in error["message"], error
                        result["startupFailure"] = error["message"]
                    else:
                        assert code == 0 and receipt(root / "provider-ready.json"), "actual before/after must pass"
                        assert not children(os.getpid()) - {sentinel.pid}, "normal stop left an adopted child"
                        result["normalStop"] = "GREEN"
                check_cancel()
                assert sentinel.poll() is None, "foreign-scope sentinel changed"
                assert not (root / "network.log").exists() or not (root / "network.log").read_bytes(), "network guard violation"
                result["sentinelUnchanged"] = True
                result["networkViolations"] = 0
                return result
        finally:
            try:
                cleanup(gate, sentinel)
                if mode == "controller":
                    assert cancelled and gate.poll() is not None
                    assert exited(provider_fd) and not listening(port)
                    assert exited(owner_fd)
                    assert sentinel.poll() is None
                    assert not children(os.getpid()) - {sentinel.pid}
                    assert not (root / "network.log").exists() or not (root / "network.log").read_bytes()
                    OUTPUT.with_name("lb1-controller-cancellation.json").write_text(json.dumps({
                        "signal": "SIGTERM", "detachedProviderSettled": True,
                        "ownerSettled": True, "gateSettled": True,
                        "sentinelUnchanged": True, "networkViolations": 0
                    }) + "\n")
            finally:
                for fd in handles:
                    os.close(fd)
                if sentinel.poll() is None:
                    sentinel.kill()
                sentinel.wait(timeout=5)

if "--controller-only" in sys.argv:
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    control("controller-cancellation", BASE, "controller")
    raise AssertionError("controller cancellation unexpectedly returned")

results = []
OUTPUT.parent.mkdir(parents=True, exist_ok=True)
for args in [
    ("baseline-detached", BASE, "gate", True),
    ("candidate-group", HEAD, "gate"),
    ("candidate-direct", HEAD, "direct"),
    ("candidate-normal", HEAD, "normal"),
    ("candidate-startup-fault", HEAD, "startup"),
    ("candidate-cleanup-fault", HEAD, "cleanup"),
    ("restored-group", HEAD, "gate"),
]:
    try:
        results.append(control(*args))
    except BaseException as error:
        results.append({"label": args[0], "error": str(error)})
        OUTPUT.write_text(json.dumps(results, indent=2) + "\n")
        raise
    OUTPUT.write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps(results[-1]), flush=True)
