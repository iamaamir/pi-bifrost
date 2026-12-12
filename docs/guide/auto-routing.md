# Auto routing and model selection

[Guide index](index.md) · [Routing controls](routing-controls.md) · [Configuration](configuration.md)

Select `bifrost/auto` in Pi's `/model` picker to use Auto. Auto is opt-in. Physical model selection before generation remains the default. For each Auto request, Bifrost chooses a configured physical model and Pi sends the request to it.

Pi's footer shows the Auto selection and the physical model that handles the request. Assistant messages record the physical model. Tool continuations stay on the model that started the turn.

A tier is a named group of allowed models, such as `quick`, `general`, or `frontier`. A strategy is a rule that selects one model from a tier. A classifier is an optional model call that picks a configured tier; the tier strategy selects the physical model. A direct model binding selects one exact `provider/id` from a rule.

## Select and dispatch a model

Bifrost filters a tier's model pool before it selects a model. Availability checks, reliability circuits, and configured reserve rules can exclude candidates. A reliability circuit blocks a model after observed failures until a controlled recovery trial. A reserve rule can exclude a model based on configured allowance facts. A billing preference can narrow candidates by billing class when enabled. The configured strategy then selects a model.

Auto uses `sticky` by default. `retain-within-tier` is accepted as a legacy alias. Affinity `sticky` means keeping a proven anchor inside the selected tier's final pool; it isn't session-base stickiness or pinning. Bifrost keeps one model anchor for each branch. A proven successful automatic Auto user turn sets the anchor. Bifrost retains that model on a later automatic turn only when the current tier's final eligible pool contains it. Otherwise, Bifrost uses the strategy winner. Explicit tier prefixes and exact model bindings bypass affinity and don't replace the prior anchor. Pi-owned retries and tool continuations stay on the dispatched physical model without reranking. Opt-in bounded allowance recovery may select another configured model.

```mermaid
flowchart TD
    A[Resolved tier] --> B[Load configured model pool]
    B --> C[Check model availability]
    C --> D[Apply reliability and reserve exclusions]
    D --> E[Apply billing preference when enabled]
    E --> F{Eligible models remain?}
    F -- Yes --> I[Apply tier strategy]
    F -- No --> G{Fallback policy allows another tier?}
    G -- Yes --> B
    G -- No --> H[No configured model selected]
    I --> J{Automatic Auto route, sticky mode,<br/>and proven anchor in final pool?}
    J -- Yes --> K[Keep the anchor]
    J -- No --> L[Use strategy winner]
    K --> M{Pre-send reliability check required?}
    L --> M
    M -- Yes --> N[Admit turn before provider request]
    M -- No --> O[Dispatch selected model]
    N -- Rejected --> P[Stop before provider request]
    N -- Admitted --> O
    O --> Q{Automatic Auto user turn proven successful?}
    Q -- Yes --> R[Remember model for this branch]
    Q -- No --> S[Keep current anchor]
```

A fallback policy controls what happens when a tier has no eligible model. Legacy configuration can fall back to the configured default tier. Schema version 2 can set an ordered `tierPolicies.<tier>.fallbackTiers` list. An empty list makes that tier a boundary and stops fallback there. Version 2 alone keeps legacy fallback behavior. See [fallback boundaries](configuration.md#explicit-fallback-boundaries-schema-version-2).

An explicit fallback boundary, active provider pause, or configured `mode: "policy"` reserve admission prevents reuse of the last dispatched model. A reserve observation alone doesn't create a hard boundary. Without one of these guards, permissive fallback can warn and reuse the last dispatched model, including a model on an ordinary failure cooldown.

This selection diagram shows tier-based routing. A direct model binding skips tier selection and its strategy. Bifrost still applies normal model eligibility and reliability checks.

When the active reliability mode requires a pre-send check, Bifrost checks the turn before it sends the provider request. If the check rejects the turn, Bifrost stops before dispatch. Reliability state persists locally. A circuit blocks a model until its controlled recovery trial.

## Resolve a tier or model

Before classification, Bifrost completes required routing checks. If a check fails, it stops before the classifier. It then resolves a tier or direct model binding.

An explicit tier prefix takes precedence and chooses one tier for one turn. Bifrost removes the prefix before it sends the prompt. A direct model rule selects an exact `provider/id` and skips tier selection and its strategy.

For other prompts, Bifrost checks its local classification cache first. The cache maps normalized prompt terms to selected tiers. A cache hit skips classifier calls. On a miss, Bifrost tries a configured direct classifier, then a configured prompt classifier or prompt fallback, then remaining regular expression rules, then the default tier.

```mermaid
flowchart TD
    A[Auto user prompt] --> B{Required routing checks pass?}
    B -- No --> C[Stop before classifier]
    B -- Yes --> D{Tier prefix at start?}
    D -- Yes --> E[Use tier and remove prefix]
    D -- No --> F{Direct model rule matches?}
    F -- Yes --> G[Use exact provider/model]
    F -- No --> H{Cache has a valid tier?}
    H -- Yes --> I[Use cached tier]
    H -- No --> J{Direct classifier returns a tier?}
    J -- Yes --> K[Use classifier tier]
    J -- No --> L{Prompt classifier stage enabled?}
    L -- Yes --> M{Prompt classifier returns a tier?}
    L -- No --> N{Regex rule matches?}
    M -- Yes --> K
    M -- No --> N
    N -- Tier --> O[Use matched tier]
    N -- Direct model --> G
    N -- No --> P{Default tier configured?}
    P -- Yes --> Q[Use default tier]
    P -- No --> R[No route]
```

A direct model binding still uses normal model eligibility and reliability checks. Pinning a physical model stops automatic routing.

## Keep an eligible model within a tier

A proven successful automatic Auto user turn sets the branch anchor. Bifrost keeps one anchor per branch, not one per tier. Later automatic prompts can use that model only when it remains in the current tier's final eligible pool and retention is enabled. Otherwise, the tier strategy selects the model. The anchor never overrides availability, reliability, reserve, or billing-preference filters.

```mermaid
sequenceDiagram
    participant You
    participant Bifrost
    participant Models

    You->>Bifrost: Ordinary prompt resolves to general
    Bifrost->>Models: Dispatch strategy winner A
    Models-->>Bifrost: Proven successful Auto user turn
    Note over Bifrost: Remember A as this branch's anchor

    You->>Bifrost: Another prompt resolves to general
    Note over Bifrost: If retention is enabled, keep A only if eligible
    Bifrost->>Models: Dispatch A

    You->>Bifrost: Prompt starts with quick
    Note over Bifrost: Use quick strategy<br/>Do not keep general anchor
    Bifrost->>Models: Dispatch quick tier winner

    You->>Bifrost: Later prompt resolves to frontier
    Note over Bifrost: Keep A only if it is in frontier's final pool
    Note over Bifrost: Otherwise use the frontier strategy winner
    Bifrost->>Models: Dispatch frontier model
```

Set `affinity.mode` to `off` or `observe` when you want to change Auto retention. The [configuration guide](configuration.md#affinity-observation-and-retention) describes these modes. Physical routing keeps retention off by default.

## Recover from one empty allowance failure

Auto can make one attempt on a different configured model after an explicit usage or billing rejection. Text that clearly says a subscription is required or expired also counts as a billing rejection; a generic HTTP 403 stays a generic failure. This recovery is opt-in. Set `reliability.retryOnAllowanceExhausted` to `true` to enable it. The provider pause still applies.

Pi must prove that every failed attempt from the original user turn was empty and came from the same model. Pi must record a null context edit for each earlier failure. This exact edit omits an empty reply from the next request and keeps it in the transcript. The turn must have no tool calls, tool results, queued messages, aborts, or intervening messages. The session, branch, configuration, and manual-control state must stay unchanged. Pi must finish its own bounded retry first. Unknown or unsafe turns stop without recovery.

Bifrost saves the applicable model or provider pause before it rechecks the configured pools. By default, usage and billing rejections pause all models with the same configured Pi provider ID. The setting `reliability.allowanceCooldownScope: "model"` limits those pauses to one model. Generic HTTP 429 rate limits remain provider-scoped. Pauses use configured provider IDs and recorded request errors; see [provider pauses](reliability-and-cache.md#provider-pauses-are-not-account-checks) for the boundary.

Bifrost applies normal eligibility rules before it dispatches one alternate. An explicit tier prefix can recover only when the initial selection stayed in that tier, and its alternate must also come from that tier. If the initial selection fell back to another tier or the requested tier has no eligible alternate, recovery stops even when a general fallback is configured. Unprefixed Auto keeps its existing fallback behavior. Recovery reuses the original user turn: it sends no new user message, runs no classifier or probe, and stops once output or activity exists. An active provider pause blocks every model with that provider ID, including a pinned model while Bifrost is on. See [provider pauses](reliability-and-cache.md#provider-pauses-are-not-account-checks).

```mermaid
sequenceDiagram
    participant Pi
    participant Bifrost
    participant Failed as Failed model
    participant Alternate as Configured alternate

    Pi->>Bifrost: Initial Auto generation
    Bifrost->>Failed: Send user turn
    Failed-->>Pi: Explicit usage limit and empty response
    Pi->>Bifrost: Before-settle boundary
    Bifrost->>Bifrost: Prove empty attempts and no other activity
    alt Proof fails or no eligible alternate
        Bifrost-->>Pi: Stop without another request
    else Proof passes and alternate is eligible
        Bifrost->>Bifrost: Settle failure and save cooldown
        Bifrost->>Bifrost: Recheck pool and admit alternate
        Bifrost->>Alternate: Send one bounded attempt
        Alternate-->>Pi: Response
    end
```

Retries apply only to Auto turns with an explicit usage or billing rejection and no output or activity. Physical routes, direct model bindings, exhausted explicit fallback boundaries, and tool continuations end at the rejection. Bifrost makes at most one alternate attempt. A second billing denial or usage limit ends the turn. See [ADR 0023](../adr/0023-bounded-allowance-recovery.md) for the complete safety boundary.

## Related guides

[Routing controls](routing-controls.md) explains prefixes, pinning, and off/on controls. [Configuration](configuration.md) covers model pools, strategies, reserves, billing preferences, and fallback tiers. [Reliability and local cache](reliability-and-cache.md) explains persistent state and the migration steps for existing users. [Provider prompt caching](prompt-caching.md) explains model switching and cache reuse.
