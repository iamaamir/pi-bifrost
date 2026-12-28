# Pi-Bifrost

[Getting started](docs/guide/getting-started.md) · [Configuration](docs/guide/configuration.md) · [Classifier backends](docs/guide/classifiers.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Examples](examples/README.md) · [Development](DEVELOPMENT.md)

![Pi-Bifrost social card](docs/social-card.png)

**Your workflow. Your models. Your routing policy.**

Choose which models handle your work, protect your subscription allowances, and control when to fall back. Bifrost routes directly in Pi with your existing providers and credentials. No separate proxy.

**[Install](#install)**

---

## Features at a glance

| Capability | What you can do |
| --- | --- |
| **Configure** | [Describe your policy in plain English](#speak-your-policy-into-existence), [create custom tiers](#build-your-own-tiers), and [set policy per project](#configure-your-policy). |
| **Route** | [Classify tasks](#classification), [use conversation context in Auto](#context-aware-routing), [keep eligible models](#sticky-routing-model-affinity--continuity-without-pinning), and [choose selection strategies](#per-tier-selection-strategies). |
| **Control** | [Override a tier with one word](#inline-tier-override--choose-the-tier-in-your-prompt), [define routing rules](#deterministic-routing-rules), [pin a model or turn routing off](#inspect-and-control-routes). |
| **Protect allowances** | [Use Dimout](#dimout--save-your-allowance-for-work-that-needs-it) and [set subscription preferences and reserves](#subscription-aware-routing-and-reserves). |
| **Recover** | [Use circuit breakers](#circuit-breakers-and-provider-protection), [recover eligible failed Auto requests](#automatic-failover), and [restrict providers](#provider-boundaries-and-sign-in-eligibility). |
| **Reduce overhead** | [Reuse local classification results and set fallback limits](#cache-and-bounded-fallback). |
| **Manage models** | [Discover available models and update generated pools](#discover-models-and-reconcile-pools). |
| **Inspect** | [Preview routes, inspect decisions and track estimated session cost](#inspect-and-control-routes). |
| **Extend** | [Embed the experimental router SDK](#router-sdk) in your own host. |

---

## Speak your policy into existence

Describe your routing policy to your Pi agent. Review and preview the proposed changes before you apply them.

![A Pi session: the agent inspects models, checks and previews a proposed allowance policy.](docs/assets/readme/agent-configuration.svg)

**Try this prompt**

> Configure Bifrost for my daily development workflow. Use economical models for routine changes, capable models for implementation, and strong reasoning models for architecture and security reviews. Define classification criteria, enable context-aware routing, retain successful models when eligible, and prevent unnecessary escalation.

<details>
<summary>More prompts for subscription management and reliability</summary>

**Subscription and allowance management**

> Configure Bifrost to prefer my subscription models over metered APIs. Reserve the last 20% of my provider allowances for complex tasks. Use Dimout to identify alternatives for routine work when my Codex allowance reaches 25%. Use confirmed allowance readings, start in observe mode, and show me the proposed routing behavior.

**Reliable and controlled routing**

> Configure this project to use only my approved providers. Exclude providers with confirmed sign-in failures, enable safe failover, and pause providers when their allowances are exhausted. Set strict tier fallback boundaries, limit external classification to two seconds, and validate and preview the policy before applying it.

</details>

The `configure-bifrost` skill uses `bifrost_config` to inspect, check, preview and apply your policy. See the [configuration workflow](skills/configure-bifrost/SKILL.md#workflow). Each configurable feature below includes an agent prompt and JSON example. Ask for a preview to review changes without writing. An explicit change request authorizes that change; an inspection or recommendation does not. Live probes require separate approval.

---

## Install

**1. Install in [Pi](https://pi.dev)**

```sh
pi install npm:pi-bifrost
```

Or install directly from GitHub:

```sh
pi install git:github.com/iamaamir/pi-bifrost
```

Restart Pi if the extension is not loaded in your current session.

**2. Initialize**

Run init to find your models and a classifier. First-use checks and fresh init probes can incur charges; init can reuse recent matching results.

```text
/bifrost init
```

Check the proposed changes and confirm the save. Inspect your pools with `/bifrost inspect`. Classification is on by default; use `/bifrost classifier off` to avoid extra classifier calls this session.

**3. Select a routing mode**

Both modes follow your routing policy. The difference is how Pi selects the model.

![Two turns in physical routing and Auto: physical mode changes Pi's active model; Auto keeps bifrost/auto selected and shows each dispatched physical model.](docs/assets/readme/routing-modes.svg)

- **Physical (default):** Bifrost changes Pi's active model before each routed turn.
- **Auto:** Select `bifrost/auto` in `/model`. Pi keeps Auto selected and shows the physical model that handles each request. Use Auto for context-aware classification, default sticky routing and bounded failover.

[Auto routing](docs/guide/auto-routing.md)

<details>
<summary>Verify your routing policy before sending a prompt</summary>

```text
/bifrost validate
/bifrost preview --offline --trace Fix a typo
```

Check the selected tier, model and reason without generating or sending the prompt to the classifier. If no model is selected, inspect your pools. Remove `--offline` to include the configured classifier (it may receive the prompt and incur provider charges).

</details>

### Send your first routed prompt

With routing on and nothing pinned, send this as a normal Pi message, not a slash command:

```text
quick reply with OK
```

Use a configured tier name. Bifrost removes the prefix and shows the selected route in Pi. This sends a real request; provider usage may apply.

[Getting started](docs/guide/getting-started.md)

---

## Classification

| You ask | Example tier | Example route |
| --- | --- | --- |
| Commit the changes | `quick` | Claude |
| Implement pagination | `general` | Codex |
| Investigate a flaky test | `frontier` | Codex |

**Route by the work, not by a fixed model.** A tier is a named group of allowed models. A model pool lists the models in that tier. The optional classifier judges which tier suits your prompt; your selection strategy chooses an eligible model from that pool.

Starter tiers are `quick`, `general` and `frontier`. Add your own tiers to match your work. Merge partial JSON examples with your configuration and use your actual model IDs.

![Task classification into quick, general and frontier tiers.](docs/assets/readme/classification.svg)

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

---

### Build your own tiers

![Custom model pools: review, longcontext and docs.](docs/assets/readme/custom-tiers.svg)

You are not limited to `quick`, `general` and `frontier`. Define tiers for your work: code review, documentation, long context, local models, or any other purpose. Each tier has its own ordered pool, classification criteria, strategy and optional fallback boundary. For example, `review` can use your reasoning models while `docs` uses economical models. Exact model IDs avoid ambiguity; shorter patterns can match multiple registry models.

<details>
<summary>Prompt for your agent</summary>

```text
Inspect my global, workspace and project config. Propose custom review, docs and longcontext tiers using available models, complete classifier criteria if needed, per-tier strategies and explicit fallback boundaries. Keep existing handwritten pools and provider restrictions; validate and preview before asking to apply.
```

</details>

<details>
<summary>Example configuration</summary>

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

[Model pools and config schema](docs/guide/configuration.md#tier-model-pools)

---

### Inline tier override · choose the tier in your prompt

![Quick commit the changes selects the quick tier and sends commit the changes to the selected model.](docs/assets/readme/inline-override.svg)

Type the tier name as the first word of your message. For example:

```text
quick commit the changes
general add unit tests for this function
frontier investigate the flaky test
deep debug the intermittent deadlock
```

Bifrost skips classification and removes the prefix. It selects from the named tier first, subject to your strategy and eligibility rules. If no model is eligible, legacy routing can fall back to your default tier. Set `fallbackTiers: []` to stop at that tier. Define custom tiers such as `deep` first.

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

---

### Deterministic routing rules

![Exact model rule takes precedence over classification; tier rules are evaluated later.](docs/assets/readme/routing-rules.svg)

Use case-insensitive regular expressions to route known tasks. An exact `provider/id` rule runs before the cache and classifiers; a tier rule runs after them. First match wins within each rule stage. Disable external classification if you prefer local rules and the default tier only.

<details>
<summary>Prompt for your agent</summary>

```text
Configure a local rule for commit messages and a direct-model rule for security reviews when an approved exact model is known. Preserve provider restrictions. Test representative matching and nonmatching prompts with offline preview and explain which rule wins.
```

</details>

<details>
<summary>Example configuration</summary>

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

[Routing rules and precedence](docs/guide/configuration.md#tier-rules)

---

### Cache and bounded fallback

![External classification, exact local cache reuse and timeout fallback.](docs/assets/readme/classification-cache.svg)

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

---

## Features

## Intelligent routing

### Context-aware routing

![Context-aware routing: the same prompt can resolve to different tiers depending on prior exchanges.](docs/assets/readme/context-aware-routing.svg)

The same follow-up, "Fix it", can mean a label change or a concurrency bug. Enable context-aware routing globally to let a supported Auto classifier use bounded prior exchanges. History is off by default. An external classifier can receive prior conversation text. Filtering is best effort; sensitive text can remain. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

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

### Sticky routing (model affinity) · continuity without pinning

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

Sticky retention is already the Auto default. The `affinity` namespace applies to both Auto and physical routing. Bifrost blocks physical user turns before sending when retention mode is enabled. Use `observe` for physical routing, or to report the Auto anchor without changing selection.

```json
{
  "schemaVersion": 2,
  "affinity": {
    "mode": "observe"
  }
}
```

</details>

### Per-tier selection strategies

![Quick tier chooses lower combined token cost while frontier chooses a larger context window.](docs/assets/readme/selection-strategies.svg)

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

---

## Subscription and allowance management

Economics blocks replace whole inherited blocks in configuration.

### Dimout · save your allowance for work that needs it

**Do not wait for your Codex allowance to run out before changing models.**

Suppose you use Codex for everyday coding and architecture reviews, with Claude available in your quick tier. Set Dimout to prefer Claude for quick work when a fresh Codex reading reaches 25% remaining.

![Dimout session showing allowance pressure, routing decisions and unaffected frontier work](docs/assets/readme/dimout.svg)

| Codex allowance remaining | Quick: fix a typo | Frontier: review architecture |
| --- | --- | --- |
| Above 25% | Normal routing (Codex) | Normal routing (Codex) |
| 25% or less · observe | Codex; show notice | Codex |
| 25% or less · policy | Prefer Claude if eligible | Codex |
| Fresh recovery: pressure clears across qualifying windows | Normal routing restored | Normal routing |

Example selections assume Codex is the normal choice in both tiers.

**Observe first, then enable policy.** Observe reports the alternative without changing selection. Policy prefers an eligible alternative for configured automatic tiers. Explicit choices, retries and continuations stay unchanged. Missing, stale or conflicting readings, or no eligible alternative, leave normal selection in place.

<details>
<summary>Where allowance readings come from and what the widget shows</summary>

Qualified stock Pi 1.9.0 Codex SSE foreground responses can supply the default provider allowance without extra allowance requests. Other bindings require manual facts. Automatic acquisition is for pressure-only configuration, not hard reserve or billing consumers. Without `windowId`, pressure in any fresh qualifying window is sufficient.

In observe mode, Pi can show remaining allowance, the affected window and eligible alternatives once per episode (up to 30 seconds). Set `dimoutWidget: false` to hide only the widget. Inspect fresh evidence with `/bifrost inspect`.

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

![Subscription preference and tier-specific allowance reserve.](docs/assets/readme/economics.svg)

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

---

## Reliability and provider protection

### Circuit breakers and provider protection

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

### Automatic failover

![Auto session: an empty settled failure leads to an eligible alternate within Pi-owned retries.](docs/assets/readme/failover.svg)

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

### Provider boundaries and sign-in eligibility

![Provider allowlist, confirmed sign-in exclusion and strict tier fallback boundary.](docs/assets/readme/routing-boundaries.svg)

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

---

## Configure your policy

Bifrost combines three configuration layers, from broadest to most specific:

| Layer | Purpose |
| --- | --- |
| Global (`~/.pi/agent/bifrost.json`) | Personal defaults across projects |
| Workspace (`bifrost.json`) | Shared workspace policy |
| Project (`.pi/bifrost.json`) | Project-specific settings |

Workspace and project files are relative to the current project root. More specific settings override inherited settings according to the merge rules. Provider allowlists can only narrow inherited restrictions; Economics blocks replace whole inherited blocks. An invalid source cannot be hidden by a higher layer. See the [configuration reference](docs/guide/configuration.md).

---

### Discover models and reconcile pools

![Fresh registry inventory and reviewed changes to generated tier membership.](docs/assets/readme/model-discovery.svg)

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

---

## Inspect and control routes

Open `/bifrost` to see the current model and select an action without memorizing commands.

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

---

## Router SDK

Embed the experimental, resolve-only Node.js router in your own host. Supply models and policy; receive an inspectable routing decision.

```js
import { createRouter } from "pi-bifrost/router";
```

No Pi runtime, API keys or network access on the default path. [SDK reference](docs/router-api.md) · [Standalone example](examples/router-standalone.mjs) · [Host adapter](examples/host-adapter.mjs)

---

## Advanced

Compatibility: Pi 1.9.0. See [classifier backends](docs/guide/classifiers.md), [examples](examples/README.md) and [development](DEVELOPMENT.md).

[Bifrost Pattern](https://github.com/iamaamir/bifrost-pattern) — companion local-first workflow runner for Bifrost and Pi-subagents. Pattern manages orchestration and worker lifecycle; Bifrost remains the model router.

---

## License

MIT. See [LICENSE](LICENSE).

<details>
<summary>Privacy</summary>

Classification is on by default and can send prompts to the classifier on cache misses. If you enable conversation context, prior exchange text can also go to an external classifier. Filtering is best effort; sensitive text can remain. The local cache stores sensitive prompt terms and tiers, not assistant responses. The generation provider still receives prompts.

- `/bifrost classifier off` disables classification for this session; set `classifier.enabled: false` in config for a durable default.
- Set `cache.enabled: false` to stop cache use. Run `/bifrost cache clear` to remove saved entries.

See [classifier privacy and legacy settings](docs/guide/classifiers.md) and [local cache](docs/guide/reliability-and-cache.md#local-classification-cache).

</details>

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)
