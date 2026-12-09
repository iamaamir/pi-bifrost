# Pi adapter

This module owns the Pi-specific adapter layer: the parts of Bifrost that talk
to the Pi host (tools, and the `/bifrost` command surface) rather than to pure
routing policy.

## Contents

- `tools/` - Pi tool adapters. `tools/diagnostics-tool.ts` exposes
  `bifrost_diagnostics`, a read-only tool registered by `index.ts`. For example,
  `{"subject":"summary"}` requests current runtime evidence, not a routing
  decision. The host-neutral report contract remains in
  `../diagnostics/contracts.ts` and `../diagnostics/report.ts`.
- `diagnostic-peeks.ts` - admits only existing, current session facts. It
  neither initializes nor cleans up host state.
- `state.ts` - the shared runtime state contract (`BifrostState`) the command
  adapter and its handlers work against. Pi types appear only as erased type
  positions, so it loads without the host SDK. Prefer narrow `Pick`s over the
  whole mutable object at call sites.
- `commands/host-ops.ts` - shared command host operations: output helpers,
  widget clearing and mode-status sync. Not a state owner and not a presentation
  module: panels and views stay in `ui/`, pure text formatters in `ui/format.ts`.

## Boundaries

- The pure command catalog (names, matching, ordering) stays in
  `../commands/`. This module holds executable bindings and effects only.
- Existing domain owners retain their state and policy; the adapter reports
  missing evidence explicitly and does not change configuration or routing.
- Host UI imports are allowed here and only here (see `.dependency-cruiser.cjs`
  `ADAPTER_OWNERS`). Policy modules must never import this module's host UI.

## Tests

Nested `modules/pi/commands/` is production only. Module-owned tests live in the
reserved one-level location `modules/pi/tests/*.test.ts`; root-level integration
stays in `tests/`.

Verify with `npm run check:arch` and `npm run test:integration`.
