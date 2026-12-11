# Pi adapter instructions

Follow the root [AGENTS.md](../../AGENTS.md) and [README.md](README.md).

- Keep Pi tool registration and host adaptation here. Do not move routing
  policy or domain state into this module. Reuse domain contracts and preserve
  passive diagnostic access.
- `state.ts` owns the shared runtime contract; `commands/host-ops.ts` owns shared
  command host operations (output, widgets, mode status). Do not turn either
  into a god-file: presentation belongs in `ui/`, the pure catalog in
  `modules/commands/`.
- Command families live in `commands/<family>.ts` as `(ctx[, state])` Pi host
  handlers (see `commands/session.ts`). Move handler bodies there; keep
  `exact()`/`prefix()`/`spaced()` wiring, catalog route validation and
  `createCommandRouter` in root `commands.ts` until the final router move. No
  barrel and no generic CLI/plugin framework. Init UX and
  reconciliation-transaction extraction remain under #235 ownership and are
  not part of the generic family move.
- Host UI imports are permitted in `modules/pi/commands/` only as an adapter
  owner; never import host UI from a policy module, directly or through
  `commands/host-ops.ts` (enforced by `host-ui-imports-only-from-adapter-entry`).
- Nested `modules/pi/commands/` is production only; deeper test paths are not
  discovered. Command tests currently live in the root `tests/` suite
  (`tests/bifrost-commands.test.ts`, `tests/preview-report.test.ts`);
  `modules/pi/tests/` is the reserved future colocated location.

Verify with:

```sh
npm run typecheck
npm run check:arch
npm run test:integration
node --test --experimental-strip-types tests/bifrost-commands.test.ts
```

- Keep classifier context acquisition and settlement in `classifier-context.ts`.
  Use existing dispatch epochs and classifier generations. Do not retain a
  transcript, recreate context from session entries, or move the pure
  conversation-context policy into the Pi adapter.
