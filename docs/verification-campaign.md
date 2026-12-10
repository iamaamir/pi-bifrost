# Bounded verification campaigns

Issue #85. The `Verification` workflow gains an opt-in expanded campaign and a
pinned Pi compatibility matrix. Their commands live in the reusable
[`campaign.yml`](../.github/workflows/campaign.yml) and
[`pi-compatibility.yml`](../.github/workflows/pi-compatibility.yml) workflows,
which `Verification` calls on schedule or expanded dispatch. The same reusable
workflows are called by [`pr-labels.yml`](../.github/workflows/pr-labels.yml)
when a PR carries the `ci:campaign` or `ci:pi-compatibility` label. All seven
release gates and the proposed-merge report publisher stay unconditional on an
ordinary PR, push, or default manual dispatch.

## How to run

Use the existing dispatch path with `--ref` to run the workflow version from any
branch (the workflow file must exist on the default branch first):

```bash
gh workflow run verification.yml --ref integration/completion-verification \
  -f campaign=expanded \
  -f campaign_repeats=3 \
  -f campaign_seed=1729
```

`campaign` defaults to `default`, so a normal `Run workflow` click keeps only the
release gates.

`campaign_repeats` is hard-bounded to 1-5 and validated by
`scripts/campaign-run.mjs --validate-only` before any attempt starts.
`campaign_seed` must be a signed 32-bit integer.

## Pull-request labels

| Label | Reusable workflow |
|---|---|
| `ci:campaign` | [`campaign.yml`](../.github/workflows/campaign.yml) |
| `ci:pi-compatibility` | [`pi-compatibility.yml`](../.github/workflows/pi-compatibility.yml) |
| `ci:mutation` | [`mutation.yml`](../.github/workflows/mutation.yml) |

The single router is [`pr-labels.yml`](../.github/workflows/pr-labels.yml). Adding
one of these labels runs only that check; pushing another commit reruns every
label still attached. An unrelated label reruns nothing, and removing a label
stops future automatic runs. Every routed check checks out the PR head SHA. The
router uses `pull_request` with a read-only token, never `pull_request_target`.
Label-triggered mutation is diagnostic and is not a required status check.

## Schedule

The workflow declares `on: schedule: - cron: "23 4 * * *"` (04:23 UTC daily,
off the documented top-of-hour load window). It also declares `push` to `main`,
`pull_request` for opened, synchronize, reopened, labeled and unlabeled events,
and `workflow_dispatch`. GitHub runs scheduled workflows from the default
branch, which is `main` at this revision. That is a configured trigger, not
proof of a completed run. Check the Actions history for actual runs.

## What a campaign attempt runs

- `properties`: model selection, classifier, and discovery property tests (seeded).
- `reliability`: reliability state machine, filter, and cache replay-control tests.
- `integration`: `npm run test:integration` (repeat measured; includes concurrency
  and native suites). The campaign job installs the same pinned Python Pillow
  as the verification lanes, because integration repeats load
  `scripts/ui-smoke.py`.
- `pi-compatibility`: both packages at pinned `1.3.0` and `1.4.0`, baseline kept on the `npm ci` lock and the alternate installed
  into `node_modules` only (`--no-save --package-lock=false`, no credentials),
  with installed-version verification, an unchanged tracked tree, `npm run
  typecheck`, native SDK/process tests, and the installed-package consumer test.

Mutation measurement is not a campaign attempt and not part of this workflow. It
runs nightly at `cron: "47 4 * * *"` (04:47 UTC) from the default branch in
[`.github/workflows/mutation.yml`](../.github/workflows/mutation.yml). That workflow
also supports manual dispatch and the `ci:mutation` PR-label route. The planner
starts one matrix job for each planned leg. See
[`mutation-testing.md`](mutation-testing.md).

## fast-check seeds

`tests/preload/fast-check-seed.mjs` reads `FC_SEED`, validates it as a signed
32-bit integer, and calls `fc.configureGlobal({ seed })` before any test loads;
it logs `[fc-seed] FC_SEED=<n> applied as fast-check global seed`. With `FC_SEED`
unset it changes nothing, so the ordinary `npm test` path is unchanged.

Campaign attempts set `FC_SEED` per run through `scripts/campaign-run.mjs`.
The seed for attempt `n` is `seed(base) + n * 1042543`, starting with attempt 0
exactly equal to the configured base; the result wraps into the signed 32-bit
range. `campaign.json` records each derived seed, so a
failure replays under `FC_SEED=<seed>` with NODE_OPTIONS carrying the preload.

Please be truthful about what this varies:
- Assertions that omit an explicit seed follow the configured global seed:
  `model-selection-properties`, `classifier-properties`, `discovery-properties`.
- The additional `reliability-v2-state-machine` campaign sample uses the global seed,
  asserts the seed actually used, and records it in the attempt log. Its existing
  fixed-seed regression and shrink/replay controls remain pinned.
- Pinned regression controls are deliberately not varied. Configured seeds do
  not override an explicit assert option:
  - `reliability-state-machine.test.ts` (`SEQUENCE_SEED`, `SWEEP_SEED`, `FAULT_SEED`)
  - `reliability-filter-properties.test.ts` (`SEQUENCE_SEED`, `WITNESS_SEED`, `BOUNDARY_SEED`)
  - `cache-properties.test.ts` (`assertReplayableProperty` with its fixed seed and `FC_PATH`)

The campaign repeats those replay-control files as nightly regression evidence,
not because configured seeds change them.

## Mutation measurement

The measurement uses a different workflow, trigger, and report. See
[`mutation-testing.md`](mutation-testing.md). That document gives the target set,
the derived binding, and the two-score rule. It also gives the reason the nightly
fails on an unusable run, not on a low score.

## Compatibility claims

Normal release gates and `verify-release.mjs` keep pinned Pi `1.4.0`. The
compatibility jobs are separate and run both pinned `1.3.0` and `1.4.0` against
real native SDK, process, package-consumer, and typecheck tests. `verify-release`
is intentionally not used as an alternate-version oracle. This does not make a
broad compatibility claim beyond those executed checks.

## Bounds and measured cost

Campaign job timeout 30 minutes. Pi compatibility 20 minutes. Repeat count is
hard-capped at 5. Measured focused additions: a three-attempt properties run takes
about five seconds per attempt. The integration target inherits the median
integration gate of 43 seconds times 3 repeats, so a full expanded campaign is
roughly three minutes plus install and overhead. Baseline median gate costs from
`bifrost-ci-cost-inventory-verified.json`: unit 22 s, integration 43 s, pinned Pi
UI 201 s, pinned Pi reliability UI 49 s.

## Evidence and replay

Per attempt the runner records command, seed, derived seed, installed `node`
and `npm` versions, package versions, git revision, source fingerprint before
and after, elapsed time, status, exit code, output truncation, and process
cleanup result in `campaign.json` plus a per-attempt log. The evidence directory
is written outside the repository. A campaign is marked `validEvidence`: false
and aborted whenever an attempt fails, leaves a child process group, or the
source tree changes; it never runs a later attempt after one of those.
