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

[Getting started](docs/guide/getting-started.md)

## Speak your policy into existence

Describe your routing policy in plain English. Your agent validates, previews and applies it.

![Illustrative Pi session: an agent inspects, validates and previews an economic routing policy.](docs/assets/readme/agent-configuration.svg)

**Intelligent model routing**

> Configure Bifrost for my daily development workflow. Use economical models for routine changes, capable models for implementation, and strong reasoning models for architecture and security reviews. Define classification criteria, enable context-aware routing, retain successful models when eligible, and prevent unnecessary escalation.

**Subscription and allowance management**

> Configure Bifrost to prefer my subscription models over metered APIs. Reserve the last 20% of my provider allowances for complex tasks. Use Dimout to identify alternatives for routine work when my Codex allowance reaches 25%. Use confirmed allowance readings, start in observe mode, and show me the proposed routing behavior.

**Reliable and controlled routing**

> Configure this project to use only my approved providers. Exclude providers with confirmed sign-in failures, enable safe failover, and pause providers when their allowances are exhausted. Set strict tier fallback boundaries, limit external classification to two seconds, and validate and preview the policy before applying it.

See [configuration workflow](skills/configure-bifrost/SKILL.md#workflow).

## Features

### Context-aware routing

![Illustrative context-aware routing: the same prompt can resolve to different tiers depending on prior exchanges.](docs/assets/readme/context-aware-routing.svg)

Route by conversation context, not just the latest prompt. Supported Auto classifiers can receive bounded prior exchanges with best-effort filtering. Global opt-in only. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

### Model affinity

![Affinity retains a successful model only while it remains in the final eligible pool.](docs/assets/readme/affinity.svg)

Keep the same successful model across Auto turns, even across tiers, while it remains eligible. This reduces unnecessary switching and can preserve provider cache locality. Unlike pinning, affinity yields to routing policy and explicit choices. Cache reuse and savings are not guaranteed. See [affinity](docs/guide/auto-routing.md#keep-an-eligible-model-within-a-tier).

### Dimout · preserve your allowance

![Illustrative Dimout session: Codex allowance reaches 25% and eligible quick requests move to Claude while frontier routing remains unchanged.](docs/assets/readme/dimout.svg)

Keep Codex available for complex work by preferring an eligible Claude model for routine tasks when Codex allowance reaches your configured threshold. Dimout applies only to configured eligible automatic routes. Observe mode leaves routing unchanged; policy mode can prefer eligible listed alternatives. Supported stock Pi 1.9.0 Codex responses supply allowance observations without extra requests; other bindings use manual facts.

See [Dimout](docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

### Subscription-aware routing and reserves

![Example subscription preference and tier-specific allowance reserve.](docs/assets/readme/economics.svg)

Prefer subscription, free or metered models within eligible pools. Configure provider/model allowance windows and tier-specific reserves using explicit economic facts. Observe before enabling policy. No account-level spend cap or guaranteed savings. See [configuration](docs/guide/configuration.md).

### Circuit breakers and provider protection

![Model circuits isolate individual failures; provider pauses exclude all models under the affected provider ID.](docs/assets/readme/reliability.svg)

Repeated failures open a model circuit. Rate limits pause the provider; usage and billing rejections do so by default. Reliability state survives restarts. After cooldown, a controlled model recovery trial can restore eligibility.

Inspect active pauses and recovery trials with `/bifrost reliability`. Provider pauses are not account quota checks. See [reliability](docs/guide/reliability-and-cache.md).

### Automatic failover

![Illustrative Auto session: an empty settled failure leads to an eligible alternate within Pi-owned retries.](docs/assets/readme/failover.svg)

Auto can switch to an eligible alternate within Pi-owned retries. Opt-in allowance recovery permits one alternate attempt after retries end. Both require proven empty failures and unchanged authority; neither permits arbitrary replay. See [recovery options](docs/guide/reliability-and-cache.md#auto-recovery-options).

### Provider boundaries and sign-in eligibility

![Example provider allowlist, confirmed sign-in exclusion and strict tier fallback boundary.](docs/assets/readme/routing-boundaries.svg)

Restrict providers globally or per tier. Project layers can narrow access. Optionally exclude confirmed sign-in failures and define exactly which fallback tiers are allowed. Unresolved sign-in checks do not exclude providers.

### Per-tier selection strategies

![Example quick tier chooses lower combined token cost while frontier chooses a larger context window.](docs/assets/readme/selection-strategies.svg)

Choose from eight strategies per tier: first, fastest (first in a preordered pool), cheapest, cheapest input, cheapest output, largest context, best value and random. Define custom tiers, classification criteria and exact model rules.

### Classification cache and bounded fallback

![Example external classification, exact local cache reuse and timeout fallback.](docs/assets/readme/classification-cache.svg)

Choose prompt, TypeSafe or Pi-native classifiers. Reuse eligible local classification decisions; exact matching is the default. Set an external classification time budget and continue with local rules/default routing when it expires. Context-eligible Auto turns bypass the cache.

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

## Router SDK

Embed the experimental, resolve-only Node.js router in your own host. Supply models and policy; receive an inspectable routing decision.

```js
import { createRouter } from "pi-bifrost/router";
```

No Pi runtime, API keys or network access on the default path. [SDK reference](docs/router-api.md) · [Standalone example](examples/router-standalone.mjs) · [Host adapter](examples/host-adapter.mjs)

## Advanced

[Bifrost Patterns](https://github.com/iamaamir/bifrost-pattern)

<details>
<summary>Privacy</summary>

Classification is on by default and can send prompts to the classifier on cache misses. The local cache stores sensitive prompt terms and tiers, not assistant responses. The generation provider still receives prompts.

- `/bifrost classifier off` disables classification for this session; set `classifier.enabled: false` in config for a durable default.
- Set `cache.enabled: false` to stop cache use. Run `/bifrost cache clear` to remove saved entries.

See [classifier privacy and legacy settings](docs/guide/classifiers.md) and [local cache](docs/guide/reliability-and-cache.md#local-classification-cache).

</details>

## License

MIT. See [LICENSE](LICENSE).

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)
