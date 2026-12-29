# Pi-Bifrost

[Getting started](docs/guide/getting-started.md) · [Configuration](docs/guide/configuration.md) · [Classifier backends](docs/guide/classifiers.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Examples](examples/README.md) · [Development](DEVELOPMENT.md)

![Pi-Bifrost social card](docs/social-card.png)

**Your workflow. Your models. Your routing policy.**

You set the rules. Bifrost does the rest.

Pi-Bifrost chooses a model for each task in Pi, using your existing providers and credentials.

**Install:** `pi install npm:pi-bifrost` · [Get started](#install)

---

## Features at a glance

| Feature | Benefit |
| --- | --- |
| **[Agent-driven configuration](#speak-your-policy-into-existence)** | Describe a policy and preview it. |
| **[Intelligent routing](#classification)** | [Context](#context-aware-routing), [custom tiers](#build-your-own-tiers) and [strategies](#per-tier-selection-strategies). |
| **[Dimout](#dimout--save-your-allowance-for-work-that-needs-it)** | Preserve allowance with listed alternatives when low. |
| **[Sticky routing (model affinity)](#sticky-routing-model-affinity)** | Keep a successful Auto model while eligible. |
| **[Automatic failover](#automatic-failover)** | Recover Auto failures with no output during Pi retries. |
| **[Subscription-aware routing](#subscription-aware-routing-and-reserves)** | Prefer subscriptions and reserve capacity. |

**More control**

| Feature | Benefit |
| --- | --- |
| **Routing controls** | [Override a tier](#inline-tier-override), [set rules](#deterministic-routing-rules) or [pin](#inspect-and-control-routes). |
| **Provider protection** | [Pause failing models and providers](#circuit-breakers) and [set provider boundaries](#provider-boundaries). |
| **Classification cache** | [Reuse decisions and bound classifier calls](#cache-and-bounded-fallback). |
| **Policy and model management** | [Policy layers](#configure-your-policy), [setup](#install) and [discovery](#model-discovery). |
| **Visibility** | [Preview, inspect and estimate costs](#inspect-and-control-routes). |

Explore the [experimental Router SDK](#router-sdk).

---

## Install

Install in [Pi](https://pi.dev):

```sh
pi install npm:pi-bifrost
```

Restart Pi if it doesn't load.

On first use, with no configuration, route file, runtime preference or routing override, Bifrost probes Pi's catalog in the background, saving successful pools to `.pi/bifrost.json`; the first message can run during probes. Probes may use credits or hit rate limits; if all fail, it warns and saves nothing. `{}` does not block setup. `/bifrost init` asks before writing.

![Physical routing and Auto per-request dispatch.](docs/assets/readme/routing-modes.svg)

- **Physical (default):** Changes Pi's active model before each routed turn.
- **Auto:** `bifrost/auto` in `/model` dispatches per request with sticky routing and bounded failover. Context-aware classification needs separate opt-in.

Classification is on by default and may send prompts to the classifier. See [privacy](#privacy-and-cost).

<details>
<summary>Verify your setup before sending a prompt</summary>

```text
/bifrost validate
/bifrost inspect
/bifrost preview --offline --trace Fix a typo
```

`validate` checks the loaded configuration and model references. `inspect` shows pools and status without routing, classifying or probing. `preview --offline` shows the selected tier, model and reason for one prompt without generating or sending it to the classifier. Remove `--offline` to include the configured classifier (it may receive the prompt and incur provider charges).

</details>

### Send your first routed prompt

Send a message or tier prefix:

```text
Explain what this project does
quick reply with OK
```

Bifrost removes the prefix and routes according to your selected tier and fallback policy. Both send real requests; usage may apply.

[Auto routing](docs/guide/auto-routing.md)

---

## Speak your policy into existence

Ask your agent and sit back. Review the proposed policy before you apply it.

![Agent previews policy.](docs/assets/readme/agent-configuration.svg)

> Configure Bifrost for my daily development workflow. Use economical models for routine changes, capable models for implementation, and strong reasoning models for architecture and security reviews. Define classification criteria, enable context-aware routing, retain successful models when eligible, and prevent unnecessary escalation. Preview the proposed policy and ask for my approval before applying.

<details>
<summary>More prompts for subscription management and reliability</summary>

**Subscription and allowance management**

> Configure Bifrost to prefer my subscription models over metered APIs. Reserve the last 20% of my provider allowances for complex tasks. Use Dimout to identify alternatives for routine work when my Codex allowance reaches 25% or less. Use confirmed allowance readings (manual facts if required), start in observe mode, preview the proposed routing behavior, and ask for my approval before applying.

**Reliable and controlled routing**

> Configure this project to use only my approved providers. Exclude providers with confirmed sign-in failures, enable safe failover, and pause providers when their allowances are exhausted. Set strict tier fallback boundaries, limit external classification to two seconds, validate and preview the policy, and ask for my approval before applying it.

</details>

Preview is offline and saves nothing; writes need an explicit request; live probes need separate approval. See [workflow](skills/configure-bifrost/SKILL.md#workflow).

---

## Intelligent routing

Merge examples with your configuration; use your model IDs.

### Classification

A commit message can route to `quick`; a flaky-test investigation to `frontier`.

**Smart routing, guided by your policy.** The optional classifier selects a tier; your strategy picks an eligible model.

![Task tiers: quick, general and frontier.](docs/assets/readme/classification.svg)

Use `/bifrost classifier` to choose a backend; local rules and the default tier need no classifier call. See [classifiers](docs/guide/classifiers.md).

<details>
<summary>Agent prompt and configuration example</summary>

```text
Inspect my configured tiers and available classifiers. Propose criteria for routine changes, implementation and high-consequence work, with examples and exclusions. Choose a supported classifier, bound external classification and test the proposed criteria. Preview the policy and ask for my approval before applying it or sending prompts to a provider.
```

**JSON configuration**

Example for configured quick, general and frontier tiers with a supported Pi-native classifier.

```json
{
  "classifier": {
    "backend": "pi-native",
    "minConfidence": 0.8,
    "fallback": "regex",
    "totalTimeoutMs": 2000,
    "criteria": {
      "quick": {
        "what": "Bounded, reversible work",
        "notFor": "Security or concurrency changes",
        "examples": ["Fix a button label"]
      },
      "general": "Normal implementation",
      "frontier": "Complex or high-consequence work"
    }
  }
}
```

</details>

### Context-aware routing

Context-aware routing is a separate global opt-in for supported Auto classifiers using bounded prior exchanges; history is off by default. External classifiers can receive prior text; filtering is best effort and sensitive text can remain. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

<details>
<summary>Agent prompt and configuration example</summary>

![Context-aware routing with prior exchanges.](docs/assets/readme/context-aware-routing.svg)

```text
Use bounded prior settled conversation exchanges for Auto follow-ups. Verify the classifier supports native context, explain what text it may receive and propose global opt-in with at most three exchanges. Preview the change and ask for my approval before turning it on.
```

**JSON configuration**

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

### Build your own tiers

Create pools for review, docs, long context or local models; prefer exact IDs. See [model pools](docs/guide/configuration.md#tier-model-pools).

<details>
<summary>Agent prompt and configuration example</summary>

![Custom model pools: review, longcontext and docs.](docs/assets/readme/custom-tiers.svg)

```text
Inspect my global, workspace and project config. Propose custom review, docs and longcontext tiers using available models, complete classifier criteria if needed, per-tier strategies and explicit fallback boundaries. Keep existing handwritten pools and provider restrictions; validate and preview, then ask for my approval before applying.
```

**JSON configuration**

Add your own tiers to the effective config. This self-contained example uses regex/default routing without external classification or cached classification. Use your model IDs.

```json
{
  "schemaVersion": 3,
  "description": "Project-specific routing tiers",
  "default": "docs",
  "models": {
    "description": "Allowed model pools",
    "docs": ["provider/fast-model"],
    "review": ["provider/reasoning-model", "provider/backup-model"],
    "longcontext": ["provider/large-context-model"]
  },
  "categoryStrategies": {
    "docs": "cheapest",
    "review": "first",
    "longcontext": "largest_context"
  },
  "tierPolicies": {
    "review": {"fallbackTiers": []}
  },
  "classifier": {"enabled": false},
  "cache": {"enabled": false},
  "rules": [
    {"pattern": "\\bcode review\\b", "model": "review"},
    {"pattern": "\\blarge codebase\\b", "model": "longcontext"}
  ]
}
```

Schema version 3 supports inline `description` metadata in dynamic maps. Descriptions do not affect routing.

</details>

### Per-tier selection strategies

Choose by cost, context or pool order. Price strategies use metadata, not actual cost or allowance; sticky routing can keep an eligible model. See [strategies](docs/guide/configuration.md#selection-strategies).

<details>
<summary>Agent prompt and configuration example</summary>

![Quick tier chooses lower combined token cost while frontier chooses a larger context window.](docs/assets/readme/selection-strategies.svg)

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

```text
Choose selection strategies per tier from my current model metadata. Use low combined token prices for routine work and large context for complex work. Explain the difference between first, fastest, cheapest, and sticky affinity; preview and ask for my approval before applying.
```

**JSON configuration**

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

### Sticky routing (model affinity)

Auto keeps the last proven successful model while eligible in the chosen tier, even if your strategy prefers another. Policy and explicit choices override it; reuse and savings are not guaranteed. Physical routing defaults off. See [affinity](docs/guide/auto-routing.md#keep-an-eligible-model-within-a-tier) and [prompt caching](docs/guide/prompt-caching.md).

<details>
<summary>Agent prompt and configuration example</summary>

![Affinity keeps an eligible successful model.](docs/assets/readme/affinity.svg)

```text
Keep the last proven successful Auto model when it remains in the final eligible pool. Show me what affinity would retain and what exclusions can force a switch. Preserve my strategy, explicit choices and tier boundaries. Preview the effect and ask for my approval before applying.
```

**JSON configuration**

Sticky retention is already the Auto default. The `affinity` namespace applies to both Auto and physical routing. Bifrost blocks physical user turns before sending when `sticky` is enabled. Use `observe` for physical routing, use `off` to disable retention in Auto, or omit the namespace to keep the Auto default. `observe` reports the Auto anchor without changing selection.

```json
{
  "schemaVersion": 2,
  "affinity": {
    "mode": "observe"
  }
}
```

</details>

### Cache and bounded fallback

Reuse tier decisions, not responses. Bound classifier calls; timeouts or failures fall back to local rules or the default tier. Exact hits need the same prompt order unless `cache.threshold` enables fuzzy matches; context-eligible Auto turns and Pi-native Auto-pick bypass it. See [cache settings](docs/guide/reliability-and-cache.md#local-classification-cache).

<details>
<summary>Agent prompt and configuration example</summary>

![External classification, exact local cache reuse and timeout fallback.](docs/assets/readme/classification-cache.svg)

```text
Keep exact local classification reuse, bound external classification to two seconds, and use local rules or the default tier on timeout. Show how to opt out of caching and clear retained prompt terms. Preview offline and ask for my approval before applying; do not make a paid classifier call without approval.
```

**JSON configuration**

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

---

## Subscription and allowance management

### Dimout · save your allowance for work that needs it

**Spend smarter. Preserve your allowances.** Set allowance thresholds and list alternatives for routine tiers.

When a fresh reading reaches your threshold, Dimout can prefer a listed alternative for automatically classified tasks. It preserves allowance and can steer routine work to a lower-cost listed model; it does not rank by price or guarantee savings.

Example: at 25% or less remaining Codex allowance, prefer Claude for `quick` and keep Codex for `frontier`.

![Dimout allowance pressure and routing decisions.](docs/assets/readme/dimout.svg)

**Observe first, then enable policy.** Observe reports alternatives without changing selection. Policy prefers an eligible listed alternative for automatic tiers; explicit choices, retries and continuations stay unchanged. Missing, stale or conflicting readings or no eligible alternative keep normal selection. Recovery restores normal routing when pressure clears across qualifying windows.

Dimout is not a quota or capacity guarantee. It is separate from hard reserves (which exclude models) and billing preference. See [Dimout configuration](docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

<details>
<summary>Agent prompt and configuration example</summary>

```text
Protect my Codex provider allowance. Prefer an eligible Claude alternative for quick tasks at 25% remaining or less, leaving frontier routing unchanged. Preserve my existing economics mode; start in observe if new. Confirm supported live evidence or ask me for fresh manual facts; never invent quota. Preview the proposed policy and ask for my approval before applying.
```

**JSON configuration**

Replace the example Claude ID with an eligible exact model in your quick pool. Qualified foreground readings required. This pressure-only example uses observe mode. Change Economics to `policy` to enable the preference here. To observe Dimout while other economic policies stay active, set `economics.dimout.mode` to `"observe"` instead.

```json
{
  "schemaVersion": 2,
  "economics": {
    "mode": "observe",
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

![Subscription preference and tier reserve.](docs/assets/readme/economics.svg)

Prefer subscriptions in eligible pools and reserve capacity per tier. Use declared or estimated facts; Bifrost does not query billing APIs. Observe first; no spend cap or guaranteed savings. See [configuration](docs/guide/configuration.md).

<details>
<summary>Agent prompt and configuration example</summary>

```text
Prefer my subscription models when supported by fresh billing facts. Propose a 20% allowance reserve for routine work and an explicit frontier exception. Start in observe mode if new, show the effects, preview, and ask for my approval before applying or enforcing. Do not guess billing or allowance readings.
```

**JSON configuration**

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

---

## Reliability and provider protection

### Automatic failover

![Empty failure triggers eligible alternate inside Pi retries.](docs/assets/readme/failover.svg)

Automatic failover works only in Auto. A failure before output or tool activity lets Auto try an eligible untried alternate inside a remaining Pi-owned retry; partial output or tool activity blocks substitution. Native failover defaults on; `reliability.failover: false` disables it.

Separate opt-in terminal recovery allows one alternate **after** Pi retries for explicit usage or billing rejections with proven empty failures and unchanged authority; it does not stack with native failover. See [recovery](docs/guide/reliability-and-cache.md#auto-recovery-options).

<details>
<summary>Agent prompt and configuration example</summary>

```text
Enable safe Auto failover only within Pi-owned retries. Keep explicit tier and provider boundaries. Explain how Bifrost stops substitution after partial output or tool activity, and when the separately opt-in terminal allowance recovery can make one alternate attempt. Preview the change and ask for my approval before applying.
```

**JSON configuration**

Native failover is on by default. Set `failover: false` to disable it, or set `retryOnAllowanceExhausted: true` only if you also want the separate, bounded terminal allowance recovery. Requires eligible Pi-owned retries.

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

### Circuit breakers

![Model circuits and provider pauses.](docs/assets/readme/reliability.svg)

Repeated failures open a model circuit. Rate limits, usage and billing rejections pause the provider by default; state survives restarts, and one trial after cooldown can restore it. Provider pauses are not quota checks. See [reliability](docs/guide/reliability-and-cache.md).

<details>
<summary>Agent prompt and configuration example</summary>

```text
Configure model circuit breakers and provider pauses for repeated failures and allowance rejections. Preserve persisted reliability state. Show how to inspect pauses and recovery, and explain what a provider pause does not tell me about quota. Preview the change and ask for my approval before applying.
```

**JSON configuration**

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

---

## Routing and policy controls

### Inline tier override

Start with a tier key, like `quick`. Bifrost skips classification, removes the prefix and routes according to your selected tier and fallback policy; strategy and eligibility apply. `fallbackTiers: []` stops fallback. Unknown or disabled prefixes stay ordinary text.

<details>
<summary>Agent prompt and configuration example</summary>

```text
quick commit the changes
frontier investigate the flaky test
deep debug the intermittent deadlock
```

![A tier prefix chooses the tier and is removed from the prompt.](docs/assets/readme/inline-override.svg)

```text
Add a custom deep tier for difficult reasoning using models I already have access to. Set its fallback boundary and strategy explicitly. Show me how to invoke it with a normal Pi message starting with deep, and explain what the selected model receives. Preview the change and ask for my approval before applying.
```

**JSON configuration**

Add this tier to your existing model pools. If you use a direct classifier, add criteria for the new tier in the same change.

```json
{
  "schemaVersion": 2,
  "models": {
    "deep": ["provider/reasoning-model"]
  },
  "tierPolicies": {
    "deep": {"fallbackTiers": []}
  }
}
```

</details>

### Deterministic routing rules

Route known tasks with case-insensitive regex rules. Exact model rules run before classifiers; tier rules run after. See [routing rules](docs/guide/configuration.md#tier-rules).

<details>
<summary>Agent prompt and configuration example</summary>

![Exact model rule takes precedence over classification; tier rules are evaluated later.](docs/assets/readme/routing-rules.svg)

```text
Configure a local rule for commit messages and a direct-model rule for security reviews when an approved exact model is known. Preserve provider restrictions. Test representative matching and nonmatching prompts with offline preview, explain which rule wins, and ask for my approval before applying.
```

**JSON configuration**

This example uses local rules only. Use an exact model ID from your registry.

```json
{
  "classifier": {"enabled": false},
  "cache": {"enabled": false},
  "rules": [
    {"pattern": "\\bsecurity audit\\b", "model": "provider/review-model"},
    {"pattern": "\\bcommit message\\b", "model": "quick"}
  ],
  "default": "general"
}
```

A project `.pi/bifrost-routes.json` overrides a workspace `bifrost-routes.json` and configured `rules`. An invalid override disables regex rules rather than activating lower-priority rules.

</details>

### Provider boundaries

Restrict Bifrost routing globally or per tier without restricting Pi's manual picker. Layers only narrow access. Exclude confirmed sign-in failures; unresolved checks do not exclude.

<details>
<summary>Agent prompt and configuration example</summary>

![Provider allowlist, confirmed sign-in exclusion and strict tier fallback boundary.](docs/assets/readme/routing-boundaries.svg)

```text
Restrict Bifrost routing to my approved provider IDs, narrow the frontier tier, and set explicit fallback tiers. Propose confirmed sign-in exclusion without blocking unknown checks. Verify effective inherited restrictions and show excluded candidates. Preview the change and ask for my approval before applying.
```

**JSON configuration**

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

### Configure your policy

Set global (`~/.pi/agent/bifrost.json`), workspace (`bifrost.json`) or project (`.pi/bifrost.json`) policy; specific layers override inherited settings; allowlists only narrow. Invalid sources cannot be hidden. Run `/bifrost reload` and `/bifrost validate` after edits. See [configuration](docs/guide/configuration.md).

### Model discovery

Probe models with `/bifrost probe` (charges may apply); availability is not capability. Reconcile catalog changes; removals need complete, fresh, auth-known inventory. Apply only the reviewed digest. See [reconciliation](docs/guide/workflows.md#reconcile-generated-model-membership).

<details>
<summary>Agent prompt and configuration example</summary>

![Fresh registry inventory and reviewed changes to generated tier membership.](docs/assets/readme/model-discovery.svg)

```text
Inspect my existing model pools and provider inventory. Propose a reconciliation preview for stale generated entries without replacing handwritten entries. Ask for my approval before running any chargeable model probe or applying the reviewed membership change.
```

**JSON configuration**

Lower probe concurrency to limit simultaneous provider requests. The timeout is per model.

```json
{
  "probe": {
    "concurrency": 5,
    "timeoutMs": 10000
  }
}
```

</details>

### Inspect and control routes

| Command | Result |
| --- | --- |
| `/bifrost` / `/bifrost inspect` | Open dashboard; show pools and status. |
| `/bifrost preview --offline --trace <prompt>` | Show local route and trace without classifier. |
| `/bifrost pin` / `unpin` / `off` / `on` | Hold a model or stop and resume routing. |

[All commands](docs/guide/commands.md) · [Routing controls](docs/guide/routing-controls.md)

---

## Privacy and cost

Bifrost uses Pi providers and credentials, not a proxy.

- **Prompts:** Classification is on by default and can send prompts to the classifier on a cache miss; context can send prior exchanges. Filtering is best effort; sensitive text can remain. Generation providers receive prompts. Disable with `/bifrost classifier off` or `classifier.enabled: false`.
- **Local data:** Cache stores normalized prompt terms and tiers, not responses. Reliability stores health and pauses, not prompts or credentials. Debug logs are off by default and can include prompts and classifier input; treat them as sensitive. `cache.enabled: false` stops caching; `/bifrost cache clear` deletes entries.
- **Charges:** Probes and classifiers may use credits or hit rate limits. Routed turns bill as usual. `/bifrost cost` shows Pi-reported estimates, not billing records.
- **Limits:** Bifrost does not query billing APIs or enforce spend caps. Dimout, reserves and billing preference shape routing, not quotas or savings guarantees.

[Classifier privacy](docs/guide/classifiers.md#privacy-and-preview-behavior), [local cache](docs/guide/reliability-and-cache.md#local-classification-cache), [cost reporting](docs/guide/commands.md#cost-reporting).

---

## Router SDK

Use the experimental Node.js router in your host for inspectable decisions without dispatching requests.

```js
import { createRouter } from "pi-bifrost/router";
```

No Pi runtime, API keys or network access by default. [SDK reference](docs/router-api.md) · [Standalone example](examples/router-standalone.mjs) · [Host adapter](examples/host-adapter.mjs)

---

## Advanced

Compatibility: Pi 1.9.0. See [classifier backends](docs/guide/classifiers.md), [examples](examples/README.md) and [development](DEVELOPMENT.md).

[Bifrost Pattern](https://github.com/iamaamir/bifrost-pattern) — companion workflow runner for Bifrost and Pi-subagents; Bifrost remains the model router.

---

## License

MIT. See [LICENSE](LICENSE).

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)
