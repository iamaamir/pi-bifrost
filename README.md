# Pi-Bifrost

[Getting started](docs/guide/getting-started.md) · [Configuration](docs/guide/configuration.md) · [Classifier backends](docs/guide/classifiers.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Examples](examples/README.md) · [Development](DEVELOPMENT.md)

![Pi-Bifrost social card](docs/social-card.png)

**Stop switching models by hand.** Pi-Bifrost is a native Pi extension that routes coding-agent turns using your existing providers and credentials. No separate proxy. Preserve subscription allowances, recover from eligible failures, and stay in control.

| You ask | Example tier | Example route |
| --- | --- | --- |
| Commit the changes | `quick` | Claude |
| Implement pagination | `general` | Codex |
| Investigate a flaky test | `frontier` | Codex |

These are illustrative routes, not fixed model assignments. You choose which models belong to each tier.

Describe your policy in plain English, let Bifrost select models, or force a tier with one word.

[Install](#install) · [Try a route](#send-your-first-routed-prompt) · [Explore features](#features)

## Install

You need [Pi 1.9.0](https://pi.dev) and at least one authenticated provider model visible in Pi's model picker.

**1. Install from npm**

```sh
pi install npm:pi-bifrost
```

Or install directly from GitHub:

```sh
pi install git:github.com/iamaamir/pi-bifrost
```

Restart Pi if the extension is not loaded in your current session.

**2. Initialize**

On a fresh install, Bifrost can prepare starter pools automatically. To review and save your model pools, run the command below. Init detects available models and a classifier backend. It can reuse recent probe results; automatic first-use checks and fresh init probes can incur provider charges.

```text
/bifrost init
```

Check the proposed changes and confirm the save. Inspect your pools with `/bifrost inspect`. Classification is on by default; use `/bifrost classifier off` to avoid extra classifier calls this session.

**3. Choose how Bifrost routes**

| Mode | What you see in Pi |
| --- | --- |
| Default | Bifrost selects Pi's active model before generation. |
| Auto (opt-in) | Select `bifrost/auto` from `/model`. Pi keeps this virtual model selected and dispatches each request to the chosen physical model. The footer shows which model handles the request. |

Use Auto for context-aware classification, sticky routing and bounded automatic failover. [Auto routing](docs/guide/auto-routing.md)

**4. Verify your routing policy**

```text
/bifrost validate
/bifrost preview --offline --trace Fix a typo
```

Check the selected tier, model and reason without generating or sending the prompt to the classifier. If no model is selected, inspect your pools. Remove `--offline` to include the configured classifier (it may receive the prompt and incur provider charges).

### Send your first routed prompt

With routing on and nothing pinned, send this as a normal Pi message, not a slash command:

```text
quick reply with OK
```

Use a configured tier name. Bifrost removes that prefix, selects an eligible model, and shows the route in Pi. This sends a real request; provider usage may apply.

<details>
<summary>See a successful Auto turn in Pi</summary>

![Actual Pi 1.9.0 Auto turn captured during CI using a deterministic fake provider](docs/assets/readme/first-route-ci.png)

Actual Pi UI capture from the [CI smoke run](https://github.com/iamaamir/pi-bifrost/actions/runs/52324713385), using a different test prompt and a fake provider. Auto reported `Bifrost auto: quick → fake/healthy (inline)`. Your provider/model will differ. The startup warnings relate to the offline CI environment.

</details>

[Getting started](docs/guide/getting-started.md)

## Speak your policy into existence

Ask your Pi agent to configure Bifrost in plain English. Its configuration skill can inspect your models, validate and preview a proposal, then apply the approved change.

![Illustrative Pi session: an agent inspects, validates and previews an economic routing policy.](docs/assets/readme/agent-configuration.svg)

**Try this prompt**

> Configure Bifrost for my daily development workflow. Use economical models for routine changes, capable models for implementation, and strong reasoning models for architecture and security reviews. Define classification criteria, enable context-aware routing, retain successful models when eligible, and prevent unnecessary escalation.

<details>
<summary>More prompts for subscription management and reliability</summary>

**Subscription and allowance management**

> Configure Bifrost to prefer my subscription models over metered APIs. Reserve the last 20% of my provider allowances for complex tasks. Use Dimout to identify alternatives for routine work when my Codex allowance reaches 25%. Use confirmed allowance readings, start in observe mode, and show me the proposed routing behavior.

**Reliable and controlled routing**

> Configure this project to use only my approved providers. Exclude providers with confirmed sign-in failures, enable safe failover, and pause providers when their allowances are exhausted. Set strict tier fallback boundaries, limit external classification to two seconds, and validate and preview the policy before applying it.

</details>

See [configuration workflow](skills/configure-bifrost/SKILL.md#workflow). Every configurable feature below has a copyable agent prompt and JSON example. Ask your agent to inspect your real models and effective config, validate and preview offline, and obtain approval before writing or changing policy mode.

## Classification

**Route by the work, not by a fixed model.** A tier is a named group of allowed models. A model pool lists the models in that tier. The optional classifier judges which tier suits your prompt; your selection strategy chooses an eligible model from that pool.

Starter tiers are `quick`, `general` and `frontier`. You can add your own. Illustrations show sample scenarios; real CI captures are labelled separately. JSON fragments are partial configurations: adapt the model IDs and merge them with your effective config.

![Illustrative task classification into quick, general and frontier tiers.](docs/assets/readme/classification.svg)

Run `/bifrost classifier` to select a prompt-based classifier, direct TypeSafe/Jev, or any Pi-supported classifier via Pi's native classification API. Bifrost uses your tier criteria, not the classifier's choice of provider/model. Classification is optional and enabled by default; on cache misses a classifier may receive the prompt. Local rules and a default tier can route without an extra classifier call.

<details>
<summary>Classifier detection and confidence</summary>

If you omit the backend, Bifrost detects Pi-managed TypeSafe credentials first, then `TYPESAFE_API_KEY`, otherwise it uses the prompt backend. Explicit configuration wins. Set your own criteria for every tier when using a direct classifier. A confidence threshold can reject uncertain results; confidence does not guarantee correctness.

</details>

<details>
<summary>Prompt for your agent</summary>

```text
Inspect my configured tiers and available classifiers. Propose criteria for routine changes, implementation and high-consequence work, with examples and exclusions. Choose a supported classifier, bound external classification and test the proposed criteria. Ask before enabling it or sending prompts to a provider.
```

</details>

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

### Build your own tiers

![Illustrative custom model pools: review, longcontext and docs.](docs/assets/readme/custom-tiers.svg)

You are not limited to `quick`, `general` and `frontier`. Define tiers for your work: code review, documentation, long context, local models, or any other purpose. Each tier has its own ordered pool, classification criteria, strategy and optional fallback boundary. For example, `review` can use your reasoning models while `docs` uses economical models. Exact model IDs avoid ambiguity; shorter patterns can match multiple registry models.

<details>
<summary>Prompt for your agent</summary>

```text
Inspect my global, workspace and project config. Propose custom review, docs and longcontext tiers using available models, complete classifier criteria if needed, per-tier strategies and explicit fallback boundaries. Keep existing handwritten pools and provider restrictions; validate and preview before asking to apply.
```

</details>

<details>
<summary>Example configuration</summary>

Add your own tiers to the effective config. This self-contained example uses regex/default routing without external classification or cached classification. Replace illustrative model IDs with actual registry IDs.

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

[Model pools and config schema](docs/guide/configuration.md#tier-model-pools)

### Inline tier override · choose the tier in your prompt

![Example: quick commit the changes selects the quick tier and sends commit the changes to the selected model.](docs/assets/readme/inline-override.svg)

Type the tier name as the first word of your message. For example:

```text
quick commit the changes
general add unit tests for this function
frontier investigate the flaky test
deep debug the intermittent deadlock
```

Bifrost skips classification, removes the prefix, and selects an eligible model in the chosen tier. Strategies, hard exclusions and fallback boundaries still apply. Define custom tiers such as `deep` first.

<details>
<summary>Prefix syntax and exceptions</summary>

Use a single lowercase alphabetic tier key; you can type the prefix in any letter case. Unknown prefixes are ordinary text, as are all prefixes when routing is off or pinned. Preview does not interpret a prefix as an override.

</details>

<details>
<summary>Prompt for your agent</summary>

```text
Add a custom deep tier for difficult reasoning using models I already have access to. Set its fallback boundary and strategy explicitly. Show me how to invoke it with a normal Pi message starting with deep, and explain what the selected model receives.
```

</details>

<details>
<summary>Example configuration</summary>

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

[Inline tier selection](docs/guide/routing-controls.md#start-a-message-with-a-tier-name)

### Deterministic routing rules

![Example exact model rule takes precedence over classification; tier rules are evaluated later.](docs/assets/readme/routing-rules.svg)

Use case-insensitive regular expressions to route known tasks. An exact `provider/id` rule runs before the cache and classifiers; a tier rule runs after them. First match wins within each rule stage. Disable external classification if you prefer local rules and the default tier only.

<details>
<summary>Prompt for your agent</summary>

```text
Configure a local rule for commit messages and a direct-model rule for security reviews when an approved exact model is known. Preserve provider restrictions. Test representative matching and nonmatching prompts with offline preview and explain which rule wins.
```

</details>

<details>
<summary>Example configuration</summary>

This example uses local rules only and an illustrative exact model ID.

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

[Routing rules and precedence](docs/guide/configuration.md#tier-rules)

### Cache and bounded fallback

![Example external classification, exact local cache reuse and timeout fallback.](docs/assets/readme/classification-cache.svg)

Reuse a previous classification instead of calling the classifier again. Bifrost caches tier decisions, not model responses. Set a time limit for external classification; if it expires, routing continues with local rules or the default tier.

Exact ordered normalized prompt matching is the default. A threshold below `1` opts into fuzzy Jaccard matching. Context-eligible Auto turns and Pi-native Auto-pick bypass the cache.

See [configuration](docs/guide/configuration.md), [classifier backends](docs/guide/classifiers.md) and [routing controls](docs/guide/routing-controls.md).

<details>
<summary>Prompt for your agent</summary>

```text
Keep exact local classification reuse, bound external classification to two seconds, and use local rules or the default tier on timeout. Show how to opt out of caching and clear retained prompt terms. Preview offline; do not make a paid classifier call without approval.
```

</details>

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

### Intelligent routing

#### Context-aware routing

![Illustrative context-aware routing: the same prompt can resolve to different tiers depending on prior exchanges.](docs/assets/readme/context-aware-routing.svg)

The same follow-up, "Fix it", can mean a small label change or a complex concurrency bug. With context-aware routing, a supported Auto classifier can use bounded prior exchanges, with best-effort filtering. Global opt-in only. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

<details>
<summary>Prompt for your agent</summary>

```text
Use bounded prior settled conversation exchanges for Auto follow-ups. Verify the classifier supports native context, explain what text it may receive and propose global opt-in with at most three exchanges. Ask before turning it on.
```

</details>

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

#### Sticky routing (model affinity) · continuity without pinning

![Affinity retains a successful model only while it remains in the final eligible pool.](docs/assets/readme/affinity.svg)

Keep a proven successful Auto model while it remains in the new tier's final eligible pool—even when the strategy prefers another model. Sticky routing yields to policy and explicit choices, unlike pinning. It can preserve provider cache locality; cache reuse and savings are not guaranteed. See [affinity](docs/guide/auto-routing.md#keep-an-eligible-model-within-a-tier).

<details>
<summary>Prompt for your agent</summary>

```text
Keep the last proven successful Auto model when it remains in the final eligible pool. Show me what affinity would retain and what exclusions can force a switch. Preserve my strategy, explicit choices and tier boundaries.
```

</details>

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

#### Per-tier selection strategies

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
<summary>Prompt for your agent</summary>

```text
Choose selection strategies per tier from my current model metadata. Use low combined token prices for routine work and large context for complex work. Explain the difference between first, fastest, cheapest, and sticky affinity; preview before applying.
```

</details>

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

### Subscription and allowance management

Economics blocks replace whole inherited blocks in configuration.

#### Dimout · save your allowance for work that needs it

**Do not wait for your Codex allowance to run out before changing models.**

Suppose you use Codex for everyday coding and architecture reviews, with Claude available in your quick tier. Set Dimout to prefer Claude for quick work when a fresh Codex reading reaches 25% remaining.

![Simulated Dimout session showing allowance pressure, routing decisions and unaffected frontier work](docs/assets/readme/dimout.svg)

| Codex allowance remaining | Quick: fix a typo | Frontier: review architecture |
| --- | --- | --- |
| Above 25% | Normal routing (Codex) | Normal routing (Codex) |
| 25% or less · observe | Codex; show notice | Codex |
| 25% or less · policy | Prefer Claude if eligible | Codex |
| Fresh reading above 25% | Normal pool restored | Normal routing |

Example selections assume Codex is the normal choice in both tiers.

**Observe first, then enable policy.** Observe shows the opportunity without changing selection. Policy prefers an eligible alternative only for configured automatic tiers. Explicit choices, retries and continuations stay unchanged. Missing, stale or conflicting readings, or no eligible alternative, leave normal selection in place.

<details>
<summary>Where allowance readings come from and what the widget shows</summary>

Qualified stock Pi 1.9.0 Codex SSE foreground responses can supply the default provider allowance without extra allowance requests. Other bindings require manual facts. Automatic acquisition is for pressure-only configuration, not hard reserve or billing consumers. Without `windowId`, pressure in any fresh qualifying window is sufficient.

In observe mode, Pi can show remaining allowance, the affected window and eligible alternatives once per episode (up to 30 seconds). Set `dimoutWidget: false` to hide only the widget. Inspect fresh evidence with `/bifrost inspect`.

![Actual Dimout observe widget from Pi CI using a synthetic allowance reading](docs/assets/readme/dimout-observe-ci.png)

Actual Pi UI from the [CI smoke run](https://github.com/iamaamir/pi-bifrost/actions/runs/52324713385), using controlled provider responses. The quota shown is synthetic, not a live account reading.

</details>

Dimout is not a hard quota or a guarantee of remaining capacity. See [Dimout configuration](docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

<details>
<summary>Prompt for your agent</summary>

```text
Protect my Codex provider allowance. Prefer an eligible Claude alternative for quick tasks at 25% remaining or less, leaving frontier routing unchanged. Preserve my existing economics mode; start in observe if new. Confirm supported live evidence or ask me for fresh manual facts; never invent quota.
```

</details>

<details>
<summary>Example configuration</summary>

Replace the example Claude ID with an eligible exact model in your quick pool. Qualified foreground readings required. This is a pressure-only example in observe mode; change to `policy` only to enable the preference.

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

#### Subscription-aware routing and reserves

![Example subscription preference and tier-specific allowance reserve.](docs/assets/readme/economics.svg)

Prefer subscription, free or metered models within eligible pools. Configure provider/model allowance windows and tier-specific reserves using explicit economic facts. Observe before enabling policy. No account-level spend cap or guaranteed savings. See [configuration](docs/guide/configuration.md).

<details>
<summary>Prompt for your agent</summary>

```text
Prefer my subscription models when supported by fresh billing facts. Propose a 20% allowance reserve for routine work and an explicit frontier exception. Start in observe mode if new, show the effects, and ask before enforcement. Do not guess billing or allowance readings.
```

</details>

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

### Reliability and provider protection

#### Circuit breakers and provider protection

![Model circuits isolate individual failures; provider pauses exclude all models under the affected provider ID.](docs/assets/readme/reliability.svg)

Repeated failures open a model circuit. Rate limits pause the provider; usage and billing rejections do so by default. Reliability state survives restarts. After cooldown, a controlled model recovery trial can restore eligibility.

Inspect active pauses and recovery trials with `/bifrost reliability`. Provider pauses are not account quota checks. See [reliability](docs/guide/reliability-and-cache.md).

<details>
<summary>Prompt for your agent</summary>

```text
Configure model circuit breakers and provider pauses for repeated failures and allowance rejections. Preserve persisted reliability state. Show how to inspect pauses and recovery, and explain what a provider pause does not tell me about quota.
```

</details>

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

#### Automatic failover

![Illustrative Auto session: an empty settled failure leads to an eligible alternate within Pi-owned retries.](docs/assets/readme/failover.svg)

When a model fails before producing any assistant content or tool activity, Auto can select an eligible, untried alternate during a remaining Pi-owned retry. Pi controls retry timing and limits. Partial output or tool activity prevents Bifrost substitution. Opt-in terminal allowance recovery permits one alternate attempt **after** Pi retries finish, only for explicit usage or billing rejection with proven empty failures and unchanged authority. It does not stack with native failover. See [recovery options](docs/guide/reliability-and-cache.md#auto-recovery-options).

<details>
<summary>Prompt for your agent</summary>

```text
Enable safe Auto failover only within Pi-owned retries. Keep explicit tier and provider boundaries. Explain how Bifrost stops substitution after partial output or tool activity, and when the separately opt-in terminal allowance recovery can make one alternate attempt.
```

</details>

<details>
<summary>Example configuration</summary>

Requires eligible Pi-owned retries. Set `retryOnAllowanceExhausted: true` only if you also want the separate, bounded terminal allowance recovery.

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

#### Provider boundaries and sign-in eligibility

![Example provider allowlist, confirmed sign-in exclusion and strict tier fallback boundary.](docs/assets/readme/routing-boundaries.svg)

Restrict Bifrost-controlled routing globally or per tier (this does not restrict Pi's manual model picker). Project layers can narrow access. Optionally exclude confirmed sign-in failures and define exactly which fallback tiers are allowed. Unresolved sign-in checks do not exclude providers.

<details>
<summary>Prompt for your agent</summary>

```text
Restrict Bifrost routing to my approved provider IDs, narrow the frontier tier, and set explicit fallback tiers. Propose confirmed sign-in exclusion without blocking unknown checks. Verify effective inherited restrictions and show excluded candidates.
```

</details>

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

## Configure your policy

Bifrost combines three configuration layers, from broadest to most specific:

| Layer | Purpose |
| --- | --- |
| Global (`~/.pi/agent/bifrost.json`) | Personal defaults across projects |
| Workspace (`bifrost.json`) | Shared workspace policy |
| Project (`.pi/bifrost.json`) | Project-specific settings |

More specific settings override inherited settings according to the merge rules. Provider allowlists can only narrow inherited restrictions; Economics blocks replace whole inherited blocks. An invalid source cannot be hidden by a higher layer. See the [configuration reference](docs/guide/configuration.md).

### Discover models and reconcile pools

![Illustrative fresh registry inventory and reviewed changes to generated tier membership.](docs/assets/readme/model-discovery.svg)

Discover available providers with `/bifrost providers`, or check model availability with `/bifrost probe` (real requests; charges may apply). Reconcile generated pools when the model catalog changes. A successful probe shows availability, not capability.

<details>
<summary>Refresh models and review membership changes</summary>

Init can reuse recent matching probe results; use `/bifrost init -f` for a fresh probe. Use `/bifrost config reconcile --tier general --provider openai` to preview changes to generated membership from catalog evidence (adapt the tier and provider). Removals require complete, fresh, auth-known inventory. Apply only the reviewed digest.

</details>

<details>
<summary>Prompt for your agent</summary>

```text
Inspect my existing model pools and provider inventory. Propose reconciliation for stale generated entries without replacing handwritten entries. Ask before running any chargeable model probe or applying the reviewed membership change.
```

</details>

<details>
<summary>Example configuration</summary>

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

[Model discovery and reconciliation](docs/guide/workflows.md#reconcile-generated-model-membership)

## Inspect and control routes

Open `/bifrost` to see the current model and select an action without memorizing commands.

<details>
<summary>See the actual Pi dashboard</summary>

![Actual Bifrost dashboard showing model state and quick actions in Pi](docs/assets/readme/dashboard-ci.png)

Actual Pi UI from the [CI smoke run](https://github.com/iamaamir/pi-bifrost/actions/runs/52324713385), using a fake provider and classifier disabled. The offline setup warnings are specific to the test environment.

</details>

| Command | Result |
| --- | --- |
| `/bifrost` | Open the interactive control dashboard. |
| `/bifrost cost` | Inspect recorded session token usage and estimated cost. |
| `/bifrost preview --offline <prompt>` | Show a route using local cache, rules, and the default tier only. |
| `/bifrost pin` / `/bifrost unpin` | Hold the current model for this session or resume routing. |
| `/bifrost off` / `/bifrost on` | Stop or resume routing. |
| `/bifrost classifier off` | Disable the extra AI call for this Pi session. |
| `/bifrost cache stats` / `/bifrost cache clear` | View or empty saved entries. |

For automation, use `/bifrost validate --json`, `/bifrost inspect --json`, or `/bifrost preview --offline --trace --json <prompt>`. Trace reports the decision, not activation or dispatch. See [all commands](docs/guide/commands.md) and [routing controls](docs/guide/routing-controls.md).

## Router SDK

Embed the experimental, resolve-only Node.js router in your own host. Supply models and policy; receive an inspectable routing decision.

```js
import { createRouter } from "pi-bifrost/router";
```

No Pi runtime, API keys or network access on the default path. [SDK reference](docs/router-api.md) · [Standalone example](examples/router-standalone.mjs) · [Host adapter](examples/host-adapter.mjs)

## Advanced

[Bifrost Pattern](https://github.com/iamaamir/bifrost-pattern) — companion local-first workflow runner for Bifrost and Pi-subagents. Pattern manages orchestration and worker lifecycle; Bifrost remains the model router.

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
