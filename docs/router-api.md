# Router SDK

The `pi-bifrost/router` package subpath exposes Bifrost's routing engine as a host-neutral SDK: `createRouter(snapshot, options)` and `router.resolve(request)` evaluate explicit snapshots and return an inspectable, advisory route decision. The consumer decides whether, when, and how to execute it. Bifrost does not select a Pi model, dispatch a request, read configuration files, load provider credentials, update session state, persist anything, or make network calls on its own.

The Pi packages are optional peer dependencies (`peerDependenciesMeta`), needed only when the package runs as a Pi extension. The resolved route is a decision, not a dispatch authorization.

The packed JavaScript API was verified on Node.js 24.14 and 26.9. When the Pi peer packages are installed, they declare Node.js 22.19 or newer; this does not change the Pi extension's separate Pi 1.0.1 requirement. The standalone consumer test installs the packed package into a directory with no Pi packages present, compiles a TypeScript consumer with `skipLibCheck` off, and runs the shipped examples. A separate compatibility test still links the workspace's Pi packages to prove the extension entry point works.

When working from the source checkout, run `npm run build:router` to generate the ignored `dist/router` files; `npm pack` runs this build automatically.

## What the SDK deliberately does not do

- It never dispatches a model request or authorizes a later dispatch. Revalidate and re-resolve right before you execute.
- It does not autonomously load configuration files or provider credentials, write configuration or reliability state, or cache responses. The SDK does not verify regex execution safety or read the verifier environment. The caller must supply patterns that are safe to match.
- It never invents evidence: unavailable models, reliability state, economic facts, and affinity anchors are caller-supplied.
- Bifrost's own routing path does not initiate provider or network requests. External classification requires an injected classifier port, an explicit grant and enabled classification. Trust the supplied classifier and RNG callbacks: the SDK does not sandbox their effects or sanitize the ambient environment.
- It never replaces a no-decision with a default model.

## Rule safety and migration

Before you pass custom rules to the SDK, verify or otherwise contain their execution in your host. Earlier versions automatically screened patterns during construction. The SDK now validates rule syntax and nonempty string targets, compiles them with the case-insensitive flag, and uses the first matching rule. It does not invoke the verifier. No change is necessary for callers without rules. Legacy verified helpers remain available through `pi-bifrost/routing.ts` and `pi-bifrost/dist/router/routing.js`; the standalone SDK does not import them.

Pi continues to screen rules before matching. The SDK trusts its caller's regex safety policy. Even a screened pattern can block synchronous native matching on a hostile prompt; a classifier timeout or abort signal cannot interrupt that match. Do not use this SDK as a sandbox for arbitrary user regexes.

The SDK still imports the existing debug module; this contract is specific to regex verification, not all import-time effects.

## Plain JavaScript usage

```js
import { createRouter } from "pi-bifrost/router";

const model = {
  provider: "example",
  id: "small-model",
  cost: { input: 0.1, output: 0.2 },
  contextWindow: 32_000,
};

const router = createRouter({
  config: {
    models: { quick: ["example/small-model"] },
    default: "quick",
    strategy: "first",
    rules: [],
  },
  registry: {
    knownModels: [model],
    availableModels: [model],
  },
  now: Date.now(),
});

const result = await router.resolve({ prompt: "Format this file" });
if (result.status === "completed" && result.decision.outcome === "selected") {
  console.log(result.decision.selected, result.asOf);
}
```

A complete runnable copy is `examples/router-standalone.mjs` (shipped in the package). It covers custom tiers, selected and no-decision results, and known-but-unavailable reporting.

`status: "completed"` means the evaluation finished. It does not mean a model was selected. Inspect `decision.outcome`: `"selected"`, `"unresolved"`, `"unclassified"`, `"usage"`, or `"config_invalid"`. A no-decision result never masquerades as a selection. A result can also have `status: "aborted"`, which carries only `version`, `status`, and `asOf`, and no decision.

## TypeScript usage

```ts
import { createRouter, type RouterSnapshot, type RouterResolveResult } from "pi-bifrost/router";
```

Public types are host-neutral DTOs (`RouterModel`, `RouterRegistrySnapshot`, `RouterSnapshot`, `RouterOptions`, `RouterResolveRequest`, `RouterResolveResult`, `RouterClassifierPort`, `RouterEconomicSnapshot`, `RouterAffinitySnapshot`); they never reference Pi types. Results support exhaustive narrowing on `result.status` and `decision.outcome`.

Supply model costs and context windows from your own data. The API does not infer prices. `knownModels` is inventory; only `availableModels` can be selected. An exact configured reference that is known but unavailable is reported through `knownUnavailableModels`.

Each router captures its configuration, registry, reliability state, economic facts, and clock when created. The returned `asOf` value identifies that snapshot time. A result is advisory and may be stale immediately. Before dispatch, refresh the inputs, create a new router, and resolve again. The API does not reserve capacity or guarantee that a later dispatch will succeed.

External classification is disabled unless the caller supplies both `networkClassifierGrant: true` and an injected classifier port, and the config enables classification. The port receives at most 16,384 prompt characters, known configured tiers, and only explicitly configured criteria for those tiers. Missing criteria are passed as an empty object. The API supplies no default classifier guidance. An abort signal or bounded classifier deadline stops waiting; a late classifier response cannot produce a route.

Snapshot DTOs must use plain records with own data fields and ordinary dense arrays. The factory rejects accessors, symbol keys, unknown fields, sparse or extended arrays, nonplain records, and proxies detectable by Node's runtime. It reads descriptors without invoking getters, validates the detached normalized copy, and uses that same copy for routing. Do not pass live host objects or mutable transport models as snapshot DTOs.

Classifier and RNG functions are explicit capabilities, not snapshot data. The options object must itself be a plain own-data record with only the documented option fields. A classifier port may be a plain object or a class instance; its `classify` method must be a data method found on the instance or its prototype chain. Accessor methods and proxy ports are rejected without invoking getters. The RNG must be supplied directly as a function.

The result contains a normalized route-decision summary, not Pi transport models or provider credentials. Unsupported config fields are rejected. Economic policy and observations must be supplied as an explicit economic snapshot. Results never dispatch or change Pi state.

The resolve-only API accepts only the v1 reliability routing thresholds and `enabled` flag, plus an explicit v1 circuit snapshot. It rejects reliability v2 store and observation controls, and lifecycle-only policies such as `cooldownOnAllowanceExhausted`, because resolution cannot reserve a lease or settle a dispatch. A v2 circuit snapshot is rejected; any accepted v1 snapshot remains advisory and does not authorize dispatch.

Affinity is off unless schema-v2 config explicitly sets `affinity.mode` to `observe` or `sticky`. The legacy `retain-within-tier` value remains valid. The caller may pass a successful-dispatch anchor and target origin in the router snapshot; the API never invents an anchor. The anchor must be a valid model/provider pair with a timestamp no later than the captured snapshot clock. Malformed or future anchors are rejected when the router is created, before an optional classifier port can run. Forced tiers override a caller's automatic origin.

`observe` leaves selection, candidate order, and random calls unchanged. `sticky` (or its legacy alias) may change the result's `decision.selected` to the anchor only when it belongs to that tier's final selection pool. That pool is evaluated after hard reserve/circuit exclusions and any policy-mode billing preference; a nonpreferred model can remain hard-eligible while being outside the selection pool. Dimout, when applicable, narrows that pool further before affinity. The summary reports preference and hard exclusions separately. The affinity observation reports the configured mode spelling, including the legacy value for existing callers. This resolve-only result never dispatches or authorizes a later dispatch.

A schema-v2 `routingScope` narrows the pool to an exact provider allowlist before reserves, circuits, affinity, and strategy selection run. The global allowlist applies to every pool, and each pool also applies its own tier allowlist, so a fallback tier is never constrained by the tier that failed. An excluded candidate is reported as `provider_not_allowed` with the rejecting level (`global` or `tier`). The scope is validated at the snapshot boundary like other config; unsupported scope fields are rejected before a route is resolved.

An optional economic `preference.billingClass` can rank fresh explicit billing facts among the final eligible candidates of the selected tier. Observe mode leaves selection and random ordering unchanged; policy mode applies the existing strategy within the preferred subset when one exists. The summary exposes class, source alias, authority, freshness, and candidate counts without allowance balances or account references. This preference does not guarantee savings or spending limits.

With `config.schemaVersion` set to 2 or 3, `economic.policy.dimout` accepts the same tier rules as [Pi configuration](https://github.com/iamaamir/pi-bifrost/blob/main/docs/guide/configuration.md#dimout-allowance-preference-schema-version-2-or-3). Supply observation facts in `economic.snapshot`. Optional `economic.policy.dimout.mode: "observe"` overrides only Dimout; omit it to inherit the parent mode. Explicit policy is invalid. The parent still controls reserves and billing. When downgrading, disable Dimout before removing the override if its preference must stay inactive. Omit `windowId` to consider all applicable verified windows, or supply an exact string to select only that window. Missing or stale windows do not trigger pressure. Detached snapshots do not accept internal runtime stamps or provenance fields. Dimout only evaluates automatically classified named tiers. `decision.dimout` reports `neutral`, `would_prefer`, or `preferred` with a reason and, when applicable, `alternativeCount`: the number of listed alternatives still eligible in the post-billing pool and outside the pressure scope, not the total configured count. `would_prefer` means observe mode found pressure and eligible alternatives. Observe leaves selection, candidate order and random calls unchanged, so it does not predict a different selected model. `preferred` means policy mode narrows the selection pool before strategy and affinity. The selected model can still be the same as a route without Dimout. Neither status authorizes dispatch. Old SDK versions with closed snapshots reject this new input field; omit it when using those versions.

## Custom tiers and strategies

Tier names are caller-defined. Configure any number of pools under `config.models` and per-tier strategies under `config.categoryStrategies`; the engine supports `first`, `cheapest`, `cheapest_input`, `cheapest_output`, `largest_context`, `best_value`, `random`, and `fastest`. Supply `random` (per resolution or at creation) for deterministic tests; omission preserves default randomness.

Under `schemaVersion: 2`, a tier may declare ordered `tierPolicies.<tier>.fallbackTiers`. An explicitly empty fallback list is terminal; the resolver never escapes an explicit fallback boundary.

A completed `resolve` result carries structured exclusions. An aborted result carries no decision and no exclusions. A pool candidate has `status: "excluded"`, an `exclusion` code, and an `exclusionEvidence` entry that names the source of the code.

The package emits four candidate codes. `open_circuit` and `trial_active` come from the reliability snapshot you supply, with `reliability_state` evidence. `provider_not_allowed` comes from `routingScope`, with `config_snapshot` evidence and a `scope` value of `global` or `tier`. `economic_reserve` comes from a policy-mode reserve rejection, with `economic_snapshot` evidence.

The shared summary type also allows `virtual_model`, `classifier_model`, and `sign_in_unavailable`. These three need a typed host registry or a host sign-in check. The resolve-only package emits none of them.

Each pool also lists `unresolvedPatterns` for a configured reference that matched no candidate. The `exclusion` is `model_unavailable` or `pattern_unavailable`, with `registry_snapshot` evidence. A result also gives a machine-readable `fallbackReason` where applicable, for example `requested_tier_excluded` when a reserve rule held back the whole pool.

## Integrating a custom host

A host (coding agent, subagent orchestrator) translates its own model inventory into the public DTOs, resolves an advisory route, revalidates against its live state, and executes through its own dispatch path. `examples/host-adapter.mjs` (shipped in the package) shows the full flow with a simulated host: build snapshot → `createRouter` → `resolve` → inspect the decision → revalidate → host dispatch. The Pi extension continues to work unchanged through the same package.

## Configuration file loading

Pure config validation (`validateConfig`, defaults, merging) is imported from `pi-bifrost/config.ts`; layered file loading with host paths (`loadConfigForReload`, `loadConfigWithSourceOverride`, `loadRules`) lives in `pi-bifrost/config-load.ts` and is Pi-extension-only. The routing SDK does not load configuration files; the caller-owned rule safety precondition described above applies.
