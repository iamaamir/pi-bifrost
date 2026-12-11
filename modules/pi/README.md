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
  module: panels and views stay in `ui/`, pure text formatters in `ui/format.ts`,
  and the shared report shape (header, rows, footer, placeholder) in
  `ui/report-format.ts`.
- `commands/session.ts` - session mode handlers (`on`/`off`/`pin`/`unpin`):
  manual-control attribution, virtual-model hand-off, mode persistence and the
  matching status/widget effects.
- `commands/diagnostics.ts` - `/bifrost validate|inspect` handlers. They own the
  host effects (capability probes, local sidecar reads, result emission); report
  builders stay in the diagnostics domain owner.
- `commands/preview.ts` - `/bifrost preview` handler. It owns classification
  through the session pipeline and result emission; the pure report code stays
  in `ui/preview-report.ts`. Tier display is injected by the caller from
  `resolveTierDisplay` (root adapter, shared with benchmark), so this module
  never imports back from `commands.ts`.
- `commands/<family>.ts` - the convention for command families: future families
  land here one per module (classifier, reliability, config, ...). Each exports
  Pi host handlers; the explicit `exact()` / `prefix()` / `spaced()` route table
  and `createCommandRouter` stay in root `commands.ts` until the final router
  move. Import family files directly; no barrel.
  Transactional Init/reconciliation work stays under #235 ownership and is not
  bundled into the generic extraction.

## Boundaries

- The pure command catalog (names, matching, ordering) stays in
  `../commands/`. This module holds executable bindings and effects only.
- Existing domain owners retain their state and policy; the adapter reports
  missing evidence explicitly and does not change configuration or routing.
- Host UI imports are allowed here and only here (see `.dependency-cruiser.cjs`
  `ADAPTER_OWNERS`). Policy modules must never import this module's host UI.

## Tests

Nested `modules/pi/commands/` is production only; deeper test paths are not
discovered. Command behavior is currently covered by the root suites
(`tests/bifrost-commands.test.ts` for route behavior) and native journeys in
`tests/integration/`; `tests/preview-report.test.ts` covers the pure
`ui/preview-report.ts` renderer, not a route. `modules/pi/tests/` is the
reserved future colocated location.

Verify with `npm run typecheck`, `npm run check:arch`, `npm run test:quick` and
`npm run test:integration`.

The `classifier-context.ts` adapter owns the content-free settlement witness and
acquisition from native Auto routing messages. It consumes the host-neutral
[conversation context](../conversation-context/README.md) capability. Branch
invalidation uses the existing dispatch epochs regardless of reliability mode.
