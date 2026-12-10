#!/usr/bin/env bash
set -euo pipefail
export EVIDENCE="$RUNNER_TEMP/536-os-evidence"
mkdir -p "$EVIDENCE"
cp "$GITHUB_WORKSPACE/harness/investigations/536/"{os-observe.cjs,watch.py,patch-control.py,patch-stages.py,positive-controls.cjs,run-os.sh} "$EVIDENCE/"
node --check "$EVIDENCE/os-observe.cjs"
node --check "$EVIDENCE/positive-controls.cjs"
cd "$GITHUB_WORKSPACE/source"
test "$(git rev-parse HEAD)" = "$EXPECTED_REVISION"
test -z "$(git status --porcelain)"
test "$(node --version)" = v24.14.0
test "$(node -p 'require("./node_modules/@earendil-works/pi-coding-agent/package.json").version')" = 1.4.0
python -c 'import os; assert hasattr(os,"pidfd_open")'
{
  git rev-parse HEAD
  node --version
  sha256sum package-lock.json
  uname -a
  nproc
  taskset -pc $$
} > "$EVIDENCE/environment.txt"
# Known synthetic causes validate the observer separately from the native cases.
for mode in normal child-stall parent-stall; do
  dir="$EVIDENCE/control-$mode"
  mkdir -p "$dir"
  DIAG536_LOG="$dir/events.jsonl" NODE_OPTIONS="--require=$EVIDENCE/os-observe.cjs" \
    python "$EVIDENCE/watch.py" "$dir" node "$EVIDENCE/positive-controls.cjs" "$mode"
  test "$(cat "$dir/exit")" = 0
done
python "$EVIDENCE/patch-stages.py" index.ts
python "$EVIDENCE/patch-control.py" tests/integration/auto-virtual.test.mjs
git diff > "$EVIDENCE/diagnostic.patch"
export PATH="$PWD/node_modules/.bin:$PATH"
cpu="$(python -c 'import os;print(min(os.sched_getaffinity(0)))')"
run_sample() (
  kind="$1"; profile="$2"; id="$3"
  dir="$EVIDENCE/$kind-$profile-$id"
  mkdir -p "$dir"
  export DIAG536_LOG="$dir/events.jsonl"
  export NODE_OPTIONS="--require=$EVIDENCE/os-observe.cjs"
  pattern='native failover policy v2: disabled|native failover v2: keeps continuation on successful alternate'
  if [[ "$kind" == pi ]]; then pattern='536 native Pi-only physical fake-provider control'; fi
  command=(node --test --experimental-strip-types "--test-name-pattern=$pattern" tests/integration/auto-virtual.test.mjs)
  # Keep the independent observer outside the CPU constraint.
  if [[ "$profile" == constrained ]]; then command=(taskset -c "$cpu" "${command[@]}"); fi
  printf '%q ' "${command[@]}" > "$dir/command"
  printf '\n' >> "$dir/command"
  python "$EVIDENCE/watch.py" "$dir" "${command[@]}"
)
for profile in normal constrained; do
  rounds=3
  if [[ "$profile" == constrained ]]; then rounds=8; fi
  for ((round=1;round<=rounds;round++)); do
    if ((round%2)); then order="bifrost pi"; else order="pi bifrost"; fi
    for kind in $order; do
      pids=()
      workers=1
      if [[ "$profile" == constrained ]]; then workers=4; fi
      for ((worker=1;worker<=workers;worker++)); do
        run_sample "$kind" "$profile" "$round-$worker" &
        pids+=("$!")
      done
      for pid in "${pids[@]}"; do wait "$pid"; done
    done
  done
done
git restore -- index.ts tests/integration/auto-virtual.test.mjs
git status --porcelain > "$EVIDENCE/final-status"
test ! -s "$EVIDENCE/final-status"
git rev-parse HEAD > "$EVIDENCE/final-revision"
find "$EVIDENCE" -name exit -print | sort | while read -r file; do printf '%s %s\n' "$(basename "$(dirname "$file")")" "$(cat "$file")"; done > "$EVIDENCE/exit-summary.txt"
cat "$EVIDENCE/exit-summary.txt"
test "$(wc -l < "$EVIDENCE/exit-summary.txt")" -eq 73
if grep -Eq ' [1-9][0-9]*$' "$EVIDENCE/exit-summary.txt"; then exit 1; fi
