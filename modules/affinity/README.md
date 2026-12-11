# Affinity capability

Affinity is Bifrost's within-tier retention policy. After a successful
physical dispatch, the Pi adapter keeps a branch-local proof of that model. On
a later automatic turn the resolver may keep that proven model when it is still
in the final eligible pool for the selected tier, instead of switching to the
strategy winner.

This capability owns the policy facts; it does not own the anchor lifecycle,
the candidate pool or dispatch.

## What it owns

| File | Responsibility |
| --- | --- |
| `mode.ts` | Accepted mode names and aliases, their behavioral meaning, and the Pi surface default projection. |
| `observation.ts` | Bounded validation of the caller's anchor and final pool, and content-free advisory evidence. |
| `retention.ts` | The retention decision: keep the anchor, keep the strategy winner, or report why neither applies. |
| `evidence.ts` | Projection of mode/source/anchor facts into inspect and diagnostics evidence. |

Consumers:

- `routing.ts` supplies the already-resolved final pool, strategy winner,
  origin, anchor and snapshot time, then applies a returned retained key to its
  own selected objects.
- `router.ts` (the resolve-only SDK) validates its snapshot and asks for an
  observation. It keeps its own strict input boundary.
- `index.ts` owns the Pi anchor store, dispatch proof, branch/session lifecycle
  and reset. It asks this capability whether a mode observes or retains.
- `config.ts`, `auto-setup.ts`, `commands.ts` and the diagnostics modules use
  the mode contract instead of comparing raw mode strings.
- The root `affinity.ts` remains a compatibility subpath that re-exports the
  pre-extraction public names.

## Example

The resolver has already chosen `fixture/b` from the final pool
`["fixture/a", "fixture/b"]`. The caller owns a proven anchor on
`fixture/a`:

```ts
decideAffinityRetention({
  mode: "sticky", // retain-within-tier is the legacy alias
  observation: {
    version: 1,
    status: "current_eligible",
    snapshotAsOf: 250,
    anchor: { modelKey: "fixture/a", provider: "fixture", lastSuccessfulDispatchAt: 100, ageMs: 150 },
    baseStrategyWinner: "fixture/b",
    baseStrategyComparison: "selected_other",
  },
  anchorModelKey: "fixture/a",
  eligibleModelKeys: ["fixture/a", "fixture/b"],
  strategyWinner: "fixture/b",
});
// { selection: "retained_anchor", retainedModelKey: "fixture/a" }
```

The resolver maps that key back to its original candidate object. This module
never mutates a pool or selects a model itself.

## Contracts and boundaries

- No Pi runtime, session, UI, filesystem, network or credential dependency.
  Inputs are plain bounded values; time and anchors are supplied by the caller.
- Only `targetOrigin: "automatic"` receives an observation. Absent or off mode
  with no source omits the observation; off with a source reports
  `not_applicable`.
- An anchor is retained only when it is in the final eligible pool and a
  strategy winner exists and differs from it. No winner means no new selection.
  An anchor that already won is reported as `strategy`.
- Malformed, duplicate, oversize or future-dated inputs throw
  `Invalid affinity observation input.` rather than being coerced.
- The Pi adapter keeps defaults application, physical-surface restriction,
  dispatch proof, branch reset authority and the anchor store. The SDK keeps
  its own snapshot admission and error translation.

## Verify

```bash
node --test --experimental-strip-types modules/affinity/tests/*.test.ts
```

System-owned coverage stays at its existing boundaries:
`tests/routing.test.ts`, `tests/router.test.ts`,
`tests/integration/affinity-policy-acceptance.test.mjs`,
`tests/integration/affinity-lifecycle-acceptance.test.mjs` and the native Pi
acceptance suites.
