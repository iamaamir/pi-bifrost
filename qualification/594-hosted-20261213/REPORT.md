# #594 hosted qualification — strict AST slice

Revision-bound evidence for orchestrator disposition on #594 (comment 7676578588, 2026-12-13T17:09:12Z).
Produced 2026-12-13. No production code, protected policy, repository setting, shared branch or merge was
changed. The two #566-reserved scripts and the `docs/testing-coverage.md` coverage note were not touched.

## Identity

| Item | Value |
| --- | --- |
| Baseline `main` | `308cec72608900b871eb01e97c653c329ddd9b00` ("test(ui): cover default fallback without attempt evidence") |
| Candidate branch | `qualify/594-ast-hosted-20261213` |
| Candidate head | `715b9cf1c8962e2e007831580379010c301fb295` |
| Candidate PR | #607, draft, base `main` |
| Proposed merge | `1db8c9e8a57cbc7783240e1815c8a3174b0274ba` (GitHub), parents `308cec72` + `715b9cf1` |
| Candidate tree | 8 changed paths, all AST policy/rule-fixture/oracle |
| Policy digest (protected-input judge) | `c9ad974ab41e601ee1a280d8dc237d02bc4598d0dd889424d3acfa3cfc4a2a9e` |

Changed paths: `rules/no-as-any-in-extension.yml`, `rules/no-console-log-in-extension.yml`,
`rules/no-debugger-in-extension.yml`, `rules/no-process-exit-in-extension.yml`,
`rules/no-trivial-boolean-wrapper.yml`, `rule-tests/no-process-exit-in-extension-test.yml`,
`rule-tests/no-trivial-boolean-wrapper-test.yml`, `tests/ast-rule-scope.test.mjs`.

`git diff --name-only 308cec72 715b9cf1 -- .github package.json package-lock.json tsconfig.json scripts sgconfig.yml`
is empty, and all 12 `.github/workflows/*.yml` blobs are byte-identical between base and candidate. So the
executable envelope the hosted jobs ran is main's, not the candidate's, and typed Oxlint / strict tsc policy
changes are absent by construction.

## AST result (delivered in function, not admitted)

Local, on the candidate tree (macOS, node 24, ast-grep 0.51.0):

- `ast-grep test --skip-snapshot-tests` → `7 passed; 0 failed` (6 existing rules + `no-trivial-boolean-wrapper`).
- `ast-grep scan --config sgconfig.yml --json` → `0` findings.
- `node --test tests/ast-rule-scope.test.mjs` → `6/6` pass; UI sources now appear in the scanned set and
  `ui/abort.ts` is matched only by the termination rule.
- `node scripts/toolbox.mjs ast` → `PASS ast: ast-grep (226 ms)`.
- Pre-push `test:quick` → typecheck + 201 files, `3109` tests pass.

Hosted, on the actual runner (10/10 static-analysis runs, five per side): step
"Structural rules and rule self-tests" ran `npm run check:ast` → `PASS ast: ast-grep` every time. The toolbox
exits 1 on any finding and 2 on an unavailable tool, so a PASS covers the rule self-tests plus a zero-finding
production scan with pinned `@ast-grep/cli@0.51.0`.

## Five paired hosted measurements

Dispatch-only `Static analysis` workflow (`static-analysis.yml`), same workflow blob on both refs, alternating
base/candidate dispatch, five runs per side. The AST-bearing job is `architecture-and-structure`.

| Pair | Base run (`main` 308cec72) | Base `check:ast` | Candidate run (`715b9cf1`) | Candidate `check:ast` |
| --- | --- | --- | --- | --- |
| 1 | 49139630814 | 433 ms | 49139627243 | 747 ms |
| 2 | 49139779686 | 751 ms | 49139784278 | 757 ms |
| 3 | 49139792497 | 759 ms | 49139796496 | 752 ms |
| 4 | 49139804112 | 519 ms | 49139807994 | 752 ms |
| 5 | 49139815271 | 468 ms | 49139818808 | 865 ms |

All ten runs: `conclusion = success`, including lint, packed-package metadata, architecture, dead code,
structural rules, duplication and complexity. `check:ast` cost: base min 433 / median 519 / mean 586 / max 759 ms;
candidate min 747 / median 752 / mean 775 / max 865 ms. Median delta **+233 ms** on a sub-second step. The
base spread (433–759 ms) is larger than the median delta, so this is a small, low-risk cost increase, not a
ratio to plan capacity around. Raw lines: `logs/base-ast-lines.txt`, `logs/candidate-ast-lines.txt`; per-run
job/step metadata: `paired-static-analysis.json`.

## Full release-gate parity

Full `Verification` workflow, same blob on both refs:

| Side | Run | Event | Wall clock | Result |
| --- | --- | --- | --- | --- |
| Candidate | 49139426839 | pull_request | 572 s (9m32s) | 🟢 success |
| Baseline | 49140499980 | workflow_dispatch on `308cec72` | 716 s (11m56s) | 🟢 success |

Candidate CI report: `PR confidence: VERIFIED CHECKS`, `157 passed · 0 failed · 0 blocked · 0 missing · 1 deferred`,
Preflight / Unit / Typecheck / Router build / Pi integration / Pi UI / Reliability UI all PASS
(`artifacts/ci-report/ci-report.md`). The baseline dispatch skips `merge-gates` and `acceptance-merge`
(non-PR events do not produce a proposed merge), so the comparison is over the gates both events run; every
one of them passes on both sides.

Complexity measurements are identical between base and candidate: 187 source files / 4428 functions,
maxCyc 184, maxCog 252, cycGt50 15, cogGt50 29, policy digest `d4cdb589…` unchanged on target, head and
proposed merge (`artifacts/complexity-verif/delta.json`, `artifacts/complexity-gate/{delta,merge}.json`).
The AST slice changes no measured complexity and no complexity policy.

## The one red context, and why it is the material blocker

Of the 61 check runs on `715b9cf1` (`check-runs-candidate.json`), exactly one is red: `complexity-trusted`
(`Complexity gate`, run 49139426325). It is the trusted `pull_request_target` judge. Its complexity verdicts
pass — `{"scope":"delta","status":"passed","findings":[]}` and `{"scope":"merge","status":"passed","findings":[]}` —
and it then fails closed on policy:

```
delta.policy.findings[]         reason
rules/no-as-any-in-extension.yml            protected-input-changed
rules/no-console-log-in-extension.yml       protected-input-changed
rules/no-debugger-in-extension.yml          protected-input-changed
rules/no-process-exit-in-extension.yml      protected-input-changed
rules/no-trivial-boolean-wrapper.yml        protected-input-changed
rule-tests/no-process-exit-in-extension-test.yml    protected-input-changed
rule-tests/no-trivial-boolean-wrapper-test.yml      protected-input-changed
tests/ast-rule-scope.test.mjs               protected-input-changed
```

Both immutable comparisons (base→head delta and base→proposed merge) independently produce the same eight
findings (`artifacts/complexity-gate/policy.json`). `scripts/check-verification-policy.mjs` defines
`ROOTS = [… "rules", "rule-tests", …]` and lists `tests/ast-rule-scope.test.mjs` in `ORACLES`, so *any*
change to these AST inputs is a protected-input change. There is no path exemption and no general waiver; only
an exact `ADMITTED_TRANSITIONS` path+blob entry in the protected judge itself admits a transition, and that
file is itself protected.

Consequence: strict AST enforcement cannot be admitted as a standalone slice against current `main` without an
owner-authorized, independently reviewed protected-input migration. This is #566/#605 policy authority, not an
AST analyzer defect and not a #594 defect. The gate behaved exactly as designed: fail closed, with the exact
paths and reason.

## Isolation, confinement and bounds — what the hosted runs do and do not establish

Established by these runs:

- Runner is GitHub-hosted `ubuntu-latest` (Linux), ephemeral per job; jobs are `timeout-minutes` bounded
  (static analysis 10, verification 45).
- `static-analysis.yml` declares `permissions: contents: read`, references no `secrets.*`, and checks out with
  `persist-credentials: false`. The three static-analysis jobs the AST step lives in have no write token and no
  repository secret in scope.
- Inputs and binaries are the committed lockfile's: `npm ci` installed `@ast-grep/cli@0.51.0` from
  `package-lock.json` (digest-identical to `main`); the analyzer is not fetched from a candidate-selected URL.
- The runner's own cleanup kills remaining processes at job end ("Cleaning up orphan processes" in every log).
- Results are collected by GitHub's artifact service, bound to run id + attempt + head SHA.

Not established, and therefore not claimed:

- **No network.** GitHub-hosted runners have egress; nothing in these workflows denies it, so no-network
  confinement is unproven on the hosted side. The macOS `sandbox-exec` round remains feasibility evidence only.
- **No credentials.** The job has no *secret* in scope, but `GITHUB_TOKEN` is still an ambient credential for
  the runner/actions, and the job is not a security boundary.
- **No arbitrary candidate-controlled executable/config resolution.** False by construction: the job executes
  the candidate's `package.json` scripts, `tests/ast-rule-scope.test.mjs` and rule fixtures. Digest-identical
  workflow and script blobs make the *envelope* main's, not the payload.
- **Enforceable aggregate resource bounds.** Only the workflow/job timeout exists; there is no rlimit, cgroup,
  disk or output cap enforced by a trusted harness, and no aggregate bound below the job timeout.
- **Trusted result collection.** Artifacts are GitHub-collected, but the pass/fail text is produced by candidate
  scripts, so it is evidence of behavior, not an authoritative verdict.

A strict hosted confinement claim requires a trusted (base-branch) harness that consumes the candidate as
data — the `complexity-gate.yml` model. No such harness covers AST today, and adding one is a workflow/policy
change that needs its own review and controlled migration. That is the blocker, not an oversight in this round.

## TypeScript and typed Oxlint

- Strict TypeScript qualification remains **blocked** and is held as instructed. There is no occurrence-level
  ratchet implementation in the repository (no matcher, no anchored baseline, no per-file occurrence ledger),
  and the strict compiler flags are not part of this candidate. The corrected historical ledger from the local
  round (1714 occurrence sites; 70 conservative/new candidate findings; 825 removed at the #590 head) stays
  feasibility evidence.
- A hosted divergent-base resurrection fault was therefore **not executed**: it exercises the TS occurrence
  ratchet, which has no admission and no hosted harness. The closest executed control is the trusted judge's
  independent delta and proposed-merge comparisons, which both rejected the same eight paths — an independent
  comparison, but not a resurrection fault, so it is not reported as one.
- Typed Oxlint strict activation remains **deferred** with its existing lint profile untouched. This candidate
  carries no Oxlint change; `npm run lint` stayed on main's `oxlint` command in every hosted run.

## Reproduction

```
# candidate
git fetch origin qualify/594-ast-hosted-20261213 && git checkout 715b9cf1
npm ci
npx ast-grep test --skip-snapshot-tests
npx ast-grep scan --config sgconfig.yml --json
node --test tests/ast-rule-scope.test.mjs
node scripts/toolbox.mjs ast

# five paired measurements
gh workflow run static-analysis.yml --ref main
gh workflow run static-analysis.yml --ref qualify/594-ast-hosted-20261213

# trusted policy verdict on the candidate
gh run view 49139426325 --log
```

Run IDs: static analysis base 49139630814, 49139779686, 49139792497, 49139804112, 49139815271; candidate
49139627243, 49139784278, 49139796496, 49139807994, 49139818808; full verification candidate 49139426839,
baseline 49140499980; trusted complexity gate 49139426325.

## Remaining material blockers

1. `rules/`, `rule-tests/` and `tests/ast-rule-scope.test.mjs` are protected inputs (#566/#605). Admitting the
   AST slice needs an owner-authorized, reviewed migration — not a rerun, label or suppression.
2. No trusted hosted harness covers AST, so hosted confinement/resource-bound claims cannot be made today.
3. Strict TypeScript occurrence ratchet remains unimplemented; TS stays held.
4. Typed Oxlint stays deferred.
