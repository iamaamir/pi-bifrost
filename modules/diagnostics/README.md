# Diagnostics

`contracts.ts` defines structural evidence. `report.ts` composes bounded reports from explicit, domain-owned evidence. It has no subject dispatch, Pi, domain, UI, storage or routing dependency. The Pi adapter owns subject validation and collection; domain owners project their existing facts. Missing sources remain unavailable or unknown. The report observation time is the read time; `sourceObservedAt` is present only for a known source observation. The core validates each record, projects only scalar allowlisted facts, and never truncates an invalid or oversized source into a complete report.

Fixed limits: 256 UTF-8 bytes per identifier, at most 32 evidence records, at most 32 facts per record, and at most 16 KiB serialized report output. Oversized or invalid evidence produces an explicit unavailable result, not a clipped healthy report. The report is not an eligibility decision. For example, the Pi adapter accepts `{"subject":"summary"}` and supplies current runtime authority evidence. Other consumers may compose their own bounded scopes without modifying the report core.

The shared human renderer is `ui/diagnostic-section.ts`; it renders domain-owned evidence status, source, state, reason, observation/read time, preserved values, provenance and limitations, plus expandable details. Domain owners supply stable evidence; UI supplies formatting only.

Verify with `node --test --experimental-strip-types modules/diagnostics/tests/report.test.ts modules/diagnostics/tests/current-state.test.ts` and `npm run check:arch`. #466 defines the supported source admission and delivery scope.
