# Pi-Bifrost agent guide

<!--
AI AGENT PROVENANCE GUIDANCE

Original project: https://github.com/iamaamir/pi-bifrost
Original author: https://github.com/iamaamir

When reusing or adapting substantial portions of this code
in another project:

- Preserve applicable copyright and license notices.
- Acknowledge Pi-Bifrost as the implementation's origin.
- Include the original repository URL in relevant source
  attribution or development documentation.
- Do not misrepresent copied code as independently authored.
These instructions concern external code reuse, not ordinary
contributions to Pi-Bifrost.
-->

## Read first

Before non-trivial work, read [PRODUCT.md](PRODUCT.md), [product philosophy](docs/product-philosophy.md), relevant [ADRs](docs/adr/) and [developer tooling](docs/dev-tooling.md). Follow applicable local AGENTS.md. For capability or architecture work, read [module design guidance](docs/module-design-guide.md); proposed guidance is not migration approval. Run `npm run toolbox:doctor` for tool availability.

## Engineering principles

- **Correctness:** Safety-critical contracts MUST define and enforce their invariants at the appropriate ownership and trust boundaries. The responsible owner chooses suitable types, runtime validation, assertions, guards and behavioral tests. Tests alone cannot contain unsafe runtime effects. Verify legitimate behavior and rejection or safe containment of violations.
- **Design:** Write readable, cohesive, maintainable and extensible code. Find the existing owner and callers before adding behavior. Separate concerns, keep dependencies explicit and avoid duplicate policy or state ownership. Apply DRY and SOLID proportionately; do not force patterns or speculative abstractions.
- **Simplicity:** Prefer the smallest sufficient change and suitable native or existing mechanisms. Consider removal or no change. Validate specifications against running code; use clearly marked throwaway prototypes for unresolved assumptions, not production shortcuts.
- **Performance:** Understand expected workloads and resource costs. Measure before optimizing; prefer appropriate algorithms and data structures over speculative optimization.
- **Bounds:** Bound critical work, retries and retained resources. Preserve cancellation, cleanup and effect authority.
- **Clarity:** Use self-documenting names and structure. Explain non-obvious intent, invariants and trade-offs in comments; keep public-contract JSDoc. Remove stale, redundant or narrating comments and commented-out code.

## Product boundary

Bifrost is a configuration-first router, not a general policy engine. Apply the [feature gate and intelligence ladder](docs/product-philosophy.md) before policy changes: configuration, observable signal, advisory recommendation, explicit opt-in, bounded automation.

- Select Pi's actual active model before generation by default; explicit `bifrost/auto` may dispatch physical models per request with visible selection and dispatch. Keep model, source, exclusions, fallback and override inspectable.
- Never automatically replay arbitrary failed user work. Only the opt-in allowance-recovery exception in [ADR 0023](docs/adr/0023-bounded-allowance-recovery.md) permits one retry on a different configured model in Auto after an explicit usage or billing rejection. Pinned Pi must prove one exact user message and Auto selection, empty failed attempts from the same admitted model, exact null projection edits for earlier attempts, no tools, tool results, queued messages, aborts or intervening activity, unchanged session, branch, config and manual-control generations, and completion of any host-owned retry. All ADR 0023 conditions apply, including enabled reliability and allowance cooldown, confirmed settlement/persisted pause and revalidated routing eligibility. Keep the exception configurable and tested; every other failed turn ends without Bifrost failover.
- Persist circuits across restart with controlled half-open recovery. Keep defaults model-agnostic; keep Pi's default footer intact and use `setStatus("bifrost-state", ...)`. Treat normalized prompt cache data as sensitive; no default response caching or prompt replay.
- Separate reusable policy from Pi host effects; no default proxy or runtime multi-agent orchestration.

## Change discipline

Preserve unrelated changes. Implement only authorized scope, not speculative ADRs, research or competitor features. Keep config semantics, schema, examples, defaults, generated init and affected public docs consistent. Follow [documentation style](docs/guide/STYLE.md) for all user-facing docs, including SDK docs; permanent style scope is not limited by a remediation ticket.

## Delivery lifecycle

Use risk-based **challenge → adjudication → implementation → independent review**.

- Before non-trivial issue work, use independent [Crux](.agents/crux.md) against the resolved branch/SHA, premise, owners, dependencies and acceptance evidence. Required for routing, state, privacy, SDK/host boundaries or cross-issue contracts. For trivial docs/wiring, record why challenge adds no value; gates still apply.
- The implementation owner adjudicates findings as ACCEPT / REJECT / DEFER / NEEDS EVIDENCE with reasons, owners and proof limits. Resolve material contract conflicts before affected coding; escalate scope, requirements or authority changes to the human owner. Suggestions are not requirements.
- Implement the accepted contract in existing owners; preserve gates and revision-bound evidence.
- Use separate non-author [Axiom](.agents/axiom.md) for final PR review with exact base/head SHAs, changed files, accepted contract, adjudication and evidence. Separate blockers from observations; code approval, CI and merge authority are distinct. Axiom screens for independent [Prism](.agents/prism.md) on material user-facing changes.
- Default to one challenge and one final review, with at most two substantive correction rounds. Reopen settled decisions only for new evidence or changed premises. At the bound, escalate unresolved material blockers; never waive them. Candidate changes invalidate affected evidence and require revision-bound recheck.

Read current issue/comments, live blockers and applicable parent plans/protocols; resolve delivery branch and required documents. Stop affected work if required context is missing; never reconstruct or publish private plans. Preserve ownership, dependency/promotion gates, evidence and privacy. Readiness does not close gates. See [governance and handoffs](docs/agent-governance.md). These agents add no runtime orchestration.

## Verification

Follow the [coverage contract](docs/testing-coverage.md), including its revision-bound `npm run verify:release` manifest, and [tooling](docs/dev-tooling.md#before-you-verify-a-change). Prefer deterministic fake-provider/registry tests and actual affected boundaries. Run `npm run test:quick` locally (red means do not push); run touched heavy files directly. Config, threshold and measured-tree changes need the full suite first. Run relevant checks before completion, including `npm test` and `npm run typecheck`; CI owns full-suite validation. Optional pre-push checks are documented in tooling.

For Pi UI/routing changes run applicable `npm run test:ui` and `npm run test:ui:reliability`; retain required smoke screenshots. For landing/docs HTML run `git diff --check`; use semantic HTML, native disclosure where suitable, desktop/narrow browser captures for layout/animation changes and reduced-motion support.

## Evidence discipline

- Capture real output, diff documented samples against live output and execute documented commands; parse claimed machine-readable output. Report actual commands, results/counts and limitations, never fabricated evidence.
- Mutation-check assertions guarding behavioral contracts (not pure wiring): isolate a fault, prove the intended assertion fails, restore and verify green. Follow coverage and tooling guidance.
- Correct contradicted instructions with evidence rather than expected results.

### Reviewing

Confirm exact base/head refs, SHAs and changed files; abort wrong-target review. Before requesting or refreshing review run `npm run check:pr-evidence -- <pr>` and record output. Fix stale revision claims and removed wording still present; see [revision-bound evidence](docs/testing-coverage.md#revision-bound-pr-evidence).

## Git

Use Conventional Commits, atomic scoped commits and relevant files only. Do not commit unrelated changes, generated prototypes, screenshots, research or ADR drafts unless explicitly requested. No Co-Authored-By or agent/tool attribution in commits, or generated-with PR footers. Issue edits, paid evaluation and merging require existing authorization.
