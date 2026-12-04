# ADR 0031: Apply Dimout before affinity

**Status:** Accepted design; implementation qualified before review, correction qualification and final review pending.

## Context

Hard reserves reject models. Billing preference can narrow the remaining pool. Soft affinity can keep the last successful model. Users need an opt-in allowance preference that works with these policies without adding a new retry or a second model selector.

## Decision

Apply hard eligibility, then billing preference, then Dimout, then the existing strategy and affinity. Dimout may narrow the pool only for a fresh, automatically classified request for a configured tier. The request must use the same configuration generation through dispatch. A forced tier, direct model, retry, continuation, or recovery does not grant this permission.

Dimout uses the existing validated allowance facts and clock. It can select only explicitly listed alternatives in the current pool. By default, alternatives must be outside the configured pressure scope. The same-scope opt-in below permits known matching alternatives. If the facts do not support pressure or no eligible alternative exists, keep the current pool. Observe mode reports pressure and the eligible alternatives. It does not change selection, candidate order or random calls, and it does not predict a different selected model. Pi retains a bounded, session-local latest observation and may present a passive, episode-limited widget; this consumer is outside the resolver and never changes its authority. See #449 for the presentation, expiry and lifecycle contract. #450 permits an explicit Dimout observe override while Economics policy stays active. Omission inherits; Economics observe remains the ceiling. Reserves and billing are unaffected by this override.

Keep the affinity anchor if it is still in the final pool. Only successful dispatch can promote a new anchor. Dimout itself does not force a switch back when pressure clears or it is disabled. Existing configuration reload resets the in-memory affinity anchor; the next turn then uses the configured strategy. Preserving anchors across reload is deferred rather than restoring an unproven anchor. Pi owns dispatch, admission, and retry execution. The SDK only describes a result from caller-supplied facts.

## Alternatives and consequences

Affinity first could hide an opted-in pressure preference. Disabling affinity globally loses continuity. A precedence setting adds complexity without established need. Hard reserves remain the mechanism for denial, not a replacement for optional relief.

Dimout can change model selection and reduce cache reuse. It does not poll allowances or infer account independence. It makes no savings claim. Disabling Dimout preserves configured reserves, billing rules, and observation history.

## Accepted amendment: same-scope alternatives (#496)

**Status:** Owner-approved design; separate Crux review waived by the owner for #497. Final qualification and independent review remain required.

Use allowance pressure as a trigger for explicitly configured model preference. Permit a user to list a model from the protected provider, such as Terra instead of Sol. Do not infer lower consumption or separate allowance. Keep the protected-scope candidate requirement, same-tier membership, hard eligibility, billing preference, route authority, evidence freshness, observe ceiling, and affinity precedence. Do not change hard reserve or retry behavior.

Compatibility: the previous configuration accepted lists containing same-scope models but ignored those entries at runtime. An unconditional change would activate previously ignored entries. Use explicit per-rule `allowSameScope: true`; omission and false preserve previous behavior. This avoids activating previously ignored entries. Align structural warnings, configuration skill, runtime projection and diagnostics with the accepted contract. No new provider adapters or allowance facts.

Acceptance controls: same-provider pressure selects only the listed eligible alternative in policy mode; observe reports without mutation; healthy, stale, missing, bypassed and fallback cases remain neutral; hard-excluded and billing-excluded alternatives cannot return; candidate order and affinity invariants hold; legacy configurations preserve their accepted behavior; automatic Codex evidence remains provider-scoped. Verify at the projection, resolver, configuration and native host boundaries. No claim of savings.
