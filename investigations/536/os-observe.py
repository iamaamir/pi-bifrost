#!/usr/bin/env python3
"""Bounded external Linux process sampler for issue 536 diagnostics."""
import json
import subprocess
import sys
import time

pid, output = int(sys.argv[1]), sys.argv[2]
started = time.monotonic()
with open(output, "a", encoding="utf-8") as stream:
    while time.monotonic() - started < 5:
        observed = time.time_ns() / 1_000_000
        result = subprocess.run(
            ["ps", "-o", "pid=,ppid=,stat=,lstart=", "-p", str(pid)],
            capture_output=True, text=True, timeout=1, check=False,
        )
        row = result.stdout.strip()
        stream.write(json.dumps({"time": observed, "pid": pid, "row": row or None}) + "\n")
        stream.flush()
        if not row:
            break
        time.sleep(0.02)
