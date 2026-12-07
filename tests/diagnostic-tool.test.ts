import assert from "node:assert/strict";
import { test } from "node:test";
import type { EconomicDiagnostic, EconomicSnapshot, ReservePolicy } from "../modules/economics/contracts.ts";
import type { DimoutPolicy } from "../modules/dimout/configuration.ts";
import { emptyReliabilityState } from "../reliability.ts";
import { createDiagnosticsTool } from "../modules/pi/tools/diagnostics-tool.ts";

type DiagnosticState = Parameters<typeof createDiagnosticsTool>[0];
type DiagnosticPeeks = Parameters<typeof createDiagnosticsTool>[1];

const peeks: DiagnosticPeeks = {
  signInEntry: () => undefined,
  signInTtlMs: 1_000,
  bootstrapActive: () => false,
  classifierSession: () => undefined,
};

const policy: ReservePolicy = {
  mode: "observe",
  scopes: { quota: { kind: "provider", provider: "fake" } },
  sources: [],
  admission: [],
};

const snapshot: EconomicSnapshot = { revision: 1, signals: [], watermarks: [] };

const dimout: DimoutPolicy = {
  enabled: true,
  mode: "observe",
  modeSource: "explicit",
  tiers: {
    general: {
      scopeRef: "quota",
      alternatives: ["fake/relief"],
      remainingRatioAtOrBelow: 1,
      minimumAuthority: "declared",
    },
  },
};

const acquisitionDiagnostic: EconomicDiagnostic = {
  code: "allowance.observer_fault",
  severity: "warning",
  repair: "private diagnostic prose is not projected",
  scopeRef: "quota",
};

test("economics reuses allowance diagnostics supplied by the economics owner", async () => {
  let reads = 0;
  const state = {
    enabled: true,
    pinned: false,
    config: {},
    reliabilityStore: { getState: () => { throw new Error("unused reliability source"); } },
    economicPolicyValid: true,
    economicPolicy: policy,
    economicSnapshot: snapshot,
    dimoutPolicy: dimout,
    economicDiagnostics: [],
    getAllowanceDiagnostics: () => { reads++; return [acquisitionDiagnostic]; },
  } as unknown as DiagnosticState;
  const tool = createDiagnosticsTool(state, peeks);
  const result = await tool.execute("diagnostic", { subject: "economics", tier: "general" }, undefined, undefined, {} as never);
  const content = result.content[0] as { readonly type: "text"; readonly text: string };
  const report = JSON.parse(content.text) as { evidence: { facts?: { acquisition?: string } }[] };

  assert.equal(report.evidence[0]?.facts?.acquisition, "allowance.observer_fault");
  assert.equal(reads, 1);
  assert.doesNotMatch(content.text, /private diagnostic prose/u);
});

test("evidence collected across a loaded-generation change is discarded", async () => {
  const providerSnapshot = { version: 2, revision: 11, scopes: {}, dispatches: {}, settledOutcomes: {} };
  const state = {
    enabled: true,
    pinned: false,
    configGeneration: 1,
    config: { reliability: { enabled: true } },
    reliabilityStore: { getState: () => emptyReliabilityState() },
    economicPolicyValid: true,
  } as unknown as DiagnosticState;
  (state as { providerCooldownStore: unknown }).providerCooldownStore = {
    store: { readSnapshot: () => { (state as { configGeneration?: number }).configGeneration = 2; return providerSnapshot; } },
  };
  const tool = createDiagnosticsTool(state, peeks);
  const result = await tool.execute("diagnostic", { subject: "reliability", provider: "fake" }, undefined, undefined, {} as never);
  const content = result.content[0] as { readonly type: "text"; readonly text: string };
  const report = JSON.parse(content.text) as { evidence: unknown[] };

  assert.deepEqual(report.evidence, [{ source: "request", status: "unavailable", reason: "scope_changed" }]);
});

test("failed cached exclusion reads do not suppress independent reliability evidence", async () => {
  const providerSnapshot = { version: 2, revision: 11, scopes: {}, dispatches: {}, settledOutcomes: {} };
  const state = {
    enabled: true,
    pinned: false,
    config: { reliability: { enabled: true } },
    reliabilityStore: { getState: () => emptyReliabilityState() },
    providerCooldownStore: { store: { readSnapshot: () => providerSnapshot } },
    economicPolicyValid: true,
  } as unknown as DiagnosticState;
  const tool = createDiagnosticsTool(state, {
    ...peeks,
    signInEntry: () => { throw new Error("private cache read failure"); },
  });
  const result = await tool.execute("diagnostic", { subject: "reliability", provider: "fake", model: "demo" }, undefined, undefined, {} as never);
  const content = result.content[0] as { readonly type: "text"; readonly text: string };
  const report = JSON.parse(content.text) as { evidence: { source: string; status: string; facts?: { revision?: number } }[] };
  const source = (name: string) => report.evidence.find((entry) => entry.source === name);

  assert.equal(source("cached_sign_in")?.status, "unavailable");
  assert.equal(source("model_v1")?.status, "available");
  assert.equal(source("provider_cooldown")?.status, "available");
  assert.equal(source("provider_cooldown")?.facts?.revision, 11);
  assert.doesNotMatch(content.text, /private cache read failure/u);
});
