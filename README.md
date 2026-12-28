# Pi-Bifrost

[Getting started](docs/guide/getting-started.md) · [Configuration](docs/guide/configuration.md) · [Classifier backends](docs/guide/classifiers.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Examples](examples/README.md) · [Development](DEVELOPMENT.md)

![Pi-Bifrost social card](docs/social-card.png)

**Your workflow. Your models. Your routing policy.**

You set the rules. Bifrost does the rest.

Pi-Bifrost chooses a model for each task in Pi, using your existing providers and credentials.

**Install:** `pi install npm:pi-bifrost` · [Get started](#install)

---

## Features at a glance

| Feature | What it does for you |
| --- | --- |
| **[Agent-driven configuration](#speak-your-policy-into-existence)** | Describe your policy in plain English. Preview before applying. |
| **[Intelligent routing](#classification)** | Route tasks with [optional conversation context](#context-aware-routing), [custom tiers](#build-your-own-tiers) and [selection strategies](#per-tier-selection-strategies). |
| **[Dimout](#dimout--save-your-allowance-for-work-that-needs-it)** | Spend smarter. Preserve your allowances. Use listed alternatives when allowance runs low. |
| **[Sticky routing (model affinity)](#sticky-routing-model-affinity)** | Keep a successful Auto model while it remains eligible. |
| **[Automatic failover](#automatic-failover)** | Recover Auto failures with no output during Pi retries. |
| **[Subscription-aware routing](#subscription-aware-routing-and-reserves)** | Prioritize subscriptions and reserve capacity from explicit allowance facts. |

**More control**

| Feature | What it does for you |
| --- | --- |
| **Routing controls** | [Override with one word](#inline-tier-override--choose-the-tier-in-your-prompt), [set rules](#deterministic-routing-rules) or [pin](#inspect-and-control-routes). |
| **Provider protection** | [Pause failing models and providers](#circuit-breakers-and-provider-protection). [Set provider boundaries and sign-in eligibility](#provider-boundaries-and-sign-in-eligibility). |
| **Classification cache** | [Reuse tier decisions and bound classifier calls](#cache-and-bounded-fallback). |
| **Policy and model management** | [Personal, workspace and project policies](#configure-your-policy), [automatic setup](#install), [model discovery and pool updates](#discover-models-and-reconcile-pools). |
| **Visibility** | [Preview routes, inspect decisions and track estimated costs](#inspect-and-control-routes). |

Building your own integration? Explore the [experimental Router SDK](#router-sdk).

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

Restart Pi if the extension does not load.

**2. Automatic setup on first use**

Routing is on after install. With no configuration setting, route file, runtime preference or explicit routing override, Bifrost prepares provisional pools from Pi's catalog. Background probes check access and save successful pools to `.pi/bifrost.json`; the first message can run before they finish, and probes can use credits or reach rate limits. If all probes fail, Bifrost warns you and saves nothing. An empty `{}` does not block setup; any setting stops it.

**Optional: review or refresh pools.** `/bifrost init` reviews and saves pools. It asks before writing, saves to `.pi/bifrost.json` (`-g` for global), reuses recent probes and keeps handwritten entries.

**3. Choose physical or Auto routing**

![Two turns in physical routing and Auto: physical mode changes Pi's active model; Auto keeps bifrost/auto selected and shows each dispatched physical model.](docs/assets/readme/routing-modes.svg)

- **Physical (default):** Bifrost changes Pi's active model before each routed turn.
- **Auto:** Select `bifrost/auto` in `/model`; Pi shows the physical model for each request. Auto adds default sticky routing and bounded failover. Context-aware classification needs separate opt-in.

[Auto routing](docs/guide/auto-routing.md)

Classification is on by default and may send prompts to the classifier on cache misses. Use `/bifrost classifier off` for this session or `classifier.enabled: false` for a durable default. See [Privacy and cost](#privacy-and-cost).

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

With routing on and nothing pinned, send a normal message:

```text
Explain what this project does
```

Bifrost classifies it and shows the route in Pi. To choose a tier, start with a configured tier name:

```text
quick reply with OK
```

Bifrost removes the prefix and selects from the `quick` tier; other first words stay ordinary text. Both examples send real requests; usage may apply.

[Getting started](docs/guide/getting-started.md)

---

## Speak your policy into existence

Ask your agent and sit back. Review the proposed policy before you apply it.

![A Pi session: the agent inspects models, checks and previews a proposed allowance policy.](docs/assets/readme/agent-configuration.svg)

**Try this prompt**

> Configure Bifrost for my daily development workflow. Use economical models for routine changes, capable models for implementation, and strong reasoning models for architecture and security reviews. Define classification criteria, enable context-aware routing, retain successful models when eligible, and prevent unnecessary escalation. Preview the proposed policy and ask for my approval before applying.

<details>
<summary>More prompts for subscription management and reliability</summary>

**Subscription and allowance management**

> Configure Bifrost to prefer my subscription models over metered APIs. Reserve the last 20% of my provider allowances for complex tasks. Use Dimout to identify alternatives for routine work when my Codex allowance reaches 25% or less. Use confirmed allowance readings (manual facts if required), start in observe mode, preview the proposed routing behavior, and ask for my approval before applying.

**Reliable and controlled routing**

> Configure this project to use only my approved providers. Exclude providers with confirmed sign-in failures, enable safe failover, and pause providers when their allowances are exhausted. Set strict tier fallback boundaries, limit external classification to two seconds, validate and preview the policy, and ask for my approval before applying it.

</details>

The `configure-bifrost` skill uses `bifrost_config` to inspect, check, preview and apply policy. Preview is offline and saves nothing. Writes need an explicit change request; live probes need separate approval. See the [configuration workflow](skills/configure-bifrost/SKILL.md#workflow).

---

## Intelligent routing

Merge partial JSON examples with your existing configuration. Use your actual model IDs.

### Classification

| You ask | Example tier | Example route |
| --- | --- | --- |
| Commit the changes | `quick` | Claude |
| Implement pagination | `general` | Codex |
| Investigate a flaky test | `frontier` | Codex |

**Smart routing, guided by your policy.** Group your models into tiers. The optional classifier selects a tier; your strategy selects an eligible model from its pool.

![Task classification into quick, general and frontier tiers.](docs/assets/readme/classification.svg)

Use `/bifrost classifier` to choose a prompt-based, TypeSafe/Jev or Pi-native classifier. Local rules and a default tier need no extra classifier call. See [classifier backends](docs/guide/classifiers.md).

<details>
<summary>Classifier detection and confidence</summary>

If you omit the backend, Bifrost detects Pi-managed TypeSafe credentials first, then `TYPESAFE_API_KEY`, otherwise it uses the prompt backend. Explicit configuration wins. Set your own criteria for every tier when using a direct classifier. A confidence threshold can reject uncertain results; confidence does not guarantee correctness.

</details>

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

![Context-aware routing: the same prompt can resolve to different tiers depending on prior exchanges.](docs/assets/readme/context-aware-routing.svg)

The same follow-up, "Fix it", can mean a label change or a concurrency bug. Context-aware routing is a separate global opt-in for a supported Auto classifier using bounded prior exchanges; history is off by default. An external classifier can receive prior conversation text. Filtering is best effort; sensitive text can remain. See [conversation context](docs/guide/classifiers.md#conversation-context-opt-in).

<details>
<summary>Agent prompt and configuration example</summary>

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

Create tiers for review, docs, long context or local models. Define pools, criteria, strategies and fallbacks. Exact model IDs avoid ambiguity; shorter patterns can match multiple models.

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

[Model pools and config schema](docs/guide/configuration.md#tier-model-pools)

### Per-tier selection strategies

Choose by cost, context size or pool order. Set a default or per-tier strategy; only eligible models compete.

Price strategies use model metadata, not actual request cost or subscription allowance. Sticky routing can keep an eligible model instead of the strategy winner.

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

![Affinity retains a successful model only while it remains in the final eligible pool.](docs/assets/readme/affinity.svg)

Auto uses sticky retention by default. It keeps the last proven successful Auto model while eligible in the chosen tier, even if your strategy prefers another. It yields to policy and explicit choices. Reuse and savings are not guaranteed. Physical routing keeps affinity off by default. See [affinity](docs/guide/auto-routing.md#keep-an-eligible-model-within-a-tier) and [prompt caching](docs/guide/prompt-caching.md).

<details>
<summary>Agent prompt and configuration example</summary>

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

Reuse tier decisions, not responses. Bound classifier calls with a timeout; local rules or the default tier handle fallback. A cache hit needs the same normalized prompt in the same word order by default; set `cache.threshold` below 1 for fuzzy matches. Context-eligible Auto turns and Pi-native Auto-pick bypass the cache. See [cache settings](docs/guide/reliability-and-cache.md#local-classification-cache).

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

When a fresh allowance reading reaches your threshold, Dimout can prefer a listed alternative for automatically classified tasks in a configured tier. Use it to preserve allowance or steer routine work to a lower-cost listed model. It does not rank models by price or promise savings.

Example: prefer Claude for `quick` at 25% or less remaining Codex allowance; keep Codex for `frontier`.

![Dimout session showing allowance pressure, routing decisions and unaffected frontier work](docs/assets/readme/dimout.svg)

| Codex allowance remaining | Quick: fix a typo | Frontier: review architecture |
| --- | --- | --- |
| Above 25% | Normal routing (Codex) | Normal routing (Codex) |
| 25% or less · observe | Codex; show notice | Codex |
| 25% or less · policy | Prefer Claude if eligible | Codex |
| Fresh recovery: pressure clears across qualifying windows | Normal routing restored | Normal routing |

Assumes Codex normally handles both tiers.

**Observe first, then enable policy.** Observe reports alternatives without changing selection. Policy prefers an eligible listed alternative for automatic tiers; explicit choices, retries and continuations stay unchanged. Missing, stale or conflicting readings, or no eligible alternative, keep normal selection.

<details>
<summary>Where allowance readings come from and what the widget shows</summary>

Qualified stock Pi 1.9.0 Codex SSE foreground responses can supply the default provider allowance without extra allowance requests. Other bindings require manual facts. Automatic acquisition is for pressure-only configuration, not hard reserve or billing consumers. Without `windowId`, pressure in any fresh qualifying window is sufficient.

In observe mode, Pi can show remaining allowance, the affected window and eligible alternatives once per episode (up to 30 seconds). Set `dimoutWidget: false` to hide only the widget. Inspect fresh evidence with `/bifrost inspect`.

</details>

Dimout is not a quota or capacity guarantee. It is separate from hard reserves, which exclude models from a tier, and billing preferences, which prefer a billing class. See [Dimout configuration](docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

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

![Subscription preference and tier-specific allowance reserve.](docs/assets/readme/economics.svg)

Prefer subscription models within eligible pools and reserve capacity for tiers that need it. Set allowance windows and reserves from declared or estimated facts; Bifrost does not query billing APIs. Observe before enabling policy; enable it when you approve the effect. No spend cap or guaranteed savings. See [configuration](docs/guide/configuration.md).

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

![Auto session: an empty settled failure leads to an eligible alternate within Pi-owned retries.](docs/assets/readme/failover.svg)

Automatic failover works only in Auto. If a model fails before output or tool activity, Auto can select an eligible untried alternate during a remaining Pi-owned retry. Pi controls retries; partial output or tool activity blocks substitution. Native failover is on by default with reliability and Pi retries; set `reliability.failover: false` to keep Pi's same-model retry.

Separate opt-in terminal allowance recovery permits one alternate attempt **after** Pi retries finish, only for an explicit usage or billing rejection with proven empty failures and unchanged authority. It does not stack with native failover. See [recovery options](docs/guide/reliability-and-cache.md#auto-recovery-options).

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

### Circuit breakers and provider protection

![Model circuits isolate individual failures; provider pauses exclude all models under the affected provider ID.](docs/assets/readme/reliability.svg)

Repeated failures open a model circuit. Rate limits pause the provider; usage and billing rejections pause it by default. State survives restarts. After cooldown, one recovery trial can restore eligibility. Inspect with `/bifrost reliability`. Provider pauses are not quota checks. See [reliability](docs/guide/reliability-and-cache.md).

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

### Inline tier override · choose the tier in your prompt

![Quick commit the changes selects the quick tier and sends commit the changes to the selected model.](docs/assets/readme/inline-override.svg)

Take control with a single word:

```text
quick commit the changes
general add unit tests for this function
frontier investigate the flaky test
deep debug the intermittent deadlock
```

Bifrost skips classification and removes the prefix. Explicit tier selection remains subject to your strategy, eligibility and fallback policies. If the tier has no eligible model, fallback policies can select another tier; `fallbackTiers: []` stops there. Define custom tiers such as `deep` first.

<details>
<summary>Prefix syntax and exceptions</summary>

Use a single lowercase alphabetic tier key; you can type the prefix in any letter case. Unknown prefixes are ordinary text, as are all prefixes when routing is off or pinned. Preview does not interpret a prefix as an override.

</details>

<details>
<summary>Agent prompt and configuration example</summary>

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

[Inline tier selection](docs/guide/routing-controls.md#start-a-message-with-a-tier-name)

### Deterministic routing rules

Use case-insensitive regular expressions to route known tasks. An exact `provider/id` rule runs before cache and classifiers; a tier rule runs after. First match wins in each stage. Disable external classification for local rules and the default tier only.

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

[Routing rules and precedence](docs/guide/configuration.md#tier-rules)

### Provider boundaries and sign-in eligibility

Restrict Bifrost-controlled routing globally or per tier (this does not restrict Pi's manual picker). Configuration layers can only narrow provider access. Optionally exclude confirmed sign-in failures and define allowed fallback tiers. Unresolved sign-in checks do not exclude providers.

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

Set personal, team and project policies:

| Layer | Purpose |
| --- | --- |
| Global (`~/.pi/agent/bifrost.json`) | Personal defaults across projects |
| Workspace (`bifrost.json`) | Shared workspace policy |
| Project (`.pi/bifrost.json`) | Project-specific settings |

Workspace and project files are relative to the project root. More specific settings override inherited settings per merge rules. Provider allowlists can only narrow inherited restrictions; Economics blocks replace whole inherited blocks. An invalid source cannot be hidden by a higher layer. After editing, run `/bifrost reload` and `/bifrost validate`. Preview a schema upgrade with `/bifrost config migrate --source project`. See the [configuration reference](docs/guide/configuration.md).

### Discover models and reconcile pools

Discover available providers with `/bifrost providers`, or check model availability with `/bifrost probe` (real requests; charges may apply). Reconcile generated pools when the model catalog changes. A successful probe shows availability, not capability.

<details>
<summary>Refresh models and review membership changes</summary>

Init can reuse recent matching probe results; use `/bifrost init -f` for a fresh probe. Use `/bifrost config reconcile --tier general --provider openai` to preview changes to generated membership from catalog evidence (adapt the tier and provider). Add `--refresh` when local evidence is stale; it contacts only the selected provider and still produces a preview. Removals require complete, fresh, auth-known inventory. Apply only the reviewed digest.

</details>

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

[Model discovery and reconciliation](docs/guide/workflows.md#reconcile-generated-model-membership)

### Inspect and control routes

| Command | Result |
| --- | --- |
| `/bifrost` | Open the control dashboard. |
| `/bifrost inspect` | Show pools, sign-in, affinity and reliability without routing or probing. |
| `/bifrost validate` | Check configuration and model references. |
| `/bifrost reload` | Reload merged configuration after editing. |
| `/bifrost preview --offline --trace <prompt>` | Show local route and trace without classifier. |
| `/bifrost cost` | Show token use and cost estimates. |
| `/bifrost pin` / `/bifrost unpin` | Hold current model or resume routing. |
| `/bifrost off` / `/bifrost on` | Stop or resume routing. |
| `/bifrost classifier off` | Disable classifier for this session. |
| `/bifrost reliability` | Show provider pauses and recovery trials. |
| `/bifrost cache stats` / `/bifrost cache clear` | View or clear cache entries. |

<details>
<summary>Automation and child sessions</summary>

Child Pi sessions, such as subagents, start unpinned and route independently. Run a child without Bifrost for a fixed model.

For automation, use `/bifrost validate --json`, `/bifrost inspect --json`, or `/bifrost preview --offline --trace --json <prompt>`. Trace reports the decision, not dispatch. See [all commands](docs/guide/commands.md) and [routing controls](docs/guide/routing-controls.md).

</details>

---

## Privacy and cost

Bifrost uses your Pi providers and credentials, not a proxy or separate service.

- **Prompts:** Classification is on by default and may send the current prompt to the classifier on a cache miss. With conversation context enabled, prior exchanges can reach a supported classifier. Filtering is best effort; sensitive text can remain. Your generation provider receives prompts as usual. Use `/bifrost classifier off` for this session or `classifier.enabled: false` for a durable default.
- **Local data:** The cache stores normalized prompt terms and tiers, not responses. Reliability state stores model health and pause times, not prompts or credentials. Debug logging is off by default; when enabled, logs can include prompts and classifier input. Treat them as sensitive. Use `cache.enabled: false` to stop cache use; `/bifrost cache clear` removes entries.
- **Charges:** Probes and classifiers can use credits or hit rate limits. Routed turns bill as usual. `/bifrost cost` shows Pi-reported estimates, not billing records.
- **Policy limits:** Bifrost does not query billing APIs or enforce a spend cap. Dimout, reserves and billing preference shape routing; they are not quotas or savings guarantees.

See [classifier privacy](docs/guide/classifiers.md#privacy-and-preview-behavior), [local cache](docs/guide/reliability-and-cache.md#local-classification-cache) and [cost reporting](docs/guide/commands.md#cost-reporting).

---

## Router SDK

Use the experimental Node.js router in your own host for inspectable decisions without dispatching requests.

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

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)
