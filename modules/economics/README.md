# Economics: shared economic contracts and validation

Economics is Bifrost's shared economic infrastructure. It owns contract types, scope matching,
the declared source-authority order, strict policy validation, observation and snapshot shape
validation, pure observation publication and watermark progression, snapshot reconciliation,
validated-policy normalization and the copy/freeze helper, reserve evaluation and billing projection.

[Dimout](../dimout/README.md) is an optional sibling consumer. Economics does not import it,
observe live usage, or authorize pressure-based routing. Runtime acquisition supplies reported quantities and deadlines to the canonical publisher; Economics owns source-bound expected window coverage, independent freshness, local continuity, conflict withdrawal and retirement. Unknown coverage is not complete coverage. The existing resolver composes both.

## Ownership

Economics owns:

- the economic contract types: facts (signals, allowance windows, snapshots and watermarks),
  policy (scopes, sources, admission rules, preferences, configuration) and shared
  validation, publication and evaluation results
- the scope shapes and the single scope-to-candidate matching policy (`matchScope`)
- the authority vocabulary and its fixed order (`AUTHORITY_RANK`)
- strict policy validation, including source-order and tier-override bindings
- observation/window and snapshot shape validation, including strict policy/shape/clock composition
- pure snapshot publication, prior-signal comparison and monotonic watermark progression
- pure snapshot reconciliation: source/scope binding compatibility, quarantine, compatible fact
  and watermark retention, and ordered replay of configured observations
- reserve evaluation: context checks, effective tier rules, allowance-window selection and rule outcomes
- billing preference: resolve billing facts and project a preference within the supplied eligible pool
- normalized-policy copying, safe signal cloning and the domain deep-freeze helper

It does not own: configuration loading, schema checks, storage, candidate eligibility,
dispatch, lifecycle, retries or pressure behavior. The root configuration layer owns loading and
validating static observations; it calls the Economics reconciler to construct the next snapshot.

## Layout and dependency direction

```mermaid
flowchart LR
  root["root economic modules"]
  root --> reconciliation
  root --> contracts
  root --> scope
  root --> authority
  root --> normalize
  root --> immutability
  root --> policyValidation["policy-validation"]
  root --> observationValidation["observation-validation"]
  root --> snapshotValidation["snapshot-validation"]
  root --> validationPrimitives["validation-primitives"]
  root --> publication
  root --> billingPreference["billing-preference"]
  billingPreference --> billingFacts["billing-facts"] & policyValidation & snapshotValidation
  billingFacts --> contracts & authority & scope
  root --> reserveEvaluation["reserve-evaluation"]
  reserveEvaluation --> allowanceWindowSelection["allowance-window-selection"] & scope & policyValidation & snapshotValidation & validationPrimitives
  allowanceWindowSelection --> contracts & authority & validationPrimitives & immutability
  immutability --> contracts & observationValidation & validationPrimitives
  policyValidation --> contracts & authority & scope & validationPrimitives
  observationValidation --> contracts & validationPrimitives
  snapshotValidation --> contracts & observationValidation & policyValidation & validationPrimitives
  publication --> contracts & immutability & observationValidation & policyValidation & snapshotValidation & validationPrimitives
  reconciliation --> contracts & immutability & normalize & publication & scope
  validationPrimitives --> contracts & scope
  contracts --> scope
  contracts --> authority
  normalize --> contracts
  normalize --> immutability
```

Arrows point from dependent to dependency. Root economic modules (`economic-signals.ts`,
`economic-preferences.ts`, `economic-config.ts`, `config.ts`) import this capability; no file here
imports a root module, the host runtime, configuration loading or test tooling. `publication.ts`
composes policy, signal and snapshot validators before it compares prior facts or constructs a new
snapshot. Rejected publications return the original snapshot; accepted publications clone and deeply
freeze their data without freezing caller-owned objects. `reconciliation.ts` composes canonical
normalization, publication and copy/freeze owners. Without a policy, it returns the prior snapshot
and quarantine map by identity and retains prior policy history. With a policy, it retains facts
only for compatible source bindings, keeps watermarks for configured source/alias keys, quarantines
invalidated revisions, then replays configured observations in order. Accepted observations clear
quarantine; equal-or-older quarantined revisions do not publish. Root compatibility facades retain
the existing `emptyEconomicSnapshot`, `publishEconomicObservation`, `validateEconomicSnapshot`,
`normalizeEconomicPolicy` and `reconcileEconomicSnapshot` exports and signatures.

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
observation records and performs no validation.

`validateEconomicPolicy` returns ordered diagnostics without making routing decisions. It rejects
account scopes unless the caller enables account dispatch. In `policy` mode, an empty admission
list requires a valid billing preference.

`validateEconomicSnapshot` checks policy first, then snapshot shape and clock. The pure
`publishEconomicObservation(snapshot, policy, observation)` operation repeats policy, snapshot and
observation validation in that order before applying monotonic signal and watermark rules. On
rejection it returns the exact input snapshot reference. On acceptance it returns a new, deeply
frozen snapshot and leaves all caller-owned data unchanged. It does not load configuration, persist
facts, fetch live usage or make routing decisions.

Reserve evaluation reports admission without dispatching. Window selection checks freshness,
then uses explicit source order if present; otherwise it compares facts at the highest authority.
Requested and evaluated tier rules use the stricter reserve and unknown handling. Observe mode
reports the same rule outcomes without changing admission.

Billing preference uses its own identity, freshness and conflict rules. It returns frozen traces
and can narrow the supplied pool only to a nonempty preferred subset in policy mode. Observe
mode and neutral outcomes preserve the supplied order; the routing resolver still selects the model.

Evidence operations accept registered scopes, sources and source order, plus a snapshot or observation.
They validate those inputs without requiring a reserve or billing purpose. Rejected publication and
invalid evidence reconciliation retain the original snapshot. Accepted observations create immutable
copies with monotonic watermarks. Outer config/SDK composition must validate full policy purpose
before using these operations. Legacy standalone adapters remain strict.

## Compatibility

`config.ts` still exports `EconomicConfig`; `economic-signals.ts` still exports `validateEconomicPolicy`
and the other moved types, `evaluateReserves` and `hasHardEconomicAdmission`; `economic-preferences.ts` still exports `projectBillingPreference` and its existing types; and `economic-config.ts`
still exports `normalizeEconomicPolicy`, `reconcileEconomicSnapshot` and
`EconomicSnapshotReconciliation`. Existing imports keep resolving through those re-exports.

The files ship through the existing `modules/**/*.ts` packlist, so they are importable from the
published package through the `./*` subpath mapping. That is an artifact of the existing wildcard,
not a new supported API: there is no new SDK export, barrel or package subpath contract, and the
supported Router SDK surface (`pi-bifrost/router`) is unchanged.

## Verification

```
node --test --experimental-strip-types modules/economics/tests/*.test.ts
npm run typecheck
```

The module tests use hardcoded expectations, not values derived from the implementation, and the
quick and full tiers discover them through the module test globs. Publisher coverage includes
validation order, exact duplicate comparison, revision/period monotonicity, omitted-window
watermark retention, atomic failure identity, copy/freeze behavior and the reachable watermark
capacity boundary. Reconciliation tests call the canonical module directly and cover binding
compatibility, quarantine transitions, disable/re-enable history, watermark retention/drop, ordered
replay, identity and input immutability; root and packed consumers retain compatibility tests. The
256-signal publisher limit is unreachable under the current maximum of 16 registered source entries
and the snapshot's unique signal-key requirement.

## Extending or replacing

To add a scope kind, update the `EconomicScope` union, `matchScope` and strict policy validation here,
then update the configuration schema in its existing owner. Preserve the account-scope outcomes,
provider-first precedence and authority order. See [AGENTS.md](AGENTS.md).
