# Economics module instructions

Read the repository [AGENTS.md](../../AGENTS.md) and the local [README.md](README.md)
first. They define the capability contract, and the repository rules still apply in full.

This capability is feature-independent. Dimout consumes these contracts as a sibling module;
Economics must not import Dimout, including type-only imports.

Local boundaries:

- Keep this capability dependency-free toward root: no imports from root modules, the host
  runtime, configuration loading, tests, scripts or fixtures. Sibling module imports are
  allowed only inside the module, as `contracts.ts` does for scope and authority types.
- Own canonical economic contract types, scope shapes and matching, the declared authority
  order, strict policy validation, validated-policy normalization and the domain deep-freeze helper.
- Preserve strict policy validation's diagnostic order, safe detail, own-key checks and policy
  purpose requirements. Do not add a validation bypass.
- Own observation/window and snapshot-shape validation, pure snapshot publication and watermark
  progression, plus pure snapshot reconciliation. Own reserve evaluation and its allowance-window
  freshness, source precedence and conflict rules. Own billing preference projection separately;
  do not share reserve identity or fact-selection rules with billing. Configuration loading,
  candidate eligibility, final selection and dispatch stay with their existing owners. Reconciliation composes the module's canonical publication,
  normalization and copy/freeze owners directly; it must not import root modules or introduce an
  injected publisher. `sameScope` compares declared bindings and is not `matchScope`; do not
  merge them.
- Keep pressure preference in Dimout. Narrow evidence operations validate source/scope facts;
  strict legacy adapters also require legacy policy purpose. Outer config/SDK composition validates
  complete Dimout purpose before calling evidence operations. Never weaken the legacy adapters.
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
