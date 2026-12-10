# Route rules

Bifrost's route rules map prompt text to a configured tier or a direct model reference using
user-defined regular expressions. This module implements the `rules` field in `bifrost.json`
and the rule lists loaded from `bifrost-routes.json`. It compiles and checks those patterns,
then matches prompts against the accepted rules.

## Example: route prompts by intent

The following illustrative configuration fragment assumes the `quick`, `general` and
`frontier` tiers are already configured in `models`:

```json
{
  "rules": [
    { "pattern": "\\breview\\b", "model": "frontier" },
    { "pattern": "\\bwrite tests\\b", "model": "general" },
    { "pattern": "\\bformat\\b", "model": "quick" }
  ]
}
```

| Prompt | Rule result |
| --- | --- |
| Review this pull request | `frontier` |
| Write tests for this function | `general` |
| Format this file | `quick` |
| Format this file and review the changes | `frontier` (first matching rule in list order) |
| Explain this function | No regex match |

These are rule-engine outcomes, not guaranteed final routing decisions. Matching is
case-insensitive. The `model` field can also name a direct `provider/model-id` reference
instead of a tier.

## Where rules participate in routing

[`config-load.ts`](../../config-load.ts) loads the effective rule list from the route-file
override or the configuration. [`classification-host.ts`](../../classification-host.ts) verifies and compiles that list for the host. The pipeline reuses compiled rules for matching.
The standalone router compiles its supplied rules without a verifier. The SDK caller owns regex execution safety.

```mermaid
flowchart TD
    A[Effective configured rule list] --> B[Compile and verify rules]
    B --> C[Compiled rules held by classification pipeline]
    P[Prompt in automatic routing] --> D[First matching rule]
    C --> D
    D -->|Direct model reference| E[Direct model pre-check]
    D -->|Tier or no match| F[Cache and optional classifier]
    F -->|No classification| G[Regex tier or direct-model result]
    F -->|Classified| H[Routing resolver]
    E --> H
    G -->|Match| H
    G -->|No match| I[Existing default or unclassified path]
    I --> H
```

The diagram summarizes the classification path with configured tiers; explicit overrides
and other host controls are outside this module. Direct model references can take precedence
at the initial regex pre-check, while tier rules normally serve as a fallback after the cache
and optional classifier. The first matching rule is authoritative within each regex check;
it does not override every other routing decision.

The routing resolver remains responsible for candidate eligibility, tier strategies and
fallback. A rule supplies a routing target, not permission to dispatch a model request.

## Ownership

This capability owns:

- the rule contract (`RouteRule`, `CompiledRule`) and compilation (`compileRules`)
- compiled matching (`classifyCompiled`) and the deprecated per-call reference matcher
  (`classify`)
- pattern verification: the textual scan, the out-of-process canary probe, probe runtime
  selection and operation-local verdicts (`safety.ts`)

It owns nothing else. Rule discovery and route-file precedence (`config-load.ts`), the default
rule set (`config.ts`), live probe enablement (`config-agent.ts`), tier resolution, provider
scope, reliability, fallback and dispatch (`routing.ts`) stay with their existing owners.

The `routing-legacy.ts` compatibility entry retains the published `routing.ts` package subpaths. `classification-host.ts` and `config-agent.ts` use host verification. The SDK and shared pipeline import the pure `compiled.ts` leaf.

## Contract

`compileRules(rules)` compiles each `pattern` with the `i` flag and returns only the rules the
verifier accepts, in input order. An invalid pattern is logged and dropped. Rules match in
order: the first compiled rule whose pattern matches wins, so a rule earlier in the list beats
a later match that appears earlier in the text.

`classifyCompiled(text, compiled)` is a pure loop over already-compiled rules: it constructs no
`RegExp`, reads no environment, verifies nothing and spawns nothing. `classify(text, rules)` is
deprecated and exists as the parity reference; production uses compilation. `classify` constructs
and verifies the effective rules for each call. Consumers that must not spawn use `classifyCompiled` with their already admitted rules.

## Safety checks are heuristic

JavaScript's `RegExp.test()` is synchronous. A pattern that requires excessive backtracking
can block the event loop: a timer, promise race or abort signal cannot interrupt a native
regex match. Running a test match in the Pi process would therefore expose the host itself
to the problem the verifier is trying to detect.

Two complementary defenses reduce that risk before rules reach normal matching:

1. **Textual scan** — rejects selected repeated-group and ambiguous-alternation shapes
   without executing the configured regex. Unmodeled constructs proceed to the probe.
2. **Canary probe** — executes patterns against ten fixed sample strings in a separate
   process, with a per-match timing threshold and a parent-enforced process timeout.

```mermaid
flowchart TD
    A[Configured rules] --> B[Construct case-insensitive regexes]
    B -->|Invalid| X[Log and drop]
    B -->|Valid| D{Structural scan rejects?}
    D -->|Yes| Y[Drop rule]
    D -->|No| E[Run bounded canary probe]
    E -->|Accepted| I[Keep compiled rule in input order]
    E -->|Rejected or unverifiable| Y
    I --> J[Match prompts without verification]
```

An accepted verdict means these heuristics did not reject the pattern. It does not prove
that the pattern has bounded execution time on every possible prompt. Fail-closed handling
of missing verdicts is distinct from a universal regex safety guarantee.

## How the backtracking probe works

[`safety.ts`](safety.ts) contains `BACKTRACKING_PROBE`, a fixed JavaScript program stored as
a string. It is the child-side verifier, not a regex or a user-supplied program.
`verifyRulePatterns` is the parent-side coordinator.

Node's `-e` option executes the program supplied as an argument. The parent passes
`["-e", BACKTRACKING_PROBE]` to `spawnSync`; configured patterns are data in a JSON stdin
payload, not interpolated into the executable program.

```mermaid
sequenceDiagram
    participant P as Parent (verifyRulePatterns)
    participant C as Child (BACKTRACKING_PROBE)
    P->>C: spawnSync with fixed program
    P->>C: stdin JSON: patterns, canaries, budget
    Note over P: Wait synchronously with timeout
    loop Each pattern and its sample inputs
        C->>C: Construct regex and time matches
    end
    C-->>P: stdout verdict line per completed pattern
    Note over P,C: On timeout, parent sends SIGKILL
    P->>P: Decode complete verdicts for this operation
```

The child reads stdin using file descriptor `0`, constructs each `RegExp` with the `i` flag,
and times matches using `performance.now()`. A match that finishes within 10 ms advances to
the next canary. A slower match is retried; if the retry also exceeds 10 ms, the pattern is
rejected. The timing threshold is not an interrupt: a match that never returns is handled
by the parent process timeout instead.

The child writes each completed verdict immediately using `fs.writeSync` on file descriptor
`1` (stdout). This preserves the completed prefix even if a subsequent pattern stalls.

| Verdict line | Meaning |
| --- | --- |
| `0` | Accepted by the probe |
| `1` | Rejected by the probe |

The parent consumes complete newline-terminated verdicts in batch order. Blank lines are malformed.
It ignores surplus verdicts beyond the batch size. A short or malformed stream preserves only the complete valid prefix and rejects
the unverified remainder of that batch. On `ETIMEDOUT`, it rejects the first still-pending
pattern and continues probing the rest. Later batches remain eligible within the aggregate budget.

## Effects and state

Host preparation rejects the entire effective policy if it exceeds 256 rules, 4096 UTF-16 code units per pattern, or 512 per target. There is no truncation or activation of lower-precedence rule files. Invalid or unsafe individual rules are dropped.

The verifier starts a process for each batch of up to 32 distinct pending patterns. Each invocation has a timeout of at most `500 + 20 × patterns` ms, capped by the remaining 10-second aggregate verification budget. It uses SIGKILL and a bounded output buffer. Stop starting batches when the budget expires and reject unverified patterns. The parent still blocks during spawnSync; this is not a hard native matching or exact wall-clock deadline.

On Node, the default verifier is process.execPath. On Bun or Deno it looks up node. BIFROST_PROBE_NODE overrides the choice on every host. A failure to launch the selected executable rejects pending rules; no fallback executable is tried. The child inherits the ambient environment with NODE_OPTIONS cleared. This is not a general-purpose security sandbox.

Admission warnings identify the effective source and the first affected rule where applicable. Shared verifier failures report counts once per cause; no raw patterns or executable paths are included. Fix the reported source or verifier, reload, and preview the route again.

Verdicts exist only for one preparation operation. The active pipeline retains compiled rules, not a global verdict cache. Transient failures can recover on later preparation. Compiled matching never verifies or spawns.

## Design trade-offs

| Approach | Assessment |
| --- | --- |
| Timer, promise race or abort signal around an in-process match | Cannot interrupt synchronous native regex execution. |
| Static analysis alone | Cheap and useful, but the implemented scan does not model every potentially expensive pattern. |
| Terminable worker thread | A viable alternative for execution isolation; would require worker lifecycle and timeout handling. |
| Separate process (current) | Native process termination, no extra dependency, simple stdin/stdout protocol and recoverable partial verdicts. |

The current design keeps expensive verification out of compiled matching and avoids shipping
a separate executable or worker entry point. Its costs are subprocess startup, synchronous
compilation latency, and heuristic false positives and negatives. The embedded program is also less convenient to typecheck, lint and debug
than an ordinary source file. Clearing `NODE_OPTIONS` and choosing the hosting Node binary
by default reduce verifier substitution risks, but neither makes the inherited environment
or explicit override a sandbox.

A separate verifier source file or worker-based implementation could improve maintainability
or responsiveness, but would need evidence for equivalent failure handling, termination,
runtime selection, packaging and consumer effects. No such redesign is implied by this
capability boundary.

## Compatibility

The legacy routing package subpaths re-export `RouteRule`, `CompiledRule`, `compileRules`, `classifyCompiled` and `classify`. Legacy verified entry points remain callable. Host policy limits and failed executable behavior change as described above. The SDK uses the pure compiled leaf; `safety.ts` remains internal.

## Verification

```
node --test --experimental-strip-types modules/rules/tests/rules.test.ts
node --test --experimental-strip-types modules/rules/tests/safety.test.ts
```

Module tests bind the mutation targets directly; the isolation cases run compile-and-match in a
bounded child that imports the module under test by URL, so a mutant executes the real code and
cannot hang the runner. [`mutation.json`](mutation.json) enrolls `rules.ts` and `safety.ts` and
records why both need the production Node engine; shared Stryker policy stays in
`mutation/config.mjs`. See
[`docs/mutation-testing.md`](../../docs/mutation-testing.md#capability-owned-enrollment).

## Extending or replacing

A different verifier can replace `safety.ts` behind `verifyRulePatterns`
without touching routing policy. Do not weaken fail-closed rejection, do not spawn on the match
path, do not resolve the verifier through `PATH` on a Node host, and do not persist verdicts. See
[AGENTS.md](AGENTS.md).
