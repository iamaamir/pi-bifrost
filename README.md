# Pi-Bifrost

[Getting started](docs/guide/getting-started.md) · [Configuration](docs/guide/configuration.md) · [Classifier backends](docs/guide/classifiers.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Examples](examples/README.md) · [Development](DEVELOPMENT.md)

![Pi-Bifrost social card](docs/social-card.png)

Automatically route each Pi coding-agent turn to a suitable model from your configured pools.

## Install

**1. Install from npm**

```sh
pi install npm:pi-bifrost
```

Or install directly from GitHub:

```sh
pi install git:github.com/iamaamir/pi-bifrost
```

**2. Initialize**

```text
/bifrost init
```

Review and save your model pools. Model probes can incur provider charges.

**3. Enable Auto (optional)**

Select `bifrost/auto` from `/model` for per-request dispatch. Otherwise, Bifrost selects Pi's active model before generation.

See [Getting started](docs/guide/getting-started.md) for compatibility, automatic setup and configuration details.

## Speak your policy into existence

No need to write JSON or memorize configuration options. Describe your routing policy in plain English. Your agent uses Bifrost's built-in configuration tools to inspect, validate, preview and apply changes.

![Illustrative Pi session: an agent inspects, validates and previews an economic routing policy.](docs/assets/readme/agent-configuration.svg)

**Intelligent model routing**

> Configure Bifrost for my daily development workflow. Use economical models for routine changes, capable models for implementation, and strong reasoning models for architecture and security reviews. Define classification criteria, enable context-aware routing, retain successful models when eligible, and prevent unnecessary escalation.

**Subscription and allowance management**

> Configure Bifrost to prefer my subscription models over metered APIs. Reserve the last 20% of my provider allowances for complex tasks. Use Dimout to identify alternatives for routine work when my Codex allowance reaches 25%. Use confirmed allowance readings, start in observe mode, and show me the proposed routing behavior.

**Reliable and controlled routing**

> Configure this project to use only my approved providers. Exclude providers with confirmed sign-in failures, enable safe failover, and pause providers when their allowances are exhausted. Set strict tier fallback boundaries, limit external classification to two seconds, and validate and preview the policy before applying it.

The bundled `configure-bifrost` skill uses `bifrost_config` to inspect, check, preview and apply scoped changes. Explicit change requests authorize writes; inspection and recommendations do not. Live probes require separate consent and can incur charges. Allowance policies require valid observations, not universal live quota tracking.

See [configuration workflow](skills/configure-bifrost/SKILL.md#workflow).

## Features

### Context-aware routing

![Illustrative context-aware routing: the same prompt can resolve to different tiers depending on prior exchanges.](docs/assets/readme/context-aware-routing.svg)

In Auto, supported classifiers can use bounded prior exchanges to inform tier selection. Conversation history is off by default and only global configuration can enable it. Prior exchange text can reach an external classifier; filtering is best effort. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

### Model affinity

![Affinity retains a successful model only while it remains in the final eligible pool.](docs/assets/readme/affinity.svg)

Auto retains a proven successful model when it remains in the selected tier's final eligible pool. Affinity does not override exclusions, billing preferences or explicit choices. It can reduce unnecessary switching, but does not guarantee provider cache reuse or savings. See [affinity](docs/guide/auto-routing.md#keep-an-eligible-model-within-a-tier).

### Dimout and economic policy

![Dimout observes allowance pressure and identifies eligible alternatives; configured policy can prefer an alternative.](docs/assets/readme/dimout.svg)

Dimout observe mode leaves selection unchanged; configured policy can prefer listed alternatives on eligible automatic routes. Supported stock Pi 1.9.0 Codex foreground responses can supply allowance observations without an extra request, subject to host and transport requirements. Other bindings can use manual facts.

Configure reserves and preferences for subscription, metered or free models using explicit economic facts. Bifrost does not provide an account-level spend cap or promise savings. See [economic policy and Dimout](docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

### Bounded failure recovery

Keep unavailable models out of eligible pools with persistent reliability circuits and provider pauses. Auto supports alternate-model failover within eligible Pi-owned retries and optional bounded allowance recovery. Recovery requires proven empty failures, unchanged authority and eligible alternatives; it never extends Pi's retry budget. Opt-in allowance recovery permits one alternate attempt after Pi finishes its retries. Usage or billing rejections pause the configured provider ID by default, even without recovery enabled. These pauses are not account quota checks. See [reliability and migration](docs/guide/reliability-and-cache.md) and [provider prompt caching](docs/guide/prompt-caching.md).

### Your models, your rules

- Custom tiers, exact model bindings, explicit fallback boundaries and eight named selection strategies (including `fastest`, an alias for list order).
- Optional prompt, direct TypeSafe and Pi-native classifiers, with local classification caching and configurable fallback.
- Offline previews, route inspection, session pinning and manual overrides.

See [configuration](docs/guide/configuration.md), [classifier backends](docs/guide/classifiers.md) and [routing controls](docs/guide/routing-controls.md).

## Configure tiers

Example model pools in `.pi/bifrost.json` (merge into your existing configuration):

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

[Configuration reference](docs/guide/configuration.md)

## Inspect and control routes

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

Classification is enabled by default. On a cache miss, the classifier can receive your prompt. The local cache stores normalized prompt terms and selected tiers, not assistant responses; treat these terms as sensitive. The generation provider still receives your prompt.

- `/bifrost classifier off` disables classification for this session; set `classifier.enabled: false` in config for a durable default.
- Set `cache.enabled: false` to stop cache use. Run `/bifrost cache clear` to remove saved entries.

See [classifier privacy and legacy settings](docs/guide/classifiers.md) and [local cache](docs/guide/reliability-and-cache.md#local-classification-cache).

## Router SDK

Use the experimental, resolve-only routing SDK in your own Node.js application. Supply a model inventory and policy; receive an inspectable routing decision for your host to execute.

```js
import { createRouter } from "pi-bifrost/router";
```

The default routing path requires no Pi runtime, API keys or network access. See [docs/router-api.md](docs/router-api.md) and the shipped `examples/router-standalone.mjs` plus `examples/host-adapter.mjs`.

## Advanced

[Bifrost Patterns](https://github.com/iamaamir/bifrost-pattern)

## License

MIT. See [LICENSE](LICENSE).

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)
