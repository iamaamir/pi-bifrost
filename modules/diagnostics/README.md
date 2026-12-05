# Diagnostics

The core composes bounded reports from explicit, domain-owned evidence. It has no subject dispatch, Pi, domain, UI, storage or routing dependency. The Pi adapter owns subject validation and collection; domain owners project their existing facts. Missing sources remain unavailable or unknown. The report is not an eligibility decision. For example, the Pi adapter accepts `{"subject":"summary"}` and supplies current runtime authority evidence. Other consumers may compose their own bounded scopes without modifying the report core.

Verify with `node --test --experimental-strip-types modules/diagnostics/tests/report.test.ts` and `npm run check:arch`. #466 defines the supported source admission and delivery scope.
