# Affinity module instructions

Read the repository [AGENTS.md](../../AGENTS.md) and the local
[README.md](README.md) first. Repository rules apply in full.

Local boundaries:

- Keep affinity policy host-neutral: no imports from `index.ts`, `commands.ts`,
  `router.ts`, `modules/pi/`, `ui/`, the Pi SDK, filesystem, network, process or
  credentials. A caller supplies time, anchor and pool.
- Own every mode-name comparison in `mode.ts`. Other files ask behavioral
  questions (`affinityObservationEnabled`, `affinityRetentionEnabled`,
  `isAffinityMode`); do not compare raw mode strings in consumers or tests under
  this module except in `mode.ts` itself.
- Do not compose pools, run strategies, reorder candidates, mutate caller
  objects or dispatch. `retention.ts` returns a decision; the resolver applies
  it to its own candidate identity.
- Keep the observation and evidence shapes content-free and bounded. Never add
  prompts, payloads or provider responses to evidence.
- Keep one level of module tests under `tests/`. Add a contract test for every
  new branch, alias or retention state.
- Do not add a barrel, package manifest, registry or generic configuration
  layer. `README.md` is the capability contract.

Verify with:

```bash
node --test --experimental-strip-types modules/affinity/tests/*.test.ts
npm run typecheck
```
