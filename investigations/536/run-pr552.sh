#!/usr/bin/env bash
# Diagnostic-only branch. No stress flags, runtime substitution, or gate waiver.
set -euo pipefail
harness="$GITHUB_WORKSPACE/harness/investigations/536"
evidence="$RUNNER_TEMP/536-pr552-evidence"
mkdir -p "$evidence"
cp "$harness/"{pr552-observe.cjs,pr552-watch.py,patch-pr552.py,run-pr552.sh} "$evidence/"
expected=47f67dfd999b2a486cce7dfa22e3e700f0b96086
test "$(node --version)" = v24.14.0
for profile in pristine observed; do
  (
    cd "$GITHUB_WORKSPACE/$profile"
    test "$(git rev-parse HEAD)" = "$expected"
    test -z "$(git status --porcelain)"
    test "$(node -p 'require("./node_modules/@earendil-works/pi-coding-agent/package.json").version')" = 1.4.0
    {
      git rev-parse HEAD
      node --version
      node -p 'JSON.stringify(process.versions)'
      sha256sum package-lock.json index.ts
      uname -a
      nproc
    } > "$evidence/$profile-environment.txt"
  )
done
node --check "$harness/pr552-observe.cjs"
python -m py_compile "$harness/pr552-watch.py" "$harness/patch-pr552.py"
python "$harness/patch-pr552.py" "$GITHUB_WORKSPACE/observed" "$evidence"
gdb --version > "$evidence/gdb-version.txt"
pattern='proves autoBoundaryStillActive faults the synthetic tool side-effect no-replay assertion'
run_sample() (
  profile="$1"; sample="$2"
  dir="$evidence/$profile-$sample"
  mkdir -p "$dir"
  cd "$GITHUB_WORKSPACE/$profile"
  export PATH="$PWD/node_modules/.bin:$PATH"
  unset NODE_OPTIONS DIAG536_LOG DIAG536_RPC DIAG536_V8_FLAGS
  args=(--test --experimental-strip-types --test-reporter=tap "--test-name-pattern=$pattern" tests/integration/auto-virtual.test.mjs)
  printf '%q ' node "${args[@]}" > "$dir/command.txt"
  printf '\n' >> "$dir/command.txt"
  if [[ "$profile" == observed ]]; then
    export DIAG536_LOG="$dir/events.jsonl"
    export NODE_OPTIONS="--require=$harness/pr552-observe.cjs"
    python "$harness/pr552-watch.py" "$dir" node "${args[@]}"
  else
    rc=0
    node "${args[@]}" > "$dir/test.tap" 2> "$dir/stderr" || rc=$?
    printf '%s\n' "$rc" > "$dir/exit"
  fi
)
# Paired sequential controls first. Same runner, exact source, original test body.
for sample in 1 2 3; do
  run_sample pristine "sequential-$sample"
  run_sample observed "sequential-$sample"
done
# Bounded four-worker profile exercises the real nested GREEN/RED/restored proof.
for round in 1 2 3; do
  if ((round % 2)); then profiles='pristine observed'; else profiles='observed pristine'; fi
  for profile in $profiles; do
    pids=()
    for worker in 1 2 3 4; do
      run_sample "$profile" "loaded-$round-$worker" &
      pids+=("$!")
    done
    for pid in "${pids[@]}"; do wait "$pid"; done
  done
done
# Restore disposable instrumentation and record exact clean final checkouts.
python - "$evidence" <<'PY'
import json
from pathlib import Path
import sys
root = Path(sys.argv[1])
Path(json.loads((root / "runtime-path.json").read_text())).write_text((root / "runtime-original.js").read_text())
PY
for profile in pristine observed; do
  (
    cd "$GITHUB_WORKSPACE/$profile"
    if [[ "$profile" == observed ]]; then git restore -- index.ts; fi
    git rev-parse HEAD > "$evidence/$profile-final-revision.txt"
    git status --porcelain > "$evidence/$profile-final-status.txt"
    test ! -s "$evidence/$profile-final-status.txt"
  )
done
python - "$evidence" <<'PY'
import json
from pathlib import Path
import sys
root = Path(sys.argv[1])
rows = [{"sample": p.parent.name, "code": int(p.read_text())} for p in sorted(root.glob("*/exit"))]
(root / "exit-summary.json").write_text(json.dumps(rows, indent=2))
print(json.dumps(rows, indent=2))
assert len(rows) == 30, f"incomplete diagnostic samples: {len(rows)}/30"
sys.exit(1 if any(r["code"] != 0 for r in rows) else 0)
PY
