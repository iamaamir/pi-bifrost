#!/usr/bin/env bash
set -euo pipefail
export EVIDENCE="$RUNNER_TEMP/536-node-evidence"
mkdir -p "$EVIDENCE"
cp "$GITHUB_WORKSPACE/harness/investigations/536/"{node-observe.cjs,trace-watch.py,upstream-repro.cjs,run-repro.py,patch-stages.py,run-node.sh} "$EVIDENCE/"
cd "$GITHUB_WORKSPACE/source"
test "$(git rev-parse HEAD)" = 582a5d8aa40c3bd8e18c40e78d798d823ccb7cd8
test -z "$(git status --porcelain)"
test "$(node --version)" = v24.14.0
test "$(node -p 'require("./node_modules/@earendil-works/pi-coding-agent/package.json").version')" = 1.4.0
node --check "$EVIDENCE/node-observe.cjs"
node --check "$EVIDENCE/upstream-repro.cjs"
{
  git rev-parse HEAD
  node --version
  node -p 'JSON.stringify(process.versions)'
  sha256sum package-lock.json
  uname -a
  nproc
  command -v gdb || true
  cat /proc/sys/kernel/yama/ptrace_scope || true
} > "$EVIDENCE/environment.txt"
if ! command -v gdb >/dev/null; then sudo -n apt-get update && sudo -n apt-get install -y gdb; fi
# Exact upstream stress reproducer on the pinned runtime. Test three interventions.
for arm in forced natural single-threaded; do
  for sample in 1 2 3; do
    flags=(--stress-concurrent-allocation)
    mode=forced
    if [[ "$arm" == natural ]]; then mode=natural; fi
    if [[ "$arm" == single-threaded ]]; then flags+=(--single-threaded); fi
    python "$EVIDENCE/run-repro.py" "$EVIDENCE/repro-$arm-$sample" node "${flags[@]}" "$EVIDENCE/upstream-repro.cjs" "$mode"
  done
done
# Retain native pristine controls; no source changes, no altered test guards.
export PATH="$PWD/node_modules/.bin:$PATH"
pattern='native failover policy v2: disabled|native failover v2: keeps continuation on successful alternate'
for i in 1 2 3; do
  dir="$EVIDENCE/native-pristine-$i"
  mkdir -p "$dir"
  rc=0
  node --test --experimental-strip-types "--test-name-pattern=$pattern" tests/integration/auto-virtual.test.mjs > "$dir/test.tap" 2> "$dir/stderr" || rc=$?
  printf '%s\n' "$rc" > "$dir/exit"
done
python "$EVIDENCE/patch-stages.py" index.ts
git diff -- index.ts > "$EVIDENCE/diagnostic.patch"
cpu="$(python -c 'import os;print(min(os.sched_getaffinity(0)))')"
run_sample() (
  arm="$1"; round="$2"; worker="$3"
  dir="$EVIDENCE/native-$arm-$round-$worker"
  mkdir -p "$dir"
  export DIAG536_LOG="$dir/events.jsonl"
  export NODE_OPTIONS="--require=$EVIDENCE/node-observe.cjs"
  export DIAG536_V8_FLAGS=""
  export DIAG536_TRACE=0
  case "$arm" in
    default) ;;
    stress) DIAG536_V8_FLAGS="--stress-concurrent-allocation" ;;
    trace) DIAG536_V8_FLAGS="--stress-concurrent-allocation"; DIAG536_TRACE=1 ;;
    mitigated) DIAG536_V8_FLAGS="--stress-concurrent-allocation --single-threaded" ;;
    single) DIAG536_V8_FLAGS="--single-threaded" ;;
    jit) DIAG536_V8_FLAGS="--no-concurrent-sparkplug --no-concurrent-recompilation" ;;
  esac
  printf '%s\n' "$DIAG536_V8_FLAGS" > "$dir/flags"
  python "$EVIDENCE/trace-watch.py" "$dir" taskset -c "$cpu" node --test --experimental-strip-types "--test-name-pattern=$pattern" tests/integration/auto-virtual.test.mjs
)
# Interleave interventions on the same runner. Four processes on one CPU.
for round in 1 2 3; do
  if ((round%2)); then arms="default stress mitigated single jit trace"; else arms="trace jit single mitigated stress default"; fi
  for arm in $arms; do
    pids=()
    for worker in 1 2 3 4; do
      run_sample "$arm" "$round" "$worker" &
      pids+=("$!")
    done
    for pid in "${pids[@]}"; do wait "$pid"; done
  done
done
git restore -- index.ts
git status --porcelain > "$EVIDENCE/final-status"
test ! -s "$EVIDENCE/final-status"
git rev-parse HEAD > "$EVIDENCE/final-revision"
find "$EVIDENCE" -name exit -print | sort | while read -r file; do printf '%s %s\n' "$(basename "$(dirname "$file")")" "$(cat "$file")"; done > "$EVIDENCE/exit-summary.txt"
test "$(wc -l < "$EVIDENCE/exit-summary.txt")" -eq 75
cat "$EVIDENCE/exit-summary.txt"
if grep -Eq ' [1-9][0-9]*$' "$EVIDENCE/exit-summary.txt"; then exit 1; fi
