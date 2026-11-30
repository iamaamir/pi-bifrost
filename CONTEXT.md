# pi-bifrost

Configuration-first model-routing extension for the Pi coding agent, not an LLM gateway or proxy. Resolves each user prompt to a configured tier, filters unhealthy candidates, applies the user's per-tier strategy, and activates Pi's actual model before generation. It applies task-fit policy; it does not identify a universally best model. No native dependencies; uses Pi's built-in model registry.

## Language

**Tier**:
A quality/cost class of models (e.g. `frontier`, `economical`). Each tier maps to one or more model patterns. The classifier or regex rules produce a tier name; model selection then picks a candidate from that tier.
_Avoid_: category (the code uses both; prefer tier)

**Route rule**:
A regex pattern paired with a target tier. Rules are matched case-insensitively in order. First match wins. Example: `pattern: "\\b(debug|fix)\\b"` → `model: "frontier"`.
_Avoid_: routing rule, classification rule

**Classifier**:
Optional semantic tier selector invoked before regex rules. The prompt backend uses a configured Pi model. The TypeSafe/Jev backend is an explicit opt-in hosted integration that returns one tier, probabilities, and confidence. Classifiers choose tiers, never exact provider models; Bifrost config retains model-pool and strategy control.

**Strategy**:
How to pick among candidates within a tier. `first` = first available candidate. `cheapest` = lowest combined input+output cost per 1M tokens. Set globally or per-tier via `categoryStrategies`.

**Candidate**:
A model that matches a tier's pattern list. Resolved from pi's model registry. A tier may list multiple patterns; each pattern may match zero or more models.

**Model pattern**:
A string that resolves to models in pi's registry. Two forms: exact `provider/id` (e.g. `anthropic/claude-opus-4-5`) or bare substring (e.g. `qwen2.5-coder` matches any provider containing that string).

**Pin**:
Freeze the current model and stop automatic routing. Triggered automatically when the user runs `/model`, or manually via `/bifrost pin`. Reversed by `/bifrost unpin`.

**Config layer**:
One of three writable runtime config sources merged in order: global (`~/.pi/agent/bifrost.json`) → workspace (`bifrost.json` in the workspace root) → project-local (`.pi/bifrost.json`). Later layers override earlier ones. The bundled `bifrost.json` is an initialization template and is not loaded as a runtime layer. The rules file (`bifrost-routes.json`) is loaded separately and overrides inline `rules` in `bifrost.json`.

**Classification cache**:
Persisted cache stores `(normalizedPrompt, tier)` pairs in `.pi/bifrost-cache.jsonl`. Exact ordered prompt matches are the default. Set `cache.threshold` below `1` to opt into fuzzy Jaccard token-set matching. Cache hits skip the classifier. Eviction is LRU by last-use timestamp.

## Example dialogue

**Dev:** "User types 'help me debug this race condition in my Go backend.' What happens?"

**Expert:** "Prompt enters the pipeline. First, exact cache check — has Bifrost seen this ordered prompt? If yes, reuse its cached tier and skip the classifier. Fuzzy Jaccard matching is available only when `cache.threshold` is below `1`. On a miss, the LLM classifier reads the prompt and ideally returns `frontier` — 'debug' and 'race condition' are strong frontier signals. If the classifier is down, regex rules catch it. Once we have a tier, we look up its model patterns, resolve candidates from the registry, apply the strategy — say `cheapest` — and switch Pi's model."

**Dev:** "And if nothing matches?"

**Expert:** "Falls through to the configured default tier. Defaults are model-agnostic; users decide which models and strategy that tier uses."

**Dev:** "What happens when the user manually switches models with /model?"

**Expert:** "Bifrost detects the `model_select` event, pins itself, and logs a warning. It stops routing until the user runs `/bifrost unpin`. The assumption: if you manually picked a model, you had a reason."

**Dev:** "So the classifier costs tokens on every prompt?"

**Expert:** "Only on cache misses. The classifier model is configured to be cheap — typically a local Ollama model or a free-tier cloud model. Max 20 output tokens. Exact repeat prompts skip classification by default. If you set threshold to 0.85, similar prompts can share a cache entry."

## Flagged ambiguities

- **tier vs category**: The codebase uses both interchangeably. The schema.json and `guessTier()` use "tier"; `classifyPrompt()` and cache entries use "category." The config key `categoryStrategies` retains the old name for backward compatibility. Prefer "tier" in new code and docs.

## Pi extension patterns (implementation reference)

Study Pi's own `examples/extensions/` before extending the Pi adapter — examples encode current host semantics better than docs alone.

| Example | What it teaches |
|---|---|
| `jev-router.ts` | Virtual route contract: sticky `failed ?? previous` for non-user requests, explicit `direct` handling, bounded classifier input (`.slice(0, 16_000)`), typed router state per session branch, throw only when catalog lookup fails |
| `model-status.ts` | `model_select` carries `{ model, previousModel, source }`, `source ∈ set \| cycle \| restore`; guard `source === "restore"` — session restore is passive, never a user action |
| `input-transform.ts`, `input-transform-streaming.ts` | `input` result contract (`continue` / `transform` / `handled`), skip `event.source === "extension"`, keep the `streamingBehavior === "steer"` path cheap |
| `custom-footer.ts` | `ctx.ui.setFooter()` exists, but product rule keeps Pi's default footer; Bifrost renders via `setStatus("bifrost-state", ...)` only |

Lessons adopted in the virtual adapter: dispatch-level thinking clamp via pi-ai's `clampThinkingLevel` (traces log the dispatched level), `model_select` restore guard (restore never pins or flips auto state), bounded classifier input (16k chars).
