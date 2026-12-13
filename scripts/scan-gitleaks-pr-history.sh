#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ] && [ "$#" -ne 2 ]; then
  echo "usage: scan-gitleaks-pr-history.sh <base-sha> <head-sha> | <head-sha>" >&2
  exit 1
fi

for sha in "$@"; do
  if [[ ! "$sha" =~ ^[0-9a-fA-F]{40,64}$ ]] || ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then
    echo "secret scan boundary is not an available commit: $sha" >&2
    exit 1
  fi
done

if [ "$#" -eq 2 ]; then
  base_sha="$1"
  head_sha="$2"
  if ! git merge-base --is-ancestor "$base_sha" "$head_sha"; then
    echo "secret scan base is not an ancestor of head" >&2
    exit 1
  fi
  scan_range="${base_sha}..${head_sha}"
else
  # One-arg mode scans the candidate ancestry: dispatched runs have no
  # base/before, so the checked-out head itself is the scope (#546). Other
  # branches fetched by the checkout stay out of the candidate verdict.
  head_sha="$1"
  # Standalone assignment so a failing probe propagates under set -e, then
  # require exactly "false": anything else is not affirmative proof of a
  # complete history (REV550-01).
  shallow="$(git rev-parse --is-shallow-repository)"
  if [ "$shallow" != "false" ]; then
    echo "candidate secret scan requires full history, not a shallow checkout: $shallow" >&2
    exit 1
  fi
  if [ "$(git rev-parse HEAD)" != "$head_sha" ]; then
    echo "candidate secret scan head is not the checkout HEAD: $head_sha" >&2
    exit 1
  fi
  if [ -z "$(git rev-list -1 "$head_sha")" ]; then
    echo "candidate secret scan head has no history: $head_sha" >&2
    exit 1
  fi
  scan_range="$head_sha"
fi

gitleaks detect --redact --ignore-gitleaks-allow --exit-code=2 --log-opts="--no-merges --full-history ${scan_range}"
merge_commits="$(git rev-list --merges --reverse --topo-order "${scan_range}")"
if [ -n "$merge_commits" ]; then
  while IFS= read -r merge_commit; do
    gitleaks detect --redact --ignore-gitleaks-allow --exit-code=2 --log-opts="-m --first-parent -1 ${merge_commit}"
  done <<< "$merge_commits"
fi
