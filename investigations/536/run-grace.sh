#!/usr/bin/env bash
# Test-only comparison. Neither profile is release qualification.
set -euo pipefail
harness="$GITHUB_WORKSPACE/harness/investigations/536"
evidence="$RUNNER_TEMP/536-pr552-evidence"
mkdir -p "$evidence"
cp "$harness/"{run-grace.sh,run-grace-lane.mjs,patch-grace.py,pr552-observe.cjs,pr552-integration-b.json} "$evidence/"
for profile in pristine observed; do
  root="$GITHUB_WORKSPACE/$profile"
  grace=2000
  if [[ "$profile" == observed ]]; then grace=10000; fi
  out="$evidence/grace-$grace"
  mkdir -p "$out"
  test "$(git -C "$root" rev-parse HEAD)" = 47f67dfd999b2a486cce7dfa22e3e700f0b96086
  test -z "$(git -C "$root" status --porcelain)"
  test "$(node --version)" = v24.14.0
  test "$(cd "$root" && node -p 'require("./node_modules/@earendil-works/pi-coding-agent/package.json").version')" = 1.4.0
  git -C "$root" rev-parse HEAD > "$out/revision.txt"
  node -p 'JSON.stringify(process.versions)' > "$out/node.json"
  python "$harness/patch-grace.py" "$root" "$out" "$harness/pr552-observe.cjs" "$grace"
  rc=0
  node "$harness/run-grace-lane.mjs" "$root" "$out" "$harness/pr552-integration-b.json" || rc=$?
  printf '%s\n' "$rc" > "$out/exit"
  git -C "$root" restore -- scripts/test-outbound-guard.cjs tests/integration/auto-virtual.test.mjs tests/integration/auto-bootstrap-selection.test.mjs tests/integration/affinity-lifecycle-acceptance.test.mjs tests/integration/config-startup-acceptance.test.mjs
  git -C "$root" status --porcelain > "$out/final-status.txt"
  test ! -s "$out/final-status.txt"
done
python - "$evidence" <<'PY'
import json
from pathlib import Path
import sys
root = Path(sys.argv[1])
summary = []
for grace in (2000, 10000):
    out = root / f"grace-{grace}"
    result = json.loads((out / "result.json").read_text())
    events = [json.loads(line) for line in (out / "events.jsonl").read_text().splitlines()]
    deadlines = [e for e in events if e["event"] == "original-deadline"]
    kills = [e for e in events if e["event"] == "kill"]
    summary.append({"graceMs": grace, "gateStatus": result["status"],
                    "passed": result["passed"], "failed": len(result["failed"]),
                    "originalDeadlineWitnesses": len(deadlines), "killAttempts": len(kills)})
(root / "grace-summary.json").write_text(json.dumps(summary, indent=2))
print(json.dumps(summary, indent=2))
sys.exit(1 if any(r["gateStatus"] != 0 for r in summary) else 0)
PY
