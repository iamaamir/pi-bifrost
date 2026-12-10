# Affinity module — proposed delivery contract

**Status: proposed; independent Crux challenge and adjudication required before implementation.**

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

- Own mode names, accepted aliases, domain settings and semantic validation at the affinity boundary. Consumers use behavioral operations instead of comparing retention mode strings. Keep structural schema and configuration composition with their existing owners; enforce agreement with the domain contract.
- Own observation, applicability, retention choice and affinity decision evidence. Receive the already-resolved final pool, strategy winner, caller-supplied anchor, target origin and clock. Return the selected identity and observation; keep pool composition, candidate object identity, fallback, strategy execution, and result application with the resolver.
- Keep Pi defaults, physical-surface support, dispatch proof, branch/session lifecycle and reset authority at the Pi boundary. A thin affinity-specific host adapter may provide that behavior; it must not enter the resolve-only SDK graph. Evaluate whether existing runtime-affinity storage is best left at the host boundary or moved to an affinity-specific Pi location. Do not move state into the SDK.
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

No source implementation, executable verification or independent review has been performed in this planning PR. No gate is waived.