# Pi-Bifrost context

Pi-Bifrost is a configuration-first model router for Pi. Physical-model routing is the default: Bifrost selects and activates a configured physical model before generation. Selecting `bifrost/auto` is an explicit opt-in to Pi's virtual-model path, which selects or retains a physical model at dispatch time. Tool continuations and retries normally stay on the previous model, with a narrow native failover exception for proven empty failures. Selection and dispatch remain visible. Bifrost is not a proxy or general policy engine.

## Terms

**Tier**: A configured group of physical models, such as `quick` or `frontier`. Rules and classifiers select tiers; a strategy selects a model from the tier's eligible pool.

**Route rule**: A regular-expression rule that selects a tier or an exact model. Rules are checked in configured order. A direct model rule skips tier selection and its strategy.

**Classifier**: An optional semantic tier selector. Classifiers select tiers, not exact generation models. The configured model pool and strategy remain in control of physical model selection. A classifier can receive the current prompt when enabled. Conversation history is off by default; its opt-in has stricter configuration and Auto-only scope. See [classifier behavior and privacy](docs/guide/classifiers.md).

**Strategy**: The configured method for choosing an eligible model from a tier. Strategies include list order, cost, context-window size, value, and random selection. `fastest` uses list order. `categoryStrategies` is the existing config key for per-tier strategies.

**Candidate**: A physical model that matches a tier's configured model patterns and remains eligible after routing filters.

**Model pattern**: A configured model reference. Exact `provider/id` references select one model; substring patterns can match multiple registry models.

**Pin**: A session-local hard lock on the current physical model. `/bifrost pin` pins the current model. A manual physical model selection in Pi also pins while Bifrost is on. `/bifrost unpin` resumes per-message routing. In Auto, pinning first exits Auto to a physical model. See [routing controls](docs/guide/routing-controls.md).

**Configuration layers**: Bifrost merges global, workspace, and project-local configuration. The routing-rules file is separate from inline rules. See [configuration](docs/guide/configuration.md) for precedence and paths.

**Classification cache**: Bifrost's local cache maps normalized prompt terms to selected tiers. Exact matching is the default. A threshold below `1` opts into fuzzy Jaccard matching where the selected classifier supports it. A cache hit can skip classification. Cache data can contain sensitive prompt terms. This cache is separate from provider prompt caching. See [local cache](docs/guide/reliability-and-cache.md#local-classification-cache) and [provider prompt caching](docs/guide/prompt-caching.md).

## Routing facts

Explicit tier prefixes take precedence over classification. For regex rules, Bifrost checks the first matching rule before classification and uses it early only when it names a direct model. Otherwise, Bifrost uses a valid cache result, an enabled classifier, regex rules, and the configured default tier as applicable. Model availability and other configured eligibility filters apply before strategy selection.

Fallback is configuration-dependent. Legacy configuration can fall back to the configured default tier. In schema versions 2 and 3, `tierPolicies.<tier>.fallbackTiers` can define an ordered fallback list; an empty list is a strict boundary. See [explicit fallback boundaries](docs/guide/configuration.md#explicit-fallback-boundaries-schema-version-2).

Bifrost does not generally replay failed user work. Two narrow Auto recovery contracts cover proven-empty failures: terminal allowance recovery is opt-in, while native failover is enabled by default unless reliability or failover is disabled. See [Auto recovery](docs/guide/auto-routing.md#recover-from-one-empty-allowance-failure) and [ADR 0030](docs/adr/0030-native-auto-failover.md).

For routing, privacy, and operational detail, prefer the [guide index](docs/guide/index.md). For project authority and engineering requirements, read [`AGENTS.md`](AGENTS.md).
