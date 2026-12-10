import assert from "node:assert/strict";
import { test } from "node:test";
import type { EconomicDiagnostic, EconomicSnapshot, ReservePolicy } from "../modules/economics/contracts.ts";
import type { DimoutPolicy } from "../modules/dimout/configuration.ts";
import { emptyEconomicSnapshot, publishEconomicEvidence } from "../modules/economics/publication.ts";
import { emptyReliabilityState } from "../reliability.ts";
import { affinityEvidence } from "../modules/affinity/evidence.ts";
import { createDiagnosticsTool } from "../modules/pi/tools/diagnostics-tool.ts";
import { createPiClassifierContext } from "../modules/pi/classifier-context.ts";
import { classifierHistoryNotice } from "../modules/pi/commands/classifier.ts";
import type { BifrostConfig } from "../config.ts";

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

test("economics diagnostics return allowance window IDs and remaining ratios", async () => {
  const now = Date.now();
  const economicPolicy: ReservePolicy = { ...policy, sources: [{ id: "usage", scopeRef: "quota", authority: "declared" }] };
  const published = publishEconomicEvidence(emptyEconomicSnapshot(), economicPolicy, {
    sourceId: "usage", scopeRef: "quota", billing: "unknown", observedAt: now - 1_000, expiresAt: now + 5_000,
    revision: 1, windows: [{ id: "5h", period: { id: "period-1", sequence: 1 }, unit: "ratio", remaining: 0.22, resetsAt: now + 10_000 }],
  });
  assert.equal(published.accepted, true);
  const economicDimout: DimoutPolicy = { ...dimout, tiers: { general: { ...dimout.tiers.general!, remainingRatioAtOrBelow: 0.2 } } };
  const state = {
    enabled: true, pinned: false, config: {}, economicPolicyValid: true,
    economicPolicy, economicSnapshot: published.snapshot, dimoutPolicy: economicDimout,
    economicDiagnostics: [],
  } as unknown as DiagnosticState;
  const tool = createDiagnosticsTool(state, peeks);
  const result = await tool.execute("diagnostic", { subject: "economics", tier: "general" }, undefined, undefined, {} as never);
  const content = result.content[0] as { readonly type: "text"; readonly text: string };
  const report = JSON.parse(content.text) as { evidence: { source: string; reason?: string; facts?: Record<string, unknown> }[] };
  const window = report.evidence.find((item) => item.source === "economics_window");

  assert.equal(window?.facts?.window, "5h");
  assert.equal(window?.facts?.remainingRatio, 0.22);
  assert.equal(window?.facts?.threshold, 0.2);
  assert.equal(window?.reason, "above_threshold");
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

test("uncollected affinity anchor remains unknown", () => {
  assert.equal(affinityEvidence("observe", "config").status, "unknown");
  assert.equal(affinityEvidence("observe", "config").reason, "anchor_not_collected");
});

test("V2 source failure never becomes V1 healthy", async () => {
  const providerSnapshot = { version: 2, revision: 11, scopes: {}, dispatches: {}, settledOutcomes: {} };
  const state = {
    enabled: true,
    pinned: false,
    config: { reliability: { enabled: true, stateVersion: 2 } },
    reliabilityV2ConfigValid: true,
    reliabilityStore: { getState: () => { throw new Error("V1 fallback must not be read"); } },
    reliabilityV2Store: { path: "v2", readSnapshot: () => { throw new Error("PRIVATE_V2_READ_FAILURE"); } },
    providerCooldownStore: { store: { path: "provider", readSnapshot: () => providerSnapshot } },
  } as unknown as DiagnosticState;
  const tool = createDiagnosticsTool(state, peeks);
  const result = await tool.execute("diagnostic", { subject: "reliability", provider: "fake", model: "demo" }, undefined, undefined, {} as never);
  const content = result.content[0] as { readonly type: "text"; readonly text: string };
  const report = JSON.parse(content.text) as { evidence: { source: string; status: string; facts?: { revision?: number } }[] };
  const source = (name: string) => report.evidence.find(entry => entry.source === name);

  assert.equal(source("model_v2")?.status, "unavailable", "V2 failure is not V1 health");
  assert.equal(source("model_v1"), undefined, "V1 fallback is not admitted for a V2 subject");
  assert.equal(source("provider_cooldown")?.status, "available");
  assert.equal(source("provider_cooldown")?.facts?.revision, 11);
  assert.doesNotMatch(content.text, /PRIVATE_V2_READ_FAILURE/u);
});

test("reliability disabled preserves current cached sign-in exclusion without reliability reads", async () => {
  let modelReads = 0;
  let providerReads = 0;
  let providerV2Reads = 0;
  const state = {
    enabled: true,
    pinned: false,
    configGeneration: 1,
    config: { reliability: { enabled: false }, signInEligibility: "exclude" },
    reliabilityStore: { getState: () => { modelReads++; return emptyReliabilityState(); } },
    providerCooldownStore: { store: { readSnapshot: () => { providerReads++; return {}; } } },
    reliabilityV2Store: { readSnapshot: () => { providerV2Reads++; return {}; } },
  } as unknown as DiagnosticState;
  const signInAt = Date.now() - 1;
  const tool = createDiagnosticsTool(state, {
    ...peeks,
    signInEntry: () => ({ at: signInAt, generation: 1, excluded: new Set(["fake"]) }),
  });
  const result = await tool.execute("diagnostic", { subject: "reliability", provider: "fake", model: "demo" }, undefined, undefined, {} as never);
  const content = result.content[0] as { readonly type: "text"; readonly text: string };
  const report = JSON.parse(content.text) as { evidence: { source: string; status: string; facts?: { excluded?: boolean } }[] };
  const source = (name: string) => report.evidence.find((entry) => entry.source === name);

  assert.equal(source("cached_sign_in")?.status, "available");
  assert.equal(source("cached_sign_in")?.facts?.excluded, true);
  assert.equal(source("reliability")?.status, "disabled");
  assert.equal(modelReads, 0);
  assert.equal(providerReads, 0);
  assert.equal(providerV2Reads, 0);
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

test("classifier diagnostics project owner evidence without changing routing", async () => {
  const evidence = Object.freeze({
    source: "classifier_context_last", status: "available" as const, sourceObservedAt: 100,
    facts: Object.freeze({ nativeApi: "typesafe-system-one", delegatedHistory: "included", guard: "delegated", delegatedSends: 1 }),
  });
  let reads = 0;
  const state = {
    config: {}, configGeneration: 2,
    getClassifierContextEvidence: () => { reads++; return [evidence]; },
  } as unknown as DiagnosticState;
  const tool = createDiagnosticsTool(state, peeks);
  const result = await tool.execute("diagnostic", { subject: "classifier" }, undefined, undefined, {} as never);
  const content = result.content[0] as { type: "text"; text: string };
  const report = JSON.parse(content.text);
  assert.deepEqual(report.evidence.find((item: { source: string }) => item.source === evidence.source), evidence);
  assert.equal(reads, 1);
});


function contextEvidenceFixture(config: BifrostConfig = {}, typeSafeCredentialAvailable = () => true) {
  let sessionId = "fixture-session";
  let configGeneration = 1;
  let classifierGeneration = 1;
  const manager = { getSessionId: () => sessionId, getHeader: () => ({ id: sessionId }) };
  type Context = Parameters<ReturnType<typeof createPiClassifierContext>["forRoute"]>[0];
  type Request = Parameters<ReturnType<typeof createPiClassifierContext>["forRoute"]>[1];
  const ctx = { sessionManager: manager, model: { provider: "bifrost", id: "auto", api: "pi-virtual" } } as unknown as Context;
  const owner = createPiClassifierContext({
    getState: () => ({ config, enabled: true, pinned: false, configGeneration }),
    getEpochs: () => ({ branchEpoch: 0, manualGeneration: 0 }),
    classifierEnabled: () => true,
    typeSafeCredentialAvailable,
    classifierGeneration: () => classifierGeneration,
    lastProof: () => undefined,
    trace: () => {},
  });
  return {
    owner, ctx, manager,
    observe: () => owner.forRoute(ctx, { reason: "user" } as Request),
    last: () => owner.evidence(ctx).find(entry => entry.source === "classifier_context_last"),
    replaceSession: () => { sessionId = "replaced-session"; },
    reload: () => { configGeneration++; },
    override: () => { classifierGeneration++; },
  };
}

test("context invalidation aborts only the active route and stale cleanup preserves its replacement", () => {
  const fixture = contextEvidenceFixture({ classifier: { backend: "pi-native", context: { enabled: true } } });
  const first = fixture.observe();
  assert.ok(first?.signal);
  const next = fixture.observe();
  assert.ok(next?.signal);
  assert.equal(first.signal.aborted, true, "replacement revokes the previous route");
  fixture.owner.releaseRoute(fixture.manager, first);
  assert.equal(next.signal.aborted, false);
  fixture.owner.invalidate(fixture.manager, "model_selection");
  assert.equal(next.signal.aborted, true, "model selection must abort the active route immediately");
  const completed = fixture.observe();
  assert.ok(completed?.signal);
  fixture.owner.releaseRoute(fixture.manager, completed);
  fixture.owner.invalidate(fixture.manager, "model_selection");
  assert.equal(completed.signal.aborted, false, "completed route is no longer registered");
});

test("missing or throwing session identity does not interrupt context routing or retain evidence", () => {
  const fixture = contextEvidenceFixture();
  fixture.observe();
  assert.equal(fixture.last()?.status, "available");
  Reflect.deleteProperty(fixture.manager, "getSessionId");
  assert.doesNotThrow(() => assert.equal(fixture.observe(), undefined), "missing session identity must not interrupt routing");
  assert.equal(fixture.last()?.status, "unknown");
  fixture.manager.getSessionId = () => { throw new Error("private identity failure"); };
  assert.doesNotThrow(() => assert.equal(fixture.observe(), undefined), "throwing session identity must not interrupt routing");
  assert.equal(fixture.last()?.status, "unknown");
});

test("context evidence labels prior generations and branch invalidation without leaking across sessions", () => {
  const fixture = contextEvidenceFixture();
  fixture.observe();
  assert.equal(fixture.last()?.facts?.freshness, "current");
  fixture.owner.invalidate(fixture.manager, "next_settlement");
  assert.equal(fixture.last()?.facts?.freshness, "current");
  fixture.owner.invalidate(fixture.manager, "branch_changed");
  assert.equal(fixture.last()?.facts?.freshness, "branch_changed");
  fixture.observe();
  fixture.override();
  assert.equal(fixture.last()?.facts?.freshness, "previous_classifier_generation");
  fixture.observe();
  fixture.reload();
  assert.equal(fixture.last()?.facts?.freshness, "previous_configuration");
  fixture.observe();
  const late = fixture.owner.resultObserver(fixture.ctx);
  fixture.replaceSession();
  assert.equal(fixture.last()?.status, "unknown");
  fixture.observe();
  late({ kind: "fallback", tier: "quick" });
  assert.equal(fixture.last()?.facts?.classification, undefined);
  fixture.owner.invalidate(fixture.manager, "session_start");
  assert.equal(fixture.last()?.status, "unknown");
});

async function assertContextAvailability(config: BifrostConfig, credential: () => boolean, reason: string, assertion: string) {
  const fixture = contextEvidenceFixture(config, credential);
  const evidence = () => fixture.owner.evidence(fixture.ctx);
  const current = evidence().find(entry => entry.source === "classifier_context");
  assert.equal(current?.facts?.availability, "inactive", assertion);
  assert.equal(current?.reason, reason);
  assert.equal(current?.facts?.scope, reason, "effective inactive scope must agree with availability");
  const state = {
    config, configGeneration: 1,
    getClassifierContextEvidence: evidence,
    effectiveClassifierBackend: () => ({ backend: config.classifier?.backend, auto: false, reason: "explicit config" }),
  };
  const notice = classifierHistoryNotice(state as unknown as Parameters<typeof classifierHistoryNotice>[0], fixture.ctx);
  assert.ok(notice.includes("Configured on; inactive:"));
  const result = await createDiagnosticsTool(state as unknown as DiagnosticState, peeks)
    .execute("diagnostic", { subject: "classifier" }, undefined, undefined, fixture.ctx);
  const report = JSON.parse((result.content[0] as { text: string }).text);
  assert.deepEqual(report.evidence.find((entry: { source: string }) => entry.source === "classifier_context"), current);
}

test("context evidence rejects invalid classifier configuration", async () => {
  const check = (backend: "typesafe" | "pi-native") => assertContextAvailability(
    { classifier: { backend, context: { enabled: true }, minConfidence: 2 } },
    () => true, "classifier_config_invalid", "invalid classifier configuration must make context inactive");
  await check("typesafe");
  await check("pi-native");
});

test("context evidence rejects missing direct credentials and recovers", async () => {
  const config: BifrostConfig = { classifier: { backend: "typesafe", context: { enabled: true } } };
  await assertContextAvailability(config, () => false, "typesafe_credential_missing", "missing TypeSafe credentials must make context inactive");
  const fixture = contextEvidenceFixture(config);
  assert.equal(fixture.owner.evidence(fixture.ctx)[0]?.facts?.availability, "eligible");
});
