# 0032 — Distributed verification with revision-bound receipts

## Status

**Proposed.** Delivery of #519; independent Crux challenge, owner adjudication
and Axiom review are still required before this evidence contract is accepted.
The execution topology in this record is implemented on the delivery branch;
hosted timing samples are not yet recorded.

## Context

A successful pull-request verification run takes 650–940 s on one
GitHub-hosted Linux runner. The head acceptance executes the six release gates
in three in-runner lanes, then the proposed-merge acceptance repeats the same
work on a second runner. Wall clock therefore tracks the slowest lane plus
queues, not available runner capacity. Measured samples show the same source
hash varying by hundreds of seconds, so splitting work inside one runner does
not bound the tail.

The gates are expensive for different reasons: unit tests and typecheck compete
for one CPU and one filesystem; pinned Pi integration and UI suites each own
providers, sessions and screenshots. `scripts/verify-release.mjs` records a
single execution manifest for a single process. `docs/testing-coverage.md`
requires exactly one record per `preflight` and each required gate, and the
report and journey runner read that shape. A split that invented a
single-runner manifest, or that accepted partial receipts as if one worker had
run everything, would break the evidence authority this repository already
publishes.

## Decision

Distribute the expensive gates across standard public-repository runners, but
keep one evidence authority. Three new owners split the work:

- `scripts/verification-plan.mjs` derives one immutable plan per scope from
  `REQUIRED_GATES` (reused, never duplicated) and stable integration-file
  discovery. The plan binds repository, event, run, attempt, expected
  base/head/event SHAs, producing job, gate inventory, partition identity and
  a canonical digest. Integration files are partitioned deterministically and
  disjointly; every discovered file appears in exactly one partition. Optional
  measured weights in `docs/ci/integration-shard-weights.json` refine the
  split; without them a stable sorted round-robin is used and the plan says so.
- `scripts/verification-worker.mjs` runs only its assigned lane on a fresh
  pinned checkout. It reuses `preflight`, the release-gate executor and the
  acceptance gate environment, so the outbound guard, bounded process cleanup
  and Node test-event reporter semantics stay unchanged. It emits a receipt
  with the plan digest and identity, checkout SHA and parents, source hashes at
  both ends, producer job/outcome, real gate exit codes, executed file
  inventory, bounded logs, bounded test events, blocked network requests and an
  explicit completed/failed state.
- `scripts/verification-collect.mjs` rebuilds the plan from event identity (not
  from a candidate artifact), then validates exactly one receipt per planned
  lane against that plan and the GitHub job outcome. It rejects missing,
  duplicate, foreign-scope, wrong-run/attempt, wrong-revision, wrong-parent,
  stale, corrupt, dirty, failed, skipped and inventory-mismatched evidence.
  It merges the integration partitions into the single required gate record,
  aggregates per-worker preflight, and writes the existing version-1 manifest
  plus a `distributed` block with plan digest and receipt digests.

Acceptance journeys and the report are unchanged in purpose: acceptance reads
the collected manifest with `--verification <result.json>` and runs only the
journeys, case accounting and report steps. The local single-process
`npm run verify:release` path is untouched.

The Verification workflow runs one matrix per scope with five lanes (`core`,
two integration partitions, `ui`, `reliability-ui`), `fail-fast: false` and
`max-parallel: 5`, then the scope collector under the existing job names
(`head-acceptance`, `acceptance-merge`). `release-gates` still requires those
names, CRAP, complexity, static analysis and the finalizer, so the required
context and fail-closed verdict are preserved.

## Consequences

- A failed lane keeps its receipt and the collector fails the required check
  with named reasons; a green run still needs every expected receipt and a
  successful producing job.
- Each worker pays its own checkout and `npm ci`. That cost is the explicit
  trade-off for runner isolation; the npm cache is the existing safe policy.
- Concurrency rises: up to ten gate workers plus the existing CRAP, static,
  complexity and collector jobs. `max-parallel` stays bounded and no paid
  capacity is requested.
- The candidate workflow is still candidate code. Receipts prove reported
  execution and identity binding, not producer authentication or test
  adequacy; the existing human authorization boundary is unchanged.
- Integration shards default to a stable even split until measured weights are
  committed. Receipts record per-file durations so a rebalance is evidence-led.
- A partial rerun still fails closed: the collector requires a complete, fresh
  attempt for every planned lane and does not mix attempts.

## Alternatives considered

- **No change.** Rejected: it leaves successful acceptance bounded by one
  runner's contention.
- **More in-runner workers only.** Rejected by the existing measurements: the
  lanes already saturate one runner.
- **Split gates with per-worker manifests.** Rejected: consumers and the
  coverage contract require one complete evidence record per scope.
- **A distributed execution framework.** Rejected: standard Actions matrix,
  artifacts and the existing Node executor are sufficient and auditable.
