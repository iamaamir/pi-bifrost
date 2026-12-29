# Classifier backends

[Guide index](index.md) · [Getting started](getting-started.md) · [Troubleshooting](troubleshooting.md)

A classifier is optional and enabled by default. `classifier.enabled` sets its durable default. `/bifrost classifier on|off` changes only the current Pi session. The command changes this session only. After restart, Bifrost uses the configured default. Regular expression rules and the configured default tier can route without an extra classification call. On a local-cache miss, an enabled classifier can receive the current prompt.

`/bifrost init` detects a classifier backend. If the prompt backend needs a model, init selects a probe-verified available chat model when probe results are available. First-use setup can use a provisional chat model while its background probe runs. Run `/bifrost classifier` when you want to change the backend or model. Run `/bifrost classifier off` to turn off the extra call for this session; the configured file stays unchanged. Set `classifier.enabled` to `false` for a durable rules/default-only policy.

Classifiers resolve **tiers**. Model pools, reliability filtering, and strategies choose the exact provider model.

Set `classifier.backend` to `prompt`, `typesafe`, or `pi-native` for a fixed choice. If you omit it, Bifrost selects a backend when it first builds the classifier pipeline:

1. Pi-managed TypeSafe credential (including `/login`, a runtime key, or `models.json`): `pi-native`.
2. `TYPESAFE_API_KEY` in the environment: `typesafe`.
3. No detected credential: `prompt`.

An explicit backend always wins. Detection stays fixed until the extension restarts, even after `/bifrost reload`. On first use, Bifrost prints the detected backend and reason. `/bifrost classifier status` and `/bifrost classifier test` show `auto: <backend> (<reason>)` when detection supplies the choice. Users upgrading with no explicit backend can switch from prompt to a direct backend. Set `"backend": "prompt"` to keep prompt classification.

Old runtime state can contain `classifierEnabled`. If it conflicts with config, Bifrost preserves the old value and reports the conflict. Configured `false` wins over a legacy saved `true`; classification starts off. A legacy saved `false` against configured `true` pauses classification until you choose `/bifrost classifier on` or `off`. Either command sets only the current session; the pause returns after restart until the conflict is repaired. To use configured behavior durably, back up `.pi/bifrost-state.json`, remove only its `classifierEnabled` field, preserve all other fields, then run `/bifrost reload`. `on` checks the effective backend and warns before that backend can receive prompt text.

If runtime state is malformed or unreadable, classification stays paused even after a session choice. Back up and repair `.pi/bifrost-state.json` as a JSON object, preserve unrelated fields, then run `/bifrost reload`.

Bifrost validates criteria shape for every backend and requires complete criteria for an enabled direct backend. If an active direct backend has invalid settings, Bifrost reports the errors and makes no classifier request. An explicitly configured or automatically detected backend fails closed instead of switching to prompt classification.

## Prompt classifier

The prompt backend asks a configured Pi model to return one tier name. In `.pi/bifrost.json`:

```json
{
  "classifier": {
    "enabled": true,
    "backend": "prompt",
    "model": "provider/classifier-model"
  }
}
```

Prompt classification adds model tokens and latency on cache misses. Successful results may enter Bifrost's local classification cache.

If prompt classification fails or returns an unknown tier, Bifrost continues through configured fallback, regular expression rules, and default tier behavior.

Set `classifier.totalTimeoutMs` to an integer from `1` to `60000` to cap all external classifier work for one classification, including direct backends, retries, and prompt fallback. When the budget expires, Bifrost stops further classifier calls and continues with local regular expression and default-tier routing. Cancelling the caller stops classification and routing. If you omit this option, each backend keeps its existing timeout and retry budget.

```json
{
  "classifier": {
    "totalTimeoutMs": 2500
  }
}
```

<a id="typesafe-classifier"></a>

## Direct classifier

TypeSafe/Jev is an optional hosted tier-classification backend and requires a TypeSafe credential. Set `"backend": "typesafe"` to select Bifrost's direct TypeSafe transport.

Jev receives the current prompt and configured tier criteria, then returns:

- one configured tier choice;
- probability for each tier;
- confidence.

Jev judges the prompt against those criteria. Bifrost's provider model pool stays with Bifrost; the tier strategy selects the exact model.

Confidence measures how concentrated Jev's returned distribution is. It is not a correctness guarantee. Exploratory Pi-Bifrost evaluation found stable judgments for clear, bounded prompts, but current criteria also produced high-confidence under-routing for some tasks that required small changes but had high consequences. Treat tier criteria as versioned policy: keep fallback enabled, pin the evaluated Jev version, and test criteria against representative locked cases before relying on thresholds.

TypeSafe/Jev uses a fixed hosted endpoint. For a local, self-hosted, or OpenRouter-compatible OpenAI endpoint, use the prompt backend with `classifier.endpoint` and set `classifier.model` to that endpoint's model ID.

Choose TypeSafe in Pi:

```text
/bifrost classifier
```

Or configure it in `.pi/bifrost.json`:

```json
{
  "classifier": {
    "enabled": true,
    "backend": "typesafe",
    "typesafe": {
      "model": "jev-1.13.0"
    },
    "minConfidence": 0.8,
    "fallback": "prompt",
    "model": "provider/fallback-classifier-model",
    "criteria": {
      "quick": "Bounded, reversible work",
      "general": "Normal implementation and moderate reasoning",
      "frontier": "Complex, ambiguous, or high-consequence work"
    }
  }
}
```

## Pi-native classifier

The `pi-native` backend calls Pi's native classification API. Pi resolves the selected provider's credentials and classifier model. Set up the provider through Pi's `/login` command or its environment variable. Select `pi-native` in `/bifrost classifier` or set it in `.pi/bifrost.json`. The `pi-native` picker entry appears only when the host exposes classification support (`classify()`).

```json
{
  "classifier": {
    "enabled": true,
    "backend": "pi-native",
    "piNative": { "model": "typesafe/jev-latest" },
    "minConfidence": 0.8,
    "fallback": "regex",
    "criteria": {
      "quick": "Bounded, reversible work",
      "general": "Normal implementation and moderate reasoning",
      "frontier": "Complex, ambiguous, or high-consequence work"
    }
  }
}
```

Select **Auto-pick** or omit `classifier.piNative.model` to use the first available classifier in Pi's catalog, across providers. The selected provider can change when availability or catalog order changes. Your prompt is sent to that provider. Existing configurations without a model can select a different provider after this update. Set a model id to keep a fixed provider and enable Bifrost's fuzzy classification cache. Bifrost skips that cache for Auto-pick because the catalog choice can change. If no model is available, check provider credentials and the catalog. Set `fallback` to `prompt` and provide `classifier.model` to use a chat model after a direct-classifier miss. Set it to `regex` to skip that extra model call. The direct transport retries bounded errors within the classifier call and keeps the user turn intact.

See [the full example](../../examples/classifier-pi-native.json).

## Credentials

Recommended Pi user auth file, `~/.pi/agent/auth.json`:

```json
{
  "typesafe": {
    "type": "api_key",
    "key": "ts_..."
  }
}
```

Location:

```text
~/.pi/agent/auth.json
```

Or use:

```bash
export TYPESAFE_API_KEY="ts_..."
```

TypeSafe transport is pinned to its supported model and official endpoint, so repository config keeps credentials on that path.

## Test and inspect

```text
/bifrost classifier test
/bifrost classifier status
```

`test` makes a fresh request. `status` shows the active backend, model, fallback, and safe metrics without exposing keys. The direct TypeSafe backend also shows the credential source. Pi-native shows the catalog model or the configured `classifier.piNative.model`.

Low confidence, missing credentials, network failure, timeout, invalid response, rate limit, or open classifier circuit follows configured fallback. Classifier fallback stays within classification and does not replay the user prompt. The separate bounded generation recovery for explicit allowance failures is documented in [reliability](reliability-and-cache.md#reliability-circuits).

When a direct classifier misses during normal routing, Bifrost warns once for that classifier state and names the fallback that actually produced the tier. If its model-only circuit opens, the warning includes the local cooldown expiry. Repeated requests during the same open circuit stay quiet; a successful classifier call after recovery clears the notice and reports recovery. If no tier is selected, the warning says so. These notices leave routing unchanged and add no classifier calls.

## Privacy and preview behavior

The active classifier receives the current prompt and tier instructions. Conversation history, prior messages, source files, and tool output stay with Pi by default.

`/bifrost preview <prompt>` uses the same steps Bifrost uses to pick a tier for a normal message (local classification cache → optional classifier → rules → default). A leading tier name stays literal in preview. When no local cache entry resolves first, an enabled prompt, TypeSafe/Jev, or Pi-native classifier can receive the preview prompt and incur classifier usage. Preview reports the route without submitting a generation turn or activating the selected provider model.

Direct-classifier metrics are content-free and local. With global debug enabled, the JSONL log records typed direct-classifier outcomes and the actual fallback used, even when detailed TypeSafe debug is off. Detailed direct TypeSafe traces still require both global debug and TypeSafe debug. In `.pi/bifrost.json`:

```json
{
  "debug": { "enabled": true },
  "classifier": {
    "backend": "typesafe",
    "typesafe": { "debug": true }
  }
}
```

Detailed TypeSafe traces contain bounded operational metadata. They do not include HTTP headers, credentials, response bodies, provider payloads, or external error text.

When global debug is enabled, Bifrost also records the prepared TypeSafe request body as `module: "classifier", event: "request_content"`. This record is written even when `classifier.typesafe.debug` is off. It includes the current prompt, tier criteria, and `previous_exchange` or `previous_exchanges` when history was captured. This creates a local copy of classifier input. Treat `.pi/bifrost-debug.jsonl` and its rotated file as sensitive. Turn off global `debug.enabled` to stop recording future request bodies. Existing log files remain until deleted or replaced by rotation. Debug logging rotates at 10 MiB and keeps one previous file.

For TypeSafe System One and other supported Pi-native APIs with history enabled,
the same event records the prepared
registry input (`stage: "registry_input"`), selected model, API, and trace ID.
This record differs from Pi's final HTTP body and doesn't prove a send.
The input can contain the prior exchange even when request-time auth
or cancellation prevents delegation. Other native APIs don't get a request-content record when history is off. Native operational traces include actual guarded
HTTP response status, retry delay, final lifecycle stage, guard state, and
delegated-send count. An unguarded call has no observed HTTP status.
Bifrost omits auth headers, endpoint overrides, and raw response bodies.

The separate Bifrost classification cache may store normalized prompt words and selected tiers. Treat those terms as sensitive. Set `cache.enabled` to `false` to stop cache use. Saved entries remain until `/bifrost cache clear`; see [the local cache](reliability-and-cache.md#local-classification-cache). The selected generation provider receives the prompt.


## Conversation context (opt-in)

History is off by default. If you enable it, Bifrost can send prior exchange text to the selected classifier, including an external provider. Filtering is best effort. Sensitive ordinary text can remain.

**Upgrade warning:** Existing history opt-in now also applies to eligible interactive TUI physical-model turns, not only Auto. History can be sent when input is processed even if a later extension transforms or consumes that input. To prevent this, set global `classifier.context.enabled` to `false` before updating, then reload. The default cap remains three prior exchanges; set `classifier.context.maxExchanges` to `1` to limit it to one.

Add these settings to `~/.pi/agent/bifrost.json` (merge with your existing global configuration):

```json
{
  "classifier": {
    "backend": "typesafe",
    "context": { "enabled": true, "maxExchanges": 3 }
  }
}
```

Only the global configuration can enable history. The setting applies to the supported classifier implementation selected by the merged configuration. A workspace can select another supported implementation or turn off history. Only the global configuration can turn on history. Set `classifier.context.enabled` to `false` and run `/bifrost reload` to stop sending history. The first eligible turn after enable or reload can use the prompt alone until a new exchange settles. If activation fails, history stays off until you repair the configuration and reload. Use `/bifrost classifier status` to inspect the active scope.

For an eligible new Auto user turn or interactive TUI physical-model turn, Bifrost may send up to three previous settled user/assistant exchanges by default. Set global `classifier.context.maxExchanges` to an integer from 1 to 10 to change that cap. Workspace and project layers may disable history, but cannot enable it or increase the global cap. A single exchange keeps the existing `previous_exchange` request shape; multiple exchanges use `previous_exchanges` in oldest-to-newest order. The direct TypeSafe classifier uses `https://api.typesafe.ai/v1/systemone` with a pinned model. Supported pinned models are `jev-1.13.0` (default) and `jev-1.16.0` (long-term-support). Aliases such as `jev-latest` are not supported on the direct backend; use `pi-native` for alias support. With `classifier.backend` set to `pi-native`, history can also go to the built-in TypeSafe System One, Cloudflare Workers AI System One, OpenAI Decisions, and Pi Decision APIs. Pi selects the model and endpoint. OpenAI Decisions requires an API key, not ChatGPT sign-in. Other native APIs receive only the current prompt.nned TypeSafe models beyond jev-1.13.0)

Bifrost uses Pi's routing-time messages, before later generation-context transformations. A later transform has no effect on a classifier request already sent. Bifrost omits tool arguments/results and reasoning, bounds history, and removes some recognizable credentials and fenced code. Sensitive ordinary text can still remain. Eligible Auto and interactive TUI physical context decisions bypass the prompt cache, even when history is missing or classification falls back. Preview retains its existing prompt-only cache behavior.

On a contextual physical turn, Bifrost continues only if the resolved model is already active; otherwise it recommends that model and asks you to select it and resubmit. Use Pi's **Open model selector** action (`app.model.select`), bound to `Ctrl+L` by default or your custom keymap. Selecting a physical model pins Bifrost. Resubmitting while pinned makes later physical turns use prompt-only classification until Pi restarts. Run `/bifrost unpin` to resume per-message routing; unpinning does not restore physical conversation history. Restart Pi to begin a new session manager with fresh physical-history tracking. With legacy configuration and no strict tier boundary, if no configured route resolves, Bifrost can continue with the active physical model.

An extension-submitted or overlapping input makes later physical history unprovable. A user turn that bypasses contextual physical routing also makes it unprovable. Examples include an inline tier override and an Auto turn. Bifrost then uses prompt-only classification for physical turns for the rest of that session manager's lifetime. Restart Pi to start with a new session manager.

RPC, print and other noninteractive physical inputs remain prompt-only. An observed Escape press revokes Bifrost's TUI preflight without consuming the key; a focused dialog may also respond. Earlier listeners can consume or transform input before Bifrost sees it. Pi does not expose idle-preflight programmatic abort to this handler, so that abort cannot cancel its pending classification. This is an observed Escape gesture, not a general Pi cancellation guarantee. The classifier debug request trace reports if Bifrost sent history. For Auto turns, the global debug log also records why history was omitted, witness changes, and cache policy. Use `request_correlation_id` to match classification and dispatch events for one Auto request. These operational records contain no conversation text; the separate `request_content` debug event can contain it. Preview, unsupported classifier APIs, and child agents never send history.


### Verify native context in a running session

Use `/bifrost classifier status` to check history availability, settled
witness state, and the last context decision. For a fixed native
model, eligibility is based on the last observed API in the current classifier
and configuration generation. This observation doesn't guarantee that the
next request uses that API. A floating or unobserved recipient remains unknown. The classifier
test checks connectivity with a synthetic prompt; it doesn't send history.
For a context check, select Auto, complete one normal user turn, submit a
follow-up, then run `/bifrost inspect --json` or ask Pi to call
`bifrost_diagnostics` with `{"subject":"classifier"}`. These reads don't
make classifier requests.

The `classifier_context` record reports current scope and settlement witness.
A settled witness doesn't prove that the next request includes history.
The `classifier_context_last` record describes the latest observed Auto or
eligible interactive TUI physical decision, not a new classification. It
distinguishes capture/omission from native fetch delegation, reports the
observed native API and lifecycle stage, and includes the outcome and number
of guarded fetch delegations. A blocked
guard hasn't delegated that attempt; a delegated fetch doesn't prove that
the remote provider received the request. Unknown fields aren't evidence
of success. A previous configuration generation is historical only.
A last observation is current only for the same session, configuration,
and classifier generation without intervening invalidation. Branch changes and
manual controls mark previous observations as historical; session replacement
clears them. An unknown session identity can't establish diagnostic authority.
Pi-native history uses Pi's built-in classifier dispatch path. Bifrost
checks Pi's registry for native provider replacements and extension
classifier maps. If either is present, or the registry can't establish
the built-in path, only the current prompt is supplied. A model alias on
the built-in provider doesn't change the adapter. Pi rejects a model API
that its built-in implementation doesn't support before transport.
Bifrost doesn't change Pi's model, alias, authentication, or endpoint.
Native guard counts apply only to contextual calls that use the guard; an
unobserved send doesn't prove zero network traffic. The last decision
records only the most recent Auto or eligible interactive TUI physical
observation. RPC, print/headless physical routing, preview and test commands
are outside this record.
These diagnostic evidence records retain no conversation text, payload,
credentials, or raw error. The separate global debug request-content record
can retain classifier input.
