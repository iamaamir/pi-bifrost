# Pi-Bifrost

[Getting started](docs/guide/getting-started.md) · [Configuration](docs/guide/configuration.md) · [Classifier backends](docs/guide/classifiers.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Examples](examples/README.md) · [Development](DEVELOPMENT.md)

![Pi-Bifrost social card](docs/social-card.png)

## Route with intelligence. Stay in control.

Pi-Bifrost selects a suitable model for each coding-agent turn from the models you allow. Define your routing policy once, then let Bifrost select models while you work.

Bifrost uses Pi's native model selection by default. Select `bifrost/auto` for per-request dispatch with visible physical model selection.

## What makes Bifrost useful

### Context-aware routing

![Illustrative context-aware routing: the same prompt can resolve to different tiers depending on prior exchanges.](docs/assets/readme/context-aware-routing.svg)

A short prompt can refer to complex work. In Auto, supported classifiers can use bounded prior exchanges to inform tier selection. Conversation history is off by default and only global configuration can enable it. Prior exchange text can reach an external classifier; filtering is best effort. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

### Model affinity

![Affinity retains a successful model only while it remains in the final eligible pool.](docs/assets/readme/affinity.svg)

Auto retains a proven successful model when it remains in the selected tier's final eligible pool. Affinity does not override exclusions, billing preferences or explicit choices. It can reduce unnecessary switching, but does not guarantee provider cache reuse or savings. See [affinity](docs/guide/auto-routing.md#keep-an-eligible-model-within-a-tier).

### Dimout and economic policy

![Dimout observes allowance pressure and identifies eligible alternatives; configured policy can prefer an alternative.](docs/assets/readme/dimout.svg)

See allowance pressure and eligible alternatives before changing your routing policy. Dimout observe mode leaves selection unchanged; configured policy can prefer listed alternatives on eligible automatic routes. Supported stock Pi 1.9.0 Codex foreground responses can supply allowance observations without an extra request, subject to host and transport requirements. Other bindings can use manual facts.

Configure reserves and preferences for subscription, metered or free models using explicit economic facts. Bifrost does not provide an account-level spend cap or promise savings. See [economic policy and Dimout](docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

### Bounded failure recovery

Keep unavailable models out of eligible pools with persistent reliability circuits and provider pauses. Auto supports alternate-model failover within eligible Pi-owned retries and optional bounded allowance recovery. Recovery requires proven empty failures, unchanged authority and eligible alternatives; it does not replay arbitrary work or extend Pi's retry budget. See [reliability](docs/guide/reliability-and-cache.md#auto-recovery-options).

### Your models, your rules

- Custom tiers, exact model bindings, explicit fallback boundaries and eight named selection strategies (including `fastest`, an alias for list order).
- Optional prompt, direct TypeSafe and Pi-native classifiers, with local classification caching and configurable fallback.
- Natural-language configuration through the bundled skill and tool.
- Offline previews, route inspection, session pinning and manual overrides.
- Automatic first-use model pool setup with background probes that can incur provider usage.

See [configuration](docs/guide/configuration.md), [classifier backends](docs/guide/classifiers.md) and [routing controls](docs/guide/routing-controls.md).

## Install

Connect and sign in to a model provider in Pi before you install Bifrost.

```bash
pi install npm:pi-bifrost
```

Fresh installs route by default. Before Pi sends your message, Bifrost chooses the active model in Pi.

When no saved configuration, route file, runtime routing preference, or explicit routing override exists, Bifrost loads provisional model lists from Pi's catalog before your first message. It checks model access in the background, then saves successful generated pools to `.pi/bifrost.json`. An empty `{}` file counts as no configuration; any configuration setting stops automatic setup.

Provisional pools come from the catalog. Background probes send small provider requests and can use credits or reach rate limits. If no model passes, Bifrost leaves configuration unchanged and warns you. The generated configuration includes pools and routing settings; prompt text and credentials stay out. See [Getting started](docs/guide/getting-started.md).

Select `bifrost/auto` in Pi's `/model` picker to let Bifrost choose which model answers each message. The footer shows Auto and the selected model. Use `/bifrost inspect` or `/bifrost debug` to see model lists and status without a classifier call. Pi's model list shows availability, not proof that a model is healthy.

```mermaid
sequenceDiagram
    participant You
    participant Bifrost
    participant Model
    You->>Bifrost: First prompt resolves to general
    Bifrost->>Model: Strategy selects model A
    Model-->>Bifrost: Successful Auto turn
    Note over Bifrost: Keep A for later general turns if A remains eligible
    You->>Bifrost: Prompt starts with quick
    Bifrost->>Model: Use quick tier strategy
```

Run `/bifrost init` to refresh Pi's model list or reconcile model pools. It reuses a recent complete saved probe report when it covers the current catalog; otherwise it probes. Pass `-f` to force a fresh check. Init preserves other configuration fields and handwritten model entries. It asks once before saving; `--write` skips that question. A session with no UI saves only when `--write` is present. See [Getting started](docs/guide/getting-started.md).

By default, Auto can keep a successful model for later messages in the same tier while it remains allowed. A different tier uses its own model selection rule. See [Auto routing](docs/guide/auto-routing.md).

## Configure tiers

Edit your existing configuration to keep its model lists and settings. If you have no configuration, init can save starter lists first.

```json
{
  "default": "general",
  "models": {
    "quick": ["provider/fast-model"],
    "general": ["provider/general-model"],
    "frontier": ["provider/frontier-model"]
  }
}
```

Replace the example IDs with models available in Pi. The [configuration guide](docs/guide/configuration.md) explains strategies, rules, reserves, billing preferences, and fallback tiers.

### Describe the goal instead

Bifrost ships a `configure-bifrost` skill and a `bifrost_config` tool, so you can describe the outcome you want instead of assembling the JSON yourself:

```text
Configure Bifrost for my coding workflow: cheap implementation with a strong
orchestrator and an independent reviewer, and no silent escalation to an
expensive model. Use the models I already have.
```

The agent reads Pi's model list and your configuration layers. For a requested change, it builds and checks a focused proposal, previews routes when useful, and applies it. Your request authorizes that change without a separate Bifrost confirmation in TUI, RPC, or headless sessions. Requests to inspect, explain, or recommend do not authorize writes. The agent asks when intent, the target layer, or a consequential tradeoff is unclear. Bifrost writes one source atomically, reloads, and reports whether the saved configuration is active. Live probes require separate informed consent and can incur charges. See the [configuration workflow](skills/configure-bifrost/SKILL.md#workflow).

You can also ask for the single tool directly. It has four operations: `inspect`, `check`, `preview`, and `apply`. See [the skill](skills/configure-bifrost/SKILL.md).

## Inspect and control routes

Use these commands in Pi:

| Command | Result |
| --- | --- |
| `/bifrost preview --offline <prompt>` | Show a route using local cache, rules, and the default tier only. |
| `quick <message>` | Use the `quick` tier once. Bifrost removes its name before sending the prompt. |
| `/bifrost pin` / `/bifrost unpin` | Hold the current model for this session or resume routing. |
| `/bifrost off` / `/bifrost on` | Stop or resume routing. |
| `/bifrost classifier off` | Disable the extra AI call for this Pi session. |
| `/bifrost cache stats` / `/bifrost cache clear` | View or empty saved entries. |

See [all commands](docs/guide/commands.md) and [routing controls](docs/guide/routing-controls.md).

## Privacy

The classifier is on by default. The local cache saves earlier routing decisions. It stores simplified words from prompts and the chosen tier; treat these terms as sensitive. The cache keeps classification terms only; assistant responses stay out. If the cache has no matching decision, the classifier can receive the prompt.

`/bifrost classifier off` disables this call for the current Pi session. The setting lasts for the session; after restart, Bifrost uses `classifier.enabled`. If legacy `classifierEnabled` conflicts with config, configured `false` wins over legacy `true` and classification starts off; legacy `false` against configured `true` pauses classification until you choose `/bifrost classifier on` or `off` for that session. See [Classifier backends](docs/guide/classifiers.md). The selected generation provider still receives the prompt.

Add `"cache": { "enabled": false }` to your existing configuration, keep its model lists, and reload. This stops cache use; saved entries remain until `/bifrost cache clear`. If you have no configuration, run `/bifrost init` first. See [reliability and local cache](docs/guide/reliability-and-cache.md).

## Reliability

By default, a usage or billing rejection pauses all models with the same configured Pi provider ID in Auto and physical routing. Pauses use configured provider IDs and recorded request errors; account quota and charges stay with the provider. Set `reliability.allowanceCooldownScope` to `model` to limit the pause to one model.

Auto can try another allowed model once after a usage or billing rejection when `reliability.retryOnAllowanceExhausted` is `true`. Pi must prove the failed turn was empty and safe to continue. The provider pause applies whether or not you enable the retry. See [Auto routing](docs/guide/auto-routing.md#recover-from-one-empty-allowance-failure) and [provider pauses](docs/guide/reliability-and-cache.md#provider-pauses-are-not-account-checks).

Bifrost saves model failures locally and can stop using a model for a time. Switching models can reduce prompt-cache reuse; providers control cache use and billing. See the [reliability guide](docs/guide/reliability-and-cache.md), its [migration steps](docs/guide/reliability-and-cache.md#existing-users-migrate-reliability-state), and [provider prompt caching](docs/guide/prompt-caching.md).

Use `/bifrost reliability` to see active provider pauses. See [all commands](docs/guide/commands.md) to reset one provider pause.

## Router SDK

Use Bifrost's routing engine without running Pi. Other applications can give Bifrost their model inventory and configuration, and get back an advisory, inspectable route decision they execute themselves.

```js
import { createRouter } from "pi-bifrost/router";
```

A standalone consumer installs the package without Pi, API keys, or network access on the default path. See [docs/router-api.md](docs/router-api.md) and the shipped `examples/router-standalone.mjs` plus `examples/host-adapter.mjs`.

## Advanced

[Bifrost Patterns](https://github.com/iamaamir/bifrost-pattern) · [Experimental resolve-only router API for Node.js](docs/router-api.md).

## License

MIT. See [LICENSE](LICENSE).

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)
