# Bifrost configuration reference

Field-level facts for composing a candidate. Bifrost validates every candidate
with the same rules `/bifrost validate` uses: a candidate that breaks them comes
back as `status: "rejected"` with the error text.

## Layers and precedence

Layers merge lowest to highest. Later layers override scalar fields and merge map
fields (`models`, `categoryStrategies`, `tierPolicies`, `classifier`, `cache`,
`reliability`, `probe`, `debug`).

| Layer | Path | Writable |
| --- | --- | --- |
| user | `~/.pi/agent/bifrost.json` (`$PI_CODING_AGENT_DIR`) | yes (`source: "user"`) |
| workspace | `<cwd>/bifrost.json` | yes (`source: "workspace"`) |
| project | `<cwd>/.pi/bifrost.json` | yes (`source: "project"`, default) |

Runtime scalar defaults are `enabled: true`, `default: "general"`, and
`strategy: "first"`; built-in rules remain available when no rules file is
configured. The bundled `bifrost.json` is an init template and does not add
runtime tiers or settings. `/bifrost init` copies public starter settings into
the selected writable source as needed.

A `.pi/bifrost-routes.json` or `./bifrost-routes.json` file replaces `config.rules`
while it exists; the first file found wins.

## Top-level fields

| Field | Values | Notes |
| --- | --- | --- |
| `schemaVersion` | `1`, `2`, `3` | v2 is required for `tierPolicies`, `economics`, and `affinity`; v3 reserves `description` as inline metadata in keyed maps |
| `enabled` | boolean | Bifrost off means no automatic switching |
| `default` | tier name | must exist in the merged `models` |
| `strategy` | strategy name | global fallback strategy |
| `categoryStrategies` | `{ tier: strategy }` | every key must exist in the merged `models` |
| `models` | `{ tier: "provider/id" \| ["provider/id", ...] }` | ordered pool; a bare string is also a fuzzy match on id/provider |
| `rules` | `[{ pattern, model }]` | first matching pattern wins; `model` is a tier name or a `provider/id` |
| `tierPolicies` | `{ tier: { fallbackTiers: [...] } }` | schemaVersion 2 or later; `[]` is terminal |
| `classifier` | see below | enabled by default in the bundled config |
| `cache`, `debug`, `probe`, `reliability` | see below | operational, not routing shape |

Strategies: `first` (pool order), `cheapest` (input+output per 1M), `cheapest_input`,
`cheapest_output`, `largest_context`, `best_value`, `random`, `fastest`.

## Rules and inline tier prefixes

- The first word of a prompt that matches a tier name (case-insensitive) forces
  that tier for that turn and is stripped from the prompt: `frontier debug this`.
- Regex rules run when no tier prefix matches. A direct `provider/id` value in a
  rule bypasses tier selection entirely.
- Rules that reference a tier must reference a tier that exists in the merged
  `models`.

## Tiers and fallback boundaries

- A pool entry with `/` is an exact `provider/id`; it must match a model in the
  Pi catalog. An entry without `/` is a case-insensitive substring match on model
  id or provider, so `gpt` can match several models.
- A tier resolves its pool through its own strategy, then a fallback pool (the
  `default` tier, unless `tierPolicies` says otherwise).
- `tierPolicies[tier].fallbackTiers` replaces the default fallback with an
  ordered list of tiers. An empty list is terminal: nothing is selected rather
  than escalating to another model.
- Tiers without a `tierPolicies` entry keep the legacy behavior of falling back
  to the `default` tier.
- Unavailable models (no auth, catalog miss) are skipped; reliability circuits
  and provider pauses can also exclude candidates.

## Classifier

| Field | Values | Notes |
| --- | --- | --- |
| `enabled` | boolean | `false` makes routing deterministic from rules and the default tier only |
| `backend` | `prompt`, `typesafe`, `pi-native` | `typesafe`/`pi-native` are direct transports and reject `endpoint`, `method`, `systemPrompt`, `maxTokens`, `temperature`, `fallbackToRegex` |
| `model` | `provider/id` or list | prompt-classifier model, resolved from the catalog |
| `criteria` | `{ tier: "what it is for" \| { what, notFor, examples } }` | required for every tier when a direct backend is used, unless the tier is one of the three defaults with bundled criteria |
| `totalTimeoutMs` | 1..60000 | total classifier budget per prompt |
| `maxPromptChars` | 1..32768 (default 16000) | classifier input prefix cap in UTF-16 code units; generation still receives the full prompt, with a one-time truncation warning |
| `minConfidence` | 0..1 | direct backends only |
| `fallback` | `prompt`, `regex` | direct backends only |

The bundled criteria cover `quick`, `general`, and `frontier`. Custom tiers with a
direct backend need criteria when that backend is actually enabled at runtime;
validation checks the effective detected backend, not only the literal `backend`
field. A malformed authored `criteria` value is rejected even when another
backend is selected.

`classifier.enabled` is the durable default. `/bifrost classifier on|off` is a
session-only override. If an old saved `classifierEnabled` value conflicts with
config, classification pauses until the user makes an explicit session choice.
`on` validates the effective backend and can send prompt text to it. With
classifier runtime disabled, a prompt that matches no rule takes `default`;
that path makes no classifier call.

## Affinity

`affinity.mode`: `off`, `observe`, or `sticky` (preferred); `retain-within-tier` is a legacy alias. Requires schemaVersion 2 or later.
Pi Auto defaults to retaining a proven successful model, but retention stays
inside the tier that resolved last, is a preference over eligible candidates, and
does not cross tiers or override hard exclusions. Physical routing and the
resolve-only API stay off unless configured. Bifrost does not manage provider
prompt caches.

## Reliability

`reliability.enabled` (default true), `failureThreshold`, `windowMinutes`,
`cooldownMinutes`, `cooldownOnAllowanceExhausted`, `allowanceCooldownScope`
(`provider` default, `model`), `retryOnAllowanceExhausted`, `failover`, `stateVersion`
(`1` default, `2`), `observations.enabled`, `path`.

- Circuits are persisted and recover through controlled half-open trials.
- Usage and billing rejections pause models for the same Pi provider by default.
  Generic 429 pauses are provider-scoped. Shared billing accounts are not
  identified.
- `stateVersion: 2` needs its own migration and only covers supported Auto turns;
  physical routing still uses v1. Do not switch it as part of a routing goal
  unless the user asks.
- `retryOnAllowanceExhausted` is the narrow terminal recovery case (ADR 0023) and only
  applies when Pi proves the failed attempt was empty.
- `failover` (default `true`) selects another eligible model at a proven
  empty native Auto retry under ADR 0030. Set `false` to disable it.

## Economics (advisory)

`economics.mode` (`observe` or `policy`), `scopes`, `sources` (`authority`:
`declared` or `estimated`; `authoritative` is rejected), `sourceOrder`, `admission`
(reserve rules), `preference.billingClass` (`subscription`, `metered`, `free`),
`tierOverrides`, `observations` (static declared facts, max 64).

Facts are snapshots. Bifrost does not fetch live quota, does not infer billing
state, and enforces no spending cap. In policy mode, configure a hard reserve,
an explicit billing preference, or a complete valid Dimout policy.
A pressure-only configuration can use `admission: []`.

### Dimout

Use `economics.dimout.tiers[tier]` with `scopeRef` and exact `alternatives`
from that tier. By default alternatives must be outside the monitored scope.
For an explicit same-scope preference, such as switching between Codex models
under provider allowance pressure, set `allowSameScope: true` on the tier rule.
Do not add another provider or claim reduced consumption. Omit `windowId` to consider all applicable verified windows.
Set it only for an exact window selection. The defaults are enabled, threshold
`remainingRatioAtOrBelow: 0.25` and `minimumAuthority: "declared"`; omit these
unless the user needs different values. Optional `maxAgeMs` limits observation
age. Preserve the existing `economics.mode` unless the user explicitly requests
a change. For new economics configuration, suggest observe unless the user
requests policy. Switching to observe stops enforcement of configured reserves
and billing preferences; switching to policy applies them. To observe only Dimout while keeping other policies active, set `economics.dimout.mode: "observe"`. Omit to inherit; explicit child policy is invalid. Remove an override only when the user requests it; on downgrade disable Dimout first if its preference must stay inactive. Policy applies Dimout
only to automatically classified named tiers after hard eligibility and billing.
The [complete example](../../../examples/economic-dimout.json) contains fictional
models and stale fixture facts; do not use them as live data.

Supported stock Pi `1.9.0` SSE foreground turns may passively report the default
Codex allowance for an explicitly configured `openai-codex` provider scope.
The executing host must share the qualified native registry and dependency
installation with the extension. Uncertain host identity or unavailable native
package resolution leaves automatic acquisition inactive. Manual facts remain
available. This protects the provider preference, not a verified model or account quota.
Named buckets, model and account scopes, custom/proxy bindings, other transports
and other host versions are not automatically acquired. Evidence expires within
120 seconds or sooner at reset or the configured maximum age; a reset conflict
suspends that window until a fresh sample after the prior reset. Local continuity
markers are not provider billing-cycle identifiers. Mixed reserve or billing
consumers do not receive automatic facts. Do not imply a live quota lookup.

1. Inspect the real model inventory and the defining economics layer. For
   automatic Codex acquisition, use an explicit provider scope and the existing
   Dimout rules without authored source order or mixed reserve/billing consumers.
   For a new Dimout-only block, use empty `sources` and `admission` arrays.
   Do not require authored observations or a manual reading. Until a qualified response supplies usable
   evidence, preference stays inactive. For manual fallback, ask only for
   missing confirmed readings, observation time and validity or reset details.
   Do not infer quota from catalog prices, model names or subscription status.
2. For manual observations, use confirmed facts to derive timestamps and internal identifiers when
   possible. The config tool can read authored observations, but not retained
   accepted period and revision state. Authored values may be older than accepted
   values. If a reading must supersede accepted facts and that state is unknown,
   ask the user for the accepted period identity, sequence and current revision
   for the same source, scope and window before authoring the reading.
   Use a higher revision for every changed reading for the same source and
   scope, including a new period. Keep the actual observation time; an older
   observation time is stale. For an update in the same period, keep its
   identity and sequence. For a confirmed new period, use its identity and a
   higher period sequence. A lower revision or period sequence is stale.
   A changed reading at the same revision or conflicting period identities
   at the same sequence are rejected.
   If the user cannot confirm the required state, do not author the replacement.
   Never invent a period or extend expiry to make data appear fresh.
3. Preserve existing source bindings, unrelated reserve and billing rules, and
   observations. Arrays replace in patches. Economics blocks replace across
   layers; edit the defining source unless the user requests a complete override.
4. Check the candidate and preview an automatic representative prompt, not an
   inline tier prefix or forced-tier inventory row. Report the selected model,
   Dimout result and reason. If a mode change is requested, explain its effect
   on reserves and billing before applying. If a material consequence is unclear,
   ask before applying. Apply only the checked proposal for the requested change.
5. A successful apply confirms saving and reload, not acceptance of a new observation.
   Agent preview uses authored facts, not retained live history. A stale or
   conflicting reading can be saved while the prior accepted fact stays active.
   Use `/bifrost inspect` to check acceptance, diagnostics and source freshness,
   then offline preview to check the effect. Report the new reading as active
   only when inspect confirms acceptance and freshness. If the evidence is
   insufficient, report acceptance as unverified; do not infer it from a
   successful save, preview or the freshness of the prior fact.

Disable by setting `economics.dimout.enabled: false` while preserving
the full rule payload.

## Worked examples

Three-role coding workflow (custom roles, no classifier calls, no silent escalation):

```json
{
  "schemaVersion": 2,
  "default": "implement",
  "models": {
    "orchestrator": ["provider/strong-reasoner"],
    "implement": ["provider/cheap-coder"],
    "review": ["provider/reviewer"]
  },
  "categoryStrategies": { "orchestrator": "first", "implement": "cheapest", "review": "first" },
  "classifier": { "enabled": false },
  "rules": [{ "pattern": "\\breview\\b", "model": "review" }],
  "tierPolicies": {
    "orchestrator": { "fallbackTiers": [] },
    "review": { "fallbackTiers": [] },
    "implement": { "fallbackTiers": ["review"] }
  }
}
```

Budget-first with a quality escape hatch:

```json
{
  "schemaVersion": 2,
  "default": "work",
  "strategy": "cheapest",
  "models": {
    "work": ["provider/cheap-coder", "provider/free-coder"],
    "hard": ["provider/strong-reasoner"]
  },
  "categoryStrategies": { "work": "cheapest", "hard": "first" },
  "rules": [{ "pattern": "\\b(architecture|race condition|security audit)\\b", "model": "hard" }],
  "tierPolicies": { "work": { "fallbackTiers": [] }, "hard": { "fallbackTiers": [] } }
}
```

Both examples define their own tiers and do not inherit bundled runtime tiers.

## Limitations to state honestly

- No spend cap, no live quota, no billing inference.
- No guaranteed savings; per-token price does not predict cost per successful task.
- No provider prompt-cache management or cache-hit promises.
- Routing configuration does not orchestrate child agents. A Pi subagent must
  load Bifrost and use a Bifrost-selected model for Bifrost to influence it.
- Another extension that pins a model explicitly is not controlled by Bifrost.
- Preview evaluates configuration, not results: it never sends a prompt.
- Reliability v2, allowance recovery, and Auto affinity have the specific limits
  listed above; never present them as general guarantees.
