# Pi-Bifrost examples

## Router SDK consumer examples

These are standalone: install `pi-bifrost` and run them without Pi, an API key, or a provider connection:

- `examples/router-standalone.mjs` — a standalone Node.js application: custom tiers, selected and no-decision results, and known-but-unavailable reporting from `pi-bifrost/router`.
- `examples/host-adapter.mjs` — a host integration: translate your inventory into public DTOs, resolve, revalidate, and let your host dispatch.

The Pi config recipes below need a running Pi with Bifrost installed.

## Config recipes

These recipes show decisions Bifrost can automate. Treat them as templates and replace model patterns with models available in your Pi registry.

Where files live:

- **Complete example files** in this directory are full config files. Except for `economic-dimout.json`, copy one to `.pi/bifrost.json` for a single project, or `~/.pi/agent/bifrost.json` for all projects. The [Dimout fixture](#economic-dimoutjson) contains fictional models and stale allowance facts. Do not copy it into your configuration.
- **Fragments** shown below are added inside that same `.pi/bifrost.json` file.

A tier key may use any name you like. Only one lowercase alphabetic word, such as `quick`, can be typed at the start of a message as a prefix.

After any edit, run `/bifrost reload` in Pi.

## Reliability: circuit breaker for flaky models

Adds model health tracking and automatic fallback. Models with repeated failures are skipped temporarily (circuit open). Probes close circuits on success. Merge this valid JSON object into your existing `.pi/bifrost.json`, and keep its current `default` and `models` values. Do not replace the full configuration with this fragment.

```json
{
  "reliability": {
    "enabled": true,
    "failureThreshold": 3,
    "windowMinutes": 5,
    "cooldownMinutes": 60
  }
}
```

**What this does:**
- Records probe failures, failed Pi model activation (`setModel` errors), and settled provider stream failures
- Opens a model circuit after `failureThreshold` failures in `windowMinutes`
- Skips open-circuit models, falls back to default tier
- After `cooldownMinutes`, allows one trial request: success closes the circuit, failure reopens it with a longer cooldown
- Persists breaker state in `.pi/bifrost-reliability.json`

Usage and billing rejections follow the provider-pause policy, not this model circuit. The one alternate Auto attempt after such a rejection is opt-in: set `reliability.retryOnAllowanceExhausted` to `true`, and Pi must prove the failed turn was empty and safe to continue.

See full example: `economical-frontier-reliability.json`

The experimental Auto reliability configuration is shown in `reliability-v2-auto.json`. Follow the [setup and migration steps](../docs/guide/reliability-and-cache.md#existing-users-migrate-reliability-state) and prepare the state file before you use this configuration.

The preview commands below use `--offline` to inspect local route selection without a classifier call or generation. Probes send a small request to available models and can use provider credits or reach rate limits; a normal preview with an enabled classifier can send the prompt to that classifier and incur usage. See [probe usage](../docs/guide/getting-started.md#probe-usage-warning) and [preview before generation](../docs/guide/workflows.md#preview-before-generation).

Try:

```text
/bifrost preview --offline fix this race condition
/bifrost preview --offline summarize this file
```

A model that fails repeatedly, such as on a network timeout or auth error, is skipped temporarily and routing falls back to the default tier.

## Install Bifrost

Install the package in a shell:

```sh
pi install npm:pi-bifrost
```

Then run this inside Pi:

```text
/bifrost init
```

Init asks once before saving. A session with no UI saves the proposal with `/bifrost init --write`. Add `-f` for new probes. Add `-g` for the global configuration.

Copy a recipe (except `economic-dimout.json`) to `.pi/bifrost.json`, then reload:

```text
/bifrost reload
```

## Reconcile generated model membership

Preview and apply are separate steps. Preview is offline by default; `--refresh` contacts one provider and still creates only a proposal.

```text
/bifrost config reconcile --source project --tier general --provider openai --json
/bifrost config reconcile --source project --tier general --provider openai --apply --proposal <digest> --json
```

Use `--source user` for the user config layer. Reconciliation edits one source and tier at a time, preserves higher layer overrides, and tracks only exact membership it generated. Handwritten entries stay unowned. See the [command guide](../docs/guide/workflows.md#reconcile-generated-model-membership) for freshness, backup, and stale-lock recovery details.

Preview before sending:

```text
/bifrost preview --offline fix the race condition in the worker queue
```

## Recipes

### `economic-reserve-observe.json`

Starts with a provider-scoped estimate in observe mode. The example includes no balance or remaining-allowance observation; observations come only from facts you provide. Add a user-entered observation only when you have a current fact, then use `mode: "policy"` only after reviewing `/bifrost inspect` and the configured unknown handling. Understand that unknown handling before enabling policy mode. Pi does not fetch billing data or provide an account-level spend cap.

Try:

```text
/bifrost inspect
```

### `economic-billing-preference.json`

Shows an explicit subscription preference between two models with different declared billing classes. The preference-only policy has `admission: []`: it changes strategy ordering only when a fresh preferred-class fact exists among final eligible candidates in the selected tier. It does not restore reserve- or circuit-excluded candidates, cross a tier boundary, or guarantee savings. The example uses static facts only; no adapter or account binding is configured.

The command shows the source alias, period, and freshness without printing quota values.

### `economic-dimout.json`

A pressure-only example with two fictional models and a declared allowance of 20%. The observation is valid from fixture time 1000 to, but not including, 2000 (epoch milliseconds). Do not apply these sample facts to a real account or change their timestamps to make them appear fresh.

The config-agent regression test reads this exact JSON and uses a fixed clock and fake model inventory. With both models eligible, the `first` strategy, and the automatic prompt "please handle this routine task", the expected results are:

| Economics mode | Fixture time | Dimout | Selected model |
| --- | ---: | --- | --- |
| observe | 1500 | Pressure reached; selection unchanged | `p/premium` |
| policy | 1500 | Preference applied | `q/standard` |
| policy | 2000 | Not applied (stale fact) | `p/premium` |

These are offline selections, not dispatches. An explicit tier prefix such as "routine please handle this task" bypasses Dimout. The example is stale on a current clock.

For real setup, ask your Pi agent to configure Dimout with your actual allowance reading, observation time and expiry or reset details. See [Dimout allowance preference](../docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3).

### `rules-only-local.json`

Use when routing should follow explicit patterns without the extra classifier call.

- Uses ordered regex rules without the LLM classifier.
- Routes complex work to a local frontier tier.
- Falls back to `economical` when no rule matches.

The selected generation provider still receives the prompt.

Try:

```text
/bifrost preview --offline explain what this function does
/bifrost preview --offline fix this race condition
```

Tradeoff: routing follows only the patterns you define.

### `economical-frontier.json`

General-purpose setup for using cheap models by default and stronger models for harder work.

- Optional classifier handles prompts that regex rules miss.
- Economical tier selects by combined cost.
- Frontier tier selects the largest available context window.
- Classification cache reduces repeated classifier calls.
- Regex remains the fallback path.

These `--offline` previews show only local cache, rules, and default-tier selection for that request. They skip this recipe's optional classifier, so they do not show classifier-driven routing. Remove `--offline` to exercise the classifier, which can receive the prompt and incur provider usage. See [preview before generation](../docs/guide/workflows.md#preview-before-generation) for the pipeline.

Try:

```text
/bifrost preview --offline summarize this file
/bifrost preview --offline design a retry strategy for this distributed worker
```

Tradeoff: better coverage for ambiguous prompts, with possible classifier tokens and latency on cache misses.

### `large-context.json`

Use when repository analysis, migrations, logs, or long conversations need a dedicated context tier.

- Adds `quick`, `deep`, and `long-context` tiers.
- Uses `largest_context` for deep and long-context work.
- Routes explicit large-input prompts before general debugging rules.

Replace `provider/replace-with-large-context-model` with an installed model.

Try:

```text
/bifrost preview --offline analyze the whole repository for duplicated authorization logic
/bifrost preview --offline summarize this 20000-line log
```

Tradeoff: large-context models may cost more or respond slower.

### `exact-bindings.json`

Use when certain operations must always use a specific model.

- Direct `provider/id` rules skip tiers and bind one exact model.
- Commits and release notes can use a dependable model.
- Tests and formatting can use a fast local model.
- Security prompts can route to the frontier tier.

Try:

```text
/bifrost preview --offline write the changelog for this release
/bifrost preview --offline run through this security audit
```

Tradeoff: exact bindings are predictable but less flexible when model availability changes.

### `task-aware-routing.json`

Use when you want fine-grained routing across many task types from one shared policy.

- 14 categories: `architecture`, `implementation`, `debugging`, `code_review`, `reasoning`, `frontend`, `testing`, `summarisation`, `writing`, `quick`, `long_context`, `free_pool`, `premium`, and `general`.
- Per-category selection strategies (e.g. `cheapest_input` for summarisation, `largest_context` for long_context).
- Task-tuned classifier system prompt and regex fallback rules.
- Model lists use placeholder `provider/...` patterns — replace them with models from your Pi registry.

This recipe routes by task intent through its tuned classifier, so use a normal preview to exercise that path. An enabled classifier can receive the prompt and incur provider usage. `--offline` skips that call and shows only rules and defaults. See [preview before generation](../docs/guide/workflows.md#preview-before-generation) for the pipeline.

Try:

```text
/bifrost preview review this pull request
/bifrost preview debug this memory leak
/bifrost preview summarize these logs
/bifrost preview use a free model only
```

Tradeoff: more categories to maintain, but routing matches task shape closely.

### `classifier-pi-native.json`

Use Pi's native classifier API with TypeSafe/Jev. Run `/login` in Pi or set `TYPESAFE_API_KEY` first. Replace the chat model placeholders in each tier. The example selects `typesafe/jev-latest` and falls back to regex rules if classification fails.

Omit `classifier.piNative.model` to use the first available classifier in Pi's catalog across providers. Catalog changes can select a different provider for your prompts. Set a model to pin its provider. Run `/bifrost classifier status` to see the selected backend.

### `advanced-classifier-prompt.json`

Use when the built-in classifier prompt is too terse for your workflow and you want the LLM to route by task intent rather than isolated keywords.

- Overrides `classifier.systemPrompt` with a detailed 3-tier task description.
- Keeps the same `quick` / `general` / `frontier` model tiers as the default config.
- Works best when the classifier model is capable enough to follow nuanced instructions.

This recipe demonstrates the customized classifier prompt, so use a normal preview. An enabled classifier can receive the prompt and incur provider usage. A cache hit or another earlier resolution path may prevent that classifier call for a request, so one preview does not prove the classifier ran. `--offline` bypasses classifier calls for that request and does not change session classifier settings, so it does not demonstrate the customized classifier. See [preview before generation](../docs/guide/workflows.md#preview-before-generation) and [preview output](../docs/guide/commands.md#preview-output) for the precise pipeline.

Try:

```text
/bifrost preview design a migration strategy for this database
/bifrost preview write unit tests for this function
/bifrost preview format this json
```

Tradeoff: more tokens per classification, but sharper routing on ambiguous prompts.

### `project-routes.json`

Use when each repository needs different routing rules.

Rename it to `.pi/bifrost-routes.json` inside a project. It overrides the `rules` array from the main config while keeping the same model tiers.

The example separates frontend, backend, and infrastructure work. Add matching tiers to `.pi/bifrost.json` first:

```json
{
  "models": {
    "frontend": ["provider/frontend-model"],
    "backend": ["provider/backend-model"],
    "infrastructure": ["provider/infrastructure-model"]
  }
}
```

Try:

```text
/bifrost preview --offline make this layout responsive
/bifrost preview --offline add an index for this query
/bifrost preview --offline update the deployment pipeline
```

Tradeoff: project-local rules keep routing relevant, but they need maintenance as the repository changes.

## Manual control

Automation is always reversible:

```text
frontier implement the auth module
/bifrost pin
/bifrost unpin
/bifrost classifier off
/bifrost classifier on
/bifrost classifier test
/bifrost classifier status
```

Use `/bifrost preview --offline` before changing rules. Use `/bifrost debug` to inspect loaded tiers and rules, `/bifrost benchmark` to compare per-tier candidates, and `/bifrost probe` to check which models respond.

## Strategy cookbook

Set a global strategy or override it per tier. In `.pi/bifrost.json`:

```json
{
  "strategy": "first",
  "categoryStrategies": {
    "economical": "cheapest",
    "deep": "largest_context",
    "value": "best_value",
    "latency-sensitive": "fastest",
    "load-balanced": "random"
  }
}
```

- `cheapest`: lowest combined input and output cost.
- `cheapest_input`: lowest input cost.
- `cheapest_output`: lowest output cost.
- `largest_context`: largest context window.
- `best_value`: lowest combined cost per context token.
- `first`: first available candidate in list order.
- `fastest`: behaves as `first` over the current list order; init may pre-sort that list from its one-time probe.
- `random`: random available candidate.
