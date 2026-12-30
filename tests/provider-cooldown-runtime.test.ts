import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import bifrostExtension from "../index.ts";
import { ReliabilityStore } from "../reliability-store.ts";
import { reliabilityPath } from "../reliability.ts";
import { ProviderCooldownStore, providerScopeModelKey } from "../provider-cooldowns.ts";
import { ReliabilityV2Store } from "../reliability-v2-store.ts";
import { createProviderCooldownStore, providerReliabilityPath, reliabilityV2Config } from "../runtime-reliability-v2.ts";
import { modelScopeKey } from "../reliability-v2.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { makeModel } from "./helpers.ts";

type Hook = (event: any, ctx: ExtensionContext) => Promise<unknown>;

const reliability = {
  enabled: true,
  cooldownMinutes: 1,
  allowanceCooldownScope: "provider",
  retryOnAllowanceExhausted: false,
} as const;

function pressurePolicy({ premium, relief }: { premium: string; relief: string }) {
  return {
    mode: "policy", scopes: { premium: { kind: "model", model: premium } },
    sources: [{ id: "manual", scopeRef: "premium", authority: "declared" }], admission: [],
    dimout: { tiers: { quick: { scopeRef: "premium", windowId: "week", alternatives: [relief] } } },
    observations: [{ sourceId: "manual", scopeRef: "premium", billing: "subscription", observedAt: Date.now() - 1,
      expiresAt: Date.now() + 60_000, revision: 1, windows: [{ id: "week", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.1 }] }],
  };
}

function pressureFixtureConfig(pressure: { premium: string; relief: string } | undefined, stateVersion2?: boolean) {
  if (pressure) return { schemaVersion: 2, economics: pressurePolicy(pressure), rules: [{ pattern: "pressure", model: "quick" }] };
  return stateVersion2 ? { schemaVersion: 2, rules: [] } : { rules: [] };
}

function seedHalfOpen(cwd: string, model: string | undefined, config: typeof reliability & { stateVersion?: 1 | 2 }) {
  if (!model || config.stateVersion === 2) return;
  const seed = new ReliabilityStore({ cwd, config });
  for (let attempt = 0; attempt < 8; attempt++) seed.recordFailure(model, "fixture", "fixture", Date.now() - 120_000);
  assert.equal(seed.getCircuitState(model).halfOpen, true);
}

function configuredModels(options: { configuredModels?: Model<Api>[]; models?: Model<Api>[] }): Model<Api>[] {
  return options.configuredModels ?? options.models ?? [makeModel("provider-a", "model-a")];
}

function writePhysicalContextConfig(agentDir: string, enabled: boolean): void {
  if (enabled) writeFileSync(join(agentDir, "bifrost.json"), JSON.stringify({ classifier: { backend: "typesafe", context: { enabled: true } } }));
}

function fixture(options: {
  models?: Model<Api>[];
  configuredModels?: Model<Api>[];
  defaultTier?: string;
  stateVersion2?: boolean;
  activeModel?: Model<Api>;
  setModelResult?: boolean;
  setModelWithoutChangingContext?: boolean;
  appendModelChangeOnSetModel?: boolean;
  appendThinkingChangeOnSetModel?: boolean;
  classifierEnabled?: boolean;
  physicalContext?: boolean;
  noReliability?: boolean;
  initialRuntimeState?: string;
  classifierModel?: Model<Api>;
  streamSimple?: (model: Model<Api>, request: unknown, options: any) => unknown;
  refresh?: () => Promise<unknown>;
  pressure?: { premium: string; relief: string };
} = {}) {
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-provider-runtime-"));
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const configuredReliability = options.stateVersion2
    ? { ...reliability, stateVersion: 2 as const }
    : reliability;
  const config = {
    ...pressureFixtureConfig(options.pressure, options.stateVersion2),
    enabled: true,
    ...(options.defaultTier === undefined ? {} : { default: options.defaultTier }),
    strategy: "first",
    classifier: {
      enabled: options.classifierEnabled ?? false,
      ...(options.classifierModel ? { backend: "prompt", model: `${options.classifierModel.provider}/${options.classifierModel.id}` } : {}),
    },
    models: { quick: configuredModels(options).map((model) => `${model.provider}/${model.id}`) },
    reliability: options.noReliability ? { enabled: false } : configuredReliability,
  };
  writeFileSync(join(cwd, "bifrost.json"), JSON.stringify(config));
  writePhysicalContextConfig(agentDir, options.physicalContext ?? false);
  if (options.initialRuntimeState !== undefined) writeFileSync(join(cwd, ".pi", "bifrost-state.json"), options.initialRuntimeState);
  process.chdir(cwd);
  process.env.PI_CODING_AGENT_DIR = agentDir;

  seedHalfOpen(cwd, options.pressure?.relief, configuredReliability);

  const inventory = [...(options.models ?? [makeModel("provider-a", "model-a")]), ...(options.classifierModel ? [options.classifierModel] : [])];
  const handlers = new Map<string, Hook>();
  const notices: string[] = [];
  let routeDefinition: VirtualModelDefinition | undefined;
  let configTool: any;
  let commandHandler: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
  let primary: ReturnType<typeof createContext>;
  function createContext(sessionId: string, activeModel: Model<Api>) {
    const branch: any[] = [];
    const sessionManager = { getHeader: () => ({ id: sessionId }), getBranch: () => branch };
    const ctx = {
      cwd,
      mode: "rpc",
      hasUI: false,
      signal: new AbortController().signal,
      model: activeModel,
      modelRegistry: {
        getAvailable: () => inventory,
        getAll: () => inventory,
        find: (provider: string, id: string) => inventory.find((model) => model.provider === provider && model.id === id),
        getProviderAuthStatus: () => ({ configured: false }),
        refresh: options.refresh ?? (async () => ({ refreshed: [], errors: new Map() })),
        ...(options.streamSimple ? { streamSimple: options.streamSimple } : {}),
      },
      sessionManager,
      ui: { notify: (message: string) => notices.push(message), setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {} },
    } as unknown as ExtensionContext;
    return { ctx, branch, sessionManager };
  }
  primary = createContext("provider-runtime-session-1", options.activeModel ?? inventory[0]!);
  if (options.stateVersion2) {
    (primary.ctx as { model: Model<Api> }).model = { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" } as Model<Api>;
  }
  const pi = {
    registerVirtualModel: (definition: VirtualModelDefinition) => { routeDefinition = definition; },
    registerTool: (tool: any) => { if (tool.name === "bifrost_config") configTool = tool; },
    registerCommand: (_name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => { commandHandler = opts.handler; },
    on: (event: string, handler: Hook) => { handlers.set(event, handler); return () => {}; },
    setModel: async (model: Model<Api>) => {
      if (options.setModelResult === false) return false;
      if (!options.setModelWithoutChangingContext) {
        (primary.ctx as { model: Model<Api> }).model = model;
        if (options.appendModelChangeOnSetModel) {
          const branch = primary.branch;
          const entry = {
            type: "model_change",
            id: `set-model-${branch.length}`,
            ...(branch.at(-1)?.id === undefined ? {} : { parentId: branch.at(-1)!.id }),
            provider: model.provider,
            modelId: model.id,
          };
          branch.push(entry);
          if (options.appendThinkingChangeOnSetModel) {
            (primary.ctx as { thinkingLevel: string }).thinkingLevel = "low";
            branch.push({
              type: "thinking_level_change",
              id: `set-thinking-${branch.length}`,
              parentId: entry.id,
              thinkingLevel: "low",
            });
          }
          await handlers.get("model_select")?.({ model, source: "set" }, primary.ctx);
        }
      }
      return true;
    },
  } as unknown as ExtensionAPI;
  bifrostExtension(pi);

  return {
    cwd,
    handlers,
    notices,
    primary,
    createContext,
    routeDefinition: () => routeDefinition,
    configTool: () => configTool,
    commandHandler: () => commandHandler,
    cleanup: () => {
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

async function initializeV2(h: ReturnType<typeof fixture>): Promise<void> {
  const handler = h.commandHandler();
  assert.ok(handler, "the extension must register the Bifrost command");
  await handler("reliability migrate --fresh", h.primary.ctx);
}

async function routeAuto(
  h: ReturnType<typeof fixture>,
  ctx: ReturnType<typeof fixture>["primary"],
  message: object,
  reason: "user" | "continuation" = "user",
  signal?: AbortSignal,
  previous?: { model: Model<Api> },
) {
  const route = h.routeDefinition()?.route as ((request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: Model<Api> }> ) | undefined;
  assert.ok(route, "the extension must register the Auto route");
  return route({ model: ctx.ctx.model, reason, thinkingLevel: "low", messages: [message], signal, ...(previous ? { previous } : {}) } as unknown as ModelRouteRequest, ctx.ctx);
}

function addUser(ctx: ReturnType<typeof fixture>["primary"], id: string, text: string) {
  const message = { role: "user", content: [{ type: "text", text }] };
  const entry = { type: "message", id, parentId: "root", timestamp: new Date().toISOString(), message };
  ctx.branch.push(entry);
  return { entry, message };
}

async function input(h: ReturnType<typeof fixture>, ctx: ReturnType<typeof fixture>["primary"], id: string, text: string) {
  addUser(ctx, id, text);
  return h.handlers.get("input")!({ text, source: "interactive", streamingBehavior: "steer" }, ctx.ctx);
}

async function turnEnd(
  h: ReturnType<typeof fixture>,
  ctx: ReturnType<typeof fixture>["primary"],
  userEntryId: string,
  model: Model<Api>,
  stopReason: "stop" | "error",
  errorMessage?: string,
) {
  const userEntry = ctx.branch.find((entry) => entry.type === "message" && entry.id === userEntryId);
  const message = {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason, ...(errorMessage === undefined ? {} : { errorMessage }), timestamp: Date.now(),
  };
  const messageEntryId = `${userEntryId}-assistant`;
  ctx.branch.push({ type: "message", id: messageEntryId, parentId: userEntry.id, timestamp: new Date().toISOString(), message });
  await h.handlers.get("turn_end")!({ messageEntryId, message, toolResults: [], toolResultEntryIds: [] }, ctx.ctx);
}

async function settleFailedTurn(h: ReturnType<typeof fixture>, ctx: ReturnType<typeof fixture>["primary"], userEntryId: string): Promise<void> {
  const entry = ctx.branch.find((item) => item.id === `${userEntryId}-assistant`);
  assert.ok(entry);
  await h.handlers.get("agent_before_settle")!({
    outcome: "error", entries: [],
    context: { contextEntries: [{ sourceEntry: entry, messages: [entry.message] }], pendingMessages: [] },
  }, ctx.ctx);
}

async function seedExpiredUsagePause(cwd: string, provider: string): Promise<void> {
  const seedTime = Date.now() - 120_000;
  const store = new ReliabilityV2Store({
    path: providerReliabilityPath(cwd),
    config: reliabilityV2Config(reliability),
    now: () => seedTime,
  });
  await new ProviderCooldownStore(store, 60_000).pauseUsage(provider, seedTime);
}

function scopeFromSidecar(cwd: string, kind: "usage" | "rate" | "trial", provider: string): any {
  const sidecar = JSON.parse(readFileSync(providerReliabilityPath(cwd), "utf8"));
  return sidecar.scopes[modelScopeKey(providerScopeModelKey(kind, provider))];
}

async function assertLateDimoutAbort(stateVersion2: boolean) {
  const premium = makeModel("provider-a", "premium");
  const relief = makeModel("provider-b", "relief");
  const auto = { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" } as Model<Api>;
  const h = fixture({ models: [premium, relief], activeModel: auto, defaultTier: "quick", stateVersion2,
    pressure: { premium: "provider-a/premium", relief: "provider-b/relief" } });
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { reached = resolve; });
  const cancel = new AbortController();
  const originalClaim = ProviderCooldownStore.prototype.claimTrial;
  const originalAdmit = ReliabilityV2Store.prototype.admit;
  let owned: { store: ReliabilityV2Store; id: string } | undefined;
  try {
    if (stateVersion2) await initializeV2(h);
    await seedExpiredUsagePause(h.cwd, relief.provider);
    await seedExpiredUsagePause(h.cwd, "foreign");
    const cooldowns = createProviderCooldownStore(h.cwd, reliability);
    const foreign = await cooldowns.claimTrial("foreign");
    assert.ok(foreign.allowed && foreign.claim);
    ReliabilityV2Store.prototype.admit = async function (...args) {
      const result = await originalAdmit.apply(this, args);
      if (args[0].modelKeys?.includes("provider-b/relief")) {
        assert.equal(result.status, "admitted");
        owned = { store: this, id: args[0].dispatchId };
      }
      return result;
    };
    ProviderCooldownStore.prototype.claimTrial = async function (...args) {
      const result = await originalClaim.apply(this, args);
      if (args[0] === relief.provider) { reached(); await gate; }
      return result;
    };
    await h.handlers.get("input")!({ text: "pressure request", source: "rpc" }, h.primary.ctx);
    const user = addUser(h.primary, "pressure-abort", "pressure request");
    const pending = routeAuto(h, h.primary, user.message, "user", cancel.signal);
    await Promise.race([started, pending.then(() => assert.fail("provider handoff preceded the owned admission barrier"))]);
    assert.equal(cooldowns.read(relief.provider).trialActive, true);
    cancel.abort();
    release();
    await assert.rejects(pending, /Dimout routing became stale/);
    assert.equal(cooldowns.read(relief.provider).trialActive, false, "owned provider claim was released");
    assert.equal(cooldowns.read("foreign").trialActive, true, "foreign provider claim was not released");
    if (stateVersion2) {
      assert.ok(owned);
      assert.equal(owned.store.readSnapshot().dispatches[owned.id]?.settledKind, "cancelled");
    }
    const next = addUser(h.primary, "unpressured", "ordinary request");
    assert.equal((await routeAuto(h, h.primary, next.message)).model, premium, "rejected relief cannot establish an affinity anchor");
  } finally {
    release();
    ProviderCooldownStore.prototype.claimTrial = originalClaim;
    ReliabilityV2Store.prototype.admit = originalAdmit;
    h.cleanup();
  }
}

describe("provider cooldowns through registered Pi runtime hooks", { concurrency: false }, () => {
  for (const invalid of ['{"enabled":"bad"}', '{"classifierEnabled":"bad"}']) {
    it(`preserves invalid runtime state through mode command and reload: ${invalid}`, async () => {
      const h = fixture({ defaultTier: "quick", classifierEnabled: true, initialRuntimeState: invalid });
      try {
        const path = join(h.cwd, ".pi", "bifrost-state.json");
        const inspect = async () => (await h.configTool().execute("test", { operation: "inspect" }, undefined, undefined, h.primary.ctx)).details.routing.classifier;
        assert.equal((await inspect()).enabled, false);
        await h.commandHandler()!("on", h.primary.ctx);
        assert.equal(readFileSync(path, "utf8"), invalid, "mode command must preserve invalid bytes");
        await h.commandHandler()!("reload", h.primary.ctx);
        const runtime = await inspect();
        assert.equal(runtime.enabled, false);
        assert.equal(runtime.source, "runtime-state-invalid");
        assert.equal(readFileSync(path, "utf8"), invalid);
      } finally { h.cleanup(); }
    });
  }
  it("rejects config apply when runtime state changes after check", async () => {
    const h = fixture({ defaultTier: "quick", classifierEnabled: true, initialRuntimeState: '{"classifierEnabled":false}' });
    try {
      const ctx = h.primary.ctx;
      (ctx as { hasUI: boolean }).hasUI = true;
      (ctx as { mode: string }).mode = "tui";
      const tool = h.configTool();
      const patch = { classifier: { enabled: true, backend: "prompt" } };
      const run = (params: object) => tool.execute("test", params, undefined, undefined, ctx);
      const checked = (await run({ operation: "check", patch })).details;
      assert.equal(checked.status, "ok");
      const source = join(h.cwd, ".pi", "bifrost.json");
      assert.equal(existsSync(source), false);
      writeFileSync(join(h.cwd, ".pi", "bifrost-state.json"), "{}");
      const result = (await run({ operation: "apply", patch, proposalDigest: checked.proposalDigest, ...checked.guards })).details;
      assert.equal(result.status, "stale");
      assert.equal(existsSync(source), false, "no project config was written");
      const refreshed = (await run({ operation: "check", patch })).details;
      assert.equal(refreshed.routingAfter.classifier.enabled, false, "loaded runtime remains paused");
      assert.equal(refreshed.routingAfter.classifier.projected.enabled, true, "projection reflects disk state used by reload");
    } finally { h.cleanup(); }
  });
  it("does not abort another session's pending classification when cache changes", async () => {
    const selected = makeModel("provider-a", "selected");
    const classifier = makeModel("provider-c", "classifier");
    let calls = 0;
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let pendingSignal: AbortSignal | undefined;
    const h = fixture({ models: [selected], defaultTier: "quick", noReliability: true, classifierEnabled: true, classifierModel: classifier,
      streamSimple: (_model, _request, options) => {
        const number = ++calls;
        if (number === 1) pendingSignal = options.signal;
        return { result: async () => { if (number === 1) { started(); await gate; } return { content: [{ type: "text", text: "quick" }] }; } };
      },
    });
    try {
      const auto = { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" } as Model<Api>;
      const a = h.createContext("pending-cache-a", auto);
      const b = h.createContext("pending-cache-b", auto);
      const pending = routeAuto(h, b, addUser(b, "pending", "pending unrelated unique task").message);
      await entered;
      await routeAuto(h, a, addUser(a, "writer", "different writer prompt").message);
      assert.equal(pendingSignal?.aborted, false);
      release();
      assert.equal((await pending).model, selected);
      assert.equal(calls, 2);
    } finally { release(); h.cleanup(); }
  });

  it("refreshes other session pipelines after a shared cache write", async () => {
    const selected = makeModel("provider-a", "selected");
    const classifier = makeModel("provider-c", "classifier");
    let calls = 0;
    const h = fixture({ models: [selected], defaultTier: "quick", noReliability: true, classifierEnabled: true, classifierModel: classifier,
      streamSimple: () => { calls++; return { result: async () => ({ content: [{ type: "text", text: "quick" }] }) }; },
    });
    try {
      const auto = { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" } as Model<Api>;
      const a = h.createContext("cache-a", auto);
      const b = h.createContext("cache-b", auto);
      await routeAuto(h, a, addUser(a, "a0", "initial distinct seed text").message);
      await routeAuto(h, b, addUser(b, "b1", "initial distinct seed text").message);
      assert.equal(calls, 1, "session B retains its pipeline after a cache hit");
      await routeAuto(h, a, addUser(a, "a1", "unique cache shared request").message);
      assert.equal(calls, 2);
      await routeAuto(h, b, addUser(b, "b2", "unique cache shared request").message);
      assert.equal(calls, 2, "second session should see freshly written cache");
    } finally { h.cleanup(); }
  });

  it("does not continue an unbounded physical turn after classifier opt-out", async () => {
    const selected = makeModel("provider-a", "selected");
    const classifier = makeModel("provider-c", "classifier");
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = fixture({ models: [selected], defaultTier: "quick", noReliability: true, classifierEnabled: true, classifierModel: classifier,
      streamSimple: () => ({ result: async () => { started(); await gate; return { content: [{ type: "text", text: "quick" }] }; } }),
    });
    try {
      const pending = input(h, h.primary, "unbounded-user", "ordinary task");
      await entered;
      await h.commandHandler()!("classifier off", h.primary.ctx);
      release();
      assert.equal((await pending as { action: string }).action, "handled");
    } finally { release(); h.cleanup(); }
  });
  for (const mode of ["auto-v1", "auto-v2", "physical"] as const) {
    it(`rejects classifier opt-out during ${mode} admission and releases ownership`, async () => {
      const selected = makeModel("provider-a", "selected");
      const active = makeModel("provider-b", "active");
      const classifier = makeModel("provider-c", "classifier");
      const h = fixture({ models: [selected], activeModel: active, defaultTier: "quick", stateVersion2: mode === "auto-v2",
        classifierEnabled: true, classifierModel: classifier,
        streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "quick" }] }) }),
      });
      const originalClaim = ProviderCooldownStore.prototype.claimTrial;
      const originalAdmit = ReliabilityV2Store.prototype.admit;
      let reached!: () => void;
      let release!: () => void;
      let admissionStore: { store: ReliabilityV2Store } | undefined;
      let dispatchId: string | undefined;
      const started = new Promise<void>((resolve) => { reached = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      try {
        if (mode === "auto-v2") await initializeV2(h);
        await seedExpiredUsagePause(h.cwd, selected.provider);
        if (mode === "auto-v2") {
          ReliabilityV2Store.prototype.admit = async function (...args) {
            const result = await originalAdmit.apply(this, args);
            if (args[0].modelKeys?.includes(`${selected.provider}/${selected.id}`)) {
              // Capture the exact runtime store: readSnapshot is disk-backed, so a
              // fresh instance would also work, but the owning instance is the faithful one.
              admissionStore = { store: this };
              dispatchId = args[0].dispatchId;
              assert.equal(result.status, "admitted");
              reached();
              await gate;
            }
            return result;
          };
        } else {
          ProviderCooldownStore.prototype.claimTrial = async function (...args) {
            const result = await originalClaim.apply(this, args);
            if (args[0] === selected.provider) { reached(); await gate; }
            return result;
          };
        }
        const pending = mode === "physical"
          ? input(h, h.primary, "claim-user", "route this request")
          : routeAuto(h, h.primary, addUser(h.primary, "claim-user", "route this request").message);
        await started;
        const providerStore = createProviderCooldownStore(h.cwd, reliability);
        if (mode !== "auto-v2") assert.equal(providerStore.read(selected.provider).trialActive, true, "real trial was acquired");
        await h.commandHandler()!("classifier off", h.primary.ctx);
        release();
        if (mode === "physical") {
          assert.equal((await pending as { action: string }).action, "handled");
          assert.equal(h.primary.ctx.model, active, "stale selection must not activate");
        } else {
          await assert.rejects(pending, /classifier settings changed/i);
        }
        assert.equal(providerStore.read(selected.provider).trialActive, false, "unused provider trial was released");
        if (mode === "auto-v2") {
          assert.ok(admissionStore && dispatchId);
          assert.equal(admissionStore.store.readSnapshot().dispatches[dispatchId]?.settledKind, "cancelled", "admitted receipt was settled");
        }
      } finally {
        release();
        ProviderCooldownStore.prototype.claimTrial = originalClaim;
        ReliabilityV2Store.prototype.admit = originalAdmit;
        h.cleanup();
      }
    });
  }
  it("releases its physical trial when classifier opt-out precedes final admission", async () => {
    const selected = makeModel("provider-a", "selected");
    const active = makeModel("provider-b", "active");
    const classifier = makeModel("provider-c", "classifier");
    const h = fixture({ models: [selected], activeModel: active, defaultTier: "quick", classifierEnabled: true, classifierModel: classifier,
      streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "quick" }] }) }),
    });
    try {
      await seedExpiredUsagePause(h.cwd, selected.provider);
      const store = createProviderCooldownStore(h.cwd, reliability);
      let sawOwnedTrial = false;
      const messages: string[] = [];
      let off: Promise<void> | undefined;
      (h.primary.ctx as { hasUI: boolean }).hasUI = true;
      (h.primary.ctx.ui as unknown as { theme: unknown }).theme = { fg: (_color: string, text: string) => text };
      h.primary.ctx.ui.notify = (message: string) => {
        messages.push(message);
        if (message.startsWith("Bifrost: quick →") && !off) {
          sawOwnedTrial = store.read(selected.provider).trialActive;
          off = h.commandHandler()!("classifier off", h.primary.ctx);
        }
      };
      const result = await input(h, h.primary, "handoff-user", "route this request");
      await off;
      assert.equal(sawOwnedTrial, true, `selected trial was owned before admission; result=${JSON.stringify(result)} messages=${JSON.stringify(messages)}`);
      assert.equal((result as { action: string }).action, "handled");
      assert.equal(store.read(selected.provider).trialActive, false, "rejected input releases its selected trial");
    } finally { h.cleanup(); }
  });

  it("rejects classifier opt-out during final physical provider admission", async () => {
    const selected = makeModel("provider-a", "selected");
    const active = makeModel("provider-b", "active");
    const classifier = makeModel("provider-c", "classifier");
    const h = fixture({ models: [selected], activeModel: active, defaultTier: "quick", classifierEnabled: true, classifierModel: classifier,
      streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "quick" }] }) }),
    });
    const originalClaim = ProviderCooldownStore.prototype.claimTrial;
    let reached!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let claims = 0;
    try {
      ProviderCooldownStore.prototype.claimTrial = async function (...args) {
        const result = await originalClaim.apply(this, args);
        if (args[0] === selected.provider && ++claims === 2) { reached(); await gate; }
        return result;
      };
      const pending = input(h, h.primary, "final-claim-user", "route this request");
      await started;
      await h.commandHandler()!("classifier off", h.primary.ctx);
      release();
      assert.equal((await pending as { action: string }).action, "handled");
      assert.equal(claims, 2, "final admission reached the second provider claim");
    } finally {
      release();
      ProviderCooldownStore.prototype.claimTrial = originalClaim;
      h.cleanup();
    }
  });

  it("rejects request abort after owned Auto V1 Dimout admission", () => assertLateDimoutAbort(false));
  it("rejects request abort after owned Auto V2 Dimout admission", () => assertLateDimoutAbort(true));

  for (const reload of [false, true]) it(`stale physical Dimout admission ${reload ? "preserves a new same-key trial after reload" : "releases only its own trial"}`, async () => {
    const premium = makeModel("provider-a", "premium");
    const relief = makeModel("provider-b", "relief");
    const reliefKey = "provider-b/relief";
    const h = fixture({ models: [premium, relief], activeModel: premium, defaultTier: "quick", pressure: { premium: "provider-a/premium", relief: reliefKey } });
    const cancel = new AbortController();
    Object.defineProperty(h.primary.ctx, "signal", { value: cancel.signal });
    const originalClaim = ProviderCooldownStore.prototype.claimTrial;
    let claims = 0;
    const state = () => JSON.parse(readFileSync(reliabilityPath(h.cwd), "utf8"));
    const originalTryTrial = ReliabilityStore.prototype.tryClaimTrial;
    let modelStore: { store: ReliabilityStore } | undefined;
    let reacquired = false;
    try {
      ReliabilityStore.prototype.tryClaimTrial = function (...args) {
        const result = originalTryTrial.apply(this, args);
        // Capture the exact runtime store: ReliabilityStore keeps state in memory and
        // physicalTrialRelease identity-guards against its record, so a fresh instance
        // would not prove the runtime store preserved the newer claim.
        if (args[0] === reliefKey && result.claimed) modelStore = { store: this };
        return result;
      };
      ProviderCooldownStore.prototype.claimTrial = async function (...args) {
        const result = await originalClaim.apply(this, args);
        if (args[0] === relief.provider && ++claims === 2) {
          assert.equal(state().models[reliefKey].trialActive, true, "the model trial must already be owned");
          if (reload) {
            await h.commandHandler()!("reload", h.primary.ctx);
            reacquired = modelStore?.store.tryClaimTrial(reliefKey).claimed === true;
          } else cancel.abort();
        }
        return result;
      };
      assert.deepEqual(await input(h, h.primary, "pressure-cancel", "pressure request"), { action: "handled" });
      assert.equal(claims, 2);
      assert.equal(reacquired, reload, "the newer claim must be acquired before old cleanup resumes");
      assert.equal(state().models[reliefKey].trialActive, reload, "old cleanup must release only its own model trial");
    } finally {
      ProviderCooldownStore.prototype.claimTrial = originalClaim;
      ReliabilityStore.prototype.tryClaimTrial = originalTryTrial;
      h.cleanup();
    }
  });

  it("routes the next physical prompt to another provider after a terminal usage failure", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({ models: [modelA, modelB], defaultTier: "quick" });
    try {
      const first = await input(h, h.primary, "usage-user", "quick first request");
      assert.equal(first && (first as { action: string }).action, "transform");
      await turnEnd(h, h.primary, "usage-user", modelA, "error", "The usage limit has been reached.");
      const usage = scopeFromSidecar(h.cwd, "usage", "provider-a");
      assert.ok(usage?.openUntil > Date.now(), "turn_end must persist a provider-scoped usage pause");

      await input(h, h.primary, "next-user", "quick next request");
      assert.equal((h.primary.ctx.model as Model<Api>).provider, "provider-b");
      assert.equal((h.primary.ctx.model as Model<Api>).id, "model-b");
    } finally { h.cleanup(); }
  });

  it("pauses a classifier provider only for an explicit subscription 403", async () => {
    const models = [
      makeModel("provider-a", "go"),
      makeModel("provider-a", "sibling"),
      makeModel("provider-b", "quick"),
    ];
    const classifierModel = makeModel("provider-a", "classifier");
    const h = fixture({
      models,
      defaultTier: "quick",
      classifierEnabled: true,
      classifierModel,
      streamSimple: (_model, _request, options) => {
        options.onResponse({ status: 403, headers: {} });
        return {
          result: async () => ({
            content: [],
            stopReason: "error",
            errorMessage: "Upstream request failed: An active OpenCode Go subscription is required to use Go",
          }),
        };
      },
    });
    try {
      const result = await input(h, h.primary, "classifier-subscription-user", "summarize this code");
      assert.equal((result as { action: string }).action, "continue");
      assert.equal((h.primary.ctx.model as Model<Api>).provider, "provider-b",
        "the terminal classifier denial must pause provider A before model selection");
      assert.ok(scopeFromSidecar(h.cwd, "usage", "provider-a")?.openUntil > Date.now(),
        "the configured provider ID must receive the usage pause");
    } finally { h.cleanup(); }
  });

  it("does not persist an earlier classifier 429 after an unrelated terminal network error", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({
      models: [modelA, makeModel("provider-b", "model-b")], defaultTier: "quick",
      classifierEnabled: true, classifierModel: makeModel("provider-a", "classifier"),
      streamSimple: (_model, _request, options) => {
        options.onResponse({ status: 429, headers: { "retry-after": "120" } });
        return { result: async () => ({ content: [], stopReason: "error", errorMessage: "network error" }) };
      },
    });
    try {
      await input(h, h.primary, "classifier-network-user", "summarize this code");
      assert.equal(existsSync(providerReliabilityPath(h.cwd)), false, "uncorrelated callback must not reach the writer");
      assert.equal(h.primary.ctx.model?.provider, "provider-a", "the healthy provider stays eligible");
    } finally { h.cleanup(); }
  });

  it("keeps a Codex classifier 429 short and drops its retry hint at the registered writer", async () => {
    const classifierModel = { ...makeModel("provider-a", "codex-classifier"), api: "openai-codex-responses" } as Model<Api>;
    const h = fixture({
      models: [makeModel("provider-a", "model-a"), makeModel("provider-b", "model-b")], defaultTier: "quick",
      classifierEnabled: true, classifierModel,
      streamSimple: (_model, _request, options) => {
        options.onResponse({ status: 429, headers: { "retry-after": "120" } });
        return { result: async () => ({ content: [], stopReason: "error", errorMessage: "HTTP 429 Too Many Requests" }) };
      },
    });
    try {
      const before = Date.now();
      await input(h, h.primary, "codex-rate-user", "summarize this code");
      const after = Date.now();
      const rate = scopeFromSidecar(h.cwd, "rate", "provider-a");
      assert.ok(rate?.openUntil > before, "qualified terminal 429 text must persist the existing short rate pause");
      assert.ok(rate.openUntil <= after + 6_000, "a callback retry hint must not become terminal transport authority");
      assert.equal(scopeFromSidecar(h.cwd, "usage", "provider-a"), undefined);
    } finally { h.cleanup(); }
  });

  it("does not write a provider pause after the runtime signal has been cancelled", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick" });
    try {
      await input(h, h.primary, "cancelled-user", "quick first request");
      const cancelled = new AbortController();
      cancelled.abort();
      (h.primary.ctx as { signal: AbortSignal }).signal = cancelled.signal;
      await turnEnd(h, h.primary, "cancelled-user", modelA, "error", "The usage limit has been reached.");
      await settleFailedTurn(h, h.primary, "cancelled-user");
      assert.equal(existsSync(providerReliabilityPath(h.cwd)), false);
    } finally { h.cleanup(); }
  });

  it("claims an expired pinned-provider pause, blocks a second session, and drains the original claim on shutdown", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick" });
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      await h.handlers.get("model_select")!({ model: modelA, source: "set" }, h.primary.ctx);
      const first = await input(h, h.primary, "pinned-user", "do this pinned request");
      assert.equal((first as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "pinned input should claim the expired provider pause before continuing");

      const second = h.createContext("provider-runtime-session-2", modelA);
      const blocked = await input(h, second, "second-user", "do another pinned request");
      assert.equal((blocked as { action: string }).action, "handled");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "a second session must leave the first session's persisted provider lease active");

      await h.handlers.get("session_shutdown")!({}, h.primary.ctx);
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "shutdown must release the trial through the store that owns the claim");
      const allowedAfterDrain = await input(h, second, "second-user-after-drain", "do the pinned request again");
      assert.equal((allowedAfterDrain as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease);
    } finally { h.cleanup(); }
  });

  it("releases a pinned provider claim exactly once when admission is cancelled after acquisition", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick" });
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    let releaseCalls = 0;
    let signalReads = 0;
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      await h.handlers.get("model_select")!({ model: modelA, source: "set" }, h.primary.ctx);
      Object.defineProperty(h.primary.ctx, "signal", {
        configurable: true,
        get: () => ({ get aborted() { return ++signalReads > 1; } }),
      });
      ProviderCooldownStore.prototype.releaseTrial = async function (...args) {
        releaseCalls += 1;
        return originalRelease.apply(this, args);
      };
      const result = await input(h, h.primary, "pinned-rejected-user", "pinned request cancelled at admission");
      assert.equal((result as { action: string }).action, "handled");
      assert.equal(releaseCalls, 1, "rejected pinned admission must release its acquired claim once");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "rejected pinned admission must not leave a pending provider lease");
    } finally {
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      h.cleanup();
    }
  });

  it("reload cleanup does not consume a trial acquired by a new session while cleanup is suspended", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({ models: [modelA, modelB], activeModel: modelA, defaultTier: "quick" });
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const timers: { timer: unknown; cleared: boolean }[] = [];
    globalThis.setInterval = ((callback: Parameters<typeof setInterval>[0], ms?: number) => {
      const entry = { timer: undefined as unknown, cleared: false };
      const timer = Object.assign({ unref: () => {} }, {});
      entry.timer = timer;
      timers.push(entry);
      void callback; void ms;
      return timer as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((timer?: ReturnType<typeof setInterval>) => {
      const entry = timers.find((candidate) => candidate.timer === timer);
      if (entry) entry.cleared = true;
    }) as typeof clearInterval;
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    // Count only releases reached through cleanupAllProviderTrials (the reload
    // sweep under test). onConfigInstalled also runs cleanupV2Receipts in the
    // same install, which calls releaseTrial for session A's receipt claim;
    // that is entry-time work, not the sweep consuming session B.
    let sweepReleaseCalls = 0;
    let releaseCalls = 0;
    let aReleaseDone = false;
    let reachedGate!: () => void;
    let openGate!: () => void;
    const gated = new Promise<void>((resolve) => { reachedGate = resolve; });
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      await seedExpiredUsagePause(h.cwd, "provider-b");
      await h.handlers.get("model_select")!({ model: modelA, source: "set" }, h.primary.ctx);
      const first = await input(h, h.primary, "cleanup-a-user", "pinned request for provider-a");
      assert.equal((first as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, "session A should own the provider-a trial");
      timers.splice(0, timers.length);

      // Suspend the reload cleanup inside session A's releaseTrial await.
      ProviderCooldownStore.prototype.releaseTrial = async function (...args) {
        releaseCalls += 1;
        const viaSweep = new Error().stack?.includes("cleanupAllProviderTrials") ?? false;
        if (viaSweep) sweepReleaseCalls += 1;
        if (viaSweep && sweepReleaseCalls === 1) { reachedGate(); await gate; }
        const result = await originalRelease.apply(this, args);
        if (viaSweep && sweepReleaseCalls === 1) aReleaseDone = true;
        return result;
      };
      await h.commandHandler()!("reload", h.primary.ctx);
      await gated;

      // While the old cleanup is suspended, session B acquires its own trial.
      // That registers a new session ref in providerTrialSessionRefs, which a
      // live iterator would visit when the old cleanup resumes.
      const second = h.createContext("provider-runtime-session-2", modelB);
      await h.handlers.get("model_select")!({ model: modelB, source: "set" }, second.ctx);
      const bTimersBefore = timers.length;
      const secondInput = await input(h, second, "cleanup-b-user", "pinned request for provider-b");
      assert.equal((secondInput as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease, "session B should own the provider-b trial");
      const bTimers = timers.slice(bTimersBefore);
      assert.ok(bTimers.length > 0, "session B trial should have a heartbeat timer");

      openGate();
      // Wait until A's release completes, then give any wrongly-continued loop
      // turns to reach session B (releaseCalls would become 2 under live iteration).
      for (let turn = 0; turn < 100 && !aReleaseDone; turn++) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(aReleaseDone, true, "session A release should complete after the gate opens");
      for (let turn = 0; turn < 50 && sweepReleaseCalls < 2; turn++) await new Promise((resolve) => setImmediate(resolve));

      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "the entry cleanup must release session A's trial");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease,
        "cleanup snapshot must not release session B's fresh trial");
      assert.equal(sweepReleaseCalls, 1, "the entry cleanup sweep must release only trials owned at entry");
      assert.ok(bTimers.every((entry) => !entry.cleared), "session B heartbeat must remain active");
    } finally {
      openGate();
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      h.cleanup();
    }
  });

  it("releases a cancelled physical half-open claim at agent_settled so another session can claim it", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick" });
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const fakeTimer = { unref: () => {} } as unknown as ReturnType<typeof setInterval>;
    let heartbeat: (() => void) | undefined;
    let heartbeatStopped = false;
    globalThis.setInterval = ((callback: Parameters<typeof setInterval>[0]) => {
      heartbeat = () => (callback as () => void)();
      return fakeTimer;
    }) as typeof setInterval;
    globalThis.clearInterval = ((timer?: ReturnType<typeof setInterval>) => {
      if (timer === fakeTimer) heartbeatStopped = true;
    }) as typeof clearInterval;
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      await h.handlers.get("model_select")!({ model: modelA, source: "set" }, h.primary.ctx);
      const first = await input(h, h.primary, "cancelled-user", "pinned request before cancellation");
      assert.equal((first as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "the physical request should own the expired pause trial before cancellation");
      assert.ok(heartbeat, "an active provider trial must have a renewal heartbeat");

      await h.handlers.get("agent_settled")!({}, h.primary.ctx);
      assert.equal(heartbeatStopped, true, "agent_settled must stop the trial renewal heartbeat");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "agent_settled without turn_end must release the cancelled trial");
      heartbeat?.();
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "a late heartbeat callback must not renew a released claim");

      const second = h.createContext("provider-runtime-session-after-cancel", modelA);
      const retried = await input(h, second, "after-cancel-user", "pinned request from another session");
      assert.equal((retried as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "the next session should acquire the released half-open provider claim");
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      h.cleanup();
    }
  });

  it("releases a provider lease acquired after its physical request lifecycle became stale", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick" });
    const originalClaim = ReliabilityV2Store.prototype.claimScopeTrial;
    let claimStored!: () => void;
    let allowClaimReturn!: () => void;
    const stored = new Promise<void>((resolve) => { claimStored = resolve; });
    const gate = new Promise<void>((resolve) => { allowClaimReturn = resolve; });
    ReliabilityV2Store.prototype.claimScopeTrial = async function (...args) {
      const result = await originalClaim.apply(this, args);
      claimStored();
      await gate;
      return result;
    };
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      const pendingInput = input(h, h.primary, "stale-claim-user", "quick delayed admission");
      await stored;
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "the half-open trial is persisted while admission is paused before return");
      await h.handlers.get("session_before_tree")!({}, h.primary.ctx);
      allowClaimReturn();
      const result = await pendingInput;
      assert.equal((result as { action: string }).action, "handled",
        "a stale physical request must not dispatch after the claim returns");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "the post-await lifecycle fence must release the claim it just acquired");
    } finally {
      allowClaimReturn();
      ReliabilityV2Store.prototype.claimScopeTrial = originalClaim;
      h.cleanup();
    }
  });

  it("holds an already-active physical recovery claim until turn_end settles it", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick" });
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      await input(h, h.primary, "active-user", "quick same active model");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "input selecting the already-active model must retain its half-open claim");

      await turnEnd(h, h.primary, "active-user", modelA, "stop");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined);
      assert.equal(scopeFromSidecar(h.cwd, "usage", "provider-a")?.openUntil, undefined,
        "successful generation must settle and clear the recovered usage pause");
    } finally { h.cleanup(); }
  });

  it("keeps provider admission after Pi records Bifrost's own model and thinking changes", async () => {
    for (const appendThinkingChangeOnSetModel of [false, true]) {
      const modelA = makeModel("provider-a", "model-a");
      const priorModel = makeModel("provider-prior", "prior-model");
      const h = fixture({
        models: [modelA],
        defaultTier: "quick",
        activeModel: priorModel,
        appendModelChangeOnSetModel: true,
        appendThinkingChangeOnSetModel,
      });
      try {
        await seedExpiredUsagePause(h.cwd, "provider-a");
        const result = await input(h, h.primary, `self-model-change-${appendThinkingChangeOnSetModel}`, "quick switch model");
        assert.ok(["continue", "transform"].includes((result as { action: string }).action),
          "Pi's exact model_change and optional thinking_level_change from Bifrost setModel should not stale the turn");
        assert.ok(h.primary.branch.some((entry) => entry.type === "model_change"),
          "the fixture mirrors Pi appending model_change before model_select");
        assert.equal(h.primary.branch.at(-1)?.type, appendThinkingChangeOnSetModel
          ? "thinking_level_change" : "model_change");
        assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
          "provider admission must retain the half-open lease for the activated model");
      } finally { h.cleanup(); }
    }
  });

  for (const cancellation of ["escape", "classifier off"] as const) it(`keeps the active same-model lease when borrowed admission is cancelled by ${cancellation}`, async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "", classifierEnabled: true, physicalContext: true });
    const originalRead = ProviderCooldownStore.prototype.read;
    const originalClaim = ProviderCooldownStore.prototype.claimTrial;
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    const originalFetch = globalThis.fetch;
    const previousApiKey = process.env.TYPESAFE_API_KEY;
    const terminalListeners = new Set<(data: string) => void>();
    let ownerClaim: object | undefined;
    let claimCalls = 0;
    let releaseCalls = 0;
    let reads = 0;
    let revoke: (() => void) | undefined;
    let revocation: Promise<void> | undefined;
    let revocationQueued = false;
    ProviderCooldownStore.prototype.claimTrial = async function (...args) {
      claimCalls++;
      const result = await originalClaim.apply(this, args);
      if (result.allowed && result.claim) ownerClaim = result.claim;
      return result;
    };
    ProviderCooldownStore.prototype.releaseTrial = async function (...args) {
      releaseCalls++;
      assert.equal(args[0], ownerClaim, "rejection must not release borrowed pending claim");
      return originalRelease.apply(this, args);
    };
    ProviderCooldownStore.prototype.read = function (...args) {
      const result = originalRead.apply(this, args);
      if (revoke && result.trialActive && terminalListeners.size && !revocationQueued) {
        revocationQueued = true;
        queueMicrotask(revoke);
      }
      reads++;
      return result;
    };
    process.env.TYPESAFE_API_KEY = "fixture-only";
    globalThis.fetch = async () => Response.json({
      model: "fixture-classifier",
      answers: { tier: { type: "choice", choice: "quick", confidence: 0, probabilities: { quick: 0 } } },
    });
    Object.assign(h.primary.ctx, { mode: "tui", hasUI: true, isIdle: () => false, hasPendingMessages: () => false });
    Object.assign(h.primary.ctx.ui, {
      setWidget: () => {},
      setEditorText: () => {},
      theme: { fg: (_color: string, text: string) => text },
      onTerminalInput: (listener: (data: string) => void) => {
        terminalListeners.add(listener);
        return () => terminalListeners.delete(listener);
      },
    });
    Object.assign(h.primary.sessionManager, { getLeafId: () => null, getEntry: () => undefined });
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      const ownerResult = await input(h, h.primary, "lease-owner-user", "quick active model request");
      assert.ok(["continue", "transform"].includes((ownerResult as { action: string }).action));
      const ownerLease = scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease;
      assert.ok(ownerLease && ownerClaim, "inline A must retain its acquired half-open provider claim");

      // Escape runs the outer context check; a generation change rejects the same borrowed claim inside fallback.
      revoke = cancellation === "escape"
        ? () => terminalListeners.forEach((listener) => listener("\x1b"))
        : () => { revocation = h.commandHandler()!("classifier off", h.primary.ctx); };
      const result = await input(h, h.primary, "borrowed-user", "no matching tier text");
      await revocation;
      assert.equal(revocationQueued, true, "revocation must occur during admission with A's pending claim");
      if (cancellation === "classifier off") {
        assert.ok(h.notices.some(notice => notice.includes("Classifier settings changed during routing")),
          "B must reject at the inner classifier-generation check after borrowing A's claim");
      }
      assert.ok(reads >= 3, "B must reach provider admission while A's pending claim exists");
      assert.equal((result as { action: string }).action, "handled", "cancelled B must reject before dispatch");
      assert.equal(claimCalls, 1, "B must return A's exact pending claim instead of acquiring another");
      assert.equal(releaseCalls, 0, "cancelled B must not release A's borrowed claim");
      assert.deepEqual(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, ownerLease,
        "rejecting B must preserve A's exact persisted lease");
    } finally {
      ProviderCooldownStore.prototype.read = originalRead;
      ProviderCooldownStore.prototype.claimTrial = originalClaim;
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      globalThis.fetch = originalFetch;
      if (previousApiKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = previousApiKey;
      h.cleanup();
    }
  });

  it("rejects physical admission borrowed before another turn starts release", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "", classifierEnabled: true, physicalContext: true });
    const originalRead = ProviderCooldownStore.prototype.read;
    const originalClaim = ProviderCooldownStore.prototype.claimTrial;
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    const originalFetch = globalThis.fetch;
    const previousApiKey = process.env.TYPESAFE_API_KEY;
    let ownerClaim: object | undefined;
    let claimCalls = 0;
    let releaseCalls = 0;
    let armRelease = false;
    let releaseQueued = false;
    let providerAdmissionReads = 0;
    let settling: Promise<unknown> | undefined;
    let signalReleaseHeld!: () => void;
    let resumeRelease!: () => void;
    const releaseHeld = new Promise<void>((resolve) => { signalReleaseHeld = resolve; });
    const releaseGate = new Promise<void>((resolve) => { resumeRelease = resolve; });
    ProviderCooldownStore.prototype.claimTrial = async function (...args) {
      const result = await originalClaim.apply(this, args);
      claimCalls++;
      if (result.allowed && result.claim && !ownerClaim) ownerClaim = result.claim;
      return result;
    };
    ProviderCooldownStore.prototype.read = function (...args) {
      const result = originalRead.apply(this, args);
      if (armRelease && new Error().stack?.includes("claimProviderDispatch") && ++providerAdmissionReads === 2) {
        releaseQueued = true;
        queueMicrotask(() => { settling = h.handlers.get("agent_settled")!({ aborted: true }, h.primary.ctx); });
      }
      return result;
    };
    ProviderCooldownStore.prototype.releaseTrial = async function (...args) {
      releaseCalls++;
      assert.equal(args[0], ownerClaim, "settlement must release exact owner claim");
      signalReleaseHeld();
      await releaseGate;
      return originalRelease.apply(this, args);
    };
    process.env.TYPESAFE_API_KEY = "fixture-only";
    globalThis.fetch = async () => Response.json({
      model: "fixture-classifier",
      answers: { tier: { type: "choice", choice: "quick", confidence: 0, probabilities: { quick: 0 } } },
    });
    Object.assign(h.primary.ctx, { mode: "tui", hasUI: true, isIdle: () => false, hasPendingMessages: () => false });
    Object.assign(h.primary.ctx.ui, { setWidget: () => {}, setEditorText: () => {}, theme: { fg: (_color: string, text: string) => text } });
    Object.assign(h.primary.sessionManager, { getLeafId: () => null, getEntry: () => undefined });
    try {
      await seedExpiredUsagePause(h.cwd, modelA.provider);
      const first = await input(h, h.primary, "physical-owner", "first physical input");
      assert.ok(["continue", "transform"].includes((first as { action: string }).action));
      assert.ok(ownerClaim, "first input owns half-open claim");
      armRelease = true;
      const borrowed = input(h, h.primary, "physical-borrower", "second physical input");
      await releaseHeld;
      assert.equal(releaseQueued, true, "settlement starts after borrower received claim but before input resumes");
      assert.equal((await borrowed as { action: string }).action, "handled", "borrower must reject before provider dispatch");
      assert.ok(h.notices.some((notice) => notice.includes("releasing") || notice.includes("became stale")), `physical admission reports stale claim: ${JSON.stringify(h.notices)}`);
      assert.equal(releaseCalls, 1, "only owner settlement releases claim");
      resumeRelease();
      assert.ok(settling);
      await settling;
      assert.equal(scopeFromSidecar(h.cwd, "trial", modelA.provider)?.lease, undefined);
      const recovered = await input(h, h.primary, "physical-after-release", "new admission after cleanup");
      assert.ok(["continue", "transform"].includes((recovered as { action: string }).action));
      assert.equal(claimCalls, 2, "recovery obtains fresh claim");
    } finally {
      resumeRelease();
      ProviderCooldownStore.prototype.read = originalRead;
      ProviderCooldownStore.prototype.claimTrial = originalClaim;
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      globalThis.fetch = originalFetch;
      if (previousApiKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = previousApiKey;
      h.cleanup();
    }
  });

  it("blocks an unclassified physical prompt when its active provider is paused", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA] });
    try {
      const cooldown = createProviderCooldownStore(h.cwd, reliability);
      await cooldown.pauseRate("provider-a", Date.now() + 60_000);
      const result = await input(h, h.primary, "unclassified-user", "text with no matching tier");
      assert.equal((result as { action: string }).action, "handled");
      assert.equal((h.primary.ctx.model as Model<Api>).id, "model-a");
    } finally { h.cleanup(); }
  });

  it("releases a cancelled no-route provider claim once after Escape during fallback admission", async () => {
    const activeModel = makeModel("provider-a", "model-a");
    const changedModel = makeModel("provider-b", "model-b");
    const h = fixture({ models: [], configuredModels: [activeModel], defaultTier: "quick", activeModel, classifierEnabled: true, physicalContext: true });
    const originalClaim = ProviderCooldownStore.prototype.claimTrial;
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    let signalClaimHeld!: () => void;
    let resumeClaim!: () => void;
    const claimHeld = new Promise<void>((resolve) => { signalClaimHeld = resolve; });
    const claimGate = new Promise<void>((resolve) => { resumeClaim = resolve; });
    let signalReleaseHeld!: () => void;
    let resumeRelease!: () => void;
    const releaseHeld = new Promise<void>((resolve) => { signalReleaseHeld = resolve; });
    const releaseGate = new Promise<void>((resolve) => { resumeRelease = resolve; });
    let claimCalls = 0;
    let releaseCalls = 0;
    const terminalListeners = new Set<(data: string) => void>();
    const installTui = (ctx: ExtensionContext): void => {
      Object.assign(ctx, { mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false });
      Object.assign(ctx.sessionManager, {
        getLeafId: () => ctx.sessionManager.getBranch().at(-1)?.id,
        getEntry: (id: string) => ctx.sessionManager.getBranch().find(entry => entry.id === id),
      });
      Object.assign(ctx.ui, {
        setWidget: () => {},
        theme: { fg: (_color: string, text: string) => text },
        onTerminalInput: (listener: (data: string) => void) => {
        terminalListeners.add(listener);
        return () => terminalListeners.delete(listener);
      } });
    };
    ProviderCooldownStore.prototype.claimTrial = async function (...args) {
      const result = await originalClaim.apply(this, args);
      if (++claimCalls === 1) {
        signalClaimHeld();
        await claimGate;
      }
      return result;
    };
    ProviderCooldownStore.prototype.releaseTrial = async function (...args) {
      if (++releaseCalls === 1) {
        signalReleaseHeld();
        await releaseGate;
      }
      return originalRelease.apply(this, args);
    };
    try {
      installTui(h.primary.ctx);
      await seedExpiredUsagePause(h.cwd, "provider-a");
      const cancelledInput = input(h, h.primary, "no-route-escape-user", "request with no configured candidate");
      await claimHeld;
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "legacy no-route fallback must hold provider trial during admission");
      assert.ok(terminalListeners.size > 0, "physical context must subscribe to terminal Escape");

      // Pi's ExtensionContext.model is mutable host state; emulate model change while hook is suspended.
      (h.primary.ctx as { model: Model<Api> }).model = changedModel;
      terminalListeners.forEach(listener => listener("\u001b"));
      resumeClaim();
      const releaseStarted = await Promise.race([
        releaseHeld.then(() => true),
        cancelledInput.then(() => false),
      ]);
      assert.equal(releaseStarted, true, "stale outer admission must find and release claim under original model key");

      await seedExpiredUsagePause(h.cwd, "provider-b");
      const next = h.createContext("no-route-escape-next-session", changedModel);
      installTui(next.ctx);
      const nextResult = await input(h, next, "no-route-next-user", "retry after Escape released claim");
      assert.equal((nextResult as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease,
        "next eligible attempt must acquire changed model provider trial");
      resumeRelease();

      const cancelled = await cancelledInput;
      assert.equal((cancelled as { action: string }).action, "handled", "Escape must reject before generation");
      assert.equal(releaseCalls, 1, "outer stale-input rejection must release exact inner claim once");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "cancelled fallback must not leave original provider lease or renewal owner behind");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease,
        "completion of old claim release must not release newer provider trial");
      assert.equal(claimCalls, 2, "next attempt should perform a fresh provider trial acquisition");
    } finally {
      resumeClaim();
      ProviderCooldownStore.prototype.claimTrial = originalClaim;
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      h.cleanup();
    }
  });

  it("revalidates borrowed Auto claim after settlement begins release", async () => {
    const activeModel = makeModel("provider-a", "model-a");
    const auto = { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" } as Model<Api>;
    const h = fixture({ models: [activeModel], defaultTier: "quick", activeModel: auto });
    const originalClaim = ProviderCooldownStore.prototype.claimTrial;
    const originalRead = ProviderCooldownStore.prototype.read;
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    let signalReleaseHeld!: () => void;
    let resumeRelease!: () => void;
    const releaseHeld = new Promise<void>((resolve) => { signalReleaseHeld = resolve; });
    const releaseGate = new Promise<void>((resolve) => { resumeRelease = resolve; });
    let claimCalls = 0;
    let releaseCalls = 0;
    let releaseQueued = false;
    let settling: Promise<void> | undefined;
    let firstEntryId: string | undefined;
    let armRelease = false;
    ProviderCooldownStore.prototype.claimTrial = async function (...args) {
      claimCalls++;
      return originalClaim.apply(this, args);
    };
    ProviderCooldownStore.prototype.read = function (...args) {
      const result = originalRead.apply(this, args);
      if (armRelease && !releaseQueued && new Error().stack?.includes("claimProviderDispatch")) {
        releaseQueued = true;
        queueMicrotask(() => { settling = turnEnd(h, h.primary, firstEntryId!, activeModel, "error", "controlled failure"); });
      }
      return result;
    };
    ProviderCooldownStore.prototype.releaseTrial = async function (...args) {
      if (++releaseCalls === 1) {
        signalReleaseHeld();
        await releaseGate;
      }
      return originalRelease.apply(this, args);
    };
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      const first = addUser(h.primary, "auto-first", "first route");
      firstEntryId = first.entry.id;
      assert.equal((await routeAuto(h, h.primary, first.message)).model, activeModel);
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, "first dispatch owns provider trial");
      armRelease = true;
      const next = addUser(h.primary, "auto-next", "same-session route borrows before release");
      const nextDispatch = routeAuto(h, h.primary, next.message, "continuation", undefined, { model: activeModel });
      await releaseHeld;
      assert.equal(releaseQueued, true, "settlement begins after borrowed admission returns but before dispatch resumes");
      await assert.rejects(nextDispatch, /became stale/,
        "same-session dispatch must reject after its borrowed claim starts releasing");
      resumeRelease();
      assert.ok(settling);
      await settling;
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined, "failed settlement releases first lease");
      const recovered = addUser(h.primary, "auto-recovered", "route after release completed");
      assert.equal((await routeAuto(h, h.primary, recovered.message)).model, activeModel,
        "fresh admission succeeds after release completes");
      assert.equal(claimCalls, 2, "recovery performs a new provider claim");
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, "recovery owns a new provider lease");
    } finally {
      resumeRelease();
      ProviderCooldownStore.prototype.claimTrial = originalClaim;
      ProviderCooldownStore.prototype.read = originalRead;
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      h.cleanup();
    }
  });

  it("preserves another input's provider lease during different-model admission", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({ models: [], configuredModels: [modelA], defaultTier: "quick", activeModel: modelB });
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    let providerAReleases = 0;
    let providerBReleases = 0;
    ProviderCooldownStore.prototype.releaseTrial = async function (claim) {
      if (claim.providerId === modelB.provider) {
        providerBReleases++;
        throw new Error("injected unused-provider release failure");
      }
      if (claim.providerId === modelA.provider) providerAReleases++;
      return originalRelease.call(this, claim);
    };
    try {
      await seedExpiredUsagePause(h.cwd, modelA.provider);
      await seedExpiredUsagePause(h.cwd, modelB.provider);
      const first = await input(h, h.primary, "keep-provider-b-claim", "no configured route for provider B");
      assert.equal((first as { action: string }).action, "continue");
      assert.ok(scopeFromSidecar(h.cwd, "trial", modelB.provider)?.lease);

      (h.primary.ctx as { model: Model<Api> }).model = modelA;
      const next = await input(h, h.primary, "next-provider-a-claim", "no configured route for provider A");
      assert.equal((next as { action: string }).action, "continue");
      assert.equal(providerBReleases, 0, "different-model admission must not release the prior input's claim");
      assert.equal(providerAReleases, 0, "the active model's accepted claim remains held for turn settlement");
      assert.ok(scopeFromSidecar(h.cwd, "trial", modelA.provider)?.lease,
        "accepted input retains the active model's trial");
      assert.ok(scopeFromSidecar(h.cwd, "trial", modelB.provider)?.lease,
        "admission of provider A must preserve provider B's unrelated owner lease");
    } finally {
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      h.cleanup();
    }
  });

  it("preserves another model owner's lease when different-model admission later goes stale", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({ models: [modelB, modelA], defaultTier: "quick", activeModel: modelB });
    const originalRead = ProviderCooldownStore.prototype.read;
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    let reads = 0;
    let releaseBoundaryReached!: () => void;
    const boundaryReached = new Promise<void>((resolve) => { releaseBoundaryReached = resolve; });
    const releasedProviders: string[] = [];
    ProviderCooldownStore.prototype.read = function (...args) {
      const result = originalRead.apply(this, args);
      if (++reads === 4) {
        releaseBoundaryReached();
        queueMicrotask(() => addUser(h.primary, "intervening-owner-boundary", "new work superseded B"));
      }
      return result;
    };
    ProviderCooldownStore.prototype.releaseTrial = async function (claim) {
      releasedProviders.push(claim.providerId);
      return originalRelease.call(this, claim);
    };
    try {
      await seedExpiredUsagePause(h.cwd, modelB.provider);
      await seedExpiredUsagePause(h.cwd, modelA.provider);
      const configPath = join(h.cwd, "bifrost.json");
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      config.rules = [{ pattern: "switch-to-provider-a", model: `${modelA.provider}/${modelA.id}` }];
      writeFileSync(configPath, JSON.stringify(config));
      await h.commandHandler()!("reload", h.primary.ctx);
      const ownerAction = await input(h, h.primary, "owner-provider-b", "quick keep provider B active");
      assert.ok(["continue", "transform"].includes((ownerAction as { action: string }).action));
      const ownerLease = scopeFromSidecar(h.cwd, "trial", modelB.provider)?.lease;
      assert.ok(ownerLease, "input A must retain its provider B lease");
      releasedProviders.length = 0;

      const stale = input(h, h.primary, "different-model-stale", "switch-to-provider-a");
      await boundaryReached;
      const result = await stale;
      assert.equal((result as { action: string }).action, "handled", "stale B must reject before dispatch");
      assert.equal(releasedProviders.includes(modelB.provider), false, "cleanup must not release A's unrelated model lease");
      assert.deepEqual(scopeFromSidecar(h.cwd, "trial", modelB.provider)?.lease, ownerLease,
        "B's unrelated provider B lease must survive stale provider A admission cleanup");
    } finally {
      ProviderCooldownStore.prototype.read = originalRead;
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      h.cleanup();
    }
  });

  it("blocks a selected candidate with a contended trial when the active fallback provider is paused", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({ models: [modelA, modelB], defaultTier: "quick", activeModel: modelB });
    try {
      const store = createProviderCooldownStore(h.cwd, reliability);
      await seedExpiredUsagePause(h.cwd, "provider-a");
      const existingClaim = await store.claimTrial("provider-a");
      assert.equal(existingClaim.allowed, true);
      assert.ok(existingClaim.claim);
      await store.pauseRate("provider-b", Date.now() + 60_000);
      const result = await input(h, h.primary, "contended-route-user", "quick request with no healthy provider");
      assert.equal((result as { action: string }).action, "handled");
      assert.equal((h.primary.ctx.model as Model<Api>).provider, "provider-b");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease?.dispatchId, existingClaim.claim.dispatchId,
        "the rejected input must not steal or replace provider A's existing trial");
    } finally { h.cleanup(); }
  });

  it("handles a failed setModel when the still-active provider is paused", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({ models: [modelA, modelB], defaultTier: "quick", activeModel: modelB, setModelResult: false });
    try {
      await createProviderCooldownStore(h.cwd, reliability).pauseRate("provider-b", Date.now() + 60_000);
      const result = await input(h, h.primary, "failed-switch-user", "quick request should try provider A");
      assert.equal((result as { action: string }).action, "handled",
        "a setModel failure must not continue the prompt on a paused active provider");
      assert.equal((h.primary.ctx.model as Model<Api>).provider, "provider-b");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "failed switching must release any provider A recovery claim before blocking");
    } finally { h.cleanup(); }
  });

  it("rejects stale input when a paused provider is manually pinned during registry refresh", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    let signalRefreshStarted!: () => void;
    let releaseRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { signalRefreshStarted = resolve; });
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const h = fixture({
      models: [modelA, modelB],
      defaultTier: "quick",
      classifierEnabled: true,
      refresh: async () => {
        signalRefreshStarted();
        await refreshGate;
        return { refreshed: [], errors: new Map() };
      },
    });
    try {
      await createProviderCooldownStore(h.cwd, reliability).pauseRate("provider-b", Date.now() + 60_000);
      const pendingInput = input(h, h.primary, "pin-during-refresh-user", "quick request during registry refresh");
      await refreshStarted;
      (h.primary.ctx as { model: Model<Api> }).model = modelB;
      await h.handlers.get("model_select")!({ model: modelB, source: "set" }, h.primary.ctx);
      releaseRefresh();
      const result = await pendingInput;
      assert.equal((result as { action: string }).action, "handled",
        "the stale route must stop after a manual pin to a paused provider");
      assert.equal((h.primary.ctx.model as Model<Api>).provider, "provider-b");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease, undefined,
        "the stale input must not create a dispatch or recovery-trial lease");
    } finally {
      releaseRefresh();
      h.cleanup();
    }
  });

  it("preserves a new provider claim when a stale input finishes releasing its unused claim", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({
      // Keep A as the sole configured route so the stale input must acquire A's
      // half-open lease even if an earlier test left ambient route preferences.
      // B is still the actual active host model for the later unclassified turn.
      models: [modelA],
      defaultTier: "quick",
      activeModel: modelB,
      setModelWithoutChangingContext: true,
    });
    const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
    let signalReleaseStarted!: () => void;
    let resumeRelease!: () => void;
    const releaseStarted = new Promise<void>((resolve) => { signalReleaseStarted = resolve; });
    const releaseGate = new Promise<void>((resolve) => { resumeRelease = resolve; });
    let delayFirstRelease = true;
    ProviderCooldownStore.prototype.releaseTrial = async function (claim) {
      if (delayFirstRelease) {
        delayFirstRelease = false;
        signalReleaseStarted();
        await releaseGate;
      }
      return originalRelease.call(this, claim);
    };
    try {
      await seedExpiredUsagePause(h.cwd, "provider-a");
      await seedExpiredUsagePause(h.cwd, "provider-b");
      const staleInput = input(h, h.primary, "stale-unused-claim-user", "quick route to provider A");
      await releaseStarted;
      assert.ok(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease,
        "the selected provider A claim should be held while the wrapper releases it as unused");

      await h.handlers.get("session_before_tree")!({}, h.primary.ctx);
      h.primary.branch.splice(0, h.primary.branch.length);
      const next = await input(h, h.primary, "new-provider-b-user", "unclassified request on provider B");
      assert.equal((next as { action: string }).action, "continue");
      const newerClaim = scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease;
      assert.ok(newerClaim, "the new lifecycle should own provider B's expired-pause trial");

      resumeRelease();
      const rejected = await staleInput;
      assert.equal((rejected as { action: string }).action, "handled",
        "the stale pre-tree input must not continue after its unused claim release finishes");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-a")?.lease, undefined,
        "the exact old provider A claim must be released");
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease?.dispatchId, newerClaim?.dispatchId,
        "finishing cleanup of provider A must preserve the newer provider B claim");

      await h.handlers.get("session_shutdown")!({}, h.primary.ctx);
      assert.equal(scopeFromSidecar(h.cwd, "trial", "provider-b")?.lease, undefined,
        "the newer provider B claim must remain registered for normal shutdown cleanup");
    } finally {
      resumeRelease();
      ProviderCooldownStore.prototype.releaseTrial = originalRelease;
      h.cleanup();
    }
  });

  it("blocks later sibling routing after provider cooldown persistence fails", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const modelB = makeModel("provider-b", "model-b");
    const h = fixture({ models: [modelA, modelB], defaultTier: "quick" });
    try {
      await input(h, h.primary, "write-failure-user", "first request");
      const sidecarPath = providerReliabilityPath(h.cwd);
      assert.equal(existsSync(sidecarPath), false, "healthy provider admission should be read-only");
      mkdirSync(sidecarPath);
      await turnEnd(h, h.primary, "write-failure-user", modelA, "error", "HTTP 429 Too Many Requests");
      (h.primary.ctx as { hasUI: boolean }).hasUI = true;
      await settleFailedTurn(h, h.primary, "write-failure-user");
      assert.ok(h.notices.some((notice) => /could not save the inferred provider cooldown/i.test(notice)));

      const before = (h.primary.ctx.model as Model<Api>).provider;
      const blocked = await input(h, h.primary, "write-failure-next", "next request");
      assert.equal((blocked as { action: string }).action, "handled");
      assert.equal((h.primary.ctx.model as Model<Api>).provider, before,
        "an unconfirmed pause write must stop later routing instead of choosing a sibling");
    } finally { h.cleanup(); }
  });

  it("does not infer a provider status from a later line of an error message", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick" });
    try {
      await input(h, h.primary, "incidental-rate-user", "a normal request");
      await turnEnd(h, h.primary, "incidental-rate-user", modelA, "error", "other error\n429 Too Many Requests");
      await settleFailedTurn(h, h.primary, "incidental-rate-user");
      assert.equal(existsSync(providerReliabilityPath(h.cwd)), false, "only a leading 429-style status may pause the provider");
    } finally { h.cleanup(); }
  });

  it("persists generic HTTP 429 provider rate pauses with V2 observations disabled", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick", stateVersion2: true });
    try {
      await initializeV2(h);
      const { message } = addUser(h.primary, "v2-rate-user", "route a normal request");
      const routed = await routeAuto(h, h.primary, message);
      assert.equal(routed.model.provider, "provider-a");
      await turnEnd(h, h.primary, "v2-rate-user", modelA, "error", "HTTP 429 Too Many Requests");
      assert.equal(existsSync(providerReliabilityPath(h.cwd)), false, "a text-only status must wait for final settlement");
      await settleFailedTurn(h, h.primary, "v2-rate-user");
      const rate = scopeFromSidecar(h.cwd, "rate", "provider-a");
      assert.ok(rate?.openUntil > Date.now(), "V2 final settlement must persist an inferred provider rate pause");

      const config = JSON.parse(readFileSync(join(h.cwd, "bifrost.json"), "utf8"));
      assert.notEqual(config.reliability.observations?.enabled, true,
        "rate-limit enforcement must work with optional observations disabled by default");
    } finally { h.cleanup(); }
  });

  it("blocks an Auto continuation when an external provider pause arrives between requests", async () => {
    const modelA = makeModel("provider-a", "model-a");
    const h = fixture({ models: [modelA], defaultTier: "quick", stateVersion2: true });
    try {
      await initializeV2(h);
      const { message } = addUser(h.primary, "v2-continuation-user", "start a normal request");
      const routed = await routeAuto(h, h.primary, message);
      assert.equal(routed.model.provider, "provider-a");

      await createProviderCooldownStore(h.cwd, reliability).pauseRate("provider-a", Date.now() + 60_000);
      assert.ok(scopeFromSidecar(h.cwd, "rate", "provider-a")?.openUntil > Date.now(),
        "the external pause must be present in the shared provider sidecar before continuation");
      await assert.rejects(
        routeAuto(h, h.primary, message, "continuation"),
        /provider provider-a is paused|no healthy physical model|no eligible model/u,
        "the continuation must re-check provider admission after the external pause",
      );
    } finally { h.cleanup(); }
  });
});
