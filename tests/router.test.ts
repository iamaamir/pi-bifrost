import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { debug, setupDebug } from "../debug.ts";
import { createRouter, type RouterModel, type RouterOptions, type RouterSnapshot } from "../router.ts";
import { emptyEconomicSnapshot, publishEconomicObservation, type EconomicSignal, type ReservePolicy } from "../economic-signals.ts";

function model(provider: string, id: string, input = 0.2, output = 0.3, contextWindow = 32_000): RouterModel {
  return { provider, id, cost: { input, output }, contextWindow };
}

function snapshot(overrides: Partial<RouterSnapshot> = {}): RouterSnapshot {
  const available = model("fixture", "quick-model");
  return {
    config: {
      models: { quick: ["fixture/quick-model"], general: ["fixture/general-model"] },
      default: "quick",
      strategy: "first",
      rules: [],
    },
    registry: {
      knownModels: [available, model("fixture", "general-model", 0.4, 0.6)],
      availableModels: [available, model("fixture", "general-model", 0.4, 0.6)],
    },
    now: 1_000,
    ...overrides,
  };
}

describe("experimental resolve-only router", () => {
  it("resolves against explicit snapshots and returns only a content-free summary", async () => {
    const input = snapshot();
    const router = createRouter(input);
    const result = await router.resolve({ prompt: "ordinary request" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.outcome, "selected");
    assert.equal(result.decision.selected, "fixture/quick-model");
    assert.equal("model" in result, false);
  });

  it("trusts caller rule safety while retaining target and syntax validation", async () => {
    const input = snapshot();
    input.config.rules = [
      { pattern: "^(a+)+$", model: "fixture/general-model" },
      { pattern: "aaaa", model: "quick" },
    ];
    const result = await createRouter(input).resolve({ prompt: "AAAA" });
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(result.decision.selected, "fixture/general-model");
    for (const rule of [{ pattern: "(", model: "quick" }, { pattern: "x", model: "" }, { pattern: "x", model: 42 }, { pattern: "x" }]) {
      assert.throws(() => createRouter({ ...input, config: { ...input.config, rules: [rule] } } as RouterSnapshot), /Invalid router/);
    }
  });

  it("treats omitted and false virtual flags as the same physical model", () => {
    const physical = model("fixture", "quick-model");
    assert.doesNotThrow(() => createRouter(snapshot({
      registry: {
        knownModels: [{ ...physical, virtual: false }, model("fixture", "general-model", 0.4, 0.6)],
        availableModels: [physical, model("fixture", "general-model", 0.4, 0.6)],
      },
    })));
  });

  it("accepts bounded pressure-only evidence only for a valid composed policy", async () => {
    const input = snapshot();
    const config = { ...input.config, schemaVersion: 2 as const };
    const rule = { scopeRef: "premium", windowId: "day", alternatives: ["fixture/general-model"] };
    const policy = {
      mode: "policy" as const,
      scopes: { premium: { kind: "model" as const, model: "fixture/quick-model" } },
      sources: [{ id: "manual", scopeRef: "premium", authority: "authoritative" as const }],
      admission: [],
      dimout: { tiers: { quick: rule } },
    };
    const facts = emptyEconomicSnapshot();
    for (const enabled of [undefined, true, false]) {
      const router = createRouter({ ...input, config, economic: { policy: { ...policy, dimout: { ...policy.dimout, enabled } }, snapshot: facts } });
      assert.equal((await router.resolve({ prompt: "work" })).status, "completed");
    }
    const check = (candidate: NonNullable<RouterSnapshot["economic"]>["policy"], schemaVersion: 1 | 2 = 2) =>
      createRouter({ ...input, config: { ...config, schemaVersion }, economic: { policy: candidate, snapshot: facts } });
    assert.throws(() => check(policy, 1), /Invalid router economic snapshot/);
    assert.throws(() => check({ ...policy, dimout: undefined }), /Invalid router economic snapshot/);
    assert.throws(() => check({ ...policy, dimout: { enabled: false } }), /Invalid router economic snapshot/);
    assert.throws(() => check({ ...policy, dimout: { tiers: { missing: rule } } }), /Invalid router economic snapshot/);
    assert.throws(() => check({ ...policy, admission: [{ id: "bad", scopeRef: "premium", windowId: "day", reserveRatio: -1, unknown: "block" }] }), /Invalid router economic snapshot/);
    const alternatives = Array.from({ length: 65 }, (_, index) => `fixture/model-${index}`);
    assert.throws(() => check({ ...policy, dimout: { tiers: { quick: { ...rule, alternatives } } } }), /Invalid router snapshot data/);
    assert.throws(() => check({ ...policy, dimout: { tiers: Object.fromEntries(alternatives.map((key) => [key, rule])) } }), /Invalid router snapshot data/);
  });

  it("preserves explicit same-scope preference across the router snapshot boundary", async () => {
    const input = snapshot();
    const config = { ...input.config, schemaVersion: 2 as const, models: { quick: ["fixture/quick-model", "fixture/general-model"] },
      rules: [{ pattern: "work", model: "quick" }] };
    const policy = {
      mode: "policy" as const, admission: [],
      scopes: { premium: { kind: "provider" as const, provider: "fixture" } },
      sources: [{ id: "manual", scopeRef: "premium", authority: "declared" as const }],
    };
    const publication = publishEconomicObservation(emptyEconomicSnapshot(), { ...policy, mode: "observe" }, {
      sourceId: "manual", scopeRef: "premium", billing: "subscription", observedAt: 999, expiresAt: 2000, revision: 1,
      windows: [{ id: "day", period: { id: "first", sequence: 1 }, unit: "ratio", remaining: 0.25 }],
    });
    assert.ok(publication.accepted);
    const build = (allowSameScope?: boolean) => createRouter({ ...input, config, economic: {
      policy: { ...policy, dimout: { tiers: { quick: { scopeRef: "premium", alternatives: ["fixture/general-model"], allowSameScope } } } },
      snapshot: publication.snapshot,
    } });
    for (const allowSameScope of [undefined, false, true]) {
      const result = await build(allowSameScope).resolve({ prompt: "work" });
      assert.ok(result.status === "completed");
      assert.equal(result.decision.selected, allowSameScope ? "fixture/general-model" : "fixture/quick-model");
      assert.equal(result.decision.dimout?.reason, allowSameScope ? "pressure_reached" : "no_eligible_alternative");
    }
    assert.throws(() => build("true" as never), /Invalid router economic snapshot/);
  });

  it("binds Dimout to a v2 tier named description but not v3 tier metadata", () => {
    const input = snapshot();
    const config = { ...input.config, models: { ...input.config.models, description: "fixture/quick-model" } };
    const policy = {
      mode: "policy" as const, admission: [], sources: [],
      scopes: { premium: { kind: "model" as const, model: "fixture/quick-model" } },
      dimout: { tiers: { description: { scopeRef: "premium", windowId: "week", alternatives: ["fixture/general-model"] } } },
    };
    const build = (schemaVersion: 2 | 3) => createRouter({ ...input, config: { ...config, schemaVersion },
      economic: { policy, snapshot: emptyEconomicSnapshot() } });
    assert.doesNotThrow(() => build(2));
    assert.throws(() => build(3), /Invalid router economic snapshot/);
  });

  it("keeps SDK Dimout advisory to dispatch and applies pressure only to classified named tiers", async () => {
    const input = snapshot();
    const config = { ...input.config, schemaVersion: 2 as const, models: { quick: ["fixture/quick-model", "fixture/general-model"] },
      rules: [{ pattern: "work", model: "quick" }] };
    const policy = {
      mode: "policy" as const, admission: [],
      scopes: { premium: { kind: "model" as const, model: "fixture/quick-model" } },
      sources: [{ id: "manual", scopeRef: "premium", authority: "declared" as const }],
      dimout: { tiers: { quick: { scopeRef: "premium", windowId: "day", alternatives: ["fixture/general-model"] } } },
    };
    const publication = publishEconomicObservation(emptyEconomicSnapshot(), { ...policy, mode: "observe" }, {
      sourceId: "manual", scopeRef: "premium", billing: "subscription", observedAt: 999, expiresAt: 2000, revision: 1,
      windows: [{ id: "day", period: { id: "first", sequence: 1 }, unit: "ratio", remaining: 0.25 }],
    });
    assert.equal(publication.accepted, true);
    const sdk = (mode: "policy" | "observe", childMode?: "observe") => createRouter({ ...input, config,
      economic: { policy: { ...policy, mode, dimout: { ...policy.dimout, mode: childMode } }, snapshot: publication.snapshot } });
    for (const [mode, forcedTier, selected, status, childMode] of [
      ["policy", undefined, "fixture/general-model", "preferred"],
      ["observe", undefined, "fixture/quick-model", "would_prefer"],
      ["policy", undefined, "fixture/quick-model", "would_prefer", "observe"],
      ["policy", "quick", "fixture/quick-model", "neutral"],
    ] as const) {
      const result = await sdk(mode, childMode).resolve({ prompt: "work", forcedTier });
      assert.equal(result.status, "completed");
      if (result.status !== "completed") continue;
      assert.equal(result.decision.selected, selected);
      assert.equal(result.decision.dimout?.status, status);
      assert.equal("model" in result, false);
      assert.doesNotMatch(JSON.stringify(result), /remaining|premium|manual/);
    }
    const ineffective = createRouter({ ...input, config, economic: {
      policy: { ...policy, dimout: { tiers: { quick: { ...policy.dimout.tiers.quick, alternatives: ["fixture/outside"] } } } },
      snapshot: publication.snapshot,
    } });
    const neutral = await ineffective.resolve({ prompt: "work" });
    assert.ok(neutral.status === "completed");
    assert.equal(neutral.decision.selected, "fixture/quick-model");
    assert.equal(neutral.decision.dimout?.status, "neutral");
    assert.equal(neutral.decision.dimout?.reason, "no_eligible_alternative");
  });

  it("resolves SDK Dimout with caller-supplied authoritative facts and respects explicit source order", async () => {
    const input = snapshot();
    const config = { ...input.config, schemaVersion: 2 as const, models: { quick: ["fixture/quick-model", "fixture/general-model"] },
      rules: [{ pattern: "work", model: "quick" }] };
    const policy = {
      mode: "policy" as const, admission: [],
      scopes: { premium: { kind: "model" as const, model: "fixture/quick-model" } },
      sources: [{ id: "verified", scopeRef: "premium", authority: "authoritative" as const },
        { id: "manual", scopeRef: "premium", authority: "declared" as const }],
      dimout: { tiers: { quick: { scopeRef: "premium", windowId: "day", alternatives: ["fixture/general-model"], minimumAuthority: "authoritative" as const } } },
    };
    let facts = emptyEconomicSnapshot();
    for (const source of policy.sources) {
      const publication = publishEconomicObservation(facts, { ...policy, mode: "observe" }, {
        sourceId: source.id, scopeRef: "premium", billing: "subscription", observedAt: 999, expiresAt: 2000, revision: 1,
        windows: [{ id: "day", period: { id: "first", sequence: 1 }, unit: "ratio", remaining: 0.2 }],
      });
      assert.equal(publication.accepted, true);
      facts = publication.snapshot;
    }
    for (const [order, selected, status, reason] of [
      [undefined, "fixture/general-model", "preferred", "pressure_reached"],
      [["manual", "verified"], "fixture/quick-model", "neutral", "insufficient_authority"],
      [["verified", "manual"], "fixture/general-model", "preferred", "pressure_reached"],
    ] as const) {
      const router = createRouter({ ...input, config, economic: {
        policy: { ...policy, ...(order ? { sourceOrder: { premium: [...order] } } : {}) }, snapshot: facts,
      } });
      const result = await router.resolve({ prompt: "work" });
      assert.ok(result.status === "completed");
      assert.equal(result.decision.selected, selected);
      assert.equal(result.decision.dimout?.status, status);
      assert.equal(result.decision.dimout?.reason, reason);
    }
  });

  it("rejects malformed economic windows through the router snapshot boundary", () => {
    const economicPolicy: ReservePolicy = {
      mode: "policy",
      scopes: { selected: { kind: "model", model: "fixture/quick-model" } },
      sources: [{ id: "manual", scopeRef: "selected", authority: "declared" }],
      admission: [{ id: "daily", scopeRef: "selected", windowId: "daily", reserveRatio: 0.2, unknown: "block" }],
    };
    const malformed = {
      revision: 1,
      signals: [{
        sourceId: "manual", scopeRef: "selected", billing: "subscription", observedAt: 100, expiresAt: 2_000, revision: 1,
        windows: [{ id: "daily" }],
      }],
      watermarks: [{ sourceId: "manual", scopeRef: "selected", windowId: "daily", periodId: "period", periodSequence: 1, revision: 1 }],
    } as unknown as ReturnType<typeof emptyEconomicSnapshot>;

    assert.throws(() => createRouter(snapshot({
      economic: { policy: economicPolicy, snapshot: malformed },
    })), /Invalid router economic snapshot/);
  });

  it("applies preference-only economic policy within the selected tier and exposes only the projection", async () => {
    const economicPolicy: ReservePolicy = {
      mode: "policy",
      scopes: {
        metered: { kind: "model", model: "fixture/metered" },
        subscription: { kind: "model", model: "fixture/subscription" },
      },
      sources: [
        { id: "metered-fact", scopeRef: "metered", authority: "declared" },
        { id: "subscription-fact", scopeRef: "subscription", authority: "declared" },
      ],
      sourceOrder: { metered: ["metered-fact"], subscription: ["subscription-fact"] },
      admission: [],
      preference: { billingClass: "subscription" },
    };
    let facts = emptyEconomicSnapshot();
    for (const observation of [
      { sourceId: "metered-fact", scopeRef: "metered", billing: "metered" },
      { sourceId: "subscription-fact", scopeRef: "subscription", billing: "subscription" },
    ]) {
      const result = publishEconomicObservation(facts, economicPolicy, {
        ...observation, observedAt: 100, expiresAt: 2_000, revision: 1, windows: [],
      } as EconomicSignal);
      assert.equal(result.accepted, true);
      facts = result.snapshot;
    }
    const router = createRouter(snapshot({
      config: {
        models: { quick: ["fixture/metered", "fixture/subscription"] },
        default: "quick",
        strategy: "cheapest",
        rules: [],
      },
      registry: {
        knownModels: [model("fixture", "metered", 0.01, 0.01), model("fixture", "subscription", 0.8, 0.8)],
        availableModels: [model("fixture", "metered", 0.01, 0.01), model("fixture", "subscription", 0.8, 0.8)],
      },
      economic: { policy: economicPolicy, snapshot: facts },
    }));
    const result = await router.resolve({ prompt: "request", forcedTier: "quick" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.selected, "fixture/subscription");
    const preference = result.decision.requested?.billingPreference;
    assert.equal(preference?.mode, "policy");
    assert.equal(preference?.eligibleCount, 2);
    assert.equal(preference?.preferredCount, 1);
    assert.equal(preference?.selectionCount, 1);
    assert.equal(JSON.stringify(result.decision).includes("remaining"), false);
  });

  it("exposes caller-owned affinity as advisory evidence without changing selection or RNG", async () => {
    let randomCalls = 0;
    const router = createRouter(snapshot({
      config: {
        schemaVersion: 2,
        models: { general: ["fixture/quick-model", "fixture/general-model"] },
        default: "general",
        strategy: "random",
        rules: [],
        affinity: { mode: "observe", providerAdvisory: true },
      },
      affinity: {
        targetOrigin: "automatic",
        anchor: { modelKey: "fixture/quick-model", provider: "fixture", lastSuccessfulDispatchAt: 500 },
      },
    }), { random: () => { randomCalls += 1; return 0.75; } });
    const result = await router.resolve({ prompt: "ordinary request" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.selected, "fixture/general-model");
    assert.equal(randomCalls, 1);
    assert.equal(result.decision.affinity?.status, "current_eligible");
    assert.equal(result.decision.affinity?.baseStrategyWinner, "fixture/general-model");
    assert.equal(result.decision.affinity?.sameProviderCandidateAvailable, true);
  });

  it("exposes retain-within-tier as an advisory resolve result with an explicit selection source", async () => {
    const router = createRouter(snapshot({
      config: {
        schemaVersion: 2,
        models: { general: ["fixture/quick-model", "fixture/general-model"] },
        default: "general",
        strategy: "random",
        rules: [],
        affinity: { mode: "retain-within-tier" },
      },
      affinity: {
        targetOrigin: "automatic",
        anchor: { modelKey: "fixture/quick-model", provider: "fixture", lastSuccessfulDispatchAt: 500 },
      },
    }), { random: () => 0.75 });
    const result = await router.resolve({ prompt: "ordinary request" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.selected, "fixture/quick-model");
    assert.deepEqual(result.decision.affinity && {
      mode: result.decision.affinity.mode,
      strategyWinner: result.decision.affinity.strategyWinner,
      selectedModel: result.decision.affinity.selectedModel,
      selectedTier: result.decision.affinity.selectedTier,
      selection: result.decision.affinity.selection,
    }, {
      mode: "retain-within-tier",
      strategyWinner: "fixture/general-model",
      selectedModel: "fixture/quick-model",
      selectedTier: "general",
      selection: "retained_anchor",
    });
  });

  it("reports unknown locality without an anchor and prevents a caller auto origin from overriding a forced tier", async () => {
    const baseConfig = {
      schemaVersion: 2,
      models: { quick: ["fixture/quick-model"] },
      default: "quick",
      rules: [],
      affinity: { mode: "observe" as const },
    };
    const noAnchorRouter = createRouter(snapshot({ config: baseConfig, affinity: { targetOrigin: "automatic" } }));
    const noAnchor = await noAnchorRouter.resolve({ prompt: "ordinary request" });
    assert.equal(noAnchor.status === "completed" ? noAnchor.decision.affinity?.status : undefined, "locality_unknown");

    const forcedRouter = createRouter(snapshot({ config: baseConfig, affinity: {
      targetOrigin: "automatic",
      anchor: { modelKey: "fixture/quick-model", provider: "fixture", lastSuccessfulDispatchAt: 500 },
    } }));
    const forced = await forcedRouter.resolve({ prompt: "ordinary request", forcedTier: "quick" });
    assert.deepEqual(forced.status === "completed" ? forced.decision.affinity : undefined, {
      version: 1, status: "not_applicable", snapshotAsOf: 1_000, mode: "observe", selection: "not_applicable",
      strategyWinner: "fixture/quick-model", selectedModel: "fixture/quick-model", selectedTier: "quick",
    });
  });

  it("rejects malformed and future affinity anchors before a granted classifier can run", () => {
    let classifierCalls = 0;
    const classifier = { classify: async () => {
      classifierCalls++;
      return { tier: "quick", backend: "fixture-classifier" };
    } };
    for (const anchor of [
      { modelKey: "PRIVATE_AFFINITY_SENTINEL", provider: "fixture", lastSuccessfulDispatchAt: 500 },
      { modelKey: "fixture/quick-model", provider: "fixture", lastSuccessfulDispatchAt: 1_001 },
    ]) {
      assert.throws(() => createRouter(snapshot({
        config: {
          schemaVersion: 2,
          models: { quick: ["fixture/quick-model"] },
          default: "quick",
          rules: [],
          classifier: { enabled: true },
          affinity: { mode: "observe" },
        },
        affinity: { targetOrigin: "automatic", anchor },
      }), { networkClassifierGrant: true, networkClassifier: classifier }), /Invalid router affinity snapshot/);
    }
    assert.equal(classifierCalls, 0);
  });

  it("keeps intrinsic forced-tier intent ahead of retain-within-tier advice", async () => {
    const router = createRouter(snapshot({
      config: {
        schemaVersion: 2,
        models: { quick: ["fixture/quick-model", "fixture/general-model"] },
        default: "quick",
        strategy: "first",
        rules: [],
        affinity: { mode: "retain-within-tier" },
      },
      affinity: {
        targetOrigin: "automatic",
        anchor: { modelKey: "fixture/general-model", provider: "fixture", lastSuccessfulDispatchAt: 500 },
      },
    }));
    const result = await router.resolve({ prompt: "ordinary request", forcedTier: "quick" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.selected, "fixture/quick-model");
    assert.equal(result.decision.affinity?.selection, "not_applicable");
  });

  it("rejects an affinity snapshot when observation mode is not enabled", () => {
    assert.throws(() => createRouter(snapshot({
      affinity: { targetOrigin: "automatic" },
    })), /Router affinity input requires affinity observation mode/);
  });

  it("keeps preference-only policy advisory when a configured tier has no available route", async () => {
    const economicPolicy: ReservePolicy = {
      mode: "policy",
      scopes: { offline: { kind: "model", model: "fixture/offline" } },
      sources: [{ id: "manual", scopeRef: "offline", authority: "declared" }],
      admission: [],
      preference: { billingClass: "subscription" },
    };
    const router = createRouter(snapshot({
      config: { models: { quick: ["fixture/offline"] }, default: "quick", strategy: "first", rules: [] },
      registry: { knownModels: [model("fixture", "offline")], availableModels: [] },
      economic: { policy: economicPolicy, snapshot: emptyEconomicSnapshot() },
    }));
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.outcome, "unresolved");
    assert.equal(result.decision.selected, undefined);
    assert.deepEqual(result.knownUnavailableModels, ["fixture/offline"]);
  });

  it("selects only available models and reports known-but-unavailable exact bindings", async () => {
    const exact = createRouter(snapshot({
      config: { models: { quick: ["fixture/offline-model"] }, default: "quick", strategy: "first", rules: [] },
      registry: {
        knownModels: [model("fixture", "offline-model")],
        availableModels: [],
      },
    }));
    const exactResult = await exact.resolve({ prompt: "request" });
    assert.equal(exactResult.status, "completed");
    if (exactResult.status === "completed") {
      assert.equal(exactResult.decision.outcome, "unresolved");
      assert.equal(exactResult.decision.selected, undefined);
      assert.deepEqual(exactResult.knownUnavailableModels, ["fixture/offline-model"]);
    }

    const availableExact = createRouter(snapshot({
      config: { models: { quick: ["fixture/online-model"] }, default: "quick", strategy: "first", rules: [] },
      registry: {
        knownModels: [model("fixture", "online-model")],
        availableModels: [model("fixture", "online-model")],
      },
    }));
    const availableResult = await availableExact.resolve({ prompt: "request" });
    assert.equal(availableResult.status, "completed");
    if (availableResult.status === "completed") {
      assert.equal(availableResult.decision.selected, "fixture/online-model");
      assert.deepEqual(availableResult.knownUnavailableModels, []);
    }

    const fuzzy = createRouter(snapshot({
      config: { models: { quick: ["restricted"] }, default: "quick", strategy: "first", rules: [] },
      registry: {
        knownModels: [model("fixture", "restricted-model")],
        availableModels: [],
      },
    }));
    const fuzzyResult = await fuzzy.resolve({ prompt: "request" });
    assert.equal(fuzzyResult.status, "completed");
    if (fuzzyResult.status === "completed") assert.equal(fuzzyResult.decision.outcome, "unresolved");

    assert.throws(() => createRouter(snapshot({ registry: {
      knownModels: [model("fixture", "same", 0.2, 0.3, 32_000)],
      availableModels: [model("fixture", "same", 0.9, 0.8, 64_000)],
    } })), /Inconsistent router model metadata/);
  });

  it("keeps explicit fallback order, direct bindings, and inline tier overrides", async () => {
    const input = snapshot({
      config: {
        schemaVersion: 2,
        models: { quick: ["missing"], general: ["fixture/general-model"] },
        tierPolicies: { quick: { fallbackTiers: ["general"] } },
        default: "general",
        strategy: "first",
        rules: [{ pattern: "direct model", model: "fixture/general-model" }],
      },
    });
    const router = createRouter(input);
    const fallback = await router.resolve({ prompt: "quick please do task" });
    assert.equal(fallback.status, "completed");
    if (fallback.status === "completed") {
      assert.equal(fallback.decision.selected, "fixture/general-model");
      assert.deepEqual(fallback.decision.attempted?.map((pool) => pool.tier), ["quick", "general"]);
      assert.equal(fallback.decision.explicitBoundary, true);
    }
    const direct = await router.resolve({ prompt: "direct model" });
    assert.equal(direct.status, "completed");
    if (direct.status === "completed") assert.equal(direct.decision.selected, "fixture/general-model");
  });

  it("enforces a global routing scope and reports the exclusion without a selection", async () => {
    const quick = model("fixture", "quick-model");
    const router = createRouter(snapshot({
      config: {
        schemaVersion: 2,
        models: { quick: ["fixture/quick-model"] },
        default: "quick",
        strategy: "first",
        rules: [],
        routingScope: { providers: ["other"] },
      },
      registry: { knownModels: [quick], availableModels: [quick] },
    }));
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.outcome, "unresolved");
    assert.equal(result.decision.selected, undefined);
    assert.deepEqual(result.decision.requested?.candidates, [
      { model: "fixture/quick-model", status: "excluded", exclusion: "provider_not_allowed", scope: "global", exclusionEvidence: [{ code: "provider_not_allowed", source: "config_snapshot" }] },
    ]);
  });

  it("scopes a fallback with its own tier allowlist, not the requested tier's", async () => {
    const router = createRouter(snapshot({
      config: {
        schemaVersion: 2,
        models: { quick: ["fixture/quick-model"], general: ["fixture/general-model"] },
        tierPolicies: { quick: { fallbackTiers: ["general"] } },
        default: "general",
        strategy: "first",
        rules: [],
        routingScope: { providers: ["fixture", "other"], tiers: { quick: { providers: ["other"] } } },
      },
    }));
    const result = await router.resolve({ prompt: "quick please do task" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.selected, "fixture/general-model");
    assert.equal(result.decision.selectedTier, "general");
    assert.equal(result.decision.fallbackReason, "requested_tier_provider_excluded");
    assert.deepEqual(result.decision.attempted?.map((pool) => pool.tier), ["quick", "general"]);
    // The requested tier's own allowlist excludes its pool...
    assert.deepEqual(result.decision.attempted?.[0]?.candidates, [
      { model: "fixture/quick-model", status: "excluded", exclusion: "provider_not_allowed", scope: "tier", exclusionEvidence: [{ code: "provider_not_allowed", source: "config_snapshot" }] },
    ]);
    // ...but the fallback pool is scoped by the fallback tier alone, so it stays eligible.
    assert.deepEqual(result.decision.attempted?.[1]?.candidates, [
      { model: "fixture/general-model", status: "eligible" },
    ]);
  });

  it("allows a fallback that satisfies the global allowlist", async () => {
    const router = createRouter(snapshot({
      config: {
        schemaVersion: 2,
        models: { quick: ["fixture/missing"], general: ["fixture/general-model"] },
        tierPolicies: { quick: { fallbackTiers: ["general"] } },
        default: "general",
        strategy: "first",
        rules: [],
        routingScope: { providers: ["fixture"], tiers: { quick: { providers: ["fixture"] } } },
      },
    }));
    const result = await router.resolve({ prompt: "quick please do task" });
    assert.equal(result.status, "completed");
    if (result.status !== "completed") return;
    assert.equal(result.decision.selected, "fixture/general-model");
    assert.equal(result.decision.selectedTier, "general");
    assert.equal(result.decision.fallbackReason, "requested_tier_unavailable");
  });

  it("rejects an unsupported routing scope field at the snapshot boundary", () => {
    assert.throws(() => createRouter(snapshot({
      config: {
        ...snapshot().config,
        schemaVersion: 2,
        routingScope: { denylist: ["fixture"] },
      } as unknown as RouterSnapshot["config"],
    })), /Invalid router snapshot data/);
  });

  it("isolates an accepted routing scope from later mutation", async () => {
    const accepted = snapshot({
      config: {
        schemaVersion: 2,
        models: { quick: ["fixture/quick-model"] },
        default: "quick",
        strategy: "first",
        rules: [],
        routingScope: { providers: ["fixture"], tiers: { quick: { providers: ["fixture"] } } },
      },
    });
    const router = createRouter(accepted);
    accepted.config.routingScope!.providers![0] = "mutated";
    accepted.config.routingScope!.tiers!.quick.providers![0] = "mutated";
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(result.decision.selected, "fixture/quick-model");
  });

  it("excludes explicitly virtual entries", async () => {
    const router = createRouter(snapshot({
      config: { models: { quick: ["bifrost/auto", "fixture/virtual"] }, default: "quick", rules: [] },
      registry: {
        knownModels: [
          { ...model("bifrost", "auto"), virtual: true },
          { ...model("fixture", "virtual"), virtual: true },
        ],
        availableModels: [
          { ...model("bifrost", "auto"), virtual: true },
          { ...model("fixture", "virtual"), virtual: true },
        ],
      },
    }));
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(result.decision.outcome, "unresolved");
  });

  it("uses only the explicit virtual marker, not provider-specific model names", async () => {
    const router = createRouter(snapshot({
      config: { models: { quick: ["bifrost/auto"] }, default: "quick", rules: [] },
      registry: {
        knownModels: [model("bifrost", "auto")],
        availableModels: [model("bifrost", "auto")],
      },
    }));
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(result.decision.selected, "bifrost/auto");
  });

  it("uses only caller-provided prices and a per-resolution RNG", async () => {
    const router = createRouter(snapshot({
      config: { models: { quick: ["fixture/a", "fixture/b"] }, default: "quick", strategy: "random", rules: [] },
      registry: {
        knownModels: [model("fixture", "a", 0.01, 0.02), model("fixture", "b", 0.03, 0.04)],
        availableModels: [model("fixture", "a", 0.01, 0.02), model("fixture", "b", 0.03, 0.04)],
      },
    }));
    const result = await router.resolve({ prompt: "request", random: () => 0.75 });
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(result.decision.selected, "fixture/b");
    assert.throws(() => createRouter(snapshot({ registry: {
      knownModels: [{ provider: "fixture", id: "missing-price", cost: {} as RouterModel["cost"], contextWindow: 16_000 }],
      availableModels: [],
    } })), /Invalid router model snapshot/);
  });

  it("captures the clock and factory options, and rejects unconfigured forced tiers", async () => {
    const mutableOptions = { random: () => 0.75 };
    const input = snapshot({
      config: { models: { quick: ["fixture/a", "fixture/b"] }, default: "quick", strategy: "random", rules: [] },
      registry: {
        knownModels: [model("fixture", "a"), model("fixture", "b")],
        availableModels: [model("fixture", "a"), model("fixture", "b")],
      },
      now: 200,
    });
    const router = createRouter(input, mutableOptions);
    Object.assign(input, { now: 20_000 });
    mutableOptions.random = () => 0;
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(result.decision.selected, "fixture/b");
    await assert.rejects(router.resolve({ prompt: "request", forcedTier: "fixture/a" }), /Forced tier is not configured/);
  });

  it("rejects unknown transport fields and isolates accepted snapshots from later mutation", async () => {
    const transportSecret = "PRIVATE_TRANSPORT_SENTINEL";
    const inputModel = { ...model("fixture", "quick-model"), api: "secret-api", baseUrl: transportSecret } as RouterModel;
    const input = snapshot({ registry: { knownModels: [inputModel], availableModels: [inputModel] } });
    assert.throws(() => createRouter(input), /Invalid router snapshot data/);
    assert.equal(JSON.stringify(input).includes(transportSecret), true);

    const accepted = snapshot();
    const router = createRouter(accepted);
    (accepted.config.models as Record<string, string[]>).quick[0] = "fixture/changed";
    (accepted.registry.knownModels[0]!.cost as { input: number }).input = 99;
    const result = await router.resolve({ prompt: "request" });
    const serialized = JSON.stringify(result);
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(result.decision.selected, "fixture/quick-model");
    assert.equal(serialized.includes("PRIVATE_TRANSPORT_SENTINEL"), false);
    assert.equal(serialized.includes("baseUrl"), false);
  });

  it("does not call an external classifier without both explicit grant and config enablement", async () => {
    let calls = 0;
    const port = { classify: async () => { calls += 1; return { tier: "quick", backend: "custom-reviewer" }; } };
    const router = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } }), { networkClassifier: port });
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    assert.equal(calls, 0);
  });

  it("bounds granted classifier prompts, preserves backend identity, and validates its tier", async () => {
    let observedPrompt = "";
    let observedCriteria: Record<string, unknown> = {};
    const port = {
      classify: async (input: { prompt: string; criteria: Record<string, unknown> }) => {
        observedPrompt = input.prompt;
        observedCriteria = input.criteria;
        return { tier: "quick", backend: "external.review.v2", model: "reviewer-4", confidence: 0.8 };
      },
    };
    const router = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } }), { networkClassifierGrant: true, networkClassifier: port });
    const result = await router.resolve({ prompt: "x".repeat(20_000) });
    assert.equal(observedPrompt.length, 16_384);
    assert.deepEqual(observedCriteria, {});
    assert.equal(result.status, "completed");
    if (result.status === "completed") {
      assert.equal(result.decision.classification.classifier?.backend, "external.review.v2");
      assert.equal(result.decision.classification.classifier?.model, "reviewer-4");
    }

    const invalid = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } }), { networkClassifierGrant: true, networkClassifier: {
      classify: async () => ({ tier: "unknown", backend: "external.review.v2" }),
    } });
    const fallback = await invalid.resolve({ prompt: "request" });
    assert.equal(fallback.status, "completed");
    if (fallback.status === "completed") assert.equal(fallback.decision.classification.source, "fallback");
  });

  it("passes only bounded configured criteria for requested tiers", async () => {
    const privateSentinel = "UNRELATED_PRIVATE_CRITERION_SENTINEL";
    let received: Record<string, unknown> = {};
    const router = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [],
      classifier: { enabled: true, criteria: {
        quick: { what: "Bounded work", examples: ["small edit"] },
        unrelated: privateSentinel,
      } },
    } }), { networkClassifierGrant: true, networkClassifier: {
      classify: async (input: { criteria: Record<string, unknown> }) => {
        received = input.criteria;
        return { tier: "quick", backend: "external.review" };
      },
    } });
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    assert.deepEqual(received, { quick: { what: "Bounded work", examples: ["small edit"] } });
    assert.equal(JSON.stringify(received).includes(privateSentinel), false);

    assert.throws(() => createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [],
      classifier: { enabled: true, criteria: { quick: {
        what: "Bounded", apiKey: "MUST_NOT_ESCAPE",
      } as unknown as { what: string } } },
    } }), { networkClassifierGrant: true, networkClassifier: { classify: async () => undefined } }), /Invalid router snapshot data/);
  });

  it("honors configured minimum confidence and fails closed when confidence is absent", async () => {
    const config = {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [],
      classifier: { enabled: true, minConfidence: 0.7 },
    };
    const low = await createRouter(snapshot({ config }), {
      networkClassifierGrant: true,
      networkClassifier: { classify: async () => ({ tier: "quick", backend: "external.review", confidence: 0.6 }) },
    }).resolve({ prompt: "request" });
    assert.equal(low.status, "completed");
    if (low.status === "completed") assert.equal(low.decision.classification.source, "fallback");

    const missing = await createRouter(snapshot({ config }), {
      networkClassifierGrant: true,
      networkClassifier: { classify: async () => ({ tier: "quick", backend: "external.review" }) },
    }).resolve({ prompt: "request" });
    assert.equal(missing.status, "completed");
    if (missing.status === "completed") assert.equal(missing.decision.classification.source, "fallback");
    for (const invalid of [Number.NaN, -0.1, 1.1, "0.8"]) {
      assert.throws(() => createRouter(snapshot({ config: {
        models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [],
        classifier: { minConfidence: invalid as number },
      } })), /Invalid router classifier minimum confidence/);
    }
  });

  it("forwards the configured total classifier budget into the shared pipeline", async () => {
    let classifierSignal: AbortSignal | undefined;
    const router = createRouter(snapshot({
      config: {
        models: { quick: ["fixture/quick-model"] },
        default: "quick",
        strategy: "first",
        rules: [],
        classifier: { enabled: true, totalTimeoutMs: 10 },
      },
    }), {
      networkClassifierGrant: true,
      classifierTimeoutMs: 1_000,
      networkClassifier: {
        classify: async (_input, signal) => {
          classifierSignal = signal;
          return await new Promise(() => {});
        },
      },
    });

    const result = await router.resolve({ prompt: "bounded request" });
    assert.equal(result.status, "completed");
    if (result.status === "completed") {
      assert.equal(result.decision.classificationOutcome, "deadline");
    }
    assert.equal(classifierSignal?.aborted, true);
  });

  it("accepts the configured classifier prompt cap in the offline snapshot and keeps unknown fields rejected", async () => {
    const router = createRouter(snapshot({
      config: {
        models: { quick: ["fixture/quick-model"] },
        default: "quick",
        strategy: "first",
        rules: [],
        classifier: { enabled: false, maxPromptChars: 100 },
      },
    }));
    const result = await router.resolve({ prompt: "offline bounded request" });
    assert.equal(result.status, "completed");
    assert.throws(
      () => createRouter(snapshot({
        config: {
          models: { quick: ["fixture/quick-model"] },
          default: "quick",
          strategy: "first",
          rules: [],
          classifier: { enabled: false, notASnapshotField: 1 } as never,
        },
      })),
      /Invalid router/,
      "unknown classifier snapshot fields stay rejected",
    );
    for (const maxPromptChars of [0, 32_769, "100"]) {
      assert.throws(
        () => createRouter(snapshot({
          config: {
            models: { quick: ["fixture/quick-model"] },
            default: "quick",
            strategy: "first",
            rules: [],
            classifier: { enabled: false, maxPromptChars: maxPromptChars as never },
          },
        })),
        /Invalid router/,
        `invalid cap ${String(maxPromptChars)} stays rejected even with classification off`,
      );
    }
  });

  it("bounds the network classifier prompt by the configured cap", async () => {
    const seen: string[] = [];
    const router = createRouter(snapshot({
      config: {
        models: { quick: ["fixture/quick-model"] },
        default: "quick",
        strategy: "first",
        rules: [],
        classifier: { enabled: true, maxPromptChars: 5 },
      },
    }), {
      networkClassifierGrant: true,
      networkClassifier: {
        classify: async (input) => {
          seen.push(input.prompt);
          return { tier: "quick", backend: "external.review" };
        },
      },
    });
    const result = await router.resolve({ prompt: "offline bounded request" });
    assert.equal(result.status, "completed");
    assert.deepEqual(seen, ["offli"], "the SDK classifier port receives only the configured cap prefix");
  });

  it("stops waiting on abort or deadline and never returns a late classifier route", async () => {
    let release: ((value: { tier: string; backend: string }) => void) | undefined;
    let called = false;
    const port = { classify: async () => {
      called = true;
      return await new Promise<{ tier: string; backend: string }>((resolve) => { release = resolve; });
    } };
    const router = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } }), { networkClassifierGrant: true, networkClassifier: port });
    const controller = new AbortController();
    const pending = router.resolve({ prompt: "request", signal: controller.signal });
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1_000;
      const check = () => {
        if (called) resolve();
        else if (Date.now() >= deadline) reject(new Error("classifier did not start"));
        else setTimeout(check, 1);
      };
      check();
    });
    controller.abort();
    const aborted = await pending;
    assert.deepEqual(aborted, { version: 1, status: "aborted", asOf: 1_000 });
    release?.({ tier: "quick", backend: "external.review.v2" });

    const deadlineRouter = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } }), { networkClassifierGrant: true, classifierTimeoutMs: 20, networkClassifier: port });
    const start = Date.now();
    const deadlineResult = await deadlineRouter.resolve({ prompt: "request" });
    assert.ok(Date.now() - start < 500);
    assert.equal(deadlineResult.status, "completed");
    if (deadlineResult.status === "completed") assert.equal(deadlineResult.decision.classification.source, "fallback");
  });

  it("captures request signal and RNG before awaiting an external classifier", async () => {
    let releaseAbort: ((value: { tier: string; backend: string }) => void) | undefined;
    let abortClassifierStarted = false;
    const abortRouter = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } }), { networkClassifierGrant: true, networkClassifier: {
      classify: async () => {
        abortClassifierStarted = true;
        return await new Promise<{ tier: string; backend: string }>((resolve) => { releaseAbort = resolve; });
      },
    } });
    const originalController = new AbortController();
    const replacementController = new AbortController();
    const mutableAbortRequest = { prompt: "request", signal: originalController.signal };
    const abortPending = abortRouter.resolve(mutableAbortRequest);
    await waitUntil(() => abortClassifierStarted);
    mutableAbortRequest.signal = replacementController.signal;
    originalController.abort();
    assert.deepEqual(await abortPending, { version: 1, status: "aborted", asOf: 1_000 });
    releaseAbort?.({ tier: "quick", backend: "external" });

    let releaseRng: ((value: { tier: string; backend: string }) => void) | undefined;
    let rngClassifierStarted = false;
    const rngRouter = createRouter(snapshot({
      config: {
        models: { quick: ["fixture/a", "fixture/b"] }, default: "quick", strategy: "random", rules: [],
        classifier: { enabled: true },
      },
      registry: {
        knownModels: [model("fixture", "a"), model("fixture", "b")],
        availableModels: [model("fixture", "a"), model("fixture", "b")],
      },
    }), { networkClassifierGrant: true, networkClassifier: {
      classify: async () => {
        rngClassifierStarted = true;
        return await new Promise<{ tier: string; backend: string }>((resolve) => { releaseRng = resolve; });
      },
    } });
    const mutableRngRequest = { prompt: "request", random: () => 0.75 };
    const rngPending = rngRouter.resolve(mutableRngRequest);
    await waitUntil(() => rngClassifierStarted);
    mutableRngRequest.random = () => 0;
    releaseRng?.({ tier: "quick", backend: "external" });
    const rngResult = await rngPending;
    assert.equal(rngResult.status, "completed");
    if (rngResult.status === "completed") assert.equal(rngResult.decision.selected, "fixture/b");
  });

  it("uses the captured forced tier for affinity origin when the request mutates during classification (CRUX-462-05)", async () => {
    const build = (registerRelease: (resolvePromise: (value: { tier: string; backend: string }) => void) => void, onStart: () => void) => createRouter(snapshot({
      config: {
        schemaVersion: 2,
        models: { quick: ["fixture/a", "fixture/b"], general: ["fixture/b"] },
        default: "quick",
        strategy: "first",
        rules: [],
        classifier: { enabled: true },
        affinity: { mode: "retain-within-tier" },
      },
      registry: {
        knownModels: [model("fixture", "a"), model("fixture", "b")],
        availableModels: [model("fixture", "a"), model("fixture", "b")],
      },
      affinity: {
        targetOrigin: "automatic",
        anchor: { modelKey: "fixture/b", provider: "fixture", lastSuccessfulDispatchAt: 500 },
      },
    }), { networkClassifierGrant: true, networkClassifier: {
      classify: async () => {
        onStart();
        return await new Promise<{ tier: string; backend: string }>((resolvePromise) => { registerRelease(resolvePromise); });
      },
    } });
    const run = async (mutate: boolean) => {
      let releaseClassifier!: (value: { tier: string; backend: string }) => void;
      let started = false;
      const pendingRouter = build((resolvePromise) => { releaseClassifier = resolvePromise; }, () => { started = true; });
      const request: { prompt: string; forcedTier?: string } = { prompt: "request" };
      const pending = pendingRouter.resolve(request);
      await waitUntil(() => started);
      if (mutate) request.forcedTier = "general";
      releaseClassifier({ tier: "quick", backend: "external" });
      return await pending;
    };
    const mutated = await run(true);
    const control = await run(false);
    assert.equal(mutated.status, "completed");
    assert.equal(control.status, "completed");
    if (mutated.status !== "completed" || control.status !== "completed") return;
    assert.deepEqual(mutated.decision.classification, control.decision.classification);
    assert.deepEqual(mutated.decision.affinity, control.decision.affinity);
    assert.equal(mutated.decision.selected, control.decision.selected);
    assert.equal(mutated.decision.affinity?.selection, "retained_anchor");
    assert.equal(mutated.decision.selected, "fixture/b");
  });

  it("returns an aborted result immediately when cancelled before classification", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await createRouter(snapshot()).resolve({ prompt: "request", signal: controller.signal });
    assert.deepEqual(result, { version: 1, status: "aborted", asOf: 1_000 });
  });

  it("evaluates explicit economic snapshots through the shared resolver without changing them", async () => {
    const policy = {
      mode: "policy" as const,
      scopes: { selected: { kind: "provider" as const, provider: "fixture" } },
      sources: [{ id: "manual", scopeRef: "selected", authority: "declared" as const }],
      admission: [{ id: "daily-reserve", scopeRef: "selected", windowId: "daily", reserveRatio: 0.2, unknown: "block" as const }],
    };
    const signal = {
      sourceId: "manual",
      scopeRef: "selected",
      billing: "subscription" as const,
      observedAt: 100,
      expiresAt: 10_000,
      revision: 1,
      windows: [{ id: "daily", period: { id: "day-1", sequence: 1 }, unit: "requests" as const, remaining: 10, limit: 100 }],
    };
    const { publishEconomicObservation, emptyEconomicSnapshot } = await import("../economic-signals.ts");
    const published = publishEconomicObservation(emptyEconomicSnapshot(), policy, signal);
    assert.equal(published.accepted, true);
    const economicSnapshot = published.snapshot;
    const before = JSON.stringify(economicSnapshot);
    const input = snapshot({
      now: 200,
      config: {
        schemaVersion: 2,
        models: { quick: ["fixture/quick-model"] },
        default: "quick",
        rules: [],
      },
      economic: { policy, snapshot: economicSnapshot },
    });
    const router = createRouter(input);
    Object.assign(input, { now: 20_000 });
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    if (result.status === "completed") {
      assert.equal(result.decision.outcome, "unresolved");
      assert.equal(result.decision.requested?.candidates[0]?.exclusion, "economic_reserve");
    }
    assert.equal(result.status === "completed" ? result.asOf : undefined, 200);
    assert.equal(JSON.stringify(economicSnapshot), before);
  });

  it("validates reliability snapshots before any classifier call and strips known legacy reason text", async () => {
    let calls = 0;
    const classifier = { classify: async () => { calls += 1; return { tier: "quick", backend: "external" }; } };
    const invalid = snapshot({ reliabilityState: { version: 1, models: {
      "fixture/quick-model": { failures: ["bad timestamp"] as unknown as number[] },
    } } });
    assert.throws(() => createRouter(invalid, { networkClassifierGrant: true, networkClassifier: classifier }), /Invalid router reliability snapshot/);
    assert.equal(calls, 0);

    const reason = "PRIVATE_RELIABILITY_REASON_SENTINEL";
    const router = createRouter(snapshot({
      config: { models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [] },
      reliabilityState: { version: 1, models: {
        "fixture/quick-model": { failures: [], lastFailureReason: reason },
      } },
    }));
    const result = await router.resolve({ prompt: "request" });
    assert.equal(JSON.stringify(result).includes(reason), false);
  });

  it("rejects v2 reliability lifecycle controls the resolve-only API cannot enforce", () => {
    const input = snapshot({ config: {
      ...snapshot().config,
      reliability: { stateVersion: 2, observations: { enabled: true } },
    } as unknown as RouterSnapshot["config"] });
    assert.throws(() => createRouter(input), /Unsupported router reliability controls/);
    assert.throws(() => createRouter(snapshot({ config: {
      ...snapshot().config,
      reliability: { retryOnAllowanceExhausted: true },
    } as unknown as RouterSnapshot["config"] })), /Unsupported router reliability controls/);

    let calls = 0;
    const allowanceConfig = {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [],
      classifier: { enabled: true },
      reliability: { cooldownOnAllowanceExhausted: false },
    } as unknown as RouterSnapshot["config"];
    assert.throws(() => createRouter(snapshot({ config: allowanceConfig }), {
      networkClassifierGrant: true,
      networkClassifier: { classify: async () => { calls += 1; return { tier: "quick", backend: "external" }; } },
    }), /Unsupported router reliability controls/);
    assert.equal(calls, 0);
  });

  it("rejects accessors, symbols, unknown fields, and nonplain snapshot records without invoking getters", () => {
    let calls = 0;
    let getterCalls = 0;
    const classifier = { classify: async () => { calls += 1; return { tier: "quick", backend: "external" }; } };
    const accessorClock = snapshot() as unknown as Record<string, unknown>;
    Object.defineProperty(accessorClock, "now", { enumerable: true, get: () => { getterCalls += 1; return 1_000; } });
    assert.throws(() => createRouter(accessorClock as unknown as RouterSnapshot, {
      networkClassifierGrant: true, networkClassifier: classifier,
    }), /Invalid router snapshot data/);
    assert.equal(getterCalls, 0);
    assert.equal(calls, 0);

    const symbolic = snapshot() as RouterSnapshot & { [secret: symbol]: string };
    symbolic[Symbol("private")] = "PRIVATE_SYMBOL_SENTINEL";
    assert.throws(() => createRouter(symbolic), /Invalid router snapshot data/);

    const unknown = snapshot() as RouterSnapshot & { privateField: string };
    unknown.privateField = "PRIVATE_UNKNOWN_SENTINEL";
    assert.throws(() => createRouter(unknown), /Invalid router snapshot data/);

    const nonplain = snapshot({ config: Object.assign(Object.create({ inherited: true }), snapshot().config) as RouterSnapshot["config"] });
    assert.throws(() => createRouter(nonplain), /Invalid router snapshot data/);
  });

  it("rejects proxies before invoking their traps and rejects accessor-bearing classifier capabilities", () => {
    let traps = 0;
    let calls = 0;
    const proxy = new Proxy(snapshot(), {
      ownKeys: () => { traps += 1; return []; },
      getPrototypeOf: () => { traps += 1; return Object.prototype; },
      getOwnPropertyDescriptor: () => { traps += 1; return undefined; },
    });
    assert.throws(() => createRouter(proxy, {
      networkClassifierGrant: true,
      networkClassifier: { classify: async () => { calls += 1; return undefined; } },
    }), /Invalid router snapshot data/);
    assert.equal(traps, 0);
    assert.equal(calls, 0);

    const revoked = Proxy.revocable(snapshot(), {});
    revoked.revoke();
    assert.throws(() => createRouter(revoked.proxy), /Invalid router snapshot data/);

    let getterCalls = 0;
    const port = Object.defineProperty({}, "classify", {
      enumerable: true,
      get: () => { getterCalls += 1; return async () => undefined; },
    });
    assert.throws(() => createRouter(snapshot(), {
      networkClassifierGrant: true, networkClassifier: port as unknown as RouterOptions["networkClassifier"],
    }), /Invalid router options/);
    assert.equal(getterCalls, 0);
  });

  it("rejects out-of-range array properties without invoking accessors or classifier ports", () => {
    let getterCalls = 0;
    let classifierCalls = 0;
    const input = snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } });
    Object.defineProperty(input.registry.knownModels, "4294967295", {
      get: () => { getterCalls += 1; return model("fixture", "unexpected"); },
    });
    assert.throws(() => createRouter(input, {
      networkClassifierGrant: true,
      networkClassifier: { classify: async () => { classifierCalls += 1; return undefined; } },
    }), /Invalid router snapshot data/);
    assert.equal(getterCalls, 0);
    assert.equal(classifierCalls, 0);
  });

  it("accepts a class-based classifier port through its inherited data method", async () => {
    class ClassifierPort {
      calls = 0;
      async classify() {
        this.calls += 1;
        return { tier: "quick", backend: "class-port" };
      }
    }
    const port = new ClassifierPort();
    const router = createRouter(snapshot({ config: {
      models: { quick: ["fixture/quick-model"] }, default: "quick", rules: [], classifier: { enabled: true },
    } }), { networkClassifierGrant: true, networkClassifier: port });
    const result = await router.resolve({ prompt: "request" });
    assert.equal(result.status, "completed");
    assert.equal(port.calls, 1);
    if (result.status === "completed") assert.equal(result.decision.classification.classifier?.backend, "class-port");
  });

  it("captures data descriptors once so inconsistent getters cannot change a validated route", async () => {
    let getterCalls = 0;
    const input = snapshot();
    const targetConfig = input.config as unknown as Record<string, unknown>;
    Object.defineProperty(targetConfig, "default", {
      enumerable: true,
      configurable: true,
      get: () => { getterCalls += 1; return getterCalls === 1 ? "quick" : "untrusted-tier"; },
    });
    assert.throws(() => createRouter(input), /Invalid router snapshot data/);
    assert.equal(getterCalls, 0);
  });

  it("does not append pipeline debug events while the main process logger is enabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bifrost-router-debug-"));
    const logPath = join(directory, "debug.jsonl");
    const waitForStartup = async (): Promise<string> => {
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline) {
        try {
          const contents = await readFile(logPath, "utf8");
          if (contents.includes('"event":"startup"')) return contents;
        } catch { /* initial async flush has not created the log yet */ }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("debug startup event was not flushed");
    };
    setupDebug({ enabled: true, path: logPath }, directory);
    debug("router-test", "startup");
    const baseline = await waitForStartup();
    let classifierCalls = 0;
    try {
      const input = snapshot({ config: {
        models: { quick: ["fixture/quick-model"] }, default: "quick",
        rules: [{ pattern: "local task", model: "quick" }],
        classifier: { enabled: true },
      } });
      const router = createRouter(input, {
        networkClassifierGrant: true,
        networkClassifier: {
          classify: async () => {
            classifierCalls += 1;
            return { tier: "quick", backend: "external.fake" };
          },
        },
      });
      const local = await router.resolve({ prompt: "local task", forcedTier: "quick" });
      const classified = await router.resolve({ prompt: "ordinary task" });
      assert.equal(local.status, "completed");
      assert.equal(classified.status, "completed");
      assert.equal(classifierCalls, 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(await readFile(logPath, "utf8"), baseline);
    } finally {
      setupDebug({ enabled: false, path: logPath }, directory);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out waiting for test callback.");
}

it("D451 detached router rejects forged runtime provenance, stamps and conflict metadata", () => {
  const input = snapshot({ config: { ...snapshot().config, schemaVersion: 2 } });
  const policy = { mode: "observe" as const, scopes: { quota: { kind: "provider" as const, provider: "fixture" } },
    sources: [{ id: "manual", scopeRef: "quota", authority: "declared" as const }], admission: [] };
  const signal = { sourceId: "manual", scopeRef: "quota", billing: "unknown" as const, observedAt: 1, expiresAt: 2000, revision: 1,
    windows: [{ id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio" as const, remaining: 0.2 }] };
  const mark = { sourceId: "manual", scopeRef: "quota", windowId: "day", periodId: "p1", periodSequence: 1, revision: 1 };
  const plain = { revision: 1, signals: [signal], watermarks: [mark] };
  assert.doesNotThrow(() => createRouter({ ...input, economic: { policy, snapshot: plain } }));
  for (const forged of [
    { ...plain, signals: [{ ...signal, runtime: true }] },
    { ...plain, signals: [{ ...signal, windows: [{ ...signal.windows[0]!, stamp: { observedAt: 1, expiresAt: 2000, revision: 1 } }] }] },
    { ...plain, watermarks: [{ ...mark, conflictedUntil: 1500 }] },
  ]) assert.throws(() => createRouter({ ...input, economic: { policy, snapshot: forged } }), /Invalid router snapshot data/);
});
