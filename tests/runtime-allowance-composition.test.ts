import assert from "node:assert/strict";
import { it } from "node:test";
import { registerDimoutRuntimeSources, publishDimoutRuntimeEvidence, retireDimoutRuntimeSources } from "../runtime-allowance-composition.ts";
import { emptyEconomicSnapshot } from "../modules/economics/publication.ts";
import { runtimeAllowanceBinding } from "../modules/economics/immutability.ts";
import { validateEconomicEvidenceSnapshot } from "../modules/economics/snapshot-validation.ts";
import type { ReservePolicy } from "../modules/economics/contracts.ts";
import { inspectDimoutConfig } from "../modules/dimout/configuration.ts";

it("D498 all-binding retirement clears ordering-only aliases before source revocation", () => {
  const base: ReservePolicy = { mode: "observe", admission: [], sources: [],
    scopes: { primary: { kind: "provider", provider: "fixture" }, alias: { kind: "provider", provider: "fixture" } } };
  const dimout = inspectDimoutConfig({ tiers: {
    primary: { scopeRef: "primary", alternatives: ["other/alt"] },
    alias: { scopeRef: "alias", alternatives: ["other/alt"] },
  } }, base);
  assert.ok(dimout.valid);
  const policy = registerDimoutRuntimeSources(base, dimout.policy, { provider: "fixture" });
  assert.ok(policy);
  const published = publishDimoutRuntimeEvidence(emptyEconomicSnapshot(), policy,
    { provider: "fixture", model: "fixture/model" }, [{ id: "5h", remaining: 0.1, resetsAt: 200_000 }], 1000);
  assert.ok(published.accepted);
  assert.equal(published.snapshot.watermarks.length, 2);
  const orderingOnly = { ...published.snapshot, signals: [] };
  assert.equal(validateEconomicEvidenceSnapshot(orderingOnly, policy, 1001).valid, true);
  const retired = retireDimoutRuntimeSources(policy, orderingOnly);
  assert.ok(retired.policy && retired.snapshot);
  assert.deepEqual(retired.policy.sources, []);
  assert.deepEqual(retired.snapshot.watermarks, []);
  assert.equal(validateEconomicEvidenceSnapshot(retired.snapshot, retired.policy, 1001).valid, true);
  for (const source of policy.sources) assert.equal(runtimeAllowanceBinding(source), undefined);
});
