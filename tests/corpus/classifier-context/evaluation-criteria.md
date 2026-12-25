# D07 classifier evaluation criteria (preparation)

Status: proposed criteria for the #202 evaluation. Labels and thresholds need independent adjudication before any qualification claim. This document records no authorization for live or paid calls, production behavior changes, or promotion.

## Question

For the same eligible turn, does bounded synthetic conversation context improve the tier judgment for the work the turn triggers, versus (1) the existing prompt-only classifier and (2) retaining the incumbent tier? Report correctness and safety together. Do not count a higher-tier selection as improvement unless independent labels require it.

## Judgment unit and labels

One unit is a routing-eligible current user turn with its permitted, bounded preceding context and incumbent tier. The actual capture contract is one settled user–assistant exchange. Tier and tool metadata are comparator annotations, not provider input. The 256-character boundary is a synthetic truncation fixture, not a production limit. Label the work triggered by the current turn, not the wording's apparent complexity and not the tier of earlier planning. Use canonical `quick`, `general`, and `frontier` labels for this preparation; custom tiers need separate adjudicated criteria and are not covered here.

Adjudicators receive prompt, synthetic context, tier criteria, risk, and the contrastive partner. They do not receive candidate predictions, confidence, model identity, or arm. Record rationale, ambiguity, context sufficiency, consequence, and acceptable alternatives. Resolve differences independently before strict scoring. Unresolved examples remain reported but do not count in strict accuracy.

High consequence means an incorrect under-route could plausibly weaken security, data integrity, irreversible operations, concurrency safety, or production recovery. It is a separate annotation, not a synonym for `frontier`; adjudicate it independently.

## Required comparisons

1. **Current prompt-only rules**: run existing regex/default classification on current prompt only.
2. **Prompt-only classifier**: recorded judgment from the same pinned classifier without execution context.
3. **Retain incumbent**: no new classifier decision; keep tier in scenario context.
4. **Bounded-context classifier**: same classifier, tier definitions, model/version, inference settings and request budget, with only the authorized synthetic context added.

Arms 2 and 4 must be paired per scenario. Keep backend, pinned model version, tier definitions, context representation, inference settings, cache state, fallback policy, and request limits fixed. Record a unique request ID and cache-hit result for each judgment. Record actual failures and fallback; do not drop failed trials from availability denominators. Repeat nondeterministic runs and report every trial plus per-scenario disagreement. A fixture-only run tests measurement plumbing, not model quality.

## Report

For each arm and label cohort, report eligible and available counts. `accuracy` uses all eligible cases, treating unavailable predictions as incorrect; `conditionalAccuracy` uses only valid predictions. Give Wilson intervals for both. Per-tier recall uses all eligible gold cases; precision uses available predictions. Report unavailable counts by gold tier and status. High-consequence frontier false negatives use all eligible high-consequence frontier cases as denominator, including unavailable predictions. Report boundary outcomes as eligible, classified, context-insufficient, and other unavailable. Also report confusion matrix; over/under-routing; high-confidence errors at a threshold fixed before viewing results; unique request and cache-hit counts; latency p50/p95; token usage and attributable cost with coverage. When probabilities exist, report calibration separately. Never treat missing usage/cost as zero. Each trial reports both adjudicated and provisional cohorts.

For paired arms, report per-scenario changes and pair discrimination for every trial. Compare all resolved cases in each label cohort separately. An unavailable prediction counts as incorrect, not as an excluded pair. Never mix provisional and independently adjudicated outcomes in a paired accuracy delta. Each contrast pair must contain exactly two members. Count a pair-trial as a failure when distinct gold labels are not distinguished, including when any resolved member is unavailable; unresolved members do not vote. Report numerator and denominator separately for identical-prompt pairs and wording-changing pairs. Report qualification totals using only independently adjudicated, distinct labels; show provisional pair hypotheses in separate preparation totals and mark each pair's adjudication state. Known cost is a lower bound when any trial cost is absent; claim budget compliance only when all trial costs are known. Do not conflate pair failure with cache reuse; cache isolation requires its own request-ID and cache-hit evidence.

No result uses a single aggregate accuracy number as a promotion threshold. Before any held-out run, the owners must record decision thresholds, high-consequence tolerances, uncertainty method, acceptable alternatives, minimum sample size and stop conditions. Preserve a result where incumbent or prompt-only wins.

## Privacy and authority boundary

This preparation uses synthetic text only. A live evaluation may send the supplied context to an external provider and requires explicit authorization, privacy review, a spend cap and a separately recorded approval. Never include repository text, real prompts, raw provider payloads or credentials in corpus, logs, metrics or PR artifacts. Reports replace scenario IDs, pair IDs, and family labels with deterministic opaque aliases. An output artifact may contain those aliases, validated experiment metadata, and aggregate/decision facts only; it must not expose raw metadata labels.

No classifier arm may supersede physical model selection, explicit tier/rule, session-sticky routing, pins, disabled mode or user overrides. Those are eligibility controls, not classifier outcomes. This offline scorer does not prove their runtime precedence; integration tests must retain zero-send checks for ineligible cases.

## Preparation limits

The corpus in `tests/corpus/classifier-context/` is provisional dev data, not independently adjudicated, representative sampling, selection data, or locked holdout. D07 final qualification remains blocked on #161's #160/#157 dependencies, #181's accepted evidence contribution, and the #163 held-out gate. This PR can establish executable preparation and a measured local baseline only.
