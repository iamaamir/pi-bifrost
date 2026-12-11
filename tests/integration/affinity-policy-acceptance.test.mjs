// G06 (P1) affinity policy acceptance: composed opt-out / retention matrix.
//
// Boundary: the pure route resolver (`resolveConfiguredTier`) is driven with
// declared config, reliability, anchor and RNG snapshots. The Auto adapter is
// additionally exercised through the real extension's registered route/inspect
// hooks for the branch-reset case. Expected selections come from the
// independent oracle below, never from production code.
//
// Controlled fault: the final case copies routing.ts into a private scratch
// tree and makes the retained-anchor lookup fall back to the *unfiltered*
// candidate list, so a hard-excluded anchor is retained. The named
// hard-exclusion assertion must turn RED. Committed sources stay untouched.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { makeCtx, makeModel } from "../helpers.ts";
import bifrostExtension from "../../index.ts";
import { resolveConfiguredTier } from "../../routing.ts";
import { buildRouteDecisionSummary } from "../../classification-pipeline.ts";
import { inspectDimoutConfig } from "../../modules/dimout/configuration.ts";
import { emptyEconomicSnapshot, publishEconomicEvidence } from "../../modules/economics/publication.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PRODUCTION_INDEX_SHA256 = createHash("sha256").update(readFileSync(join(ROOT, "index.ts"), "utf8")).digest("hex");
const SELECTION_CANDIDATES_GUARD = "const selectionCandidates = targetPool.selectionCandidates ?? targetPool.healthyCandidates;";
const SELECTION_CANDIDATES_MUTANT = "const selectionCandidates = targetPool.candidates ?? targetPool.selectionCandidates ?? targetPool.healthyCandidates;";

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// ── Independent affinity oracle ────────────────────────────────────────────
//
// Declared semantics, reimplemented without importing affinity.ts or routing.ts.
// `pool` is the ordered eligible pool; `randomValue` models one strategy draw.
function affinityOracle({ mode, origin = "automatic", pool, anchorKey, strategy, randomValue = 0 }) {
  const strategyWinner = pick(pool, strategy, randomValue);
  if (mode === "off" || origin !== "automatic" || pool.length === 0) {
    return { selection: "not_applicable", selected: strategyWinner, strategyWinner };
  }
  if (mode === "observe") return { selection: "strategy", selected: strategyWinner, strategyWinner };
  if (!anchorKey) return { selection: "no_anchor", selected: strategyWinner, strategyWinner };
  if (!pool.includes(anchorKey)) return { selection: "anchor_not_eligible", selected: strategyWinner, strategyWinner };
  if (strategyWinner !== anchorKey) return { selection: "retained_anchor", selected: anchorKey, strategyWinner };
  return { selection: "strategy", selected: anchorKey, strategyWinner };
}

function pick(pool, strategy, randomValue) {
  if (pool.length === 0) return undefined;
  return strategy === "random" ? pool[Math.floor(randomValue * pool.length)] : pool[0];
}

// ── Resolver snapshots ─────────────────────────────────────────────────────

function resolverContext(available) {
  return {
    modelRegistry: {
      getAvailable: () => available,
      find: (provider, id) => available.find((model) => model.provider === provider && model.id === id),
    },
  };
}

function resolverConfig({ mode = "retain-within-tier", models, strategy = "random" }) {
  return { schemaVersion: 2, models, default: "quick", strategy, affinity: { mode } };
}

function anchorFor(modelKey, at = 1_000) {
  return { modelKey, provider: modelKey.slice(0, modelKey.indexOf("/")), lastSuccessfulDispatchAt: at };
}

function openCircuitState(modelKey, now) {
  return { version: 1, models: { [modelKey]: { failures: [], openUntil: now + 600_000, trialActive: false } } };
}

function resolve(routing, { config, available, anchor, origin = "automatic", mode, randomValue = 0.9, reliabilityState, now = 1_000, tier = "quick", economic }) {
  const pool = available.map((model) => `${model.provider}/${model.id}`);
  const draws = [];
  const random = () => { draws.push(randomValue); return randomValue; };
  const affinity = {
    intrinsicOrigin: origin,
    effectiveMode: mode ?? config.affinity.mode,
    modeSource: "auto_default",
    ...(anchor ? { anchor } : {}),
  };
  const result = routing.resolveConfiguredTier(
    resolverContext(available), tier, config, reliabilityState, { enabled: true }, now, economic, random, affinity,
  );
  const resolution = result.resolution;
  const summary = buildRouteDecisionSummary(
    { kind: "classified", tier, source: "regex" },
    { resolution, options: result.options },
  );
  return { resolution, summary, draws, pool };
}

// ── Named assertion shared with the controlled fault ───────────────────────

function assertHardExcludedAnchor(routing, { available, now = 1_000 }) {
  const config = resolverConfig({ models: { quick: ["fixture/a", "fixture/b"] } });
  const { resolution, summary } = resolve(routing, {
    config,
    available,
    tier: "quick",
    anchor: anchorFor("fixture/a"),
    reliabilityState: openCircuitState("fixture/a", now),
    now,
    randomValue: 0.9,
  });
  const observation = resolution.affinityObservation;
  assert.equal(observation.selection, "anchor_not_eligible", "a hard-excluded anchor must not be retained");
  assert.equal(observation.selectedModel, "fixture/b", "the hard-excluded anchor must lose to the eligible strategy winner");
  assert.notEqual(resolution.selected && `${resolution.selected.provider}/${resolution.selected.id}`, "fixture/a");
  const candidate = summary.requested.candidates.find((entry) => entry.model === "fixture/a");
  assert.equal(candidate?.status, "excluded", "the anchor model must remain reported as hard-excluded");
  return { observation, summary };
}

// ── Named assertion shared with the retained-pool fault ────────────────────

function assertRetainedAnchorApplied(routing, { available, now = 1_000 }) {
  const config = resolverConfig({ mode: "sticky", models: { quick: ["fixture/a", "fixture/b"] } });
  const { resolution } = resolve(routing, {
    config,
    available,
    tier: "quick",
    anchor: anchorFor("fixture/a"),
    now,
    randomValue: 0.9,
  });
  const observation = resolution.affinityObservation;
  assert.equal(observation.selection, "retained_anchor");
  assert.equal(observation.selectedModel, "fixture/a");
  assert.equal(`${resolution.selected?.provider}/${resolution.selected?.id}`, "fixture/a");
  const attempted = resolution.attemptedTiers?.find((entry) => entry.resolution.selected)?.resolution ?? resolution.primary;
  assert.equal(`${attempted.selected?.provider}/${attempted.selected?.id}`, "fixture/a",
    "the retained anchor must replace the attempted pool's selected object");
  return { observation, resolution };
}

// ── Named assertions shared with the billing and Dimout pool faults ────────

function keyOf(model) {
  return model ? `${model.provider}/${model.id}` : undefined;
}

function assertBillingExcludedAnchor(routing, { available, now = 250 }) {
  const policy = {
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
  let snapshot = emptyEconomicSnapshot();
  for (const fact of [
    { sourceId: "metered-fact", scopeRef: "metered", billing: "metered" },
    { sourceId: "subscription-fact", scopeRef: "subscription", billing: "subscription" },
  ]) {
    const published = publishEconomicEvidence(snapshot, policy, { ...fact, observedAt: 100, expiresAt: 1_000, revision: 1, windows: [] });
    assert.equal(published.accepted, true);
    snapshot = published.snapshot;
  }
  const { resolution } = resolve(routing, {
    config: resolverConfig({ mode: "sticky", models: { quick: ["fixture/metered", "fixture/subscription"] } }),
    available,
    anchor: anchorFor("fixture/metered", 100),
    now,
    randomValue: 0.9,
    economic: { policy, snapshot },
  });
  assert.equal(resolution.affinityObservation.selection, "anchor_not_eligible", "a billing-excluded anchor must not be retained");
  assert.equal(keyOf(resolution.selected), "fixture/subscription");
  assert.deepEqual(resolution.primary.selectionCandidates?.map(keyOf), ["fixture/subscription"]);
}

function assertDimoutExcludedAnchor(routing, { available, now = 150 }) {
  const policy = {
    mode: "policy", admission: [],
    scopes: { premium: { kind: "model", model: "fixture/premium" } },
    sources: [{ id: "manual", scopeRef: "premium", authority: "declared" }],
  };
  const inspection = inspectDimoutConfig({ enabled: true, tiers: { quick: {
    scopeRef: "premium", windowId: "week", alternatives: ["fixture/second", "fixture/first"],
  } } }, policy);
  assert.equal(inspection.valid, true);
  const facts = publishEconomicEvidence(emptyEconomicSnapshot(), policy, {
    sourceId: "manual", scopeRef: "premium", billing: "subscription",
    observedAt: 100, expiresAt: 200, revision: 1,
    windows: [{ id: "week", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.25 }],
  });
  assert.equal(facts.accepted, true);
  const { resolution } = resolve(routing, {
    config: resolverConfig({ mode: "sticky", models: { quick: ["fixture/premium", "fixture/first", "fixture/second"] } }),
    available,
    anchor: anchorFor("fixture/premium", 100),
    now,
    randomValue: 0,
    economic: { policy, snapshot: facts.snapshot, dimout: inspection.policy, dimoutIntent: "automatic_classified_tier" },
  });
  assert.equal(resolution.primary.dimout?.status, "preferred");
  assert.equal(resolution.affinityObservation.selection, "anchor_not_eligible", "a Dimout-excluded anchor must not be retained");
  assert.deepEqual(resolution.primary.selectionCandidates?.map(keyOf), ["fixture/first", "fixture/second"]);
}

// ── Auto adapter harness (branch reset) ────────────────────────────────────

function makeAdapterHarness(config, available) {
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalRandom = Math.random;
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-affinity-adapter-"));
  const agentDir = join(cwd, "agent");
  const configDir = join(cwd, ".pi");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "bifrost.json"), JSON.stringify(config));
  process.chdir(cwd);
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const handlers = new Map();
  let routeDefinition, commandHandler;
  const selected = [];
  const branch = [];
  const autoModel = { ...makeModel("bifrost", "auto"), api: "pi-virtual" };
  const sessionManager = { getHeader: () => ({ id: "affinity-adapter" }), getBranch: () => branch };
  const ctx = {
    cwd, mode: "rpc", hasUI: false, model: autoModel, sessionManager,
    modelRegistry: {
      getAvailable: () => available,
      getAll: () => available,
      find: (provider, id) => available.find((model) => model.provider === provider && model.id === id),
      getProviderAuthStatus: () => ({ configured: false }),
      getModelsOfType: () => [], getModelOfType: () => undefined, getAvailableOfType: async () => [],
      refresh: async () => ({ refreshed: [], errors: [] }),
    },
    ui: {
      setWidget: () => {}, setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {},
      notify: () => {}, custom: async () => null, theme: { fg: (_c, text) => text },
    },
    thinkingLevel: "low",
  };
  const pi = {
    registerVirtualModel: (definition) => { routeDefinition = definition; },
    registerCommand: (_name, opts) => { commandHandler = opts.handler; },
    on: (event, handler) => { handlers.set(event, handler); return () => {}; },
    setModel: async (model) => { selected.push(`${model.provider}/${model.id}`); return true; },
  };
  bifrostExtension(pi);
  if (!routeDefinition?.route || !commandHandler) throw new Error("affinity adapter did not register required hooks");

  const inspect = async () => {
    const output = [];
    const originalError = console.error;
    console.error = (...values) => { output.push(values.map(String).join(" ")); };
    try {
      await commandHandler("inspect --json", ctx);
    } finally {
      console.error = originalError;
    }
    const marker = output.find((line) => line.startsWith("[bifrost-json] "));
    assert.ok(marker, `inspect returned no JSON summary: ${output.join("\n")}`);
    return JSON.parse(marker.slice("[bifrost-json] ".length));
  };
  return {
    ctx, inspect, selected, branch,
    async routeTurn({ userId, assistantId, text, randomValue }) {
      const userMessage = { role: "user", content: [{ type: "text", text }] };
      branch.push({ type: "message", id: userId, parentId: branch.at(-1)?.id ?? "root", timestamp: new Date().toISOString(), message: userMessage });
      Math.random = () => randomValue;
      const result = await routeDefinition.route({ model: autoModel, reason: "user", thinkingLevel: "low", messages: [userMessage] }, ctx);
      const model = `${result.model.provider}/${result.model.id}`;
      selected.push(model);
      const assistant = { role: "assistant", content: [], api: result.model.api, provider: result.model.provider, model: result.model.id, stopReason: "stop", timestamp: Date.now() };
      branch.push({ type: "message", id: assistantId, parentId: userId, timestamp: new Date().toISOString(), message: assistant });
      await handlers.get("turn_end")?.({ messageEntryId: assistantId, message: assistant }, ctx);
      await handlers.get("agent_settled")?.({}, ctx);
      return model;
    },
    async beforeTree() { await handlers.get("session_before_tree")?.({}, ctx); },
    restore: () => { Math.random = originalRandom; },
    cleanup: () => {
      Math.random = originalRandom;
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

// ── Isolated source copy (for the controlled fault) ────────────────────────

function createIsolatedCopy(prefix) {
  const scratch = mkdtempSync(join(tmpdir(), prefix));
  for (const entry of readdirSync(ROOT)) {
    if (["node_modules", "routing.ts"].includes(entry)) continue;
    symlinkSync(join(ROOT, entry), join(scratch, entry));
  }
  symlinkSync(join(ROOT, "node_modules"), join(scratch, "node_modules"));
  cpSync(join(ROOT, "routing.ts"), join(scratch, "routing.ts"));
  return scratch;
}

describe("G06 affinity policy acceptance", { timeout: 60_000 }, () => {
  const a = makeModel("fixture", "a");
  const b = makeModel("fixture", "b");

  it("retains an eligible same-tier anchor over the strategy winner", () => {
    const { resolution, draws } = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ models: { quick: ["fixture/a", "fixture/b"] } }),
      available: [a, b],
      anchor: anchorFor("fixture/a"),
      randomValue: 0.9,
    });
    const oracle = affinityOracle({ mode: "retain-within-tier", pool: ["fixture/a", "fixture/b"], anchorKey: "fixture/a", strategy: "random", randomValue: 0.9 });
    const observation = resolution.affinityObservation;
    assert.equal(observation.strategyWinner, oracle.strategyWinner);
    assert.equal(observation.selection, oracle.selection);
    assert.equal(observation.selectedModel, oracle.selected);
    assert.equal(`${resolution.selected.provider}/${resolution.selected.id}`, "fixture/a");
    assert.equal(`${resolution.primary.selected?.provider}/${resolution.primary.selected?.id}`, "fixture/a",
      "the attempted pool's selected object is updated with the retained anchor");
    assert.equal(draws.length, 1, "retention still consumes exactly one strategy draw");
  });

  it("applies one retention policy to sticky and its legacy alias", () => {
    const observations = ["sticky", "retain-within-tier"].map((mode) => resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ mode, models: { quick: ["fixture/a", "fixture/b"] } }),
      available: [a, b],
      anchor: anchorFor("fixture/a"),
      randomValue: 0.9,
    }).resolution.affinityObservation);
    assert.equal(observations[0]?.mode, "sticky");
    assert.equal(observations[1]?.mode, "retain-within-tier", "the authored legacy spelling stays visible");
    const { mode: _preferred, ...preferred } = observations[0];
    const { mode: _legacy, ...legacy } = observations[1];
    assert.deepEqual(preferred, legacy);
  });

  it("off and observe modes both follow the strategy RNG outcome unchanged", () => {
    const pool = ["fixture/a", "fixture/b"];
    const oracle = affinityOracle({ mode: "observe", pool, anchorKey: "fixture/a", strategy: "random", randomValue: 0.9 });
    const observed = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ mode: "observe", models: { quick: pool } }),
      available: [a, b],
      anchor: anchorFor("fixture/a"),
      mode: "observe",
      randomValue: 0.9,
    });
    const off = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ mode: "off", models: { quick: pool } }),
      available: [a, b],
      anchor: anchorFor("fixture/a"),
      mode: "off",
      randomValue: 0.9,
    });
    assert.equal(observed.resolution.affinityObservation.mode, "observe");
    assert.equal(observed.resolution.affinityObservation.selection, "strategy");
    assert.equal(off.resolution.affinityObservation.mode, "off");
    assert.equal(off.resolution.affinityObservation.selection, "not_applicable");
    assert.equal(observed.resolution.affinityObservation.selectedModel, oracle.selected, "observe mode must not retain the anchor");
    const observedModel = `${observed.resolution.selected.provider}/${observed.resolution.selected.id}`;
    const offModel = `${off.resolution.selected.provider}/${off.resolution.selected.id}`;
    assert.equal(observedModel, oracle.selected);
    assert.equal(offModel, oracle.selected);
    assert.equal(observedModel, offModel, "observe and off must agree on the strategy outcome");
    assert.deepEqual(observed.draws, off.draws, "observe mode must leave the RNG draw sequence unchanged");
  });

  it("does not retain a quick-tier anchor for another tier or explicit tier/model and pinned origins", () => {
    const c = makeModel("fixture", "c");
    const d = makeModel("fixture", "d");
    const otherTier = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ models: { quick: ["fixture/a", "fixture/b"], frontier: ["fixture/c", "fixture/d"] } }),
      available: [a, b, c, d],
      tier: "frontier",
      anchor: anchorFor("fixture/a"),
      randomValue: 0.9,
    });
    assert.equal(otherTier.resolution.affinityObservation.selection, "anchor_not_eligible");
    assert.equal(otherTier.resolution.affinityObservation.selectedModel, "fixture/d");
    const explicit = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ models: { quick: ["fixture/a", "fixture/b"] } }),
      available: [a, b],
      anchor: anchorFor("fixture/a"),
      origin: "explicit_tier",
      mode: "retain-within-tier",
      randomValue: 0.9,
    });
    assert.equal(explicit.resolution.affinityObservation.selection, "not_applicable");
    assert.equal(explicit.resolution.affinityObservation.selectedModel, "fixture/b");
    const explicitModel = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ models: { quick: ["fixture/a", "fixture/b"] } }),
      available: [a, b],
      anchor: anchorFor("fixture/a"),
      origin: "explicit_model",
      tier: "fixture/b",
      randomValue: 0.9,
    });
    assert.equal(explicitModel.resolution.affinityObservation.selection, "not_applicable");
    assert.equal(explicitModel.resolution.affinityObservation.selectedModel, "fixture/b");
    const pinned = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ models: { quick: ["fixture/a", "fixture/b"] } }),
      available: [a, b],
      anchor: anchorFor("fixture/a"),
      origin: "pinned",
      mode: "retain-within-tier",
      randomValue: 0.9,
    });
    assert.equal(pinned.resolution.affinityObservation.selection, "not_applicable");
  });

  it("hard-excludes an anchor that leaves the eligible pool", () => {
    const { observation, summary } = assertHardExcludedAnchor({ resolveConfiguredTier }, { available: [a, b] });
    assert.equal(observation.selection, "anchor_not_eligible");
    assert.deepEqual(summary.requested.candidates.find((entry) => entry.model === "fixture/a")?.exclusion, "open_circuit");
  });

  it("fails the named retained-pool assertion when the resolver skips the attempted-pool update", async () => {
    const pristineRouting = readFileSync(join(ROOT, "routing.ts"), "utf8");
    const pristineScratch = createIsolatedCopy("bifrost-g06-affinity-retained-pristine-");
    const mutantScratch = createIsolatedCopy("bifrost-g06-affinity-retained-mutant-");
    try {
      const pristineRoutingModule = await import(pathToFileURL(join(pristineScratch, "routing.ts")).href);
      assertRetainedAnchorApplied(pristineRoutingModule, { available: [a, b] });

      const assignment = "        resolution.selected = retainedModel;\n        targetPool.selected = retainedModel;";
      const mutantRouting = pristineRouting.replace(assignment, "        resolution.selected = retainedModel;");
      assert.notEqual(mutantRouting, pristineRouting, "the retained-pool assignment anchor must exist in routing.ts");
      writeFileSync(join(mutantScratch, "routing.ts"), mutantRouting);

      const mutantRoutingModule = await import(pathToFileURL(join(mutantScratch, "routing.ts")).href);
      assert.throws(
        () => assertRetainedAnchorApplied(mutantRoutingModule, { available: [a, b] }),
        (error) => error?.name === "AssertionError" && /attempted pool's selected object/.test(String(error.message)),
        "a skipped attempted-pool update must fail the named retained-pool assertion",
      );

      writeFileSync(join(mutantScratch, "routing.ts"), pristineRouting);
      assert.equal(readFileSync(join(mutantScratch, "routing.ts"), "utf8"), pristineRouting);
    } finally {
      rmSync(pristineScratch, { recursive: true, force: true });
      rmSync(mutantScratch, { recursive: true, force: true });
    }
    assert.equal(readFileSync(join(ROOT, "routing.ts"), "utf8"), pristineRouting);
  });

  it("preserves the strategy result when the anchor cannot be observed", () => {
    const ctx = makeCtx([makeModel("fixture", "a"), makeModel("fixture", "b")]);
    const anchor = { provider: "fixture", lastSuccessfulDispatchAt: 100 };
    Object.defineProperty(anchor, "modelKey", { get() { throw new Error("unreadable anchor"); } });
    let draws = 0;
    const result = resolveConfiguredTier(ctx, "quick", {
      models: { quick: ["fixture/a", "fixture/b"] },
      strategy: "random",
      affinity: { mode: "sticky" },
    }, undefined, undefined, 250, undefined, () => { draws += 1; return 0.9; }, {
      targetOrigin: "automatic",
      anchor,
    }).resolution;
    assert.equal(`${result.selected.provider}/${result.selected.id}`, "fixture/b", "observation failure keeps the strategy winner");
    assert.equal(result.affinityObservation?.status, "not_applicable");
    assert.equal(result.affinityObservation?.selection, "not_applicable");
    assert.equal(draws, 1, "the failed observation does not rerun the strategy");
  });

  it("fails the named billing-pool assertion when billing preference is bypassed", async () => {
    const pristineRouting = readFileSync(join(ROOT, "routing.ts"), "utf8");
    const pristineScratch = createIsolatedCopy("bifrost-g06-affinity-billing-pristine-");
    const mutantScratch = createIsolatedCopy("bifrost-g06-affinity-billing-mutant-");
    try {
      const pristineRoutingModule = await import(pathToFileURL(join(pristineScratch, "routing.ts")).href);
      assertBillingExcludedAnchor(pristineRoutingModule, { available: [
        makeModel("fixture", "metered"), makeModel("fixture", "subscription"),
      ] });
      const guard = "return { candidates: healthyCandidates.filter((candidate) => selectionKeys.has(modelKey(candidate))), billingPreference: projection };";
      const mutantRouting = pristineRouting.replace(guard, "return { candidates: healthyCandidates, billingPreference: projection };");
      assert.notEqual(mutantRouting, pristineRouting, "the billing-preference guard anchor must exist in routing.ts");
      writeFileSync(join(mutantScratch, "routing.ts"), mutantRouting);
      const mutantRoutingModule = await import(pathToFileURL(join(mutantScratch, "routing.ts")).href);
      assert.throws(
        () => assertBillingExcludedAnchor(mutantRoutingModule, { available: [
          makeModel("fixture", "metered"), makeModel("fixture", "subscription"),
        ] }),
        (error) => error?.name === "AssertionError" && /billing-excluded anchor must not be retained/.test(String(error.message)),
      );
      writeFileSync(join(mutantScratch, "routing.ts"), pristineRouting);
    } finally {
      rmSync(pristineScratch, { recursive: true, force: true });
      rmSync(mutantScratch, { recursive: true, force: true });
    }
  });

  it("fails the named Dimout-pool assertion when Dimout narrowing is bypassed", async () => {
    const pristineRouting = readFileSync(join(ROOT, "routing.ts"), "utf8");
    const pristineScratch = createIsolatedCopy("bifrost-g06-affinity-dimout-pristine-");
    const mutantScratch = createIsolatedCopy("bifrost-g06-affinity-dimout-mutant-");
    try {
      const available = [makeModel("fixture", "premium"), makeModel("fixture", "first"), makeModel("fixture", "second")];
      const pristineRoutingModule = await import(pathToFileURL(join(pristineScratch, "routing.ts")).href);
      assertDimoutExcludedAnchor(pristineRoutingModule, { available });
      const guard = "const selectionCandidates = subset ?? candidates;";
      const mutantRouting = pristineRouting.replace(guard, "const selectionCandidates = candidates;");
      assert.notEqual(mutantRouting, pristineRouting, "the Dimout subset guard anchor must exist in routing.ts");
      writeFileSync(join(mutantScratch, "routing.ts"), mutantRouting);
      const mutantRoutingModule = await import(pathToFileURL(join(mutantScratch, "routing.ts")).href);
      assert.throws(
        () => assertDimoutExcludedAnchor(mutantRoutingModule, { available }),
        (error) => error?.name === "AssertionError" && /Dimout-excluded anchor must not be retained/.test(String(error.message)),
      );
      writeFileSync(join(mutantScratch, "routing.ts"), pristineRouting);
    } finally {
      rmSync(pristineScratch, { recursive: true, force: true });
      rmSync(mutantScratch, { recursive: true, force: true });
    }
  });

  it("drops the anchor after a branch reset and falls back to strategy", () => {
    const { resolution } = resolve({ resolveConfiguredTier }, {
      config: resolverConfig({ models: { quick: ["fixture/a", "fixture/b"] } }),
      available: [a, b],
      mode: "retain-within-tier",
      randomValue: 0.9,
    });
    assert.equal(resolution.affinityObservation.status, "locality_unknown");
    assert.equal(resolution.affinityObservation.selection, "no_anchor");
    assert.equal(resolution.affinityObservation.selectedModel, "fixture/b");
  });

  it("resets the Auto adapter anchor on a branch change and then routes from strategy", async () => {
    const config = {
      schemaVersion: 2, enabled: true, default: "quick", strategy: "random",
      classifier: { enabled: false }, models: { quick: ["fixture/a", "fixture/b"] },
      affinity: { mode: "retain-within-tier" }, reliability: { stateVersion: 1 },
    };
    const harness = makeAdapterHarness(config, [a, b]);
    try {
      assert.equal(await harness.routeTurn({ userId: "u1", assistantId: "s1", text: "first", randomValue: 0 }), "fixture/a");
      const anchored = await harness.inspect();
      assert.equal(anchored.affinity?.status, "anchored");
      assert.equal(anchored.affinity?.anchor?.model, "fixture/a");
      await harness.beforeTree();
      const reset = await harness.inspect();
      assert.equal(reset.affinity?.status, "locality_unknown", "fork/reset must drop the proven anchor");
      assert.equal(await harness.routeTurn({ userId: "u2", assistantId: "s2", text: "after reset", randomValue: 0.9 }), "fixture/b",
        "a new branch must route from the strategy winner instead of the discarded anchor");
    } finally {
      harness.restore();
      harness.cleanup();
    }
  });

  it("fails the named hard-exclusion assertion under a hard-filter-bypass fault in an isolated copy", async () => {
    const pristineIndex = readFileSync(join(ROOT, "index.ts"), "utf8");
    const pristineRouting = readFileSync(join(ROOT, "routing.ts"), "utf8");
    assert.equal(sha256(pristineIndex), PRODUCTION_INDEX_SHA256, "must be unchanged since this test module loaded");
    const pristineScratch = createIsolatedCopy("bifrost-g06-affinity-pristine-");
    const mutantScratch = createIsolatedCopy("bifrost-g06-affinity-mutant-");
    try {
      // GREEN: the pristine copy must satisfy the same named assertion.
      const pristineRoutingModule = await import(pathToFileURL(join(pristineScratch, "routing.ts")).href);
      assertHardExcludedAnchor(pristineRoutingModule, { available: [a, b] });

      // MUTATE: retained-anchor lookup falls back to the unfiltered candidate list.
      const mutantRouting = pristineRouting.replace(SELECTION_CANDIDATES_GUARD, SELECTION_CANDIDATES_MUTANT);
      assert.notEqual(mutantRouting, pristineRouting, "the selectionCandidates guard anchor must exist in routing.ts");
      writeFileSync(join(mutantScratch, "routing.ts"), mutantRouting);
      assert.notEqual(sha256(mutantRouting), sha256(pristineRouting), "the mutant source must differ from the pristine source");

      // RED: a fresh module graph must fail the named assertion meaningfully.
      const mutantRoutingModule = await import(pathToFileURL(join(mutantScratch, "routing.ts")).href);
      assert.throws(
        () => assertHardExcludedAnchor(mutantRoutingModule, { available: [a, b] }),
        (error) => error?.name === "AssertionError" && /hard-excluded anchor must not be retained/.test(String(error.message)),
        "a bypassed hard filter must fail the named hard-exclusion assertion with an AssertionError, not a startup or syntax error",
      );

      // RESTORE: the mutant scratch copy returns to the pristine bytes.
      writeFileSync(join(mutantScratch, "routing.ts"), pristineRouting);
      assert.equal(sha256(readFileSync(join(mutantScratch, "routing.ts"), "utf8")), sha256(pristineRouting));
    } finally {
      rmSync(pristineScratch, { recursive: true, force: true });
      rmSync(mutantScratch, { recursive: true, force: true });
    }
    assert.equal(sha256(readFileSync(join(ROOT, "index.ts"), "utf8")), PRODUCTION_INDEX_SHA256, "the committed index.ts must be untouched");
    assert.equal(sha256(readFileSync(join(ROOT, "routing.ts"), "utf8")), sha256(pristineRouting));
  });
});
