# Allowance acquisition

This private module reads provider usage through fixed read-only HTTP endpoints. The host resolves credentials with Pi's model-specific registry. Acquisition does not read credential files, refresh tokens, or retain credentials.

The host starts reads asynchronously when an enabled Dimout scope has missing or stale evidence, including the rule's configured maximum age. Reads do not block inference. The shared HTTP reader rejects foreign origins and redirects, limits response bodies to 64 KiB, and uses the host refresh deadline. It performs one GET per attempt. Retry occurs only after later eligible demand. Reload and disable/re-enable do not clear an applicable provider retry delay.

Scalar and array model pools use routing's physical candidate expansion. Credential resolution checks every resulting candidate and checks combined host and refresh cancellation before and after each native lookup. The pinned Pi `1.9.0` registry lookup accepts no abort signal, so an unresolved lookup cannot be cancelled. That lookup retains its slot until settlement, but cancellation prevents another lookup or usage GET. Unsupported model APIs, origins, provider overrides and mixed credentials retire affected evidence with the existing actionable binding diagnostic. Native authentication denial and HTTP 401/403 remain separate outcomes.

Provider adapters define their own endpoint, authentication headers, decoder, and expected windows. The Codex candidate accepts explicit five-hour and weekly windows only when the response account ID matches the account claim used for the request. A malformed independent Codex window does not discard a verified peer; duplicate recognized window identities still reject the response. Decimal percentage conversion preserves inclusive threshold equality. The Kimi candidate accepts a weekly window only when its two reported representations agree and reset timestamps carry an explicit timezone. Neither adapter establishes live provider authorization or current account-to-dispatch authority.

Accepted windows enter through the existing runtime allowance composition. Economics validates and publishes facts, owns continuity and freshness, and retires runtime evidence. Dimout consumes only published facts. Acquisition does not store a second snapshot or grant routing authority.

## Candidate limits

The [accepted Codex witness](https://github.com/iamaamir/pi-bifrost/pull/504#issuecomment-7455075843) at `1ded2b2` records native OAuth, matching token/header/response accounts, HTTP 200 and current Economics publication. Its point-in-time reading was 96% remaining for five hours and 20% for the weekly window. Those are historical observations, not current balances or compatibility guarantees.

The [owner decision](https://github.com/iamaamir/pi-bifrost/issues/498#issuecomment-7454958202) retains the Kimi adapter and defers only authenticated Kimi live qualification. Kimi remains live-unverified. Existing deterministic evidence remains applicable within its tested scope. All seven J498 journeys, current revision checks and required independent reviews remain promotion gates.

Account agreement at acquisition does not prove atomic binding to later inference. Hidden account changes, other plans, reset rollover and model consumption semantics remain outside the live witness. Do not infer billing, separate model allowances or savings from these facts.

A successful controlled fixture proves only the tested code path. It does not prove that a provider authorizes the request, that its fields describe subscription allowance, or that the reading belongs to the account used for later inference.

## Verification

Run the module decoder tests and native acquisition tests:

```sh
node --test --experimental-strip-types modules/allowance-acquisition/tests/*.test.ts
node --test --experimental-strip-types tests/allowance-acquisition.test.ts tests/allowance-host-runtime.test.ts
node --test --experimental-strip-types tests/integration/d498-active-native.test.mjs tests/integration/d498-active-qualification.test.mjs tests/integration/d498-refresh-lifecycle.test.mjs tests/integration/d498-ui-recovery.test.mjs
npm run typecheck
```

The native fixture uses synthetic credentials and a loopback server. It makes no live provider request. It does not complete the seven production acceptance journeys or qualify account authority.
