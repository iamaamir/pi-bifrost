# Allowance acquisition

This private module reads provider usage through fixed read-only HTTP endpoints. The host resolves credentials with Pi's model-specific registry. Acquisition does not read credential files, refresh tokens, or retain credentials.

The host starts reads asynchronously when an enabled Dimout scope has missing or stale evidence. Reads do not block inference. The shared HTTP reader rejects foreign origins and redirects, limits response bodies to 64 KiB, and uses the host refresh deadline. It performs one GET per attempt. Retry occurs only after later eligible demand.

Provider adapters define their own endpoint, authentication headers, decoder, and expected windows. The Codex candidate accepts explicit five-hour and weekly windows only when the response account ID matches the account claim used for the request. The Kimi candidate accepts a weekly window only when its two reported representations agree. Neither adapter establishes live provider authorization or current account-to-dispatch authority.

Accepted windows enter through the existing runtime allowance composition. Economics validates and publishes facts, owns continuity and freshness, and retires runtime evidence. Dimout consumes only published facts. Acquisition does not store a second snapshot or grant routing authority.

## Candidate limits

These implementations are isolated qualification candidates. Codex and Kimi are not production-qualified. The branch lacks authorized live endpoint witnesses and complete account-to-dispatch binding proof. Do not release or claim provider support until the owner gates, all seven J498 journeys, and required independent reviews pass.

A successful controlled fixture proves only the tested code path. It does not prove that a provider authorizes the request, that its fields describe subscription allowance, or that the reading belongs to the account used for later inference.

## Verification

Run the module decoder tests and native acquisition tests:

```sh
node --test --experimental-strip-types modules/allowance-acquisition/tests/*.test.ts
node --test --experimental-strip-types tests/allowance-acquisition.test.ts
node --test --experimental-strip-types tests/integration/d498-active-native.test.mjs tests/integration/d498-active-qualification.test.mjs tests/integration/d498-refresh-lifecycle.test.mjs
npm run typecheck
```

The native fixture uses synthetic credentials and a loopback server. It makes no live provider request. It does not complete the seven production acceptance journeys or qualify account authority.
