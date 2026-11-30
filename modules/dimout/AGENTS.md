# Dimout module instructions

Read the repository [AGENTS.md](../../AGENTS.md) and the local [README.md](README.md)
first. They define the capability contract, and the repository rules still apply in full.

Local boundaries:

- Keep this capability pure: no imports from root modules, the host runtime,
  configuration loading, tests, scripts or fixtures. No barrel and no package manifest.
- Own only scope shapes, scope-to-candidate matching and the declared authority order.
  Reserve thresholds, billing preference projection, freshness, source precedence,
  conflict resolution, validation, reconciliation and dispatch stay with their owners.
- Preserve the exact matching outcomes: provider-first account checks, `"unsupported"`
  for an account scope the host cannot evaluate, and `false` for a provider mismatch even
  when account dispatch is unavailable.
- Keep `AUTHORITY_RANK` frozen and limited to the declared authority values. Never derive
  authority from observation content.
- Never derive module test expectations from the implementation. Use hardcoded,
  independently reasoned cases first.

Verify with:

```
node --test --experimental-strip-types modules/dimout/tests/scope.test.ts
node --test --experimental-strip-types modules/dimout/tests/authority.test.ts
npm run typecheck
```
