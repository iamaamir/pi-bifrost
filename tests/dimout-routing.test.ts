import assert from "node:assert/strict";
import { it } from "node:test";
import { inspectDimoutConfig } from "../modules/dimout/configuration.ts";
import { emptyEconomicSnapshot, publishEconomicEvidence } from "../modules/economics/publication.ts";
import type { ReservePolicy } from "../modules/economics/contracts.ts";
import { resolveConfiguredTier, type EconomicRouteContext } from "../routing.ts";
import { makeCtx, makeModel } from "./helpers.ts";

const premium = makeModel("p", "premium");
const firstRelief = makeModel("q", "first");
const secondRelief = makeModel("q", "second");
const context = makeCtx([premium, firstRelief, secondRelief]);
const config = {
  schemaVersion: 2, strategy: "random", affinity: { mode: "retain-within-tier" },
  models: { routine: ["p/premium", "q/first", "q/second"] },
} as const;
const evidence: ReservePolicy = {
  mode: "policy", admission: [],
  scopes: { premium: { kind: "model", model: "p/premium" }, blocked: { kind: "model", model: "q/first" } },
  sources: [{ id: "manual", scopeRef: "premium", authority: "declared" }],
};

function fixture(policy = evidence, remaining = 0.25) {
  const rule = { scopeRef: "premium", windowId: "week", alternatives: ["q/second", "q/first"] };
  const inspection = inspectDimoutConfig({ tiers: { routine: rule } }, policy.scopes);
  assert.equal(inspection.valid, true);
  const facts = publishEconomicEvidence(emptyEconomicSnapshot(), policy, {
    sourceId: "manual", scopeRef: "premium", billing: "subscription", observedAt: 100, expiresAt: 200, revision: 1,
    windows: [{ id: "week", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining }],
  });
  assert.equal(facts.accepted, true);
  return { policy, snapshot: facts.snapshot, dimout: inspection.policy, dimoutIntent: "automatic_classified_tier" } as const;
}

function resolve(economic: Omit<EconomicRouteContext, "now" | "requestedTier">, anchorModel = "p/premium") {
  let draws = 0;
  const { resolution } = resolveConfiguredTier(context, "routine", { ...config, models: { routine: [...config.models.routine] } },
    undefined, undefined, 150, economic, () => { draws++; return 0; }, {
      intrinsicOrigin: "automatic",
      anchor: { modelKey: anchorModel, provider: anchorModel.split("/")[0]!, lastSuccessfulDispatchAt: 120 },
    });
  return { resolution, draws };
}

it("keeps candidate object identity and order and does not give pressure an extra strategy draw", () => {
  const { resolution, draws } = resolve(fixture());
  assert.equal(draws, 1);
  assert.deepEqual(resolution.primary.selectionCandidates, [firstRelief, secondRelief]);
  assert.equal(resolution.primary.selectionCandidates?.[0], firstRelief);
  assert.equal(resolution.primary.selectionCandidates?.[1], secondRelief);
  assert.equal(resolution.selected, firstRelief, "the anchor is outside the final permitted pool");
  const cleared = resolve(fixture(evidence, 0.26), "q/first");
  assert.equal(cleared.resolution.selected, firstRelief, "clearing pressure does not force a switchback");
  assert.equal(cleared.draws, 1);
});

it("never widens hard or billing pools and leaves observe and missing intent neutral", () => {
  const hard = resolve(fixture({ ...evidence, admission: [{ id: "reserve", scopeRef: "blocked", windowId: "week", reserveRatio: 0, unknown: "block" }] }));
  assert.deepEqual(hard.resolution.primary.selectionCandidates, [secondRelief]);
  assert.equal(hard.resolution.selected, secondRelief);
  const billing = resolve(fixture({ ...evidence, preference: { billingClass: "subscription" } }));
  assert.equal(billing.resolution.selected, premium);
  assert.deepEqual(billing.resolution.primary.selectionCandidates, [premium]);
  const observed = resolve(fixture({ ...evidence, mode: "observe" }));
  assert.equal(observed.resolution.primary.dimout?.status, "would_prefer");
  assert.deepEqual(observed.resolution.primary.selectionCandidates, [premium, firstRelief, secondRelief]);
  assert.equal(observed.resolution.selected, premium);
  assert.equal(observed.draws, 1);
  const bypassed = resolve({ ...fixture(), dimoutIntent: undefined });
  assert.equal(bypassed.resolution.selected, premium);
  assert.equal(bypassed.resolution.primary.dimout?.reason, "bypassed_origin");
});
