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

function fixture(policy = evidence, remaining = 0.25, mode?: "observe", enabled = true) {
  const rule = { scopeRef: "premium", windowId: "week", alternatives: ["q/second", "q/first"] };
  const inspection = inspectDimoutConfig({ enabled, mode, tiers: { routine: rule } }, policy);
  assert.equal(inspection.valid, true);
  const facts = publishEconomicEvidence(emptyEconomicSnapshot(), policy, {
    sourceId: "manual", scopeRef: "premium", billing: "subscription", observedAt: 100, expiresAt: 200, revision: 1,
    windows: [{ id: "week", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining }],
  });
  assert.equal(facts.accepted, true);
  return { policy, snapshot: facts.snapshot, dimout: inspection.policy, dimoutIntent: "automatic_classified_tier" } as const;
}

function resolve(economic: Omit<EconomicRouteContext, "now" | "requestedTier">, anchorModel = "p/premium", draw = 0) {
  let draws = 0;
  const { resolution } = resolveConfiguredTier(context, "routine", { ...config, models: { routine: [...config.models.routine] } },
    undefined, undefined, 150, economic, () => { draws++; return draw; }, {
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
  const observation = observed.resolution.primary.dimout;
  assert.ok(observation?.status === "would_prefer");
  assert.equal(observation.evidence?.evaluatedAt, 150);
  assert.equal(observation.evidence?.ratio, 0.25);
  assert.equal(observation.evidence?.validUntil, 200);
  assert.deepEqual(observed.resolution.primary.selectionCandidates, [premium, firstRelief, secondRelief]);
  assert.equal(observed.resolution.selected, premium);
  assert.equal(observed.draws, 1);
  const bypassed = resolve({ ...fixture(), dimoutIntent: undefined });
  assert.equal(bypassed.resolution.selected, premium);
  assert.equal(bypassed.resolution.primary.dimout?.reason, "bypassed_origin");
});

it("proves Dimout can change or preserve the selected model with no extra draw", () => {
  const applied = resolve(fixture());
  const bypassed = resolve({ ...fixture(), dimoutIntent: undefined });
  assert.equal(applied.resolution.primary.dimout?.status, "preferred");
  assert.equal(applied.resolution.selected, firstRelief);
  assert.equal(bypassed.resolution.selected, premium);
  assert.equal(applied.draws, 1);
  assert.equal(bypassed.draws, 1);

  const anchored = resolve(fixture(), "q/second");
  const anchoredBypass = resolve({ ...fixture(), dimoutIntent: undefined }, "q/second");
  assert.equal(anchored.resolution.selected, secondRelief);
  assert.equal(anchoredBypass.resolution.selected, secondRelief);
  assert.equal(anchored.draws, 1);
  assert.equal(anchoredBypass.draws, 1);

  const lateDraw = resolve(fixture(), "x/missing", 0.99);
  const lateDrawBypass = resolve({ ...fixture(), dimoutIntent: undefined }, "x/missing", 0.99);
  assert.equal(lateDraw.resolution.selected, secondRelief);
  assert.equal(lateDrawBypass.resolution.selected, secondRelief);
  assert.equal(lateDraw.draws, 1);
  assert.equal(lateDrawBypass.draws, 1);

  const observed = resolve(fixture({ ...evidence, mode: "observe" }), "x/missing", 0.99);
  const observedBypass = resolve({ ...fixture({ ...evidence, mode: "observe" }), dimoutIntent: undefined }, "x/missing", 0.99);
  assert.equal(observed.resolution.primary.dimout?.status, "would_prefer");
  assert.equal(observed.resolution.selected, observedBypass.resolution.selected);
  assert.equal(observed.draws, 1);
  assert.equal(observedBypass.draws, 1);
});

it("observes Dimout without weakening policy reserves, billing, order, draws or affinity", () => {
  const policy: ReservePolicy = {
    ...evidence,
    admission: [{ id: "reserve", scopeRef: "blocked", windowId: "week", reserveRatio: 0, unknown: "block" }],
  };
  const baseline = resolve(fixture(policy, 0.25, undefined, false));
  const observed = resolve(fixture(policy, 0.25, "observe"));
  const applied = resolve(fixture(policy));
  assert.deepEqual(baseline.resolution.primary.selectionCandidates, [premium, secondRelief]);
  assert.deepEqual(observed.resolution.primary.selectionCandidates, baseline.resolution.primary.selectionCandidates);
  assert.equal(observed.resolution.selected, baseline.resolution.selected);
  assert.equal(observed.resolution.selected, premium);
  assert.equal(observed.draws, baseline.draws);
  assert.equal(observed.draws, 1);
  assert.equal(observed.resolution.primary.dimout?.status, "would_prefer");
  assert.equal(applied.resolution.selected, secondRelief);
  const billing = resolve(fixture({ ...policy, preference: { billingClass: "subscription" } }, 0.25, "observe"));
  assert.deepEqual(billing.resolution.primary.selectionCandidates, [premium]);
  assert.equal(billing.resolution.primary.dimout?.reason, "no_eligible_alternative");
});

const headers = (used: string, duration = "300", reset = "1000") => ({ "x-codex-primary-used-percent": used,
  "x-codex-primary-window-minutes": duration, "x-codex-primary-reset-at": reset });

for (const [used, threshold, pressured] of [
    ["70", 0.3, true], ["69.999999", 0.3, false], ["70.000001", 0.3, true],
    ["75", 0.25, true], ["74.999999", 0.25, false], ["75.000001", 0.25, true],
    ["69.9", 0.301, true], ["0", 1, true], ["100", 0, true],
  ] as const) {
  it(`D451 decoder preserves strict decimal ${used}`, async () => {
    const { decodeCodexAllowanceHeaders: decode } = await import("../runtime-codex-allowance.ts");
    const facts = decode(headers(used), 1000);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]!.remaining <= threshold, pressured, `strict decimal ${used}`);
  });
}
for (const used of [" 70", "+70", "070", "7e1", "70.0000001", "NaN", "Infinity", "100.000001", "-1", ".5"]) {
  it(`D451 decoder rejects used percent ${JSON.stringify(used)}`, async () => {
    const { decodeCodexAllowanceHeaders: decode } = await import("../runtime-codex-allowance.ts");
    assert.deepEqual(decode(headers(used), 1000), []);
  });
}
for (const reset of ["", "1.1", "1e6", "-1", "NaN", "9999999999999999", "1"]) {
  it(`D451 decoder rejects reset ${JSON.stringify(reset)}`, async () => {
    const { decodeCodexAllowanceHeaders: decode } = await import("../runtime-codex-allowance.ts");
    assert.deepEqual(decode(headers("70", "300", reset), 1000), []);
  });
}
it("D451 decoder keeps duration identity and rejects ambiguous or foreign families", async () => {
  const { decodeCodexAllowanceHeaders: decode } = await import("../runtime-codex-allowance.ts");
  assert.deepEqual(decode({ ...headers("70", "10080"), "x-codex-secondary-used-percent": "80", "x-codex-secondary-window-minutes": "300", "x-codex-secondary-reset-at": "2000" }, 1000).map(x => x.id), ["weekly", "5h"]);
  assert.deepEqual(decode({ ...headers("70"), "x-codex-secondary-used-percent": "80", "x-codex-secondary-window-minutes": "300", "x-codex-secondary-reset-at": "2000" }, 1000), [], "duplicate duration stays ambiguous");
  assert.deepEqual(decode({ ...headers("70"), "x-codex-secondary-used-percent": "bad", "x-codex-secondary-window-minutes": "300" }, 1000), [], "malformed duplicate cannot re-age an ambiguous window");
  assert.equal(decode({ ...headers("70"), "x-codex-secondary-used-percent": "bad", "x-codex-secondary-window-minutes": "10080" }, 1000).length, 1, "malformed independent peer cannot erase valid lexical fact");
  assert.deepEqual(decode({ "x-codex-other-primary-used-percent": "70", "x-codex-other-primary-window-minutes": "300", "x-codex-other-primary-reset-at": "1000" }, 1000), [], "foreign family duration grants no default-bucket identity");
});
