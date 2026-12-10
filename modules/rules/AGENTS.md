# Rules module instructions

Read the repository [AGENTS.md](../../AGENTS.md) and the local [README.md](README.md).

- Keep `compiled.ts` free of verifier dependencies. The standalone SDK trusts caller-owned regex safety; Pi and legacy `compileRules` and `classify` retain verification.
- Never admit incomplete verdicts. Keep the completed prefix of a short or malformed stream; reject its undecoded remainder. On timeout reject the first pending pattern and continue only within the aggregate budget.
- Enforce host limits before compilation: 256 rules, 4096 UTF-16 code units per pattern and 512 per target. Reject an over-limit policy as a whole. Bound preparation by the 10-second aggregate verification budget.
- Select the verifier once: explicit override, Node host binary, or `node` lookup on Bun/Deno. No executable fallback. Clear `NODE_OPTIONS`.
- Keep verdicts operation-local, not process-wide or persisted. Match compiled rules without probing.
- Keep discovery, route-file precedence, probing for live model selection, tier resolution and dispatch outside this module.
- No dependencies on tests, scripts or host adapters; no registry.
- A security change needs a discriminating fault control or an explicit recorded limitation.

Verify with:

```
node --test --experimental-strip-types modules/rules/tests/rules.test.ts
node --test --experimental-strip-types modules/rules/tests/safety.test.ts
npm run typecheck
```
