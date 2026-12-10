#!/usr/bin/env python3
"""Independent Linux observer: pidfd readiness is not a Node exit callback."""
import json, os, pathlib, select, subprocess, sys, time
root = pathlib.Path(sys.argv[1])
events = root / "events.jsonl"
out = root / "os.jsonl"
cmd = sys.argv[2:]
root.mkdir(parents=True, exist_ok=True)
def ms(): return time.time_ns() / 1e6
def log(kind, **fields):
    with out.open("a") as f: f.write(json.dumps(dict(time=ms(), event=kind, **fields)) + "\n")
def read_stat(pid):
    raw = pathlib.Path(f"/proc/{pid}/stat").read_text()
    fields = raw[raw.rfind(")") + 2:].split()
    return dict(state=fields[0], ppid=int(fields[1]), start=int(fields[19]), utime=int(fields[11]), stime=int(fields[12]), cpu=int(fields[36]))
def snap(pid):
    try:
        s=read_stat(pid)
        try: s["schedstat"]=pathlib.Path(f"/proc/{pid}/schedstat").read_text().split()
        except OSError: pass
        try: s["wchan"]=pathlib.Path(f"/proc/{pid}/wchan").read_text().strip()
        except OSError: pass
        return s
    except (OSError, ValueError, IndexError): return None
tracked = {}
exit_events = {}
traces = {}
eof = set()
pos = 0
partial = ""
def attach(pid, parent):
    if pid in tracked: return
    state = snap(pid)
    if not state: log("attach-missed", child=pid, parent=parent); return
    if state["ppid"] != parent: log("identity-mismatch", child=pid, parent=parent, state=state); return
    try:
        fd=os.pidfd_open(pid)
        poll=select.poll()
        poll.register(fd, select.POLLIN)
        current=snap(pid)
        if not current or current["start"] != state["start"]:
            os.close(fd); log("identity-lost", child=pid); return
    except OSError as e: log("attach-error", child=pid, error=str(e)); return
    tracked[pid] = (fd,poll,parent,state["start"])
    log("attached", child=pid,parent=parent,state=state)
def drain():
    global pos, partial
    if not events.exists(): return
    with events.open() as f:
        f.seek(pos); chunk=f.read(); pos=f.tell()
    lines=(partial+chunk).split("\n")
    partial=lines.pop()
    for line in lines:
        try: e=json.loads(line)
        except ValueError: log("invalid-event"); continue
        if e.get("event")=="spawn": attach(e["child"],e["pid"])
        elif e.get("event")=="exit-event": exit_events[e["pid"]]=e["time"]
        elif e.get("event")=="parent-eof":
            eof.add(e["child"])
            log("eof-observed", child=e["child"], parent=e["pid"], source_time=e["time"])
def inspect():
    for pid,(fd,poll,parent,start) in list(tracked.items()):
        if poll.poll(0):
            log("pidfd-ready", child=pid, parent=parent, state=snap(pid))
            os.close(fd); del tracked[pid]
        elif pid in eof:
            if os.environ.get("DIAG536_TRACE")=="1" and pid in exit_events and ms()-exit_events[pid]>500 and pid not in traces:
                # Separate trace-only arm; attaching a debugger perturbs timing.
                g=(root/f"gdb-{pid}.txt").open("w")
                try:
                    trace=subprocess.Popen(["timeout","1.2s","sudo","-n","gdb","-q","-nx","-batch","-ex","set pagination off","-ex","thread apply all bt","-p",str(pid)],stdout=g,stderr=subprocess.STDOUT)
                    traces[pid]=trace
                    log("trace-start",child=pid)
                except OSError as e:
                    log("trace-error",child=pid,error=str(e)); traces[pid]=None
                finally: g.close()
            s=snap(pid)
            if s and s["start"]!=start:
                log("identity-lost",child=pid);os.close(fd);del tracked[pid];continue
            log("sample",child=pid,parent=parent,child_state=s,parent_state=snap(parent))
with (root/"test.tap").open("w") as stdout,(root/"stderr").open("w") as stderr:
    proc=subprocess.Popen(cmd,stdout=stdout,stderr=stderr)
    log("test-start", test_pid=proc.pid)
    last=ms()
    while proc.poll() is None:
        now=ms()
        if now-last>150: log("observer-gap", elapsed=now-last)
        last=now
        drain();inspect();time.sleep(.02)
    drain();inspect()
    # Independent observation is bounded; do not silently drop surviving processes.
    for pid,(fd,poll,parent,start) in tracked.items():
        log("unresolved-at-test-exit",child=pid,parent=parent,state=snap(pid),ready=bool(poll.poll(0)))
        os.close(fd)
    log("test-exit", code=proc.returncode)
(root/"exit").write_text(str(proc.returncode)+"\n")
