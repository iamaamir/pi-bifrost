# Pi tools

This module owns Pi-specific tool adapters. `tools/diagnostics-tool.ts` exposes `bifrost_diagnostics`, a read-only tool registered by `index.ts`. For example, `{"subject":"summary"}` requests current runtime evidence, not a routing decision. The host-neutral report contract remains in `../diagnostics/contracts.ts` and `../diagnostics/report.ts`. Existing domain owners retain their state and policy. The adapter reports missing evidence explicitly and does not change configuration or routing. `diagnostic-peeks.ts` admits only existing, current session facts. It neither initializes nor cleans up host state. No generic tool framework is required.

Verify with `npm run check:arch` and `npm run test:integration`.
