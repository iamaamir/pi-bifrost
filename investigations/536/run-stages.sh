#!/usr/bin/env bash
set -euo pipefail
export EVIDENCE="$RUNNER_TEMP/536-stage-evidence"
mkdir -p "$EVIDENCE"
cp "$GITHUB_WORKSPACE/harness/investigations/536/stages.cjs" "$EVIDENCE/stages.cjs"
cp "$GITHUB_WORKSPACE/harness/investigations/536/patch-stages.py" "$EVIDENCE/patch-stages.py"
cp "$0" "$EVIDENCE/run-stages.sh"
node --check "$EVIDENCE/stages.cjs"
test "$(node --version)" = v24.14.0
for side in a b; do
  (
    cd "$GITHUB_WORKSPACE/$side"
    test -z "$(git status --porcelain)"
    expected="$REV_A"; if [[ "$side" == b ]]; then expected="$REV_B"; fi
    test "$(git rev-parse HEAD)" = "$expected"
    test "$(node -p 'require("./node_modules/@earendil-works/pi-coding-agent/package.json").version')" = 1.4.0
    {
      git rev-parse HEAD
      node --version
      npm --version
      sha256sum package-lock.json index.ts tests/integration/auto-virtual.test.mjs
      uname -a
      nproc
      free -m
    } > "$EVIDENCE/$side.environment"
  )
done
run_sample() (
  side="$1"; mode="$2"; profile="$3"; id="$4"
  cd "$GITHUB_WORKSPACE/$side"
  dir="$EVIDENCE/$side-$mode-$profile-$id"
  mkdir -p "$dir"
  export PATH="$PWD/node_modules/.bin:$PATH"
  if [[ "$mode" == stages ]]; then
    export DIAG536_LOG="$dir/events.jsonl"
    export NODE_OPTIONS="--require=$EVIDENCE/stages.cjs"
  fi
  pattern='native failover policy v2: disabled|native failover v2: keeps continuation on successful alternate'
  printf '%q ' node --test --experimental-strip-types "--test-name-pattern=$pattern" tests/integration/auto-virtual.test.mjs > "$dir/command"
  printf '\n' >> "$dir/command"
  rc=0
  node --test --experimental-strip-types "--test-name-pattern=$pattern" tests/integration/auto-virtual.test.mjs > "$dir/test.tap" 2> "$dir/stderr" || rc=$?
  printf '%s\n' "$rc" > "$dir/exit"
)
batch() {
  local side="$1" mode="$2" profile="$3" round="$4"
  if [[ "$profile" == sequential ]]; then
    run_sample "$side" "$mode" "$profile" "$round"
  else
    local pids=()
    for worker in 1 2 3 4; do
      run_sample "$side" "$mode" "$profile" "$round-$worker" &
      pids+=("$!")
    done
    for pid in "${pids[@]}"; do wait "$pid"; done
  fi
}
for mode in pristine stages; do
  if [[ "$mode" == stages ]]; then
    for side in a b; do
      (
        cd "$GITHUB_WORKSPACE/$side"
        python "$EVIDENCE/patch-stages.py" index.ts
        git diff -- index.ts > "$EVIDENCE/$side.diagnostic.patch"
        test "$(git diff --name-only)" = index.ts
      )
    done
  fi
  for profile in sequential loaded; do
    rounds=3
    if [[ "$mode" == stages && "$profile" == loaded ]]; then rounds=8; fi
    for ((round=1; round<=rounds; round++)); do
      if (( round % 2 )); then order="a b"; else order="b a"; fi
      for side in $order; do batch "$side" "$mode" "$profile" "$round"; done
    done
  done
done
for side in a b; do
  (
    cd "$GITHUB_WORKSPACE/$side"
    git restore -- index.ts
    git rev-parse HEAD > "$EVIDENCE/$side.final-revision"
    git status --porcelain > "$EVIDENCE/$side.final-status"
    test ! -s "$EVIDENCE/$side.final-status"
  )
done
find "$EVIDENCE" -name exit -print | sort | while read -r file; do printf '%s %s\n' "$(basename "$(dirname "$file")")" "$(cat "$file")"; done > "$EVIDENCE/exit-summary.txt"
cat "$EVIDENCE/exit-summary.txt"
test "$(wc -l < "$EVIDENCE/exit-summary.txt")" -eq 100
if grep -Eq ' [1-9][0-9]*$' "$EVIDENCE/exit-summary.txt"; then exit 1; fi
