# Configure routing policy

[Guide index](index.md) · [Getting started](getting-started.md) · [Troubleshooting](troubleshooting.md)

Bifrost policy follows this flow:

```text
pick a tier → that tier's models → skip unhealthy ones → per-tier strategy → Pi's active model
```

## Tier model pools

Keys under `models` are tier names. Values list the models allowed in that tier. Add this to `.pi/bifrost.json`:

```json
{
  "models": {
    "quick": [
      "provider/fast-model",
      "provider/backup-fast-model"
    ],
    "general": [
      "provider/general-model"
    ],
    "frontier": [
      "provider/frontier-model"
    ]
  }
}
```

Adding a model makes it available in that tier. Removing it prevents selection through that tier. Model pools are the primary adaptive-routing boundary.

Patterns containing `/` may resolve an exact `provider/id`. Shorter strings may substring-match multiple registry IDs. Use exact IDs when ambiguity matters, then confirm candidates with `/bifrost preview <prompt>`.

### Explicit fallback boundaries (schema version 2)

By default, an unavailable or unhealthy tier can still fall back to the configured `default` tier. To limit one tier to an explicit ordered list, set `schemaVersion` to `2` and add that tier's `fallbackTiers` policy:

```json
{
  "schemaVersion": 2,
  "models": {
    "frontier": ["provider/frontier-model"],
    "general": ["provider/general-model"],
    "quick": ["provider/quick-model"]
  },
  "tierPolicies": {
    "frontier": { "fallbackTiers": ["general", "quick"] },
    "quick": { "fallbackTiers": [] }
  }
}
```

For `frontier`, Bifrost tries `frontier`, then `general`, then `quick`; it stops at the first tier with an eligible model. The empty list makes `quick` a singleton boundary. A tier without a `tierPolicies` entry keeps the legacy default-tier fallback, including when `schemaVersion` is `2`. Version 2 alone preserves legacy fallback. References must name configured tiers, and duplicate, self, or cyclic fallback references are rejected. Invalid version-2 policy configuration blocks physical and Auto routing until corrected. Startup checks each source before merging. An invalid source, unsupported version, or invalid strict policy stops routing and preview classification. A higher layer cannot hide the invalid source. Reload keeps the last valid configuration and session-local pin if a source fails these checks. Fix that source and reload to resume.

Configuration sources must be regular files of at most 10,000,000 bytes. Read-only symlinks to regular files work; managed writes keep their existing symlink protection. Bifrost rejects an oversized source instead of truncating it.

### Structural contract and inline descriptions

The `schema.json` shipped with Bifrost is the structural contract: it defines supported fields, types, allowed values, and constraints. Bifrost validates every configuration source on load, reload, and prospective apply. A source nested more than 128 levels is rejected before validation. Unknown fields, invalid enum values, and wrong types are reported with the offending path, so no key becomes active silently. A source with an unsupported `schemaVersion` or an invalid reserved `description` key stops routing until it is fixed. Other structural findings load as warnings; semantic validators decide the safe outcome for their namespace. Cross-field rules — tier references, fallback cycles, classifier constraints, economic and reliability invariants — run on the merged effective policy.

You can annotate any object-valued section with an optional `description` string. Descriptions are metadata for readers; routing ignores them. Bifrost strips them at the load boundary and preserves them in the files you author. The same structural findings appear in `/bifrost validate` and its JSON output, as warnings alongside the semantic ones.

```json
{
  "$schema": "./schema.json",
  "schemaVersion": 3,
  "description": "Project routing policy for coding agents.",
  "models": {
    "description": "Define the available model tiers and their eligible models.",
    "quick": ["provider/cheap"]
  }
}
```

### Inspect one configuration path

The `bifrost_config` tool's `inspect-path` operation reports the effective saved value of one schema-supported configuration path without writing, reloading, resolving provider sign-in, probing models, or reading credentials. It also reports the source layer or defaults, lower values that the effective value overrides, relevant validation issues, and the loaded runtime value when the host provides it. If the host does not provide loaded runtime configuration, the report says runtime is unavailable.

Use a dotted path such as `debug.enabled` or `models.general.0`, or an RFC 6901 JSON Pointer such as `/models/tier.with.dot` for keys that contain dots or slashes. Paths must match the shipped schema; unsupported paths are rejected before configuration sources are read. Reports distinguish defaults, explicit layer values, mixed origins, supported paths that are unset, invalid saved values, unknown paths, and usage errors.

Credential-like keys and classifier prompt content are redacted in path reports and in the `inspect` operation's `effectiveConfig`. Path input, values, overridden values, and issue lists are bounded, and omissions are reported. See [config-agent patch safety](../config-agent-patch-safety.md).

### Provider routing scope (schema versions 2 and 3)

`routingScope` is a hard provider allowlist for Bifrost-controlled routing. It is an eligibility filter, not a preference: no strategy, affinity anchor, fallback, or recovery path may select a provider outside the effective scope. It requires `schemaVersion: 2` or `3` and removes candidates that other routing rules would otherwise consider; it adds no candidates.

```json
{
  "schemaVersion": 2,
  "models": {
    "quick": ["subscription/quick-model"],
    "general": ["subscription/general-model", "metered/general-model"]
  },
  "routingScope": {
    "providers": ["subscription", "metered"],
    "tiers": { "quick": { "providers": ["subscription"] } }
  }
}
```

In schema version 3, a `description` key inside a dynamically keyed map is inline metadata and must be a string. A non-string value, or a layer that did not opt into version 3 while the effective version is 3, is rejected. Versions 1 and 2 keep that key as an ordinary user-defined tier or policy name. Descriptions are optional under every supported version. Keys one level below `economics.tierOverrides` are admission rule IDs in every version, so a rule named `description` keeps its meaning.

- Omit `routingScope` to keep the existing v2 behavior unchanged. Omit `providers` inside a scope to add no restriction at that level. Set `providers: []` to deny all providers at that level.
- `providers` is the global allowlist. `tiers` adds a per-tier allowlist keyed by a configured tier name. A tier allowlist can only narrow the global allowlist; a candidate must satisfy both.
- Provider ids match exactly against Pi registry provider ids. There are no patterns, wildcards, substring matches, or case folding.
- Each evaluated pool uses its own tier allowlist: a fallback tier is scoped by the fallback tier's allowlist, not by the tier that failed. The global allowlist applies to every pool, so no fallback can reach a provider outside the global scope.
- Configuration layers compose by intersection: user, workspace, and project allowlists are intersected, so a later source can only narrow an earlier restriction. Two nonempty allowlists at the same level that share no provider are a conflict. Because that is invalid strict configuration, it is reported as a config error and blocks routing until corrected, like other version-2 policy errors.
- A direct-model rule that is not a configured tier uses the global allowlist.

`routingScope` controls Bifrost's own routing. It does not change Pi's model inventory, model picker, or manual model selection outside Bifrost. `/bifrost preview` and `/bifrost preview --trace` report an excluded candidate as `provider not allowed` with the rejecting level.

### Provider sign-in eligibility (schema versions 2 and 3)

A configured tier can name a provider whose stored credential has stopped working. Pi only reports that a credential is *stored*, so selection cannot see that the provider will reject the request, and the turn ends on the provider error. `signInEligibility: "exclude"` closes that gap before dispatch:

```json
{
  "schemaVersion": 2,
  "models": { "review": ["provider/dead-model", "other/live-model"] },
  "signInEligibility": "exclude"
}
```

- Absent or `"off"` keeps today's behavior and resolves nothing.
- `"exclude"` resolves each configured provider's sign-in at the start of a user turn, behind a 60-second per-session cache, and removes a provider whose credential resolves as `invalid` or `not_configured` from every candidate pool before selection. Resolving may refresh an expired OAuth token; it never sends a model request. A turn re-checks when a reload changes the configuration or a registry refresh makes a new provider selectable, so an answer never covers a pool it did not see.
- Resolution is bounded per turn: each provider gets 4 seconds and the whole set gets 8 seconds. A provider that does not answer in time reports `unknown` and stays eligible. Providers that a hard `routingScope` already forbids are skipped.
- An unresolved check stays eligible. A timeout, a cancelled turn, or a missing host credential lookup reports `unknown`. A resolution that throws reports `invalid` and excludes the provider.
- Physical routing reuses a fresh cached result from an earlier Auto turn in the same session. Excluded candidates report `provider sign-in unavailable`; this is not a circuit and records no provider failure.
- Selection continues inside the same tier. A configured `fallbackTiers` list is honored exactly as for any other ineligible candidate, and an empty list stays terminal.
- The value is a closed set. An unknown value is a config error rather than a silent `off`.

`inspect` reports sign-in state and `check` warns (`config.provider_auth_invalid`) without spending a credit, so the advisory path stays available before a configuration is written. The configuration-agent preview does not apply sign-in exclusions; its selections can differ from Auto routing when exclusion is enabled. It evaluates at most the first 8 supplied prompts and computes each route from the first 2,000 characters of that prompt. The report notes omitted or truncated input and shows representative prompt rows with the first 80 characters. See [ADR 0026](../adr/0026-pre-dispatch-sign-in-eligibility.md).

### Economic observations and billing preference (schema version 2)

The optional `economics` namespace starts off when omitted. It accepts provider- or model-scoped facts that you enter in config. Sources must be marked `declared` or `estimated`; Bifrost reads these facts from config and leaves provider billing APIs outside the route. For new economics configuration, start with `mode: "observe"`. Preserve an existing mode unless you approve a change. Observe mode records whether each rule would reject a candidate and leaves selection order and random selection unchanged.

`mode: "policy"` applies configured reserve rules before strategy selection. Each rule sets `unknown` to `block` or `ignore`, which controls candidates without a fresh allowance fact. A policy-mode no-route is handled by physical routing and does not fall through to Auto's last dispatched model. Manual pin and off controls remain in charge. Existing tool continuations and retries keep Pi's established model, except for eligible native failover described in [Auto recovery options](reliability-and-cache.md#auto-recovery-options).

An optional `preference.billingClass` can prefer `subscription`, `metered`, or `free` billing facts. In observe mode, Bifrost reports which final eligible candidates would be preferred while preserving their order and random selection. In policy mode, it applies the existing strategy only within the preferred candidates in the already chosen tier. If no eligible candidate has a fresh matching fact, the existing strategy sees the full eligible pool. Unknown, stale, conflicting, or unsupported evidence stays neutral. Preference-only policy with `admission: []` does not create a hard admission rule or turn an otherwise unresolved route into a route.

Billing class comes only from a fresh explicit declared or estimated signal, not provider naming or a zero catalog price. The same source order and authority rules apply as for reserves. A window reset expires allowance facts for that period; it does not refresh or change the billing-class fact. Routing decision summaries report class, source alias, authority, and freshness without allowance values or account references. This preference orders candidates; it sets no spend cap and promises no savings. See [`economic-reserve-observe.json`](../../examples/economic-reserve-observe.json) and [`economic-billing-preference.json`](../../examples/economic-billing-preference.json).

### Dimout allowance preference (schema version 2 or 3)

Dimout can prefer a listed alternative when a fresh allowance fact reaches a threshold. It runs only for an automatically classified request for a named tier. It does not apply to explicit selections, fallback tiers, retries, continuations, or recovery.

For an explicitly configured `openai-codex` provider scope, supported stock Pi `1.9.0` SSE foreground turns can passively supply the provider-reported default Codex allowance. Automatic acquisition requires the executing host and extension to share the qualified native registry and dependency installation. If host identity or native package resolution cannot be established, manual facts remain available. This is advisory provider protection, not proof that a model or account uses that allowance. Named buckets are not included; their pressure can be missed, and the default allowance can steer work away unnecessarily. Model and account scopes, custom or proxy bindings, other transports and other host versions need manual facts. No additional request is made. Automatic evidence lasts at most 120 seconds and no later than its reset or a stricter configured age. A conflicting reset withdraws that window until a fresh valid sample after the prior reset. Internal period IDs and sequences track local evidence continuity, not billing cycles. Mixed reserve or billing-preference consumers do not receive automatic facts.

Ask your Pi agent to configure Dimout with the `configure-bifrost` skill and `bifrost_config` tool. For automatic acquisition, ask: "Protect my Codex provider allowance. Prefer my listed alternatives for routine tasks when 25% or less remains. Keep my current economics mode." Use an explicitly configured provider scope, no hard reserve or billing consumers, and no authored source order for that scope. For a new Dimout-only economics block, set `sources: []` and `admission: []`; no authored `observations` are required. Manual readings are optional. Protection remains inactive until a qualified foreground response supplies usable evidence. Use `/bifrost inspect` to check the current facts and diagnostics.

For a manual reading or unsupported binding, supply the actual allowance reading, observation time, and expiry or reset details. The agent derives internal period identifiers and revisions from confirmed facts when possible. It cannot fetch live quota or read retained accepted period and revision state through `bifrost_config`. If a new reading must supersede an accepted fact and the agent cannot establish that state, give it the accepted period identity, sequence, and current revision. The agent must not guess. Authored revisions can be older than accepted revisions.

The agent inspects your inventory and configuration, checks the proposal, and previews an automatic prompt offline. An explicit request to change configuration authorizes that scoped change. The agent reports the selected model, Dimout result, and other policy changes, and asks when a material tradeoff is unclear. A stale or conflicting reading can save successfully but remain inactive. After apply, use `/bifrost inspect` to check acceptance, observation freshness, and diagnostics, then `/bifrost preview --offline --trace <prompt>` to check the effect. Treat the new reading as active only if inspect confirms acceptance and freshness; otherwise its acceptance remains unverified. Preview is not dispatch. For manual observations, ask the agent to update the observation when you have a new reading.

The [`economic-dimout.json`](../../examples/economic-dimout.json) example is a pressure-only fixture without hard reserves. Its fictional models and stale timestamps are not live facts. See the [controlled example and expected results](../../examples/README.md#economic-dimoutjson) for observe, policy and expiry.

Use observe mode for a new economics configuration if the user has not requested enforcement. Observe reports pressure and eligible alternatives without changing selection, candidate order or random draws. Preserve the existing mode unless the user explicitly requests a change. Switching Economics to policy also applies configured hard reserves and billing preferences; switching it to observe stops their enforcement. To observe Dimout while these policies remain active, set `economics.dimout.mode` to `"observe"`. Omit this field to inherit the Economics mode. `"observe"` is the only accepted explicit value. Economics observe never permits Dimout to change selection. Dimout observe does not change the pool after reserve and billing evaluation. To return Dimout to inherited policy, remove the override only when the user requests it. Older versions reject this field; disable Dimout before removing it for downgrade if it must not affect selection.

For each tier, name one `scopeRef` and list the exact `provider/model` alternatives. Omit `windowId` to consider all applicable verified windows; pressure in any fresh qualifying window is sufficient. An explicit `windowId` retains its exact single-window meaning. Missing windows are unknown, not healthy. The default `remainingRatioAtOrBelow` is `0.25`; equality counts. `minimumAuthority` defaults to `declared`. Use `estimated` only if you want estimates to qualify. Optional `maxAgeMs` adds a stricter age limit; it does not extend expiry or reset. Missing, stale, or conflicting facts leave the pool unchanged. Pi config sources cannot claim `authoritative` authority, so `minimumAuthority: "authoritative"` cannot activate Dimout from Pi's static observations. No eligible listed alternative also leaves selection unchanged. Agent preview reports these reasons but uses authored facts only, not retained live history.

Hard eligibility and billing preference run first. An alternative must still be in that pool. By default it must be outside the declared scope. Set `allowSameScope: true` on a tier rule to permit listed models in that scope, for example a different Codex model under Codex provider pressure. This preference does not prove reduced allowance consumption. Strategy and affinity then operate on the remaining pool. The selected model can stay the same. Another scope does not prove another account. Dimout does not poll or promise savings.

To disable Dimout, change only `economics.dimout.enabled` to `false` at the layer that defines the economics block. Keep the rules and observations. Economics layers replace whole blocks: if you override an inherited block, copy the complete effective block and change only `enabled`. Do not replace it with a bare disabled block. Run `/bifrost reload`, then `/bifrost inspect` to verify the change without sending a turn. Dimout does not request a switch back when disabled. A successful reload resets the in-memory affinity anchor, so the next turn uses the configured strategy without that anchor. An invalid reload keeps the last working configuration.

### Affinity observation and retention

In the Pi extension, Auto uses `sticky` when the `affinity` namespace is absent. `retain-within-tier` is accepted as a legacy alias and keeps its authored spelling in diagnostics. It keeps a proven successful Auto model only when that model remains in the chosen tier's final selection pool. Physical selection stays off by default. The resolve-only API also stays off when affinity is omitted; it uses only the mode explicitly passed in its config.

The optional `affinity` namespace requires `schemaVersion: 2` or later and overrides the Pi defaults. Set `{"schemaVersion":2,"affinity":{"mode":"off"}}` to opt out in Auto, or use `mode: "observe"` to report the proven anchor without changing selection. `/bifrost inspect` and `/bifrost preview --trace` show the effective mode and whether it comes from the Auto default, physical default, or config. Init writes the version-1 config shape and leaves the affinity namespace out.

In Pi, Bifrost creates the anchor only from a proven successful Auto user turn and keeps it in memory for the session. The mode source is `auto_default` when the Auto-only default applies and `config` when an explicit namespace sets it. Physical routing with no namespace reports `physical_default` and does not retain the Auto anchor. If no anchor is available, the summary reports `locality_unknown`. `providerAdvisory: true` adds only whether the pool contains a candidate from the anchor provider.

The final selection pool is formed after hard reserve and circuit exclusions and any policy-mode billing preference. A nonpreferred model can remain healthy and hard-eligible while being outside the selection pool, so it will not be restored by affinity retention. The structured route summary keeps billing-preference evidence separate from reserve or circuit exclusions, and leaves nonpreferred candidates marked eligible. Retention does not cross tiers, restore a hard-excluded model, or replace an explicit tier/model choice. In Auto routing, direct and ordinary continuation or retry outcomes do not retain the anchor. A proven successful native alternate can become the Auto anchor under the same automatic-selection conditions; explicit tier selections do not promote it. Physical routing is blocked before provider activity when retention mode is enabled unless manual pin/off controls already bypass routing; use `observe` for physical routing. Continuations and retries keep Pi's established model, except for eligible native failover described in [Auto recovery options](reliability-and-cache.md#auto-recovery-options). Neither mode manages provider cache reuse or claims savings.

## Selection strategies

Strategies choose the exact healthy candidate after a tier has resolved:

| Strategy | Selection behavior |
|----------|--------------------|
| `first` | First healthy candidate in list order |
| `fastest` | Alias for `first`; init may order list from its one-time probe |
| `cheapest` | Lowest combined input and output cost |
| `cheapest_input` | Lowest input cost |
| `cheapest_output` | Lowest output cost |
| `largest_context` | Largest context window |
| `best_value` | Lowest combined cost per context token |
| `random` | Random healthy candidate |

Set one global fallback and override individual tiers. In `.pi/bifrost.json`:

```json
{
  "strategy": "first",
  "categoryStrategies": {
    "quick": "cheapest",
    "general": "first",
    "frontier": "largest_context"
  }
}
```

`random` occurs only when configured explicitly. `/bifrost init` proposes `random` for `quick` and `first` for `general` and `frontier`; runtime config that omits `categoryStrategies` uses the global `strategy` instead. `fastest` is not live latency routing; it behaves as `first` over current list order.

## Tier rules

Regex rules are case-insensitive and evaluated in configured order. First match wins within the regex stage. In `.pi/bifrost.json`:

```json
{
  "rules": [
    {
      "pattern": "\\b(commit message|conventional commit)\\b",
      "model": "quick"
    },
    {
      "pattern": "\\b(race condition|deadlock|security audit)\\b",
      "model": "frontier"
    }
  ]
}
```

Despite the property name `model`, a rule value without `/` names a tier. When no source defines `rules`, built-in rules are retained only for tier names present in `models`; custom tier sets start without built-in rules for absent `quick`, `general`, or `frontier` tiers.

An existing `.pi/bifrost-routes.json` overrides `bifrost-routes.json` and configured rules. An empty array disables regex rules intentionally. An unreadable, malformed, or oversized override disables regex rules without activating lower-priority rules.

Pi accepts at most 256 effective rules, 4,096 UTF-16 code units per pattern, 512 per target, and 10,000,000 bytes per route file. Exceeding any limit disables the whole regex policy. Fix the reported source and run `/bifrost reload`, then `/bifrost preview <prompt>`.

Pi gives verification a 10-second aggregate budget. This is not a deadline for synchronous matching. If the selected Node executable cannot start, Bifrost skips unverified rules; it does not try another executable. Check `BIFROST_PROBE_NODE` or the selected Node installation, then reload and preview again. See the [Rules module](../../modules/rules/README.md) for the technical contract.

Rules run synchronously on Pi's event loop, so a pattern that can backtrack without bound is rejected instead of being matched. Bifrost logs the rejection and skips that rule, and the prompt falls through to the next rule, the classifier, or the default tier. Rejected shapes are a quantified group whose body carries another variable quantifier (for example `(a+)+`) and an alternation whose branches split the same text ambiguously (for example `(a|aa)+`). Fixed-brace repetition, single-letter alternations such as `(a|b)+`, and noncapturing groups keep working. Test a rule with `/bifrost preview <prompt>` before committing it.

## Direct-model rules

A rule value containing `/` binds one exact provider/model and skips tier selection. In `.pi/bifrost.json`:

```json
{
  "rules": [
    {
      "pattern": "\\bcommit\\b",
      "model": "provider/specific-model"
    }
  ]
}
```

Use direct bindings when role or task policy already knows the exact model. Tier strategies apply only to tier routes.

## Tier-resolution order

For a normal message with routing on and nothing pinned, routing considers:

1. a tier name at the start of the message;
2. a regex rule that names an exact `provider/id`;
3. a matching entry in the local classification cache;
4. the optional direct classifier (`typesafe` or `pi-native`);
5. the optional prompt classifier;
6. other regex rules;
7. the configured default tier.

First matching step wins; later steps are skipped. A rule naming an exact model wins before the cache and classifiers; a rule naming a tier is checked after them. Reliability filtering and strategy selection happen after a tier is resolved.

Classification is enabled by default. On a local-cache miss, an enabled classifier can receive the current prompt. Set `classifier.enabled` to `false` for a durable off default. Run `/bifrost classifier off` to disable classification for the current Pi session only. A session toggle does not change config or survive restart. The separate `cache.enabled` setting controls classification-cache use. Its threshold defaults to `1`, which matches ordered normalized prompts only; set it below `1` to opt into fuzzy Jaccard matches. Setting `cache.enabled` to `false` stops cache use; saved entries remain until `/bifrost cache clear`. See [the local cache](reliability-and-cache.md#local-classification-cache). The generation provider receives the prompt.

Capability requirements are advisory-only in this release. `requirements.mode: "enforce"` is rejected because general capability enforcement is not implemented.

Set optional `classifier.totalTimeoutMs` to bound all external classifier work for one request. It accepts an integer from `1` to `60000`; when the budget expires, Bifrost stops classifier calls and continues with local regex/default routing. Caller cancellation stops routing. When omitted, existing backend timeout and retry settings remain in effect. See the [classifier guide](classifiers.md#prompt-classifier) for details.

## Complete example

Full configuration file, `.pi/bifrost.json`:

```json
{
  "enabled": true,
  "default": "general",
  "strategy": "first",
  "categoryStrategies": {
    "quick": "cheapest",
    "general": "first",
    "frontier": "largest_context"
  },
  "models": {
    "quick": ["provider/fast-model", "provider/backup-fast-model"],
    "general": ["provider/general-model"],
    "frontier": ["provider/frontier-model"]
  },
  "rules": [
    {
      "pattern": "\\b(commit message|format this)\\b",
      "model": "quick"
    },
    {
      "pattern": "\\b(race condition|security audit)\\b",
      "model": "frontier"
    }
  ],
  "classifier": {
    "enabled": false
  },
  "cache": {
    "enabled": true,
    "maxEntries": 500,
    "threshold": 1
  },
  "reliability": {
    "enabled": true,
    "failureThreshold": 3,
    "windowMinutes": 5,
    "cooldownMinutes": 60,
    "allowanceCooldownScope": "provider"
  }
}
```

## Usage and rate-limit pauses

`reliability.allowanceCooldownScope` defaults to `provider`, so a usage or billing rejection pauses every model with the same Pi provider ID. Bifrost groups by that ID; billing-account identity stays outside Bifrost. Set it to `model` to pause only the reported model. Generic HTTP 429 rate limits remain provider-scoped.

`reliability.enabled: false` disables provider pauses. `reliability.cooldownOnAllowanceExhausted: false` disables usage and billing pauses. Set `reliability.retryOnAllowanceExhausted` to `true` to opt in to the one bounded Auto retry while keeping the pause. See [provider pauses](reliability-and-cache.md#provider-pauses-are-not-account-checks) for the boundary, status, and reset commands.

`reliability.failover` defaults to `true`. Set it to `false` to disable native failover. This setting permits Auto to select another eligible configured model only when Pi retries an attempt that produced no output or side effects. It adds no retry requests and preserves Pi's retry schedule. Auto excludes models already attempted for the same user turn. Exact model bindings and ordinary continuation remain unchanged. The terminal allowance retry setting remains separate. See [Auto recovery options](reliability-and-cache.md#auto-recovery-options) for prerequisites and the difference between the two settings.

## More examples

See [`examples/`](../../examples/) and its [recipe guide](../../examples/README.md).

### Dimout observe widget (Pi only)

When an actual automatic route in observe mode reaches the configured allowance threshold and has eligible alternatives, Bifrost can show a short contextual widget. Dimout does not change selection. Other economic policies can still apply. The compact Bifrost widget shows remaining allowance, the window, eligible alternatives, and an instruction to preview alternative models. Inspect reports the scope, threshold, source and freshness. The widget appears once per pressure episode, expires at the conservative evidence deadline or after 30 seconds (whichever comes first), and does not reappear on ordinary repeated observations. Recovery or a new accepted period can start another episode. Configuration installation and session/branch replacement clear observation state, including identical reloads. One widget is shown at a time; concurrent eligible episodes are not queued.

Set the top-level `"dimoutWidget": false` to hide only the widget (default true). This Pi-only field does not change Economics, Dimout, routing, or SDK evaluation. The existing `bifrost_config` inspect operation reports recent actual evaluations for the current session, with evidence freshness and up to four alternative IDs per tier. A timed-out widget does not delete the evaluation. These are evaluated alternatives, not proof of current eligibility or dispatch. Offline preview evaluates a proposed configuration, not a past turn. The widget uses the effective Dimout mode. Request any mode change explicitly.
