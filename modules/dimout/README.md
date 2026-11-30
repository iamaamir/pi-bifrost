# Dimout economic scope and source authority

Dimout is Bifrost's configured, declared-allowance preference. A user declares economic
scopes, sources and admission rules; Bifrost then evaluates those declarations against the
candidate models for a turn. Two rules are shared by every economic evaluation:

- **Which scope does a candidate belong to?** A policy can target one model, every model
  from a provider, or one account binding on a provider.
- **Which source outranks another?** A registered source declares its own authority, and
  the declared order is fixed.

This capability is the single owner of those two rules and of the minimal domain types
they need. Reserve thresholds, billing preference projection and snapshot reconciliation
stay with their existing root modules.

This is an internal host-neutral capability, not a public SDK API. Root economic modules
import it directly; [`economic-signals.ts`](../../economic-signals.ts) keeps re-exporting
the moved types so existing imports keep working.

## Example: one scope, one candidate

The following illustrative policy declares two scopes and one source for each. Model
identifiers are fictional.

```ts
const scopes = {
  premium: { kind: "model", model: "example/premium" },
  team: { kind: "account", provider: "example", accountRef: "team-a", epoch: "2026-11" },
};
```

For the candidate `{ model: "example/premium", provider: "example" }`, `matchScope`
returns `true` for `premium`. For the candidate
`{ model: "example/large", provider: "example", accountBinding: { accountRef: "team-b", epoch: "2026-11" } }`,
it returns `false` for `team`: the provider matches but the account reference does not.

| Declared scope | Candidate | `matchScope` result |
| --- | --- | --- |
| `model: example/premium` | `example/premium` from `example` | `true` |
| `model: example/premium` | `example/large` from `example` | `false` |
| `model: example/premium` | `example/premium` from `other` | `false` |
| `provider: example` | `example/large` from `example` | `true` |
| `provider: example` | `other/large` from `other` | `false` |
| `account: team-a @ 2026-11` | matching binding, account-capable host | `true` |
| `account: team-a @ 2026-11` | matching binding, host without account dispatch | `"unsupported"` |
| `account: team-a @ 2026-11` | account-capable host, no candidate binding | `"unsupported"` |
| `account: team-a @ 2026-11` | candidate from another provider | `false` |

`AUTHORITY_RANK` supplies the fixed order `authoritative` (3), `declared` (2),
`estimated` (1). Only the relative order is contractual; consumers use the rank to select
the highest-ranked available source.

These are scope-matching and ordering results, not routing decisions. A `true` match only
says the declared scope may apply to the candidate; the reserve or billing owner still
decides freshness, conflicts and the final outcome.

## Ownership

This capability owns:

- the `EconomicScope`, `DispatchScope` and `EconomicHostCapabilities` shapes
- the single scope-to-candidate matching policy (`matchScope`)
- the `EconomicAuthority` vocabulary and its fixed ranking (`AUTHORITY_RANK`)

It does not own:

- configuration loading, schema or policy validation (`config.ts`, `config-schema.ts`,
  `economic-signals.ts`)
- observation storage, freshness, period ordering or conflict resolution
- configured source precedence (`sourceOrder`), which overrides authority order in the
  reserve and billing owners
- reserve thresholds, tier overrides, billing preference projection, reconciliation
- candidate eligibility, selection, fallback, dispatch or lifecycle

## Consumers and dependency direction

```mermaid
flowchart LR
  S[modules/dimout/scope.ts] --> R[economic-signals.ts]
  A[modules/dimout/authority.ts] --> R
  S --> P[economic-preferences.ts]
  A --> P
  R --> C[economic-config.ts]
```

`economic-signals.ts` uses both files in reserve evaluation and re-exports the moved
types. `economic-preferences.ts` uses both directly in billing projection. `economic-config.ts`
depends only on the re-exported `EconomicScope` type for reconciliation compatibility. No
module file imports a root module, the host runtime, configuration or test tooling, so the
dependency direction is one-way.

## Contracts and invariants

`matchScope(scope, candidate, capabilities)` is synchronous, total and pure. It never
throws for a value of its declared types and never mutates an input.

- A model scope matches only the exact model identifier and only when the candidate
  provider equals the model's provider prefix.
- A provider scope matches any candidate from that provider.
- An account scope checks the provider first. A different provider is `false` even when
  the host cannot dispatch accounts.
- When the provider matches, an account scope returns `"unsupported"` if the host disables
  account dispatch or the candidate declares no account binding.
- Otherwise an account scope matches only when both the account reference and the epoch
  are equal.
- Model and provider scopes ignore account dispatch capability and candidate bindings.

`"unsupported"` is a third outcome, not a mismatch. It means the scope can be valid policy
that this host cannot evaluate, so consumers must surface it as an unknown result rather
than as an admission or exclusion. Callers keep their existing treatment of `boolean` and
`"unsupported"`.

`AUTHORITY_RANK` is frozen, has exactly the three declared authority values, and is read
only. It describes source declarations, never observation content.

## Dependencies, effects and state

No imports, I/O, filesystem, network, clock, randomness, host runtime, dispatch,
credentials, persistence or configuration. Neither file holds or changes state; both are
pure data and decision logic.

## Design rationale and trade-offs

The matching rule was duplicated in `economic-signals.ts` and `economic-preferences.ts`
with the same observable behavior. The authority ranks were duplicated as well. Two copies
of one policy can drift independently, so the policy now has one owner and each consumer
imports it. The types moved with the rule because a scope shape means nothing apart from
the matching semantics, and the root module keeps compatibility re-exports.

| Approach | Assessment |
| --- | --- |
| Keep both copies | No new file, but two owners for one policy; a fix can miss a consumer. |
| One shared matching function (current) | One owner, direct imports, minimal call-site changes, identical behavior. |
| A generic rule or predicate framework | More indirection than two small policies justify; obscures the fixed account-scope outcome. |
| A discriminated result object for matching | Clearer at the cost of rewriting call sites for no behavioral need in this slice. |

The `boolean | "unsupported"` result is preserved because the account-scope case has three
distinct outcomes and callers already distinguish them. The numeric rank scale is an
implementation detail; the contract is the order.

Limitations: the module does not validate its inputs. Root policy validation and snapshot
validation reject malformed scopes and unknown authority values before evaluation, and
`matchScope` assumes an already validated scope. Providers that differ only in case are
different providers.

## Compatibility

`economic-signals.ts` re-exports `EconomicScope`, `DispatchScope`,
`EconomicHostCapabilities` and `EconomicAuthority`, so existing imports and the packed
Router SDK declarations keep resolving. No behavior, configuration, schema or default
changed. The module is shipped through the existing `modules/**/*.ts` package include and
is not a new package or public API.

## Verification

```
node --test --experimental-strip-types modules/dimout/tests/scope.test.ts
node --test --experimental-strip-types modules/dimout/tests/authority.test.ts
npm run typecheck
```

The module tests use hardcoded expectations, not values derived from the implementation.
The full and quick tiers discover them through the module test globs.

## Extending or replacing

To add a scope kind, update the `EconomicScope` union and `matchScope` here, then update
the configuration schema and policy validation in their existing owners. Preserve the
account-scope outcomes, the provider-first precedence and the authority order. Do not move
freshness, source precedence, conflict resolution, validation or reserve decisions into
this capability; those depend on observations and belong to the reserve, billing and
reconciliation owners. See [AGENTS.md](AGENTS.md).
