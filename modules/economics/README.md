# Economics: shared economic contracts and matching

Economics is Bifrost's shared economic infrastructure. It owns the contract types, scope matching,
the declared source-authority order, validated-policy normalization and the copy/freeze helper used
by reserve evaluation, billing projection, publication and reconciliation. Those consumers keep
their own decisions at root; this module holds no routing, admission or freshness policy.

Allowance-aware graceful degradation ("dimout") is a future, optional consumer of these contracts.
It is **not implemented** here or anywhere in Stage A: nothing in this module observes live usage,
estimates pressure or changes routing on it.

## Ownership

Economics owns:

- the economic contract types: facts (signals, allowance windows, snapshots and watermarks),
  policy (scopes, sources, admission rules, preferences, configuration) and shared
  validation, publication and evaluation results
- the scope shapes and the single scope-to-candidate matching policy (`matchScope`)
- the authority vocabulary and its fixed order (`AUTHORITY_RANK`)
- normalized-policy copying and the domain deep-freeze helper

It does not own: configuration loading, schema or policy validation, observation storage and
freshness, period ordering, conflict resolution, configured source precedence, reserve decisions,
billing projection, publication, reconciliation orchestration, candidate eligibility, dispatch,
lifecycle, retries or pressure behavior. Dimout pressure rules belong to the future Stage B
consumer, not to this capability.

## Layout and dependency direction

```mermaid
flowchart LR
  root["root economic modules"]
  root --> contracts
  root --> scope
  root --> authority
  root --> normalize
  root --> immutability
  contracts --> scope
  contracts --> authority
  normalize --> contracts
  normalize --> immutability
```

Arrows point from dependent to dependency. Root economic modules (`economic-signals.ts`,
`economic-preferences.ts`, `economic-config.ts`, `config.ts`) import this capability; no file here
imports a root module, the host runtime, configuration loading or test tooling. `contracts.ts` and
`normalize.ts` import sibling module types; nothing in the module imports outside it.

## Example: one scope, one candidate

A policy declares scopes; each scope is matched against a concrete candidate. Model identifiers
are fictional.

```ts
const scopes = {
  premium: { kind: "model", model: "example/premium" },
  team: { kind: "account", provider: "example", accountRef: "team-a", epoch: "2026-11" },
};

matchScope(scopes.premium, { model: "example/premium", provider: "example" }, { accountDispatch: false }); // true
matchScope(
  scopes.team,
  { model: "example/large", provider: "example", accountBinding: { accountRef: "team-b", epoch: "2026-11" } },
  { accountDispatch: true },
); // false
```

The second call enables account dispatch explicitly. With account dispatch disabled, that same
provider-matched candidate would return `"unsupported"` instead of `false`.

| Declared scope | Candidate | Account dispatch | `matchScope` result |
| --- | --- | --- | --- |
| `model: example/premium` | `example/premium` from `example` | either | `true` |
| `model: example/premium` | `example/premium` from `other` | either | `false` |
| `provider: example` | `example/large` from `example` | either | `true` |
| `account: team-a @ 2026-11` | matching binding | enabled | `true` |
| `account: team-a @ 2026-11` | different account reference | enabled | `false` |
| `account: team-a @ 2026-11` | matching or absent binding | disabled | `"unsupported"` |
| `account: team-a @ 2026-11` | candidate from another provider | either | `false` |

## Contracts and invariants

`matchScope(scope, candidate, capabilities)` is synchronous, pure and does not mutate its inputs.
It assumes schema-validated ordinary data: it does not validate arbitrary objects and is not total
for malformed input. Account scopes check the provider first, so a provider mismatch is `false`
before capability is considered. When the provider matches, a disabled host or a candidate without
an account binding is `"unsupported"`; otherwise the account reference and epoch must both match.
`"unsupported"` is a third outcome, not a mismatch: callers surface it as unknown rather than as an
admission or exclusion. Model and provider scopes ignore account capability and bindings.

`AUTHORITY_RANK` is frozen and defines only the relative order `authoritative` > `declared` >
`estimated`. It describes source declarations, never observation content. Where a consumer applies
configured source precedence (`sourceOrder`), that precedence overrides rank. Each consumer also
decides how to treat unknown facts: `unknown: "block"` turns an unknown into a hard rejection,
while `"ignore"` leaves the candidate eligible.

`normalizeEconomicPolicy` copies a validated configuration into the core reserve-policy DTO, drops
config-only observations, and deep-freezes the copy. It never freezes caller-owned configuration or
observation records and performs no validation. The contract types are types only; this capability
adds no runtime shape checking.

## Compatibility

`config.ts` still exports `EconomicConfig`; `economic-signals.ts` still exports the other moved
types; `economic-preferences.ts` still exports `PreferredBillingClass`; and `economic-config.ts`
still exports `normalizeEconomicPolicy`. Existing imports keep resolving through those re-exports.

The files ship through the existing `modules/**/*.ts` packlist, so they are importable from the
published package through the `./*` subpath mapping. That is an artifact of the existing wildcard,
not a new supported API: there is no new SDK export, barrel or package subpath contract, and the
supported Router SDK surface (`pi-bifrost/router`) is unchanged.

## Verification

```
node --test --experimental-strip-types modules/economics/tests/scope.test.ts \
  modules/economics/tests/authority.test.ts modules/economics/tests/normalize.test.ts \
  modules/economics/tests/immutability.test.ts
npm run typecheck
```

The module tests use hardcoded expectations, not values derived from the implementation, and the
quick and full tiers discover them through the module test globs.

## Extending or replacing

To add a scope kind, update the `EconomicScope` union and `matchScope` here, then update the
configuration schema and policy validation in their existing owners. Preserve the account-scope
outcomes, provider-first precedence and authority order. Do not move freshness, source precedence,
conflict resolution, validation, reconciliation orchestration or pressure decisions into this
capability. See [AGENTS.md](AGENTS.md).
