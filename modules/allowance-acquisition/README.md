# Allowance acquisition

This private Pi integration collects provider-reported allowance metadata from a settled foreground turn. A capability declares its provider, bounded header fields, known window inventory (or unknown coverage), host qualification, settlement proof and decoder. The capability never publishes or retains economic facts. The existing host composition registers eligible provider scopes, then Economics validates, owns local continuity, publishes independent windows and retires evidence. Dimout sees only Economics facts.

Codex is the only production capability. The stock Pi 1.4.0 SSE proof requires the executing registry identity, coherent packages, mandatory unique successful response, matching persisted assistant turn and exact stock binding. Decode only the default provider allowance; named/model/account meters and unsupported hosts remain unavailable. A reset is a reported deadline, not a provider period sequence. No polling, credential acquisition, extra requests, config writes or transport replacement.

For example, a qualified response reports 75% used in the 300-minute default window. The decoder returns a remaining ratio of 0.25 and the reported deadline. Economics accepts the source only within authorized scope; Dimout independently decides pressure. A missing peer does not renew its age.

The host owns cancellation, configuration and manual/session retirement. `observer.ts` contains the shared bounded lifecycle; `codex.ts` owns Codex-specific qualification and decoding. A new provider implements a capability and is wired explicitly in the existing host composition list in `index.ts`. Its producer and quota semantics require their own evidence; D01 is not transferable proof. Economics, Dimout and the resolve-only SDK do not import this module. No public adapter API or dynamic registry.

Verify:

```
node --test --experimental-strip-types modules/allowance-acquisition/tests/*.test.ts
node --test --experimental-strip-types tests/allowance-acquisition.test.ts
node --test --experimental-strip-types tests/integration/d451-stock-sse.test.mjs
npm run typecheck
```
