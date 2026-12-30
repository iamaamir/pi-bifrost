# Conversation context

This host-neutral capability selects ordinary text from one prior settled
exchange in a host-supplied routing-time message array. It does not obtain
history from a host. It does not own user consent, settlement, session or
branch authority, cache eligibility, classifier instructions, credentials,
transport, routing or dispatch.

## Contract

`captureClassifierHistory(messages, current, settled)` accepts a structural
message array and exact object identities for the current user and previous
settled user/assistant. It returns a fresh `ClassifierHistory` or no history.
The host proves those identities and authorizes access before calling.

The algorithm examines at most 32 tail messages and 32 content blocks. It
accepts at most 16,000 UTF-16 source units and 6,000 UTF-8 JSON bytes for the
returned history, including escaping and structure. It rejects missing,
ambiguous, non-text or oversized evidence. Tool payloads and reasoning are
not returned. Recognizable credentials and fenced code are removed on a
best-effort basis; sensitive ordinary text can remain.

The module performs no I/O, retains no messages or history, and imports no
Pi or SDK package. The Pi adapter in
[modules/pi/classifier-context.ts](../pi/classifier-context.ts) owns acquisition
and lifecycle authority. The existing classifier and cache owners decide
whether and where a request is sent. This is not a public Router SDK API.

## How your prompt reaches a model

For example, you ask Bifrost to review some code. After the reply, you
say "Fix it". With conversation context enabled, Bifrost can use the
previous exchange to understand what "it" means.

```mermaid
flowchart TD
    A["You send a prompt"] --> B{"Does a rule name a specific model?"}
    B -->|Yes| H["Check which model can answer"]
    B -->|No| C{"Can Bifrost use conversation history?"}
    C -->|Yes| D{"Are prior settled exchanges available and within shared limits?"}
    D -->|Yes| E["The classifier reads the prompt and bounded prior exchanges"]
    D -->|No| F["Classify the current prompt only"]
    C -->|No| G{"Can Bifrost reuse a saved classification?"}
    G -->|Yes| H
    G -->|No| F
    E --> I{"Request cancelled?"}
    F --> I
    I -->|Yes| S["Stop without sending the prompt to a generation model"]
    I -->|No| J{"Classification successful?"}
    J -->|Yes| H
    J -->|No| R["Try configured alternatives: prompt-only classification, rules, then default"]
    R --> H
    H --> M{"Is a model available and the request still valid?"}
    M -->|No| S
    M -->|Yes| K["Selected model answers your prompt"]
    K --> L["Completed exchange can help classify your next prompt"]
```

Conversation history is off by default. When enabled, the direct TypeSafe
backend and Pi's supported built-in classifier APIs can receive up to three
previous settled exchanges by default on eligible Auto and interactive TUI physical-model user turns. Global configuration
can set the count from 1 to 10; workspace and project layers may disable but
cannot expand it. See [supported APIs](../../docs/guide/classifiers.md#conversation-context-opt-in).
Other classifier APIs receive only the current prompt. Pi selects the native
model and endpoint.

Sensitive text can remain after filtering. Bifrost does not save or reuse
classification results for these decisions, even if no previous exchange
is available. A change to the request or session authority stops the
affected classification.

Explicit model or tier choices can bypass classification. Rules that select
a group of models run after the configured classifiers fail. If no model
can answer, Bifrost stops without generation.

## Example

Given exact identities for a host-authorized settled user and assistant message followed by a current user message, the function returns their text only when identities match. A single exchange retains `{ user, assistant }`; multiple exchanges add an oldest-to-newest `exchanges` list. Missing proof or a gap returns `undefined`.

## Verify

```sh
node --test --experimental-strip-types modules/conversation-context/tests/*.test.ts
npm run test:quick
npm run test:integration
```

Native tests remain in the system integration suite. Existing shared
mutation discovery and fault controls apply; this extraction does not add a
scheduled mutation target.
