# Coverage contract

An end-to-end (E2E) test starts Pi, loads Bifrost, and checks what the user or provider can observe. A handler mock or screenshot alone is not E2E proof.

## For each change

When a feature changes routing, commands, or saved state, add or update a Pi E2E test. Use the local fake provider. Check the requested model, excluded models, retry count, visible result, and saved state where they apply. Use isolated homes and workspaces. The outbound guard must report no external requests.

When a user reports a failure, keep their error shape and sequence in a regression test. Show that the assertion detects the faulty behavior. Use an isolated older revision or a controlled fault in a temporary fixture. Keep production files and user state unchanged during this proof.

Some contracts need a different boundary. The resolve-only API uses an installed-package consumer test. File-system faults, lease races, and exact deadline boundaries use deterministic lower-level tests as well as the Pi happy and failure paths. State this distinction in review. Do not call these tests Pi E2E.

Two local provider fixtures exist. `scripts/fake-provider-server.mjs` is an HTTP server. Use it to check transport behavior: HTTP status codes, `retry-after`, stream failures, and full `pi` CLI runs. Pi's `fauxProvider` runs in-process. Use it to check dispatch identity, because it reports an exact `callCount` and the exact model argument. Reach it through `tests/fixtures/faux-harness.mjs`. That harness runs a fixture child behind the outbound guard with a credential-scrubbed environment, then opens a real AgentSession with the real Bifrost extension.

### Local feedback and CI qualification

Run `npm run test:quick` locally before pushing; it includes typecheck. Run affected tests outside that tier (including relevant heavy, integration and UI cases), discriminating fault controls, and applicable fast quality checks. Record actual commands, results and the candidate tested; repeat affected checks after edits or explain why prior focused evidence remains applicable. Do not push known failing required local checks. Do not run the full suite again solely because quick checks passed.

Run the full local unit suite for coupled config, threshold or measurement-policy changes. A required full release run on the same frozen candidate includes the full unit suite and typecheck; do not repeat them solely to satisfy both instructions. Run `npm run verify:release` locally on a clean, frozen candidate when changing verification or evidence contracts, gate execution, test discovery or shared verification infrastructure, or when focused tests cannot establish the affected cross-boundary or safety contract. Also run it when required by an applicable issue, accepted decision or explicit owner instruction. Record the reason and manifest. If the source changes during a required full run, rerun on the final candidate. Partial reruns do not replace a failed manifest.

CI retains full required qualification: `npm run acceptance` checks the deterministic profile's retained named tests against completed Node test events. PR head, proposed-merge and push acceptance retain their existing contracts. Do not remove, skip or replace required hosted checks with local results. A valid CI head manifest can supply final release evidence when full local verification is not separately required. A local manifest does not excuse missing CI evidence. Do not infer proposed-merge or landed-tree identity from a head manifest.

#### Accepting a CI head manifest

Use existing GitHub Actions run, attempt, job and artifact metadata; the manifest JSON and SHA-only artifact name do not identify the attempt by themselves.

1. Select a successful full Verification run for the exact repository, PR event and live head. Inspect that run's attempt-specific jobs (Actions API `/actions/runs/<run>/attempts/<attempt>/jobs`). Require the successful `head-acceptance` job and successful manifest upload in that attempt. Match the artifact ID in that job's upload log to the run's artifact listing; download that exact unexpired artifact, not a same-name artifact from another attempt.
   `head-acceptance` is a scope collector, not the gate executor. It validates one worker receipt per planned lane from the same attempt before acceptance runs. Require its `distributed` block to name the same plan digest, lane set (five lanes) and receipt digests as the `head-gates` matrix attempt, and require every lane job in that attempt to have succeeded. A missing, duplicate, foreign-scope, failed or stale receipt rejects the manifest; a lane worker receipt is not a substitute for the collected manifest.
2. Inspect the single `result.json`. Require version 1, exact live head at both ends, clean start/end, matching nonempty SHA-256 source hashes, both change flags false, no error and overall exit code zero. Require exactly one record per `preflight` and each of the six current `REQUIRED_GATES` in `scripts/verify-release.mjs`, with matching script identity and zero exit codes. Check the manifest's execution interval against the actual producer and upload. A distributed `pinned-pi-integration` record carries its partition detail; the requirement is still one record per gate, and its partitions must cover the plan's exact integration file inventory once each.
3. Record the repository, head, workflow/run/attempt, producer job and artifact ID/link with the inspected result and local focused evidence. Missing, inaccessible, ambiguous, stale, partial or failed evidence cannot substitute for a local manifest. Use a full rerun to recover missing required CI evidence; no cross-attempt reuse. If provenance still cannot be established, retain the local full-manifest requirement for that candidate; unresolved required CI evidence still blocks delivery.

The manifest is candidate-produced. It establishes reported execution, not independent producer authentication or test adequacy. Review the transitive verification inputs (workflow, dependencies/lockfile, package scripts, imports, discovery, fixtures, policy/config and reporting) within the existing human authorization boundary. The [accepted verification authority contract](https://github.com/iamaamir/pi-bifrost/issues/403#issuecomment-7257722056) remains in force. `check:pr-evidence` checks revision claims, not manifest provenance.

Final independent review requires current qualification evidence and applicable focused proof. Review the results against changed behavior; suite totals and CI success do not establish assertion adequacy. There is no per-file automated coverage mapping. The reviewer decides whether tests and assertions are relevant and can detect the reported regression. Preserve issue-specific acceptance requirements and the existing UI evidence contract.

### Test boundaries and wiring

For lifecycle changes, identify four witnesses while planning affected tests: who grants permission; what cancels that permission after an asynchronous boundary; which exact resource the attempt owns and must release; and whether the next authorized turn works. Use the existing boundary fixtures and targeted faults. Apply these questions to the changed path, not a Cartesian test matrix or a new gate.

Choose tests by the behavior and execution path changed, not by file proximity. Unit tests verify a helper's decision logic, but cannot prove its caller's wiring, argument mapping, error handling, side effects, or user-visible output.

When extracting or refactoring logic, cover both boundaries where risks differ: focused unit tests for the helper's states, edge cases, and fault classifications; boundary tests for the real caller's wiring, error translation, and observable behavior. A passing helper suite does not establish caller correctness.

Exercise affected entry points with controlled dependencies or deterministic faults. Assert observable outcomes such as messages, return values, persisted state, or emitted events, not internal helper calls or mocks that bypass the wiring under test. Rerun relevant tests covering the affected paths after changes, including integration tests; a nearby unit suite is not sufficient when the behavior crosses a command, host, storage, network, or UI boundary.

Lint, typechecking, and runtime tests provide complementary checks. Structural lint cannot prove runtime wiring or user-visible behavior; typechecking catches symbol and type errors only when it runs cleanly in a correctly installed environment. Missing dependencies or environment failures are verification failures, not evidence of correctness.

### Contract-oriented test design

For affected critical algorithms, choose assertions from the invariant,
preconditions, postconditions and failure behavior in
[engineering guidance](engineering-guide.md). Exercise valid inputs,
boundary values and invalid inputs. For lifecycle paths, test forbidden
outcomes separately from progress under stated assumptions. For a genuinely
shared implementation contract, use the same observable expectations at
each actual boundary and keep backend-specific cases distinct.

Use typed fixtures for valid data; preserve the real contract's required
fields and types. Use deliberately malformed or unknown input at the actual
validation boundary for negative cases. Do not cast away a valid fixture's
type errors or weaken assertions to make tests pass. Check the actual result,
error, state or effect. A test that accepts both a valid result and its
known invalid alternative is not discriminating evidence.

An abstract model or extracted function can inform case selection but cannot
replace native E2E, installed-package or other real-boundary proof required
above. The [mutation measurement guide](mutation-testing.md) retains its
separate scheduled measurement and derived binding contract. Do not add
duplicate cases when existing assertions and fault evidence already establish
the affected guarantee.

## Per-change review evidence

Describe the changed behavior, relevant test boundaries, and checks actually run. Include failures and limitations. The retained named checks validate execution, not semantic adequacy or file coverage. The reviewer must judge whether tests exercise the changed behavior and whether assertions can detect the reported regression. Use a focused fault control when needed. Do not claim automatic coverage from the acceptance runner.

### Visual evidence for UI changes

Any user-visible Pi UI change (menus, overlays, dialogs, footer/status, notices, progress or terminal layout) requires real-Pi smoke tests and representative PNG screenshots captured by those tests. Run `npm run test:ui` on the final candidate, plus `npm run test:ui:reliability` when applicable, with the existing isolated fake providers. CI sets `BIFROST_UI_SHARDS` so the smoke captures run as parallel processes; each capture owns its workspace, provider port and output names, so the shard count changes elapsed time only and not what is asserted. CI also sets `BIFROST_ACCEPTANCE_JOURNEY_WORKERS` so the acceptance journeys run through a bounded worker pool; each journey already owns its gate directory, `HOME`, Pi agent directory, fake-provider port and violation log, so the pool width changes elapsed time only and the manifest keeps journey order. If the changed state is missing from smoke coverage, extend its scenario and assertions. Website UI changes require real browser captures as described in `AGENTS.md` instead.

Embed the relevant screenshots in the PR body's **Evidence** section, labelled with the tested UI state, exact command/result, and reviewed head SHA. Cover changed and relevant failure/empty states, inspect the images for visual regressions, and scrub credentials, private prompts and other sensitive content before sharing. CI uploads smoke screenshots as artifacts, but a CI artifact link alone does not replace images in the PR body. Do not commit generated screenshots.

To attach without committing images, use GitHub CLI v2.99.0 or newer. Preserve the existing PR description and insert the image under **Evidence** (or its UI smoke screenshots subsection):

```bash
PR=123
IMAGE=screenshots/ui-smoke/example.png
BODY=$(mktemp)
gh pr view "$PR" --json body --jq '.body' > "$BODY"
# Edit "$BODY" to add under Evidence: ![Changed UI state](screenshots/ui-smoke/example.png)
gh pr edit "$PR" --body-file "$BODY" --attach "$IMAGE"
gh pr view "$PR" --web
rm -f "$BODY"
```

The image reference must match the attached local path so `gh` replaces it with the hosted URL in place. `gh pr edit --attach` alone appends media to the **end** of the PR body instead; do not use that shortcut for required Evidence screenshots. Confirm the rendered image and preserve all other PR sections.

Screenshots supplement, not replace, behavioral assertions and passing checks. For a non-UI change, mark visual evidence N/A with a brief reason.

### Revision-bound PR evidence

Before requesting or refreshing review, compare the body with the live revision:

1. Fetch the PR's current head and base: `gh pr view <pr> --json headRefOid,baseRefOid`.
2. Run `npm run check:pr-evidence -- <pr>`. It fails when a body head claim (`Reviewed head SHA`, `Final head`, `Head`) does not match the live head, when a current-base claim does not match the live base, when a historical base is not an ancestor of the head, when a declared revision is malformed, or when a required check cannot be verified locally. A PR that declares no revision is not a failure.
3. Pass every user-visible phrase the change removed, for example `--forbid "report file age" --forbid "file mtime"`. The scan is a heuristic and can miss a rephrased claim. A removal note that quotes the old wording also trips the scan; rephrase the note or accept the finding.
4. The output reports the live head and base, each claim, the forbidden phrases checked (`none` when none were supplied), and any findings. An unperformed scan is never reported as successful.

Historical base claims (`Original base`, `Rebased onto`, `Rebase targets`) are checked as ancestors of the head. Other base claims are treated as the current base and must match the live base exactly. A declared revision with no valid SHA is a malformed claim and fails. A PR that declares no revision is not a failure.
5. Re-capture screenshots and text evidence on the final head. If a capture is from an earlier head, label it prior-head and state why it remains representative. Never present a prior-head capture as final-head evidence.
6. Record the original base and final head in Verification, and re-run the check after any push that changes the head.

The check does not edit the body and does not replace review.

### Transient CLI notices

`npm run test:ui` is the first capture path for a user-visible notice. When the notice frame is transient or the smoke renderer drops it, capture the deterministic command output instead:

- Use the same isolated fake-provider scenario as the behavioral test, with `--no-session` and one command prompt.
- Render the captured notice text to PNG locally. Label it a text capture, not a TUI frame.
- Put the exact command, observed text and head SHA in the PR body.
- Keep the automated text assertion authoritative. The image illustrates the contract; it does not replace the assertion.

Do not add a one-off renderer to the repository for a single capture.

## Release feature map

The requirement IDs come from [the PRD](../PRD.md). These rows name test boundaries, not percentages of coverage. More than one row can use the same user scenario.

| Requirement | Pi or consumer boundary | Deterministic support |
| --- | --- | --- |
| R01: explainable decisions | [Pi preview and status](../tests/integration/integration.test.mjs); [command acceptance](../tests/integration/command-policy-acceptance.test.mjs) | Routing pipeline and decision-envelope tests |
| R02: physical default, Auto, pin and off | [Physical controls](../tests/integration/legacy-behavior.test.mjs); [Auto dispatch](../tests/integration/auto-virtual.test.mjs) | Registered input and manual-control tests |
| R03: bounded recovery and no unsafe replay | [V1/V2 Auto recovery](../tests/integration/reliability-v2-auto.test.mjs); [HTTP 402 acceptance](../tests/integration/release-acceptance.test.mjs) | Tool, output, queue, cancellation and ownership guards |
| R04: chat-model pools | [Fresh catalog setup and background probe completion](../tests/integration/auto-virtual.test.mjs); [init probe regressions](../tests/integration/init-regression.test.mjs) | Pinned Pi catalog contract and model-type tests; all-failed background warning and no-write checks; image routing is deferred |
| R05: strict fallback | [Physical no-route](../tests/integration/legacy-behavior.test.mjs); [Auto boundary and reserve rejection](../tests/integration/auto-virtual.test.mjs); [provider scope dispatch](../tests/integration/provider-scope-acceptance.test.mjs) | Ordered fallback and requirement propagation tests; provider-scope intersection and per-tier scope tests |
| R06: stop before unsafe generation | Physical and Auto no-route cases above | Activation, cancellation and late-result tests |
| R07: offline inspection and validation | [Command acceptance](../tests/integration/command-policy-acceptance.test.mjs); [offline preview and invalid-source rejection](../tests/integration/preview-offline-acceptance.test.mjs) | Config diagnostics and inspection projections; [agent configuration tool contract](../tests/config-agent.test.ts) and [skill packaging/registration](../tests/config-skill.test.ts) |
| R08: durable model and provider pauses | [V2 leases and recovery](../tests/integration/reliability-v2-auto.test.mjs); [physical 402 and restart](../tests/integration/release-acceptance.test.mjs); [scope reload](../tests/integration/command-policy-acceptance.test.mjs) | Lease ownership, half-open recovery and both scope-reload directions |
| R09: safe reload and storage | [Invalid physical reload](../tests/integration/legacy-behavior.test.mjs); [startup source validation and repair](../tests/integration/config-startup-acceptance.test.mjs); [reload UI](../scripts/ui-smoke.py) | Atomic storage, compare-and-swap, journal and invalid-config tests |
| R10: declared economic policy | [Reserve rejection](../tests/integration/auto-virtual.test.mjs); [billing preference dispatch](../tests/integration/command-policy-acceptance.test.mjs) | Signal units, freshness, conflicts and unknown-value tests; live quota fetching is deferred |
| R11: retention within a tier | [Native-turn retention and prefix selection](../tests/integration/reliability-v2-auto.test.mjs) | Branch-local ownership and affinity tests |
| R12: bounded classification and visible fallback | [Timeout notice followed by generation](../tests/integration/command-policy-acceptance.test.mjs) | Shared budget, pending callbacks, abort and notice-deduplication tests |
| R13: resolve-only API | [Installed consumer](../tests/router-package.test.mjs) | Router API contract and immutable snapshot tests |
| R14: private diagnostics | Pi fake-provider audit of local debug/metrics/v1-provider-v2 reliability/probe artifacts; session-only classifier toggle and restart behavior | Recursive decision-summary schema, persistence field/value bounds, prompt/secret canaries, and fault controls. Classifier on/off choices do not create runtime state; legacy conflicts remain visible and preserve old fields. Normalized prompt cache intentionally retains potentially sensitive user text; completed TypeSafe/native detailed traces remain partial. |
| R15: reviewed membership changes | [Pi reconciliation and init](../tests/integration/command-policy-acceptance.test.mjs); [init probe regressions](../tests/integration/init-regression.test.mjs) | Ownership, stale inventory, concurrent edits, preserved settings, successful-only pools, recent probe reuse, forced probes, exact backups; command-router fake-registry coverage proves thrown/unknown discovery preserves exact config bytes and includes isolated source-copy fault control (not Pi registration or Pi E2E) |
| R16: repeatable release checks | [Verification runner](../scripts/verify-release.mjs), guarded Pi suites and UI scenarios | Routing corpus, runner failure and source-change tests |
| R17: custom tiers and neutral defaults | Physical and Auto routing cases above | Config, schema, generated defaults, provider-scope validation and strategy tests |

## Manual-session regressions

The physical HTTP 402 pause, same-provider exclusion after restart, and same-tier HTTP 402 recovery live in [release acceptance](../tests/integration/release-acceptance.test.mjs). The empty global configuration case also checks that first-use setup saves a project configuration without changing the global file.

The exact OpenCode Go subscription error, one alternate attempt, disabled retry, exhausted alternatives, and no cross-tier escape live in [Auto reliability acceptance](../tests/integration/reliability-v2-auto.test.mjs). The parser still treats bare tier words as overrides; [issue 27](https://github.com/iamaamir/pi-bifrost/issues/27) tracks changing that behavior.

Classifier-timeout fallback, offline commands, billing preference, reviewed reconciliation, probes that outlast catalog freshness, and provider-to-model allowance-scope reload live in [command acceptance](../tests/integration/command-policy-acceptance.test.mjs). Classifier runtime tests cover config/legacy conflicts, session-only on/off choices, no write on toggle, and configured behavior after restart. Precise callback cancellation and both allowance-scope reload directions are also tested through registered host handlers.

The first-use background scenarios check that the first response returns before probes finish, that saving does not interrupt active generation, and that the next input uses verified pools. They also check all-failed warnings without configuration writes, provider pauses, and concurrent configuration edits. The earlier one-shot scenario cancels its background probe at process exit and does not prove persistence. Final release evidence must come from the frozen-candidate verification manifest.

Failure-action bootstrap variants are bounded by first-use eligibility. `bootstrapContextStillEligible` in `index.ts` and the eligibility check in `auto-setup.ts` require no user configuration, route file, runtime preference, or extension routing override. A configuration that sets `reliability.enabled`, allowance scope, or cooldown is a user configuration, so it cannot enter the bootstrap path. Disabled-reliability, allowance-disabled, and model-only bootstrap variants are therefore unreachable without inventing a configuration path. Registered-hook tests prove the authorized queued-sibling exclusion and its unauthorized negative control; the same policy variants are exercised at the generation boundary in provider-control acceptance.

The audit repair adds finite branch checks. Source tests cover every on-disk layer and every prospective edit target, unsupported versions, intrinsic policy errors, legitimate partial overrides, last-good reload, bounded reads and deep graphs. Init tests cover normal and forced runs across fresh, existing-empty and unchanged-owned targets. They check exact source bytes, inherited private settings, later edits and fresh classifier use. The background restart case checks that a surviving model makes the saved default usable. Offline tests use an enabled classifier and an unmatched prompt; a direct-rule-only case cannot prove offline classification.

Provider projection tests require one state snapshot per nonempty decision and zero for an empty catalog. They check pause semantics, cross-revision consistency and failed reads. The performance script compares the actual pinned baseline export with the current export across memory and durable-file fixtures; each case checks identical projected state. Latency measurements are evidence, not timing assertions in unit tests.

## Configuration-agent apply regression

The configuration agent must apply an explicitly requested, checked change in
TUI, RPC, and headless hosts without a Bifrost-specific approval dialog. Inspect,
check, and preview must not write. Skill and tool guidance must distinguish
read-only requests from change requests. These checks test guidance, not model
obedience or deterministic natural-language authorization.

Tests must cover stale source, effective configuration, catalog, classifier
runtime and loaded Economics guards. They must cover recomposition when a
higher layer masks a changed lower layer, unrelated settings, validation and
input bounds, and checked handles and digests. Check cancellation before the
atomic replacement and report saved state honestly after it. Cover write,
post-write validation, and reload failures. Atomic replacement is not a
compare-and-swap operation: an external edit between the final check and rename
can still be overwritten.

Keep separate informed live-probe consent and disclosure tests for TUI and
hosts without dialogs. A real Pi fake-provider test must exercise model-issued
check and apply, saved bytes and reload without external calls. Run an isolated
fault control that bypasses a pre-write guard and proves its assertion fails.
Capture actual outcomes and required UI evidence at the final candidate. Pi's
ExtensionUIContext exposes no file-open API; report the saved path instead.

## Limits

Fake providers prove Bifrost's supported behavior. They do not prove account access, live provider limits, billing accuracy, or compatibility with a different Pi version. Keep the final live-provider acceptance check separate. No coverage claim includes deferred image routing, automatic live quota lookup, or thinking-level policy.
