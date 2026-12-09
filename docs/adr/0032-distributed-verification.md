# 0032 — Distributed verification with revision-bound receipts

## Status

**Accepted** (2026-12-09). Delivery of #519. Independent Crux challenge and
Axiom review were completed on the corrected head; their material findings
(dispatch PR-head resolution, residual diagnostic coercion, and this record's
completeness) are addressed below, and the owner adjudication recorded under
Revision-bound evidence accepts the timing record as final.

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
  explicit completed/failed state. Receipts record each gate's duration and
  file inventory; the separate event artifact records individual test
  durations, not elapsed time per file, so measured per-file integration
  weights need a separate timing measurement and are not read from receipts directly.
- `scripts/verification-collect.mjs` rebuilds the plan from event identity (not
  from a candidate artifact), then validates exactly one receipt per planned
  lane against that plan and the GitHub job outcome. It rejects missing,
  duplicate, foreign-scope, wrong-run/attempt, wrong-revision, wrong-parent,
  stale, corrupt, dirty, failed, skipped and inventory-mismatched evidence.
  It merges the integration partitions into the single required gate record,
  aggregates per-worker preflight, and writes the existing version-1 manifest
  plus a `distributed` block with plan digest and receipt digests. In GitHub
  Actions, the collector reads metadata for each lane. It binds the job ID,
  artifact ID, artifact name, artifact digest, artifact URL, attempt, and result.
  For each case and capture file, it checks the name, digest, size, and real
  path. Blocked gates retain their reason. The manifest records source,
  revision, and working-tree drift from workers.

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

## Historical measured evidence

The preliminary hosted measurements in [PR #520](https://github.com/iamaamir/pi-bifrost/pull/520)
are **PARTIAL**, not final qualification of this correction. They compare three
matched successful samples per side (n=3 per side; five per variant remains
unmet) on revision `adb647e` (`adb647ea7dab25729c8b8b46054236171df27a20`),
against baseline revision `fd761e7`. The candidate source was a historical
`adb647e` run, not the corrected revision under review.

| Median | Baseline `fd761e7` | Candidate `adb647e` | Change |
| --- | --- | --- | --- |
| Wall clock | 871 s (14m31s) | 489 s (`8m09s`) | 43.9% reduction; 382 s less |
| Runner-minutes | 34.2 | 42.1 | +23%; 7.9 runner-minutes more |

[Run `48063435730`](https://github.com/iamaamir/pi-bifrost/actions/runs/48063435730)
was a successful `8m09s` candidate sample. The `8-minute` target was missed by
nine seconds. The `43.9%` wall-clock reduction meets the `30%` threshold, but
the sample shortfall and runner-minutes cost remain explicit; throughput, not
total work, is the gain. Queue time was at most one second in the recorded
sample. The five-sample requirement was not reached.

## Revision-bound evidence

The consolidated correction ledger reviews original head
`be7b6fb7403a827863f3c01ded164bcf26ee682d`, base
`f85eb36e039f09c350642c106e19b8f9c627f68f`, and proposed merge
`75c602917e2a7fe4a74a0670dd723c53b099c47a`; see
[AX520-01–AX520-06](https://github.com/iamaamir/pi-bifrost/pull/520#issuecomment-7544265149).
Earlier green runs, including recovery run `48102494296`, belong to their
recorded revision and attempt and do not qualify corrected source.

Final evidence must name the actual corrected repository, exact head and base,
proposed merge, run, attempt, producing jobs, artifact IDs and receipt digests;
recheck clean stable source, checkout/parents, producer outcomes, complete gate
inventory, event digests, case/capture inventory, integration/file/case/capture
parity, rejected-input fault controls, applicable event profiles, resource
bounds and cleanup. Run `npm run check:pr-evidence -- 520`, independent review,
and hosted verification on that exact revision. `npm run verify:release`
evidence from this workspace or earlier revisions cannot substitute. No merge
is implied by this record.

Corrected-revision hosted qualification, recorded 2026-12-09: repository
`iamaamir/pi-bifrost`, head `9563d653d37cebdf5c8d6f5de1c353b04263ebdb`, base
`0e527bbbcdc304e971660e2e54e0fe80081b01bd`, proposed merge
`407865c86e2e164b4126d49a6793c0ce5f788212`. Verification run `48352196770`
attempt 1 succeeded (wall clock 531 s); head manifest artifact `16309486998`,
merge evidence artifact `16307739228`. Fault-controls replay against that
run's real head receipts (same harness and collector CLI, hosted producer
lookup enabled): 15/15 controls behaved as expected, the acceptance consumer
accepted the valid scope and rejected the stale one; plan digest
`f04ba579d69d3acc6206753083453d6abc5436ccc0c82264ed5a4d0d07e4357b`. The hosted
`workflow_dispatch` itself is unavailable before merge because the workflow
is not yet on the default branch. Independent review on this head: Crux
`NEEDS_REVISION` (branch-only dispatch resolution and this record — addressed)
and Axiom `CHANGES REQUIRED` (residual diagnostic coercion — addressed;
recheck pending). Performance remains **PARTIAL**: the historical n=3 median
(489 s) plus this 531 s corrected-head sample; the five-sample and 8-minute
criteria are unmet pending owner adjudication, including the runner-minutes
increase. The next paragraph records the adjudication.

Acceptance record (owner adjudication, 2026-12-09): head
`3035fc02e3e838c803cc63c1692f97f408bd4065`, base
`0e527bbbcdc304e971660e2e54e0fe80081b01bd`, proposed merge
`932fb3518fce326248d5b250864a00c2d213310b`. Verification run `48354821330`
attempt 2 succeeded on that head; head manifest artifact `16311242529`, merge
evidence artifact `16311727610`. Fault-controls replay against that run's
receipts: 15/15 controls as expected, acceptance consumer accepted and stale
rejected, plan digest
`95cf4d10a3050aa243f29c36d49170b3ea841e7d2d39958e7af7a215c938ae3d`.
The owner accepts the timing record as final — historical n=3 median 489 s
(9 s over the 8-minute target, five-sample criterion unmet) plus corrected-head
samples, with the +23% runner-minutes increase accepted as the price of the
wall-clock reduction — without a further five-sample campaign. Distinct
auto-virtual test failures observed across hosted attempts (each green on
rerun) are recorded as residual hosted-load flake risk. This acceptance commit
changes only this record and the status index. Post-acceptance, the stale-base
race fix `9b792e5d82c279c5465344023bdd2c121f49fce3` (proposed-merge base derived
from the immutable merge commit's first parent in the merge lanes, merge
collector, proposed-merge acceptance, and verdict recompute) was qualified by
Verification run `48361196094` attempt 2 success on that head (head manifest
artifact `16313442966`, merge evidence artifact `16313432495`) and a
fault-controls replay against that run's receipts (15/15 controls, consumer
accepted/stale rejected, plan digest
`5a342b998dad91f27db1c6f5763e946e5fdf3adf539afdf449686f3205aba5d0`).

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
