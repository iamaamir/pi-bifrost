#!/usr/bin/env python3
"""Diagnostic-only Linux observer; never changes the test's two-second guard."""

import json
import os
import select
import subprocess
import sys
import time
from pathlib import Path

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
events = root / "events.jsonl"
tracked = {}
traces = {}
eof = {}
exit_events = set()
position = 0
partial = ""


def now():
    return time.time_ns() / 1e6


def log(event, **fields):
    with (root / "os.jsonl").open("a") as output:
        output.write(json.dumps({"time": now(), "event": event, **fields}) + "\n")


def snapshot(pid):
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
        fields = raw[raw.rfind(")") + 2:].split()
        result: dict[str, object] = {
            "state": fields[0], "parent": int(fields[1]),
            "start": int(fields[19]), "utime": int(fields[11]),
            "stime": int(fields[12]),
        }
        result["wchan"] = Path(f"/proc/{pid}/wchan").read_text().strip()
        result["schedstat"] = Path(f"/proc/{pid}/schedstat").read_text().split()
        return result
    except (OSError, ValueError, IndexError):
        return None


def attach(pid, parent):
    state = snapshot(pid)
    if not state or state["parent"] != parent:
        log("attach-missed", child=pid, parent=parent)
        return
    # Linux-only API; dictionary lookup keeps macOS static checks portable.
    fd = vars(os)["pidfd_open"](pid)
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    current = snapshot(pid)
    if not current or current["start"] != state["start"]:
        os.close(fd)
        log("identity-lost", child=pid)
        return
    tracked[pid] = (fd, poll, parent, state["start"])
    log("attached", child=pid, parent=parent, state=state)


def drain():
    global position, partial
    if not events.exists():
        return
    with events.open() as stream:
        stream.seek(position)
        chunk = stream.read()
        position = stream.tell()
    lines = (partial + chunk).split("\n")
    partial = lines.pop()
    for line in lines:
        event = json.loads(line)
        if event["event"] == "spawn":
            attach(event["child"], event["pid"])
        elif event["event"] == "parent-eof":
            eof.setdefault(event["child"], event["time"])
        elif event["event"] == "exit-event":
            exit_events.add(event["pid"])


def inspect():
    for pid, (fd, poll, parent, start) in list(tracked.items()):
        if poll.poll(0):
            log("pidfd-ready", child=pid, parent=parent, state=snapshot(pid))
            os.close(fd)
            del tracked[pid]
            continue
        state = snapshot(pid)
        if state and state["start"] != start:
            log("identity-lost", child=pid)
            os.close(fd)
            del tracked[pid]
            continue
        if pid not in eof:
            continue
        elapsed = now() - eof[pid]
        log("after-eof", child=pid, elapsedMs=elapsed, state=state)
        if elapsed >= 750 and pid not in traces:
            with (root / f"gdb-{pid}.txt").open("w") as output:
                traces[pid] = subprocess.Popen([
                    "timeout", "--kill-after=0.1s", "0.8s", "sudo", "-n",
                    "gdb", "-q", "-nx", "-batch", "-ex", "set pagination off",
                    "-ex", "thread apply all bt", "-p", str(pid),
                ], stdout=output, stderr=subprocess.STDOUT)
            log("debugger-attach", child=pid, elapsedMs=elapsed,
                jsExitSeen=pid in exit_events)


with (root / "test.tap").open("w") as stdout, (root / "stderr").open("w") as stderr:
    process = subprocess.Popen(sys.argv[2:], stdout=stdout, stderr=stderr)
    log("test-start", child=process.pid)
    last = now()
    while process.poll() is None:
        current = now()
        if current - last > 150:
            log("observer-gap", elapsedMs=current - last)
        last = current
        drain()
        inspect()
        time.sleep(0.02)
    drain()
    inspect()
    for pid, (fd, poll, parent, _) in tracked.items():
        log("unresolved", child=pid, parent=parent, ready=bool(poll.poll(0)),
            state=snapshot(pid))
        os.close(fd)
    for pid, trace in traces.items():
        try:
            code = trace.wait(timeout=2)
        except subprocess.TimeoutExpired:
            trace.kill()
            code = trace.wait()
        log("debugger-exit", child=pid, code=code)
    log("test-exit", code=process.returncode)
(root / "exit").write_text(str(process.returncode) + "\n")
