# Allowance acquisition

This private Pi integration collects provider-reported allowance metadata from a settled foreground turn. A capability declares its provider, bounded header fields, known window inventory (or unknown coverage), host qualification, settlement proof and decoder. The capability never publishes or retains economic facts. The existing host composition registers eligible provider scopes, then Economics validates, owns local continuity, publishes independent windows and retires evidence. Dimout sees only Economics facts.

Codex is the only production capability. The stock Pi SSE proof (qualified baseline 1.4.0; 1.8.0 source-reviewed candidate, native qualification pending) requires the executing registry identity, coherent packages, mandatory unique successful response, matching persisted assistant turn and exact stock binding. Decode only the default provider allowance; named/model/account meters and unsupported hosts remain unavailable. A reset is a reported deadline, not a provider period sequence. No polling, credential acquisition, extra requests, config writes or transport replacement.

For example, a qualified response reports 75% used in the 300-minute default window. The decoder returns a remaining ratio of 0.25 and the reported deadline. Economics accepts the source only within authorized scope; Dimout independently decides pressure. A missing peer does not renew its age.

The host owns cancellation, configuration and manual/session retirement. `pi/observer.ts` contains the bounded Pi lifecycle; `pi/codex.ts` owns Pi-specific qualification. `protocols/codex.ts` owns host-neutral decoding, header fields and window inventory. The protocol takes explicit observation time, performs no I/O and cannot publish facts. A construction fault disables automatic acquisition and retains normal routing and valid manual facts. A new provider implements a capability and is wired explicitly in the existing host composition list in `index.ts`. Its producer and quota semantics require their own evidence; D01 is not transferable proof. Economics, Dimout and the resolve-only SDK do not import this module. No public adapter API or dynamic registry.


## Tutorial: add a provider

Learn the integration path with a test-only provider before you implement a real provider.
Work from the repository root with the dependencies installed. Read [AGENTS.md](AGENTS.md)
and the [coverage contract](../../docs/testing-coverage.md).

### 1. Run the second-provider example

Open [the acquisition integration test](../../tests/allowance-acquisition.test.ts).
It defines `fixtureCapability` for the fictional `fixture-beta` provider. Run:

```sh
node --test --experimental-strip-types tests/allowance-acquisition.test.ts
```

Expect the tests to pass. Follow the first test from collection to publication and pressure
evaluation. It supplies a daily remaining ratio of 0.8 and a monthly ratio of 0.2.
Economics accepts both windows. Dimout finds monthly pressure, reports `would_prefer`
in observe mode and returns `preferred` in policy mode. The Codex rule remains inactive.

The fixture uses simulated host events and deadlines. It demonstrates the integration
boundary, not a qualified provider protocol. Do not register it in production or use
its simulated reset deadline to implement a real provider.

### 2. Qualify the real provider

Use versioned provider and host evidence to establish:

- Which allowance the provider reports, its units, window identities and reset semantics.
  Distinguish subscription allowance from request-rate limits and unrelated budgets.
- Which provider, API, origin, authentication binding, host version and transport the
  evidence applies to. State what you cannot establish.
- How to attribute the metadata to a settled foreground request, including physical
  and Auto dispatch. Establish that the callback cannot be confused with another request.

Use existing native events and controlled fixtures. The current integration is passive.
Do not read credentials, make extra requests, poll or replace the transport.
If the evidence is insufficient, leave automatic acquisition unavailable.

OpenAI-compatible inference does not establish allowance compatibility. Compare the
actual allowance fields, scope, units, deadlines and attribution guarantees before you
reuse a decoder or qualification helper. Reuse only the parts with equivalent contracts.
Keep provider-specific differences local. Do not add a family framework for an
unqualified provider.

### 3. Implement the capability

Use [the Codex protocol](protocols/codex.ts) and [the Pi capability](pi/codex.ts) as the production examples.
Add host-neutral protocol logic under `protocols/`. Use [`AllowanceCapability`](pi/observer.ts)
for the private Pi contract and add host qualification under `pi/`. Keep host identity and
settlement proof out of the protocol. Extract helpers only when actual callers share a contract.

| Contract member | What to supply |
| --- | --- |
| `binding` | Exact provider ID. Supply `expectedWindowIds` only when complete coverage is established. Otherwise omit it. |
| `headerNames` | Only the response headers needed for qualified allowance facts. |
| `hostRejection` | Return a bounded diagnostic reason for an unsupported host or transport, or undefined for a qualified host. |
| `qualify` | A check for the settled request and provider binding. Return a diagnostic reason on rejection. |
| `decode` | Valid reported windows, each with `id`, `remaining` (ratio from 0 to 1) and `resetsAt` (absolute epoch milliseconds). |

Use `settledUniqueResponse` only when the producer has the required unique response
and terminal-success guarantees. Reject ambiguous or unsupported evidence.

Return only valid windows. Reject malformed values, ambiguous identities and invalid
or expired reset deadlines. Omit a missing window rather than guessing its balance.
Do not assign revisions or billing-period sequences. Economics owns continuity,
freshness and publication.

### 4. Connect and test the capability

First test the decoder in this module. Extend the acquisition integration tests
with the real capability and controlled data. Add a native host integration test
for the qualified binding. Use [the stock SSE test](../../tests/integration/d451-stock-sse.test.mjs)
as an example of the native boundary, not as proof for another provider.

After qualification and the applicable repository approval, import the capability
in [index.ts](../../index.ts). Add it to the existing list passed to
`createAllowanceObserver`. Keep one capability per provider ID.
Do not register sources or publish facts from the capability itself.

For this passive provider path, do not change Economics, Dimout, the resolver or
the Router SDK. If the existing contract cannot express the evidence, stop and
assess the missing contract before changing the shared architecture.

### 5. Verify the result

Use deterministic tests with known inputs and independent expected results.
Verify these behaviors:

- A qualified physical and Auto request can supply the configured provider's allowance.
  Unconfigured scopes, foreign providers and unsupported bindings cannot publish it.
- Missing, malformed, duplicate or stale observations cannot create pressure.
  A valid pressured window can qualify independently of an unknown peer.
- A sparse update cannot renew a retained peer's freshness. Reset conflicts and
  expired evidence do not imply recovery.
- Observe mode leaves routing unchanged. Policy mode applies only the existing
  eligible-alternative preference.
- Cancellation, ambiguous responses, faults and retirement cannot publish obsolete
  evidence. Valid manual fallback and unrelated rules remain usable.

Run the verification commands below and the new native integration test.
Run the applicable [repository verification checks](../../docs/dev-tooling.md#before-you-verify-a-change).
Record the exact revisions, supported binding, results, negative controls and limitations
in the delivery PR. Do not claim support until the applicable qualification and
review gates pass.

## Verification


```
node --test --experimental-strip-types modules/allowance-acquisition/tests/*.test.ts
node --test --experimental-strip-types tests/allowance-acquisition.test.ts
node --test --experimental-strip-types tests/integration/d451-stock-sse.test.mjs
npm run typecheck
```

### Additional host version qualification

Pi 1.8.0 retains the SSE response callback before success/retry handling and the SDK's response and stream event forwarding from Pi 1.4.0 ([provider 1.4.0](https://github.com/earendil-works/pi/blob/v1.4.0/packages/ai/src/api/openai-codex-responses.ts#L429), [provider 1.8.0](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/api/openai-codex-responses.ts#L433), [SDK 1.8.0](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/sdk.ts#L379)). Admission still requires the same registry identity, matching package versions, shared core AI installation, explicit SSE and settlement evidence. No arbitrary later release is admitted. Run the existing native D451 suite against a coherent 1.8.0 installation before claiming qualification. This does not change the pinned release baseline or transport contract.
