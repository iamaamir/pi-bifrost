# Owner-authorized quality policy migration

Status: proposed. Independent Crux challenge and adjudication are required before implementation. This document does not change the accepted verification contract.

## Problem

The protected complexity judge rejects changes to hashed policy inputs with `complexity-policy-changed`. This is correct, but recurring owner migrations require removing the required check from the ruleset and restoring it after merge. The interval without the check creates avoidable exposure and administrative work.

The owner configured the GitHub environment `quality-policy-migration`: required reviewer `iamaamir`, self-review permitted, administrator bypass disabled, only branch `main` allowed, no environment secrets or variables. Configuration is owner-reported; verify its effective behavior in a hosted canary.

## Proposed contract

Keep the existing required contexts, strict up-to-date rules, protected base-branch analyzer, read-only candidate treatment and independent release verification. Do not authorize a migration from a PR author, label, candidate environment value, candidate script, or untrusted artifact. A repository environment approval is deliberate policy-change authority, not a waiver of measurement, regression findings, release verification, independent review or human merge.

Use native Actions job dependencies and an environment-protected approval job. Prefer three jobs in the existing protected workflow:

1. Resolve the immutable base, head, merge-base and two-parent proposed merge as today. Reject spoofed contexts and invalid revisions. Evaluate both comparisons with the protected analyzer. Classify policy mismatches using the exact structured diagnostic and exit code, not any nonzero exit. For a mismatch, measure with the old analyzer and its existing explicit override as diagnostic evidence; do not publish a passing required verdict yet. Any actual regression, unknown error, malformed or missing report fails closed. Record both comparison results, policy digests and changed policy paths for review.
2. Only if the trusted measurement job proves a policy migration is needed and both measurements pass, require the owner approval job using `quality-policy-migration`. Make the exact reviewed revision tuple and run/attempt visible before approval. The job does not execute candidate code or require a secret.
3. Preserve `complexity-trusted` as a single unconditional terminal verdict job. Explicitly distinguish successful ordinary measurement with approval not required from successful migration measurement with successful protected approval. A skipped, failed, rejected, cancelled or missing approval must never satisfy the migration branch. Any failed, cancelled, missing or inconsistent upstream result fails closed. Bind evidence to the same run/attempt and revision tuple; reject reused approval on a rerun that cannot prove the binding. Revalidate the current base/head/merge identity before success. Retain the existing replayable delta and merge evidence and add explicit migration disposition and approval provenance.

This is a design candidate, not a claim that GitHub job/deployment/rerun semantics already prove these invariants. If the native approach cannot prove binding or fail-closed required-status behavior, stop and reassess. Do not weaken protections to make the candidate pass.

## Existing authority boundaries

The bootstrap/static checks may still use the existing `quality-policy-change` label for local/candidate evidence; it is never the protected authority. Check if that label can be eliminated without changing other gate contracts, but keep this delivery narrow.

The merge controller currently requires an exact successful protected run, identical verification workflow bytes and a strict non-bypassable ruleset. Preserve its rejection of policy-changing verification workflow bytes unless a separately adjudicated contract permits otherwise. Human merge for such PRs is acceptable. Verify that ordinary eligible PRs still work with the terminal job and evidence contract; do not add a merge-controller bypass.

Required status context identity is a known existing limitation: workflow name spoofing is not fully prevented by the literal context scan. Do not claim that the proposed environment fixes this limitation. Verify that the environment branch restriction and protected workflow source prevent candidate jobs from using the approval as trusted authority, and keep the existing spoofing defense.

## Acceptance and adversarial evidence

- Ordinary PR: no approval prompt, both trusted measurements pass, required context succeeds.
- Policy-only change to verification wiring: measurements pass under the old judge; required context waits; owner approves; exact tuple passes without modifying repository rules.
- A policy change mixed with an actual complexity regression fails even after an approval attempt; ordinary regressions and analyzer errors fail.
- Author identity, label, candidate workflow, candidate analyzer, duplicate context, forged outputs and artifacts cannot grant authority.
- Missing, denied, skipped, cancelled or stale approval cannot pass. New head, advanced base, stale merge ref, rerun and partial rerun are tested against exact tuple and attempt semantics.
- Verify hosted GitHub behavior with the actual main-only environment and protected trigger; a mock or local workflow rehearsal alone cannot establish hosted approval authority. Confirm the environment configuration and applicable event policy.
- Existing release-gates, local verification, static checks and merge-controller ordinary path stay intact. Review all consumers of complexity evidence.
- Reconcile accepted ADR 0027, developer tooling, existing complexity design record, analyzer diagnostic, tests and evidence consumers only after adjudication. Keep no new dependencies or duplicate authorization store.

## Delivery and bootstrap

Read the live main revision and applicable governance. Obtain independent Crux challenge and resolve findings before implementing the workflow. Add deterministic boundary tests and discriminating faults; run quick tests, full local release verification and applicable quality checks. Run the exact-head evidence checker before independent Axiom and applicable Prism review.

The old protected judge will reject the introducing PR. The owner must use the existing documented one-time migration procedure, capture old/new judge evidence and restore and verify the ruleset immediately. Do not change repository settings automatically. After activation, prove hosted normal and migration cases, including denial/staleness, before declaring this mechanism operational. No routine ruleset changes should remain necessary once qualified.

## Non-goals

No automatic approval based on owner identity, blanket bypass, admin credential automation, reduced thresholds, new GitHub App, external service, candidate execution in the trusted workflow, or runtime routing change.
