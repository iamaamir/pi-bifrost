# Pi-Bifrost

[Getting started](docs/guide/getting-started.md) · [Configuration](docs/guide/configuration.md) · [Classifier backends](docs/guide/classifiers.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Examples](examples/README.md) · [Development](DEVELOPMENT.md)

![Pi-Bifrost social card](docs/social-card.png)

Use the right model for each Pi coding-agent turn. Route by task, preserve subscription allowances, and recover from eligible model failures without giving up control of your policy.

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

**4. Verify your routing policy**

```text
/bifrost validate
/bifrost preview --offline --trace Fix a typo
```

Check your configuration and inspect the routing decision without an external classifier call. Remove `--offline` to include the configured classifier (provider charges may apply).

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

## Classification

**Route by the work, not by a fixed model.** Bifrost classifies a prompt into a tier using your criteria. Your model pools and routing policy then select an eligible model.

![Illustrative task classification into quick, general and frontier tiers.](docs/assets/readme/classification.svg)

Choose a prompt-based classifier, direct TypeSafe/Jev, or any Pi-supported classifier.

Run `/bifrost classifier` to select your classifier backend and model. Use your own tier names and criteria. Direct classifiers support a confidence threshold; low-confidence judgments can fall back to configured alternatives. Classification is optional: local rules and a default tier can route without an extra model call.

<details>
<summary>Example classification configuration</summary>

Example for configured quick, general and frontier tiers with a supported Pi-native classifier.

```json
{
  "classifier": {
    "backend": "pi-native",
    "minConfidence": 0.8,
    "fallback": "regex",
    "totalTimeoutMs": 2000,
    "criteria": {
      "quick": "Bounded, reversible work",
      "general": "Normal implementation",
      "frontier": "Complex or high-consequence work"
    }
  }
}
```

</details>

### Cache and bounded fallback

![Example external classification, exact local cache reuse and timeout fallback.](docs/assets/readme/classification-cache.svg)

Choose prompt, TypeSafe or Pi-native classifiers. Reuse eligible local classification decisions; exact matching is the default. Set an external classification time budget and continue with local rules/default routing when it expires. Context-eligible Auto turns bypass the cache.

See [configuration](docs/guide/configuration.md), [classifier backends](docs/guide/classifiers.md) and [routing controls](docs/guide/routing-controls.md).

<details>
<summary>Example configuration</summary>

Example with context disabled; configure a suitable classifier model if required.

```json
{
  "classifier": {
    "backend": "prompt",
    "totalTimeoutMs": 2000,
    "fallbackToRegex": true
  },
  "cache": {
    "enabled": true,
    "threshold": 1
  }
}
```

</details>

## Features

Examples are partial configurations. Adapt model IDs and merge with your effective configuration. Economics blocks replace whole inherited blocks.

### Context-aware routing

![Illustrative context-aware routing: the same prompt can resolve to different tiers depending on prior exchanges.](docs/assets/readme/context-aware-routing.svg)

Route by conversation context, not just the latest prompt. Supported Auto classifiers can receive bounded prior exchanges with best-effort filtering. Global opt-in only. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

<details>
<summary>Example configuration</summary>

Global config only; supported classifier and Auto required. Merge with complete criteria for every configured tier.

```json
{
  "classifier": {
    "backend": "pi-native",
    "context": {
      "enabled": true,
      "maxExchanges": 3
    }
  }
}
```

</details>

### Sticky routing (model affinity)

![Affinity retains a successful model only while it remains in the final eligible pool.](docs/assets/readme/affinity.svg)

Keep the same successful model across Auto turns, even across tiers, while it remains in the final eligible pool. Sticky routing can override the strategy winner, but cannot restore an excluded model. This reduces unnecessary switching and can preserve provider cache locality. Unlike pinning, affinity yields to routing policy and explicit choices. Cache reuse and savings are not guaranteed. See [affinity](docs/guide/auto-routing.md#keep-an-eligible-model-within-a-tier).

<details>
<summary>Example configuration</summary>

Sticky retention is already the Auto default. This explicit setting is for Auto, not physical routing.

```json
{
  "schemaVersion": 2,
  "affinity": {
    "mode": "sticky"
  }
}
```

</details>

### Dimout · save your allowance for work that needs it

**Do not wait for your Codex allowance to run out before changing models.**

Suppose you use Codex for everyday coding and architecture reviews, with Claude available in your quick tier. Set Dimout to prefer Claude when Codex has 25% of its allowance remaining.

![Simulated Dimout session showing allowance pressure, routing decisions and unaffected frontier work](docs/assets/readme/dimout.svg)

| Codex allowance remaining | Quick: fix a typo | Frontier: review architecture |
| --- | --- | --- |
| Above 25% | Normal routing (Codex) | Normal routing (Codex) |
| 25% or less · observe | Codex; show notice | Codex |
| 25% or less · policy | Prefer Claude if eligible | Codex |
| Fresh reading above 25% | Remove Dimout preference | Normal routing |

Example selections assume Codex is the normal choice in both tiers.

**How it works:** Bifrost reads a fresh allowance observation, checks the classified tier and configured threshold, then prefers an eligible alternative in policy mode. Observe mode shows the opportunity without changing routing.

- **No extra allowance requests:** qualified stock Pi 1.9.0 Codex SSE responses can supply observations from normal foreground work. Other bindings require manual facts.
- **Your policy stays in control:** only configured automatic tiers are affected. Explicit model choices, retries and continuations are not redirected by Dimout.
- **Safe defaults:** stale or missing readings, or no eligible alternative, leave normal selection in place.

Dimout is not a hard quota or a guarantee of remaining capacity. See [Dimout configuration](docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

<details>
<summary>Example configuration</summary>

Replace the example Claude ID with an eligible exact model in your quick pool. Qualified foreground readings required; use observe mode to preview without changing selection.

```json
{
  "schemaVersion": 2,
  "economics": {
    "mode": "policy",
    "scopes": {
      "codex": {
        "kind": "provider",
        "provider": "openai-codex"
      }
    },
    "sources": [],
    "admission": [],
    "dimout": {
      "tiers": {
        "quick": {
          "scopeRef": "codex",
          "alternatives": [
            "anthropic/claude-example"
          ],
          "remainingRatioAtOrBelow": 0.25
        }
      }
    }
  }
}
```

</details>

### Subscription-aware routing and reserves

![Example subscription preference and tier-specific allowance reserve.](docs/assets/readme/economics.svg)

Prefer subscription, free or metered models within eligible pools. Configure provider/model allowance windows and tier-specific reserves using explicit economic facts. Observe before enabling policy. No account-level spend cap or guaranteed savings. See [configuration](docs/guide/configuration.md).

<details>
<summary>Example configuration</summary>

Supply fresh confirmed observations for the source and window. Observe does not enforce reserves.

```json
{
  "schemaVersion": 2,
  "economics": {
    "mode": "observe",
    "preference": {
      "billingClass": "subscription"
    },
    "scopes": {
      "codex": {
        "kind": "provider",
        "provider": "openai-codex"
      }
    },
    "sources": [
      {
        "id": "manual",
        "scopeRef": "codex",
        "authority": "declared"
      }
    ],
    "admission": [
      {
        "id": "reserve",
        "scopeRef": "codex",
        "windowId": "weekly",
        "reserveRatio": 0.2,
        "unknown": "ignore"
      }
    ],
    "tierOverrides": {
      "frontier": {
        "reserve": {
          "reserveRatio": 0
        }
      }
    }
  }
}
```

</details>

### Circuit breakers and provider protection

![Model circuits isolate individual failures; provider pauses exclude all models under the affected provider ID.](docs/assets/readme/reliability.svg)

Repeated failures open a model circuit. Rate limits pause the provider; usage and billing rejections do so by default. Reliability state survives restarts. After cooldown, a controlled model recovery trial can restore eligibility.

Inspect active pauses and recovery trials with `/bifrost reliability`. Provider pauses are not account quota checks. See [reliability](docs/guide/reliability-and-cache.md).

<details>
<summary>Example configuration</summary>

Ordinary rate-limit throttles use separate timing.

```json
{
  "reliability": {
    "enabled": true,
    "failureThreshold": 3,
    "windowMinutes": 5,
    "cooldownMinutes": 60,
    "cooldownOnAllowanceExhausted": true,
    "allowanceCooldownScope": "provider"
  }
}
```

</details>

### Automatic failover

![Illustrative Auto session: an empty settled failure leads to an eligible alternate within Pi-owned retries.](docs/assets/readme/failover.svg)

When a model fails before producing any assistant content or tool activity, Auto can select an eligible, untried alternate during a remaining Pi-owned retry. Pi controls retry timing and limits. Partial output or tool activity prevents Bifrost substitution. Opt-in terminal allowance recovery permits one alternate attempt under its separate safety conditions. See [recovery options](docs/guide/reliability-and-cache.md#auto-recovery-options).

<details>
<summary>Example configuration</summary>

Requires eligible Pi-owned retries. Terminal allowance recovery is separately opt-in.

```json
{
  "reliability": {
    "enabled": true,
    "failover": true,
    "retryOnAllowanceExhausted": false
  }
}
```

</details>

### Provider boundaries and sign-in eligibility

![Example provider allowlist, confirmed sign-in exclusion and strict tier fallback boundary.](docs/assets/readme/routing-boundaries.svg)

Restrict providers globally or per tier. Project layers can narrow access. Optionally exclude confirmed sign-in failures and define exactly which fallback tiers are allowed. Unresolved sign-in checks do not exclude providers.

<details>
<summary>Example configuration</summary>

Use your configured provider IDs and tiers.

```json
{
  "schemaVersion": 2,
  "routingScope": {
    "providers": [
      "openai-codex",
      "anthropic"
    ],
    "tiers": {
      "frontier": {
        "providers": [
          "openai-codex"
        ]
      }
    }
  },
  "signInEligibility": "exclude",
  "tierPolicies": {
    "quick": {
      "fallbackTiers": [
        "general"
      ]
    },
    "frontier": {
      "fallbackTiers": []
    }
  }
}
```

</details>

### Per-tier selection strategies

![Example quick tier chooses lower combined token cost while frontier chooses a larger context window.](docs/assets/readme/selection-strategies.svg)

Set a default strategy and override it per tier. Strategies select from the eligible model pool, not the entire provider catalog.

| Strategy | Selects |
| --- | --- |
| `first` | First eligible model in pool order |
| `fastest` | First eligible model in a preordered pool; no live latency measurement |
| `cheapest` | Lowest combined input and output token price |
| `cheapest_input` | Lowest input token price |
| `cheapest_output` | Lowest output token price |
| `largest_context` | Largest context window |
| `best_value` | Lowest combined token price per context token |
| `random` | Random eligible model |

Price strategies use model metadata, not actual request cost or subscription allowance. Sticky routing can retain an eligible model instead of the strategy winner.

<details>
<summary>Example configuration</summary>

Strategies operate on eligible pools.

```json
{
  "strategy": "first",
  "categoryStrategies": {
    "quick": "cheapest",
    "frontier": "largest_context"
  }
}
```

</details>

## Configure your policy

Bifrost combines three configuration layers, from broadest to most specific:

| Layer | Purpose |
| --- | --- |
| Global (Pi agent directory) | Personal defaults across projects |
| Workspace (`bifrost.json`) | Shared workspace policy |
| Project (`.pi/bifrost.json`) | Project-specific settings |

More specific settings override inherited settings according to the merge rules. Provider allowlists intersect, so a project cannot widen an inherited restriction. Economics blocks replace whole inherited blocks. See the [configuration reference](docs/guide/configuration.md).

### Configure tiers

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
| `/bifrost` | Open the interactive control dashboard. |
| `/bifrost cost` | Inspect recorded session token usage and estimated cost. |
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
