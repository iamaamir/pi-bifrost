# Conversation-context classification evaluation (D07 preparation)

This synthetic, development-only corpus supports D07 preparation for #202. It compares the current prompt-only regex/default decision and retaining the incumbent tier against recorded prompt-only and bounded-context classifier judgments. It does not call a provider or change routing. It reuses `baselineTier` from the #181 Jev harness; separate paired records are needed because context contrast pairs intentionally repeat current prompt text.

The main corpus contains 22 provisional contextual examples in the `dev` split. A separate four-row synthetic single-turn control corpus is also development-only. This focused supplement does not claim to satisfy all #181 corpus families, custom-tier or backend-policy coverage, or replace `tests/corpus/jev/`. Labels are explicit hypotheses, not independently adjudicated outcomes. The corpus is not selection data or a locked holdout. No result from it qualifies D07 or authorizes #202 promotion. #161 remains blocked by #160 and #157; final D07 qualification also needs #181 evidence and the #163 gate.

Rows contain synthetic prompt/context text, a gold-tier hypothesis, incumbent tier, prior-turn tier metadata, tool names/counts, risk, context sufficiency, and a pair ID. The preceding exchange is one user message followed by one assistant message, or absent. Incumbent tier and tool metadata are evaluation annotations only, not permitted classifier history. Tests reuse the production capture function for the nonempty exchanges. Exactly two rows share each pair ID; the scorer rejects incomplete or oversized groups. Five of ten scored pairs reuse identical current-prompt text while changing prior context. The report separates those context-specific pair results from wording-changing pairs; pair-error totals explicitly label combined all-label, adjudicated-only, and provisional-only cohorts, with provisional preparation totals available even when adjudicated labels exist. A resolved pair with mixed adjudication belongs to the provisional preparation cohort, not the strict cohort. A pair trial counts as discriminating only when all resolved members have valid predictions and distinct gold labels receive distinct predicted tiers. Unavailable results remain failures. The long-context pair places decisive synthetic instructions outside the first 256 characters of the serialized captured exchange, excluding evaluation annotations. Missing references and unresolved labels are excluded from tier metrics and reported separately.

Do not add user prompts, session history, repository contents, tool output, credentials, or provider responses to the corpus. Reports replace scenario IDs, pair IDs, and family labels with deterministic opaque aliases. Reports contain no prompt/context text or raw metadata labels. Experiment settings are restricted to validated tokens; aggregate measurements do not qualify D07.

## Run baseline (offline)

From repository root:

```sh
node --experimental-strip-types scripts/classifier-context-evaluation.ts --split dev > /tmp/context-baseline.json
```

The report measures two local arms only: `current_prompt_rules` (existing regex/default rules) and `retain_incumbent` (the tier already in context metadata). It reports eligible-case accuracy, accuracy among available predictions, per-tier precision/recall with all eligible cases in recall denominators, unavailable outcomes by gold tier/status, high-consequence frontier false negatives, under/over-routing, boundary outcome categories, and Wilson 95% intervals. When recorded judgments exist, each trial and paired accuracy comparison reports both adjudicated and provisional cohorts separately. Unavailable predictions count as incorrect in paired accuracy comparisons. Pair reports show lower-bound known costs and only claim budget compliance when every trial cost is known. These metrics describe this corpus, not expected production performance.

Historical offline baseline, before the settled-exchange corpus correction, reproduced from scorer and corpus at `a3a0122eb6bb206d246aaa916df2d64efa95fbd7`: 20 scored provisional rows; current rules 3/20 (15.0%) and retain-incumbent 5/20 (25.0%). High-consequence frontier false negatives: 8/9 and 6/9 respectively. Two labels are unresolved and excluded. All 22 labels remain provisional; 95% intervals are broad. These values are fixture-development diagnostics only, not quality estimates or a D07 decision. Historical machine output is [historical-baseline.json](historical-baseline.json). Its digest identifies the former corpus, not the current corpus. Regenerate the baseline for current evidence. Run the separate single-turn controls with `--corpus tests/corpus/classifier-context/single-turn.jsonl --split dev`; keep their denominator separate.

## Score recorded classifier judgments (offline)

Provide a JSON file with exact experiment settings and repeated per-scenario observations, then run:

```sh
node --experimental-strip-types scripts/classifier-context-evaluation.ts --judgments /path/to/recorded-judgments.json --split dev > /tmp/context-recorded.json
```

The file format and required settings are in `judgments.schema.json`. Set `corpusSha256` to the `corpus.sha256` value from an offline baseline report for the complete corpus, before split selection. Record a unique request ID and cache-hit flag per trial; `cacheState` must be `disabled`, `cold`, or `warm`. Harness never invokes a provider. Include both `prompt_only` and `bounded_context` arms, same backend and pinned model version, tier definitions, fixed inference/cache/fallback settings and request limits, repeated trials when nondeterministic, and actual per-trial usage/latency when known. Unknown usage remains uncovered, not zero. Classifier-arm headline metrics are labeled `headlineTrial: 1`; `observations.perTrial` covers every trial. `observations.disagreeingScenarioIds` lists aliases for scenarios whose status or tier differs across trials in that arm. Context sent in a real run requires explicit authorization and applicable privacy controls; do not use real conversation or repository content for this preparation.

The preparation scorer rejects held-out rows even in a mixed source corpus. Do not run a held-out evaluation from this corpus. A future locked holdout must be separately prepared and access-controlled before policy selection. Keep current eligibility, pins, explicit tiers, session-sticky routing, and overrides outside classifier judgment; this offline harness does not prove those runtime controls.
