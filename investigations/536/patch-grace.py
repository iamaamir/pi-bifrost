"""Diagnostic copies only: preserve assertions, change four RPC grace values."""

import difflib
import json
import sys
from pathlib import Path

root, out, observer = map(Path, sys.argv[1:4])
grace = int(sys.argv[4])
if grace not in (2000, 10000):
    raise ValueError("expected 2000 or 10000 ms")
out.mkdir(parents=True, exist_ok=True)
patch = []
for name, promise in [
    ("auto-virtual", "childClosed"),
    ("auto-bootstrap-selection", "closed"),
    ("affinity-lifecycle-acceptance", "closed"),
    ("config-startup-acceptance", "childClosed"),
]:
    path = root / f"tests/integration/{name}.test.mjs"
    before = path.read_text()
    anchor = f"await Promise.race([{promise}, new Promise((resolve) => setTimeout(resolve, 2_000))]);"
    if before.count(anchor) != 1:
        raise RuntimeError(f"RPC grace anchor not unique: {name}")
    after = before.replace(anchor, anchor.replace("2_000", "10_000")) if grace == 10000 else before
    path.write_text(after)
    patch.extend(difflib.unified_diff(before.splitlines(True), after.splitlines(True),
                 fromfile=str(path) + ".original", tofile=str(path) + ".diagnostic"))
# Keep the existing guarded gate executor. Both profiles get identical logging.
# Its minimal child environment deliberately drops ambient diagnostic variables.
guard = root / "scripts/test-outbound-guard.cjs"
before = guard.read_text()
prefix = (f"process.env.DIAG536_LOG = {json.dumps(str(out / 'events.jsonl'))};\n"
          f"require({json.dumps(str(observer))});\n")
guard.write_text(prefix + before)
patch.extend(difflib.unified_diff(before.splitlines(True), (prefix + before).splitlines(True),
             fromfile=str(guard) + ".original", tofile=str(guard) + ".diagnostic"))
(out / "diagnostic.patch").write_text("".join(patch))
(out / "profile.json").write_text(json.dumps({"graceMs": grace, "assertionsChanged": False}))
