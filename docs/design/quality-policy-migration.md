# Owner-authorized quality policy migration

Status: revised proposal after the initial Crux challenge (CX442-01–07). Native authorization feasibility remains unproved. Do not implement production authorization or activate it until the material findings have the required evidence and adjudication. The accepted verification contract remains unchanged.

## Problem and scope

The base-owned complexity judge correctly rejects changes to hashed policy inputs. The recurring owner migration procedure requires temporary changes to required branch protection. Replace this procedure with a single explicit owner approval per fresh migration run, not an exemption based on PR authorship.

The owner configured `quality-policy-migration` with sole required reviewer `iamaamir`, self-review allowed, administrator bypass disabled, only `main` allowed, no secrets or variables. This is owner-reported configuration, not hosted proof.

Keep both required checks, strict freshness, protected data-only complexity analysis, candidate-side release qualification, independent review and human rebase-merge authority. No new dependency, service, privileged candidate execution or authorization store.

## Evidence and trust boundaries

- [Accepted #403 D1–D6](https://github.com/iamaamir/pi-bifrost/issues/403#issuecomment-7257722056): retain human merge authority and residual same-app producer risk; controller inactive and unsupported; no cross-attempt evidence reuse.
- [GitHub approval history API](https://docs.github.com/en/rest/actions/workflow-runs#get-the-review-history-for-a-workflow-run): the run-scoped endpoint returns approval state, reviewer identity and environment identity; it requires Actions read permission. It does not document an attempt ID or revision tuple in each record.
- [GitHub rerun semantics](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs): jobs not rerun can retain earlier outputs.
- [GitHub environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments): a missing environment referenced by a workflow can be created without protection.
- [Environment and branch policy APIs](https://docs.github.com/en/rest/deployments/environments), [branch policies](https://docs.github.com/en/rest/deployments/branch-policies): candidate mechanism for observing actual environment identity and configured reviewers/branch rules.
- [GitHub context and variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables): `pull_request_target` uses the base ref; workflow SHA and run attempt are available. Verify these contracts in hosted canaries rather than infer execution from documentation.

The protected workflow must reject unauthorized migration evidence independently of candidate-produced checks. Preserve the existing literal context-spoof scan. It does not authenticate every producer of the required check. Do not claim comprehensive protection against same-app false checks; human review of the transitive verification surface remains required under D4.

An authenticated owner account approval is the observable authority. GitHub cannot prove that the physical human, rather than an agent using the owner's credentials, clicked approve. Agents must not approve migrations on the owner's behalf. No PR author, label, comment, candidate environment value or job exit alone grants this authority.

## Proposed native workflow

Prefer three jobs in the existing protected workflow; retain only the smallest topology that proves the following contracts.

### 1. Protected measurement

Resolve repository/PR identity, workflow source SHA, base, head, merge-base and exact two-parent merge. Check out the immutable protected source; verify the analyzer is from that source and that it matches the base being qualified. Fetch candidate Git objects as data. Preserve spoof checks and both comparisons.

Classify policy mismatch only from the exact structured diagnostic and expected exit code. For that mismatch, use the old analyzer's explicit override for measurement, not for authorization. Both comparisons must pass; genuine regressions, unexpected errors, malformed or incomplete reports fail closed. Publish policy differences, all resolved revisions, measured input/policy digests and run ID/attempt in a trusted summary before requesting approval.

For migrations, read the environment and branch configuration from GitHub before the approval job is eligible. Require the expected environment name and numeric ID, sole expected personal repository owner (stable numeric GitHub ID, not PR author), required reviewer configuration, self-review permitted, bypass disabled and main-only rule. Verify which configuration fields are observable with read-only APIs; missing or unverifiable required evidence blocks activation. Never rely on automatic environment creation. A configured environment ID and policy snapshot must remain the same through final qualification.

### 2. Owner authorization

Only a passing trusted measurement that requires migration may enter the fixed environment job. Expose the exact PR/revision tuple and run/attempt via the preceding trusted summary. The protected job must not check out or execute candidate code, read secrets, accept untrusted outputs or publish a required verdict.

For migration runs, require `GITHUB_RUN_ATTEMPT == 1` in every relevant job and the final validator. **No reruns of migration runs, including full reruns.** The run-scoped history cannot safely distinguish old approval from a new attempt. Recovery is a fresh workflow run ID via a supported fresh PR event (such as edit/reopen/update, prove on hosted GitHub); the approval must happen again. Ordinary PRs retain the existing full-rerun fallback from D5.

After the environment job succeeds, obtain approval history directly from GitHub for the current repository and run, with least-privilege read-only access. Require a positive approved record for the expected numeric owner and exact environment name/ID captured before the job. Require exactly the supported unambiguous approval history for that environment; reject missing, denied, conflicting, malformed, unexpected or unverified evidence. Do not trust a candidate receipt, job result alone, actor, or triggering actor. Confirm run attempt, environment configuration and current PR identity again. Prove hosted that an unprotected environment cannot produce an acceptable history; if that cannot be proven, do not activate.

### 3. Required terminal verdict

Keep one `complexity-trusted` required context. Schedule the final validator even on upstream non-success; do not allow an if/skip path to be a passing required check. Prove actual cancellation and skip behavior on hosted Actions. Explicitly allow only:

| Measurement | Migration | Authorization | Verdict |
| --- | --- | --- | --- |
| Passed | No | Not required | Pass |
| Passed | Yes | Positive, current, same first attempt, activation enabled | Pass |
| Anything else | Any | Any | Non-passing |

For both passing paths validate same-attempt evidence and fresh base/head/merge refs; for migrations validate approval and configuration as above. Re-fetch exact live PR/base/merge identity before publishing success; require the tuple to match the measured tuple and merge parents. A fresh run is required after a changed revision. Native strict rules and human freshness review still apply at merge time; terminal validation cannot eliminate later races.

Retain delta and merge reports and add explicit migration disposition, GitHub approval provenance, environment ID/configuration evidence, workflow source identity, run/attempt and terminal freshness result. Preserve existing report consumers and artifact provenance; do not activate, extend or retire the unsupported merge controller in this delivery.

## Old and new policy qualification

Old-policy qualification is the two trusted comparisons. It remains mandatory after approval.

New-policy qualification is independent: execute the replacement analyzer/wiring only in unprivileged candidate verification and clean local qualification. Inspect the actual policy diff, prove coverage of intended scopes and behavior with real measurements, gate inventory, and discriminating scope/threshold/exit faults as applicable. A passing old analyzer cannot prove the next analyzer is complete. A successful approval cannot waive independent release gates, verification evidence, or independent Axiom/conditional Prism review.

Retain the existing candidate-side `quality-policy-change` label consumers; no label is authority for protected CI.

## Staged introduction, activation and rollback

1. **Feasibility:** use an explicitly authorized disposable hosted repository/canary, no production protected context, secrets or privileged candidate execution. Prove the exact proposed API/permissions, branch restrictions, approval provenance, fresh-event recovery, skip/cancellation, stale base/head, and absent/misconfigured environment controls. Record run/attempt/identity and observed outputs. If the APIs or platform semantics are insufficient, stop; retain the existing manual procedure.
2. **Introduction:** after successful feasibility, adjudication, required local verification and independent review, introduce a fail-closed migration path. Owner controls the one-time documented bootstrap and restoration; record the effective rules before/after, current reviewed head and green release evidence. No automated ruleset changes. Before bootstrap confirm the workflow-specific `pull_request_target` event policy (December 2, 2026 prerequisite).
3. **Production qualification:** initially keep migration authorization disabled using a protected repository configuration switch, proposed `QUALITY_POLICY_MIGRATION_ENABLED` (only the exact value `true` permits a migration verdict). In disabled mode diagnostic canaries may exercise the approval path but must not pass the required migration verdict. Ordinary PRs retain normal qualification. Confirm owner-only control of the switch and that the base-owned workflow reads it, not candidate data. Validate the actual environment and ordinary/migration/negative cases in the repository without publishing a false green. A missing switch fails closed for migration. Owner enables only after evidence and adjudication. This one-time configuration is additional to environment setup, not recurring per PR.
4. **Rollback:** if hosted behavior or approval provenance deviates, disable activation and cancel in-flight migration runs; verify the effective rules and non-passing migration verdict. Configuration changes may not revoke an already started run or earlier successful verdict; human merge is suspended for affected PRs until old statuses are invalidated by a fresh run and protection is verified. Revert through the owner-controlled migration procedure if necessary. No automatic bypass or setting writes.

## Acceptance and discriminating controls

- Ordinary clean PR passes with no approval; ordinary regression fails.
- Policy-only change waits for explicit approval; missing/denied/unprotected environment and approval by wrong identity do not pass, including owner-authored PR with no approval.
- Environment deleted/recreated or configuration changed between measurement and verdict fails. Wrong ID/name, ambiguous history, malformed/missing API response fail.
- Migration plus real regression, unknown exit 2, missing report, invalid tuple, failed release gate or replacement analyzer scope fault fails the appropriate independent boundary.
- New head or base advance while waiting invalidates the old run. Partial and full migration rerun cannot inherit authority. A new run and fresh approval can recover; ordinary full rerun remains supported.
- Cancellation while pending and rejected/skipped dependency do not produce a successful required migration verdict. Check actual GitHub required-check disposition.
- Candidate labels, scripts, outputs, artifacts and candidate workflow cannot grant authority inside the protected judge. Preserve existing context spoof defenses and explicitly retained residual risk.
- Verify actual required contexts and strict protection, ordinary report/evidence consumers, current source identity, staged activation and rollback.

## Crux adjudication ledger

| Finding | Disposition |
| --- | --- |
| CX442-01 | ACCEPT; verify positive GitHub approval history and environment identity/configuration, not job success. Hosted proof required. |
| CX442-02 | ACCEPT; first-attempt-only migration, fresh run ID recovery. No cross-attempt reuse. Hosted proof required. |
| CX442-03 | ACCEPT; distinguish protected authorization from same-app named-check risk in #403 D4. |
| CX442-04 | ACCEPT; independent replacement policy qualification with discriminating faults. |
| CX442-05 | ACCEPT; no controller rehabilitation or retirement. |
| CX442-06 | ACCEPT; separate feasibility, disabled introduction, operational activation and rollback. Hosted proof required. |
| CX442-07 | ACCEPT; immutable source/revision tuple plus terminal freshness and merge-time controls. |

Nonblocking observations accepted: retain label, minimal topology, reconcile diagnostic and ADR after acceptance, explicit approval wording, document cancellation/fresh-run recovery, confirm event policy.

This revision resolves the design direction, not execution readiness. Freeze the live candidate, inspect transitive consumers, obtain a bounded targeted Crux recheck of material changes and evidence under governance; run required local and hosted verification, exact-head evidence checker, and independent Axiom/conditional Prism. No executable policy changed by this document.
