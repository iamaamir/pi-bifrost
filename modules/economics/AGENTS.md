# Economics module instructions

Read the repository [AGENTS.md](../../AGENTS.md) and the local [README.md](README.md)
first. They define the capability contract, and the repository rules still apply in full.

This capability is feature-independent. Dimout is a future Stage B consumer of these contracts;
there is no pressure implementation in Stage A.

Local boundaries:

- Keep this capability dependency-free toward root: no imports from root modules, the host
  runtime, configuration loading, tests, scripts or fixtures. Sibling module imports are
  allowed only inside the module, as `contracts.ts` does for scope and authority types.
- Own canonical economic contract types, scope shapes and matching, the declared authority
  order, strict policy validation, validated-policy normalization and the domain deep-freeze helper.
- Preserve strict policy validation's diagnostic order, safe detail, own-key checks and policy
  purpose requirements. Do not add a validation bypass.
- Own observation/window and snapshot-shape validation plus pure snapshot publication and
  watermark progression. Configuration loading, reserve decisions, billing projection, freshness,
  source precedence, conflict resolution, reconciliation orchestration and dispatch stay with
  their existing owners.
  `sameScope` belongs to reconciliation and is not `matchScope`; do not merge them.
- Do not move reconciliation here while it calls the root publisher. There is no reverse
  import and no injected publisher.
- Do not implement allowance-aware graceful degradation (pressure preference) here. It is not
  implemented yet.
- Preserve the exact matching outcomes: provider-first account checks, `"unsupported"` for an
  account scope the host cannot evaluate, and `false` for a provider mismatch even when
  account dispatch is unavailable.
- Keep `AUTHORITY_RANK` frozen and limited to the declared authority values. Never derive
  authority from observation content.
- Never derive module test expectations from the implementation. Use hardcoded,
  independently reasoned cases first.

Verify with:

```
node --test --experimental-strip-types modules/economics/tests/*.test.ts
npm run typecheck
```
