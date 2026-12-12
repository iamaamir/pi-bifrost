# Affinity module — proposed delivery contract

**Status: revised after independent Crux challenge; targeted readiness recheck pending.**

Baseline: `b5dc9c27780cf2d6025d5018cbcde2e4f270fa57` on main. Owner authorized focused affinity modularization after reviewing [PR #542](https://github.com/iamaamir/pi-bifrost/pull/542). This plan is not a readiness verdict or verification evidence.

## Problem

PR #542 changes 24 files for a mode rename. Some changes to documentation, public schema and tests are necessary. The production concern is repeated interpretation of the mode and split ownership of retention policy.

| Current source | Responsibility |
| --- | --- |
| `affinity.ts` | Mode type, Pi defaults, bounded observation/anchor validation, evidence projection |
| `routing.ts` | Final pool composition, observation error handling, retention choice and result application |
| `config.ts`, `auto-setup.ts` | Config type, mode validation, init projection |
| `router.ts` | SDK snapshot boundary and mode admission |
| `index.ts` | Pi store activation, physical-surface restriction, dispatch proof/lifecycle |
| `runtime-affinity.ts` | Branch-local success proof and in-memory anchor store |
| `config-agent.ts`, diagnostics, schema | Configuration and evidence presentation |

## Proposed ownership

Extract a cohesive `modules/affinity/` capability. Do not just relocate files.

- Own mode names, accepted aliases, domain settings and semantic validation at the affinity boundary. Consumers use domain-owned behavioral operations rather than interpreting any raw mode or repeating combinations of mode checks. Keep structural schema and configuration composition with their existing owners; enforce agreement with the domain contract.
- Own observation, applicability, retention choice and affinity decision evidence. Receive the already-resolved final pool, strategy winner, caller-supplied anchor, target origin and clock. Return the selected identity and observation; keep pool composition, candidate object identity, fallback, strategy execution, and result application with the resolver.
- Keep Pi defaults, physical-surface support, dispatch proof, branch/session lifecycle and reset authority at the Pi boundary. A thin affinity-specific host adapter may provide that behavior; it must not enter the resolve-only SDK graph. Leave `runtime-affinity.ts` and its lifecycle ownership unchanged unless a demonstrated dependency requires an edit. Do not move state into the SDK.
- Keep diagnostic rendering and command execution with their owners. Domain facts come from affinity, not duplicated policy.
- Provide module README, AGENTS.md and colocated independent contract tests. Keep system-owned integration, package, native Pi and lifecycle tests at their existing boundaries. No new barrel, package, dependency, framework, registry or generic configuration system.

```mermaid
flowchart TD
    C[Config and SDK snapshot validation] --> A[Affinity domain contract]
    H[Pi host adapter and anchor lifecycle] --> A
    R[Resolver: final pool and strategy winner] --> A
    A -->|Selection identity and observation| R
    R --> D[Decision and diagnostics]
    H -->|Caller-owned proven anchor| R
```

## Preserve behavior

- Auto default remains retention; physical and detached SDK defaults remain off. Explicit off/observe and all existing input validation remain unchanged during extraction.
- Evaluate fresh automatic turns against the final pool after hard exclusions, billing preference and Dimout (ADR 0031). Preserve fallback-tier handling and overlapping tier membership; never pin a tier or session.
- Explicit targets, direct routing, continuation, retry, pin and recovery retain their existing authority. Preserve proven native alternate promotion and cancellation, reload, fork, stale or ambiguous dispatch rejection. No new retry authority (ADR 0030).
- Preserve candidate order, strategy RNG count, no-winner behavior, observation status, error handling, bounded input validation, same-provider advisory, evidence shapes, schema/version behavior and supported public imports. No cache savings claim.
- Preserve SDK effects and host-neutral import isolation. SDK architecture changes, new public APIs and broader configuration lifecycle work (#433) are out of scope. ADR 0019 session-sticky proposal remains unimplemented.

## Delivery sequence

1. Obtain independent Crux challenge on the exact baseline and adjudicate material findings. Compare no change, file relocation only, and a minimal behavior-owning module. Confirm boundary and any compatibility requirements before implementation.
2. Establish named test inventory, import/export reachability and quality/mutation/distribution coverage. Extract with existing mode names and preserve every observable behavior. Record the actual changed paths and verification evidence.
3. Introduce `sticky` as preferred mode and Auto default, accepting `retain-within-tier` as a legacy alias. Preserve explicit legacy diagnostic spelling unless separately adjudicated. Document the default output spelling change and test both names. Keep rename in a separate commit after the extraction; measure its production change surface against #542. Do not add a new session routing mode.
4. Qualify and obtain independent Axiom review plus Prism if required. Only supersede #542 after the replacement is accepted; do not merge or close it prematurely.

## Acceptance evidence

- [ ] Inventory every policy consumer, including config-agent/init, SDK admission, Pi activation, physical restriction, diagnostics, and schema. No scattered executable comparisons of raw retention names outside the owning contract; schema, tests and documentation are legitimate exceptions. Distinguish necessary consumer-specific composition from policy duplication.
- [ ] Direct contract tests for all modes, malformed modes/anchors, future anchors, missing/empty pool, no strategy winner, nonautomatic origin, same-provider advisory and retained/nonretained selection. Preserve exact selection, observation, ordering and RNG behavior.
- [ ] Existing routing, Dimout/billing/reserve/fallback, SDK parity and native Pi E2E acceptance. Preserve branch/reload lifecycle, explicit overrides, retries and recovery evidence. Add discriminating fault controls where contracts moved.
- [ ] Named test inventory parity and discovery; module-owned tests run in quick/full intended suites. Verify actual quality, dependency, mutation binding and build/package coverage after relocation; no gate weakening or silent omissions.
- [ ] Verify installed SDK without Pi dependencies and native Pi package loading. Assess public subpaths/declarations; preserve compatibility.
- [ ] Record exact commands, real results and revision-bound receipts. Run toolbox doctor, quick and affected checks, full/local and hosted qualification as required by repository policy. Compare exact-head and proposed-merge evidence, run check:pr-evidence before final review.
- [ ] Report rename-specific production files before/after extraction and justify any consumer edits. Success is reduced policy knowledge, not an arbitrary file count.

No production implementation or executable verification has been performed for the extraction or rename. The independent planning review is recorded below. No gate is waived.

## Crux adjudication — correction round 1

Review: [CRUX543-01 through 04](https://github.com/iamaamir/pi-bifrost/pull/543#issuecomment-7590540525), bound to base `b5dc9c27780cf2d6025d5018cbcde2e4f270fa57` and original plan `778404d2ab9a28dab387c779f0e28aa2ea1757af`. Implementation owner accepts the four P1 findings; these corrections narrow the contract, not grant new authority. Independent targeted readiness recheck remains necessary.

### CRUX543-01 — ACCEPT: one interpretation owner

Owner: affinity domain for semantic facts; current consumers retain composition and effect authority. Rationale: a predicate for only the retention spelling still distributes policy.

| Consumer | Domain operation / consumer responsibility |
| --- | --- |
| config.ts | Domain mode/settings validation; config retains schema-version gating, issue codes and merge |
| auto-setup.ts | Domain mode validation; bootstrap retains projection and original serialized spelling |
| router.ts | Domain anchor/observation admission semantics; SDK retains own-data validation, snapshot admission and error translation |
| routing.ts | Domain observation and retention choice; resolver retains pool composition, strategy and candidate application |
| index.ts | Domain anchor-use and retention semantics at store activation, Auto activation and physical restriction; Pi retains defaults, surface policy, proof, generation and lifecycle |
| config-agent.ts and diagnostics | Consume effective mode/source and evidence; retain presentation ownership; avoid independently hard-coding the default in executable policy |

Use direct types and functions; the table describes operations, not a mandatory API count. One mode contract owns validity, observation/anchor use and retention meaning. No separate canonical enum, raw-mode comparisons or repeated semantic boolean composition outside the relevant owner. Preserve explicitly authored values and diagnostic spelling. Stage B target: zero rename-specific policy edits in routing.ts, router.ts, config.ts, auto-setup.ts or index.ts lifecycle wiring. Only mode contract and Pi default/display owner should require executable policy changes; legitimate schema/docs/tests and presentation edits are separate. Explain and count exceptions. Proof remains pending until actual separate diffs and tests exist.

### CRUX543-02 — ACCEPT: exact equivalence

Owner: affinity domain for bounded evaluation; resolver and SDK/Pi boundaries for application and trust. Rationale: preserve current behavior, not merely the returned top-level selected model.

- Resolver identifies the actual winning attempted/fallback pool and passes final ordered candidates and the existing strategy winner, origin, anchor and captured time. Preserve hard eligibility → billing → Dimout → strategy → affinity. No additional strategy evaluation, draws or candidate reordering.
- A retained selection requires an existing winner and an anchor in that final pool. When winner already equals anchor, report strategy, not retained_anchor. No winner means no new selection. For changed selection, resolver maps the returned key to the original eligible candidate object and updates both resolution.selected and actual targetPool.selected; selectedTier stays unchanged.
- Absent mode/context and off without source omit observation; off with source reports not_applicable. Nonautomatic observation short-circuits as today. Pi resolver translates invalid observation to not_applicable without changing strategy. SDK creation separately retains strict own-data snapshot validation, including malformed/future anchors even for nonautomatic origin, before any classifier invocation. Do not weaken either boundary.
- Compare exact output for absent/off/observe/retention, same winner, no winner, duplicate/oversize/invalid pool, malformed/future anchor, explicit/nonautomatic origin, fallback and overlapping tiers. Real-path faults must detect final-pool bypass (hard/billing/Dimout), missing targetPool update, no-winner retention and SDK invalid-anchor admission before classification.

Acceptance: no changed result/effect in Stage A; applicable controls must fail on isolated faults and pass after restoration. Source inspection is not execution evidence.

### CRUX543-03 — ACCEPT: compatibility and host isolation

Owner: packaging/SDK and Pi integration owners. Rationale: moving source does not justify breaking installed paths or sharing lifecycle authority. Preserve existing reachable affinity paths and exported types, including config.AffinityConfig; no intentional breaking path changes. Before relocation, inventory shipped root/wildcard paths, actual tarball and compiled JS/declaration imports. Prefer retaining existing root behavior-owning host entry as appropriate; use a narrow existing-path compatibility bridge only if necessary, not a new aggregation barrel. Any proposed removal or expansion of supported public paths requires owner decision first. Do not change the package wildcard policy in this PR.

Keep Pi defaults, physical restriction, implicit clock-based inspect presentation, dispatch proof, anchor store and reset authority out of the domain decision path; keep runtime-affinity.ts unchanged absent demonstrated necessity. Preserve native receipts and alternate promotion, reload, fork and cancellation behavior. Verify installed existing imports, standalone router JS and declarations without Pi, native packaged Pi loading and transitive SDK isolation from host lifecycle/store, credential/network and persistence effects. Actual distribution inventory and witnesses pending.

### CRUX543-04 — ACCEPT: measurement and comparison integrity

Owner: implementation owner and existing verification tooling. Rationale: moving a measured branch out of routing.ts must not silently remove mutation coverage.

- Before extraction, record named test inventory and existing target/direct-consumer mutation bindings. Preserve moved retention coverage via the existing capability descriptor mechanism; no new gate, threshold reduction, weakened detector or silent population loss. Place module tests directly under modules/affinity/tests/ (one level). Verify quick/full discovery and package, AST, dependency, coverage and mutation scope; if shared discovery/verification changes, require clean full local release verification per coverage contract.
- Qualify eligible/excluded anchors, alias activation and affected alternate success/failed or cancelled promotion paths with discriminating faults. Native fake-provider Pi E2E covers omitted Auto mode and both explicit names, physical rejection with zero dispatch, explicit tier/model, continuation, fork/reload and affected retry/Dimout authority. Check request identity, state, diagnostic spelling and zero forbidden outbound requests. Keep legacy fixtures and acceptance IDs.
- Investigate #542's [failed integration receipt](https://github.com/iamaamir/pi-bifrost/actions/runs/48563229009/artifacts/16414376893), job 149211439242, before replacement qualification. Identify named failures and their actual causes or document a blocked receipt with reproducible baseline/replacement investigation. Do not attribute failures to the rename without evidence. The planning-only #543 CI result is not extraction evidence.
- Run applicable local checks, exact-head and proposed-merge CI, revision-bound evidence checker, independent Axiom and Stage B Prism (observable default diagnostic and physical rejection copy changes).

Acceptance: named before/after test and mutation binding parity, real failure investigation, raw execution evidence and current review verdicts. No tests or receipt audit claimed by this adjudication.

### Sequencing and stop condition

Stage A preserves existing modes, defaults, serialization, diagnostic strings and all behavior. Stage B is a separate commit after Stage A parity: introduce sticky, preserve legacy spelling in explicit configurations and output, document new Auto default output and physical error copy, verify both names and measure policy locality. Keep #542 open until replacement acceptance. No SDK expansion, lifecycle rewrite, session-sticky routing or merge. Obtain targeted Crux readiness recheck of these four corrections before production work; unresolved contract blockers stop the affected work.
