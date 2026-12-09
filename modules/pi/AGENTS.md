# Pi adapter instructions

Follow the root [AGENTS.md](../../AGENTS.md) and [README.md](README.md).

- Keep Pi tool registration and host adaptation here. Do not move routing
  policy or domain state into this module. Reuse domain contracts and preserve
  passive diagnostic access.
- `state.ts` owns the shared runtime contract; `commands/host-ops.ts` owns shared
  command host operations (output, widgets, mode status). Do not turn either
  into a god-file: presentation belongs in `ui/`, the pure catalog in
  `modules/commands/`.
- Host UI imports are permitted in `modules/pi/commands/` only as an adapter
  owner; never import host UI from a policy module, directly or through
  `commands/host-ops.ts` (enforced by `host-ui-imports-only-from-adapter-entry`).
- Nested `modules/pi/commands/` is production only. Module tests live in the
  reserved one-level location `modules/pi/tests/*.test.ts`; deeper test paths
  are not discovered.

Verify with:

```sh
npm run typecheck
npm run check:arch
npm run test:integration
node --test --experimental-strip-types tests/bifrost-commands.test.ts
```
