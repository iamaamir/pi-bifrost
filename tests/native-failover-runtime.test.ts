import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, SessionMessageEntry, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import bifrostExtension from "../index.ts";
import { ReliabilityV2Store } from "../reliability-v2-store.ts";
import { createProviderCooldownStore, providerReliabilityPath, reliabilityV2Config, reliabilityV2Path } from "../runtime-reliability-v2.ts";
import { ProviderCooldownStore, providerScopeModelKey } from "../provider-cooldowns.ts";
import { modelScopeKey } from "../reliability-v2.ts";
import { reliabilityPath, type ReliabilityState } from "../reliability.ts";
import { reliabilitySourceFencePath } from "../reliability-v1-fence.ts";
import { ReliabilityStore } from "../reliability-store.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { errorMessage, makeModel, makeRegistry } from "./helpers.ts";

// Drive the actual registered adapter with an exact simulated Pi retry callback.
// The pinned-Pi integration suite separately establishes the host callback shape.
type NativeProjection = "exact" | "wrongOmission" | "partialOutput" | "compaction" | "toolHistory";

async function withNativeRetry(run: (fixture: NativeRetryFixture) => Promise<void>, stateVersion: 1 | 2 = 2, projection: NativeProjection = "exact", failureText = "temporary retryable failure", reserveExpiresAt?: number, failover?: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-native-runtime-"));
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi"));
  const a = makeModel("fixture-a", "failed");
  const b = makeModel("fixture-b", "healthy");
  const reliability = { stateVersion, failureThreshold: 3, failover, retryOnAllowanceExhausted: false } as const;
  const configPath = join(cwd, ".pi", "bifrost.json");
  const config = {
    ...(stateVersion === 2 ? { schemaVersion: 2 } : {}), enabled: true, default: "quick", strategy: "first",
    classifier: { enabled: false }, models: { quick: ["fixture-a/failed", "fixture-b/healthy"] }, reliability,
    ...(reserveExpiresAt === undefined ? {} : { economics: alternateReserve(reserveExpiresAt) }),
  };
  let notify: ExtensionContext["ui"]["notify"] | undefined;
  writeFileSync(configPath, JSON.stringify(config));
  const user = { role: "user", content: [{ type: "text", text: "native retry fixture" }] };
  const branch: SessionMessageEntry[] = [
    { type: "message", id: "user", parentId: "root", timestamp: new Date().toISOString(), message: user as never },
  ];
  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => Promise<unknown>>();
  let definition: VirtualModelDefinition | undefined;
  let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
  const abort = new AbortController();
  let queued = false;
  type PendingMode = "normal" | "throw" | "invalid" | "absent";
  let pendingMode: PendingMode = "normal";
  let sessionId = "native-fixture";
  const ctx = {
    cwd, mode: "rpc", get hasUI() { return notify !== undefined; }, signal: abort.signal,
    hasPendingMessages: () => {
      if (pendingMode === "throw") throw new Error("fixture queue observer failed");
      if (pendingMode === "invalid") return "unknown" as never;
      return queued;
    },
    model: { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" },
    modelRegistry: { ...makeRegistry([a, b]), refresh: async () => ({ refreshed: [], errors: [] }) },
    sessionManager: { getHeader: () => ({ id: sessionId }), getBranch: () => branch },
    ui: { notify: (...args: Parameters<ExtensionContext["ui"]["notify"]>) => notify?.(...args), setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {} },
  } as unknown as ExtensionContext;
  const pi = {
    registerVirtualModel: (value: VirtualModelDefinition) => { definition = value; },
    registerCommand: (_name: string, options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => { command = options.handler; },
    on: (event: string, handler: (event: never, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(event, handler); return () => {}; },
    setModel: async () => true,
  } as unknown as ExtensionAPI;
  try {
    process.chdir(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    bifrostExtension(pi);
    assert.ok(definition?.route && command);
    if (stateVersion === 2) await command("reliability migrate --fresh", ctx);
    await handlers.get("agent_start")?.({ type: "agent_start" } as never, ctx);
    await handlers.get("message_start")?.({ type: "message_start", message: user } as never, ctx);
    const route = definition.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: unknown }>;
    const request = { model: ctx.model, reason: "user", thinkingLevel: "low", messages: [user] } as unknown as ModelRouteRequest;
    assert.equal((await route(request, ctx)).model, a);
    const failed = errorMessage({ provider: a.provider, model: a.id, errorMessage: failureText,
      ...(projection === "partialOutput" ? { content: [{ type: "text", text: "partial output" }] } : {}),
    });
    if (projection === "compaction") branch.push({ type: "compaction", id: "compaction", parentId: "user" } as never);
    if (projection === "toolHistory") branch.push({ type: "message", id: "tool-result", parentId: "user", message: { role: "toolResult" } } as never);
    branch.push({ type: "message", id: "failure", parentId: "user", timestamp: new Date().toISOString(), message: failed });
    await handlers.get("turn_end")?.({ messageEntryId: "failure", message: failed, toolResults: [], toolResultEntryIds: [] } as never, ctx);
    // V1 records failed attempts through the host agent_end observer before native retry.
    await handlers.get("agent_end")?.({ messages: [user, failed] } as never, ctx);
    branch.push({ type: "context_edit", targetId: projection === "wrongOmission" ? "unrelated" : "failure", replacement: null } as never);
    const store = new ReliabilityV2Store({ path: reliabilityV2Path(cwd), config: reliabilityV2Config(reliability), requireInitialized: true });
    await run({
      b, store, cwd, abort, setNotify: callback => { notify = callback; }, queue: () => { queued = true; },
      faultPending: (mode: PendingMode) => {
        pendingMode = mode;
        if (mode === "absent") delete (ctx as Partial<typeof ctx>)["hasPendingMessages"];
      }, changeBranch: () => { branch.push({ type: "custom" } as never); },
      changeSession: () => { sessionId = "replacement-session"; },
      reload: async () => {
        writeFileSync(configPath, JSON.stringify({ ...config, strategy: "random" }));
        await command!("reload", ctx);
      },
      manualSelect: () => {
        (ctx as { model: typeof a }).model = a;
        return handlers.get("model_select")!({ model: a, source: "set" } as never, ctx);
      },
      settle: async () => { await handlers.get("agent_settled")?.({} as never, ctx); },
      retry: () => route({ ...request, reason: "retry", failed: { model: a, thinkingLevel: "low", message: failed } } as unknown as ModelRouteRequest, ctx),
    });
  } finally {
    try { await handlers.get("session_shutdown")?.({} as never, ctx); }
    finally {
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

function alternateReserve(expiresAt: number) {
  return {
    mode: "policy",
    scopes: { alternate: { kind: "model", model: "fixture-b/healthy" } },
    sources: [{ id: "manual", scopeRef: "alternate", authority: "declared" }],
    admission: [{ id: "daily", scopeRef: "alternate", windowId: "day", reserveRatio: 0.2, unknown: "block" }],
    observations: [{ sourceId: "manual", scopeRef: "alternate", billing: "metered", observedAt: Date.now() - 1, expiresAt,
      revision: 1, windows: [{ id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.8 }] }],
  };
}

interface NativeRetryFixture {
  setNotify: (notify: ExtensionContext["ui"]["notify"]) => void;
  b: ReturnType<typeof makeModel>;
  store: ReliabilityV2Store;
  cwd: string;
  changeSession: () => void;
  reload: () => Promise<void>;
  manualSelect: () => Promise<unknown>;
  settle: () => Promise<void>;
  abort: AbortController;
  queue: () => void;
  faultPending: (mode: "normal" | "throw" | "invalid" | "absent") => void;
  changeBranch: () => void;
  retry: () => Promise<{ model: unknown }>;
}

function receipts(store: ReliabilityV2Store) {
  return Object.values(store.readSnapshot().dispatches).map(receipt => [receipt.scopes[0]?.modelKey, receipt.settledKind]);
}

const settlementRejected = /failed dispatch settlement or routing authority could not be confirmed/;

for (const mode of [1, 2] as const) {
  test(`native V${mode} adapter stops if the required inferred rate pause cannot be saved`, async t => {
    await withNativeRetry(async ({ retry, store }) => {
      const fault = t.mock.method(ProviderCooldownStore.prototype, "pauseRate", async () => {
        throw new Error("fixture provider pause write failed");
      });
      await assert.rejects(retry, /provider pause or routing authority could not be confirmed/, "unconfirmed provider pause must prevent alternate admission");
      assert.equal(fault.mock.callCount(), 1);
      if (mode === 2) assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
    }, mode, "exact", "429 Too many requests");
  });
}

for (const mode of [1, 2] as const) {
  test(`native V${mode} adapter never selects B when queued work already invalidates authority`, async () => {
    await withNativeRetry(async ({ retry, queue, b, store }) => {
      queue();
      // Pi may retain its own sticky retry or reject the boundary; neither grants B.
      const result = await retry().then(route => route.model, () => undefined);
      assert.notEqual(result, b, "entry-time queued activity must not authorize B");
      if (mode === 2) assert.ok(receipts(store).every(([model]) => model === "fixture-a/failed"));
    }, mode);
  });
}

test("native adapter admits B only after fresh A settlement", async () => {
  await withNativeRetry(async ({ b, retry, store }) => {
    assert.equal((await retry()).model, b);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", undefined]]);
  });
});

test("native adapter rejects duplicate A settlement instead of admitting B", async t => {
  await withNativeRetry(async ({ retry, store }) => {
    const settle = ReliabilityV2Store.prototype.settle;
    t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
      assert.equal((await settle.call(this, request)).status, "settled");
      const duplicate = await settle.call(this, request);
      assert.equal(duplicate.status, "duplicate");
      return duplicate;
    });
    await assert.rejects(retry, settlementRejected, "duplicate A settlement must not authorize B");
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
  });
});

test("native adapter rejects an unconfirmed A settlement without admitting B", async t => {
  await withNativeRetry(async ({ retry, store, settle: settleAgent }) => {
    const settle = ReliabilityV2Store.prototype.settle;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
      const lock = this.lockPath;
      writeFileSync(lock, "malformed held lock");
      try { return await settle.call(this, request); }
      finally { rmSync(lock); }
    });
    await assert.rejects(retry, settlementRejected);
    assert.equal(fault.mock.callCount(), 1, "fault must reach the actual settlement owner");
    assert.deepEqual(receipts(store), [["fixture-a/failed", undefined]]);
    fault.mock.restore();
    await settleAgent();
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
    assert.ok(Object.values(store.readSnapshot().scopes).every(scope => scope.lease === undefined));
  });
});

test("native adapter stops when B admission is rejected after A settles", async t => {
  await withNativeRetry(async ({ retry, store }) => {
    const admit = ReliabilityV2Store.prototype.admit;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "admit", async function (this: ReliabilityV2Store, request: Parameters<typeof admit>[0]) {
      const rejected = await admit.call(this, { ...request, modelKeys: [] });
      assert.notEqual(rejected.status, "admitted");
      return rejected;
    });
    await assert.rejects(retry, /reliability state rejected admission/);
    assert.equal(fault.mock.callCount(), 1);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
  });
});

test("native adapter continues after the persisted provider pause notice throws", async () => {
  await withNativeRetry(async ({ b, cwd, retry, setNotify, store }) => {
    const path = providerReliabilityPath(cwd);
    const key = modelScopeKey(providerScopeModelKey("rate", "fixture-a"));
    const readPause = () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).scopes[key]?.openUntil : undefined;
    const pauseAtNotice: (number | undefined)[] = [];
    setNotify(message => {
      if (!message.includes("rate limit inferred from error text")) return;
      pauseAtNotice.push(readPause());
      throw new Error("fixture notification failed");
    });
    assert.equal(readPause(), undefined);
    assert.equal((await retry()).model, b, "notification failure must not block the alternate");
    assert.equal(pauseAtNotice.length, 1, "the persisted pause must trigger the failing notice");
    assert.ok(pauseAtNotice[0], "the provider pause must already be durable when the notice fails");
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", undefined]]);
  }, 2, "exact", "429 Too many requests");
});

for (const expiresDuringAdmission of [false, true]) {
  test(`native adapter ${expiresDuringAdmission ? "rejects expired" : "accepts fresh"} reserve evidence after alternate admission`, async t => {
    const now = Date.now();
    const expiresAt = now + 60_000;
    const clock = t.mock.method(Date, "now", () => now);
    try {
      await withNativeRetry(async ({ b, retry, store }) => {
        const admit = ReliabilityV2Store.prototype.admit;
        const admission = t.mock.method(ReliabilityV2Store.prototype, "admit", async function (this: ReliabilityV2Store, request: Parameters<typeof admit>[0]) {
          const result = await admit.call(this, request);
          assert.equal(result.status, "admitted", "the alternate must pass durable admission before expiry");
          if (expiresDuringAdmission) clock.mock.mockImplementation(() => expiresAt);
          return result;
        });
        if (expiresDuringAdmission) {
          await assert.rejects(retry, /reserve evidence no longer admits the alternate/, "expired reserve evidence must prevent dispatch");
          assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", "cancelled"]]);
        } else {
          assert.equal((await retry()).model, b);
        }
        assert.equal(admission.mock.callCount(), 1);
      }, 2, "exact", undefined, expiresAt);
    } finally {
      clock.mock.restore();
    }
  });
}

const invalidations = {
  cancellation: (fixture: NativeRetryFixture) => fixture.abort.abort(),
  queuedActivity: (fixture: NativeRetryFixture) => fixture.queue(),
  projectionChange: (fixture: NativeRetryFixture) => fixture.changeBranch(),
  sessionIdentityChange: (fixture: NativeRetryFixture) => fixture.changeSession(),
};

for (const [name, invalidate] of Object.entries(invalidations)) {
  test(`native adapter stops on ${name} during A settlement`, async t => {
    await withNativeRetry(async fixture => {
      const settle = ReliabilityV2Store.prototype.settle;
      const fault = t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
        const result = await settle.call(this, request);
        assert.equal(result.status, "settled");
        invalidate(fixture);
        return result;
      });
      await assert.rejects(fixture.retry, settlementRejected, `native retry must stop after ${name} invalidates authority`);
      assert.equal(fault.mock.callCount(), 1);
      assert.deepEqual(receipts(fixture.store), [["fixture-a/failed", "failure"]]);
    });
  });
}

for (const fault of ["throw", "invalid"] as const) {
  test(`native adapter stops on a ${fault} pending-messages observation during A settlement`, async t => {
    await withNativeRetry(async fixture => {
      const settle = ReliabilityV2Store.prototype.settle;
      const faultSettle = t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
        const result = await settle.call(this, request);
        assert.equal(result.status, "settled");
        fixture.faultPending(fault);
        return result;
      });
      await assert.rejects(fixture.retry, settlementRejected, `an ${fault} queue observation must not grant alternate admission`);
      assert.equal(faultSettle.mock.callCount(), 1);
      assert.deepEqual(receipts(fixture.store), [["fixture-a/failed", "failure"]]);
      assert.ok(Object.values(fixture.store.readSnapshot().scopes).every(scope => scope.lease === undefined), "no owned lease may leak");
    });
  });
}

test("native adapter admits B when the host provides no pending-messages observer", async () => {
  await withNativeRetry(async fixture => {
    fixture.faultPending("absent");
    assert.equal((await fixture.retry()).model, fixture.b, "absent observer keeps the optional-host contract");
    assert.deepEqual(receipts(fixture.store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", undefined]]);
  });
});

test("native adapter abandons its newly admitted B receipt when cancellation races admission", async t => {
  await withNativeRetry(async ({ retry, store, abort }) => {
    const admit = ReliabilityV2Store.prototype.admit;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "admit", async function (this: ReliabilityV2Store, request: Parameters<typeof admit>[0]) {
      const result = await admit.call(this, request);
      assert.equal(result.status, "admitted");
      abort.abort();
      return result;
    });
    await assert.rejects(retry, /native failover authority or projection changed/);
    assert.equal(fault.mock.callCount(), 1);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", "cancelled"]]);
    assert.ok(Object.values(store.readSnapshot().scopes).every(scope => scope.lease === undefined));
  });
});

function v1Failures(cwd: string) {
  const path = reliabilityPath(cwd);
  if (!existsSync(path)) return 0;
  const state = JSON.parse(readFileSync(path, "utf8")) as ReliabilityState;
  return state.models["fixture-a/failed"]?.failures.length ?? 0;
}

test("native V1 adapter settles A exactly once before admitting B", async () => {
  await withNativeRetry(async ({ b, cwd, retry, settle }) => {
    assert.equal((await retry()).model, b);
    assert.equal(v1Failures(cwd), 1);
    await settle();
    assert.equal(v1Failures(cwd), 1, "agent settlement cannot count A twice");
  }, 1);
});

test("native V1 adapter stops on a failed A write and does not double count", async t => {
  await withNativeRetry(async ({ cwd, retry, settle }) => {
    const lock = reliabilitySourceFencePath(reliabilityPath(cwd));
    const record = ReliabilityStore.prototype.recordFailure;
    const fault = t.mock.method(ReliabilityStore.prototype, "recordFailure", function (this: ReliabilityStore, ...args: Parameters<typeof record>) {
      const saved = record.apply(this, args);
      assert.equal(saved, false, "the actual V1 persistence must reject the held lock");
      return saved;
    });
    writeFileSync(lock, "held by fixture");
    try {
      await assert.rejects(retry, settlementRejected);
      assert.equal(readFileSync(lock, "utf8"), "held by fixture");
      assert.equal(v1Failures(cwd), 0);
    } finally { rmSync(lock); }
    await settle();
    assert.equal(fault.mock.callCount(), 1, "agent settlement must not retry the failed model accounting");
    assert.equal(v1Failures(cwd), 0);
  }, 1);
});

async function seedProviderTrial(cwd: string, provider: string) {
  const seedTime = Date.now() - 120_000;
  const store = new ReliabilityV2Store({
    path: providerReliabilityPath(cwd), config: reliabilityV2Config({ cooldownMinutes: 1 }), now: () => seedTime,
  });
  await new ProviderCooldownStore(store, 60_000).pauseUsage(provider, seedTime);
  return createProviderCooldownStore(cwd);
}

function providerLease(store: ProviderCooldownStore, provider: string) {
  return store.store.readSnapshot().scopes[modelScopeKey(providerScopeModelKey("trial", provider))]?.lease;
}

test("native adapter releases only its acquired provider trial when cancellation races claim", async t => {
  await withNativeRetry(async ({ cwd, retry, store, abort }) => {
    const provider = await seedProviderTrial(cwd, "fixture-b");
    await seedProviderTrial(cwd, "fixture-other");
    const foreign = await provider.claimTrial("fixture-other");
    assert.ok(foreign.allowed && foreign.claim);
    const foreignLease = providerLease(provider, "fixture-other");
    assert.ok(foreignLease);
    const claim = ProviderCooldownStore.prototype.claimTrial;
    const fault = t.mock.method(ProviderCooldownStore.prototype, "claimTrial", async function (this: ProviderCooldownStore, ...args: Parameters<typeof claim>) {
      const result = await claim.apply(this, args);
      assert.equal(args[0], "fixture-b");
      assert.ok(result.allowed && result.claim);
      assert.ok(providerLease(provider, "fixture-b"), "the alternate must actually acquire its trial");
      abort.abort();
      return result;
    });
    try {
      await assert.rejects(retry, /provider admission became stale/);
      assert.equal(fault.mock.callCount(), 1);
      assert.equal(providerLease(provider, "fixture-b"), undefined);
      assert.deepEqual(providerLease(provider, "fixture-other"), foreignLease);
      assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", "cancelled"]]);
    } finally { await provider.releaseTrial(foreign.claim); }
  });
});

test("native adapter cancels B receipt even when its provider trial release fails", async t => {
  await withNativeRetry(async ({ cwd, retry, store, queue }) => {
    const provider = await seedProviderTrial(cwd, "fixture-b");
    await seedProviderTrial(cwd, "fixture-other");
    const foreign = await provider.claimTrial("fixture-other");
    assert.ok(foreign.allowed && foreign.claim);
    const foreignLease = providerLease(provider, "fixture-other");
    const claimTrial = ProviderCooldownStore.prototype.claimTrial;
    const releaseTrial = ProviderCooldownStore.prototype.releaseTrial;
    let acquiredExpiry: number | undefined;
    const acquired = t.mock.method(ProviderCooldownStore.prototype, "claimTrial", async function (this: ProviderCooldownStore, ...args: Parameters<typeof claimTrial>) {
      const result = await claimTrial.apply(this, args);
      assert.equal(args[0], "fixture-b");
      assert.ok(result.allowed && result.claim);
      acquiredExpiry = result.claim.leases[0]?.expiresAt;
      queue(); // Provider claim remains valid; the native authority does not.
      return result;
    });
    const release = t.mock.method(ProviderCooldownStore.prototype, "releaseTrial", async function (this: ProviderCooldownStore, claim: Parameters<typeof releaseTrial>[0]) {
      assert.equal(claim.providerId, "fixture-b");
      throw new Error("fixture provider release failed");
    });
    try {
      await assert.rejects(retry, /native failover authority or projection changed/);
      assert.equal(acquired.mock.callCount(), 1);
      assert.equal(release.mock.callCount(), 1);
      assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", "cancelled"]]);
      assert.ok(Object.values(store.readSnapshot().scopes).every(scope => scope.lease === undefined));
      const owned = providerLease(provider, "fixture-b");
      assert.ok(owned && acquiredExpiry !== undefined && owned.expiresAt === acquiredExpiry, "unconfirmed release must preserve the acquired trial expiry");
      assert.deepEqual(providerLease(provider, "fixture-other"), foreignLease);
    } finally {
      release.mock.restore();
      acquired.mock.restore();
      await provider.releaseTrial(foreign.claim);
    }
  });
});

test("native adapter does not dispatch B or release another owner's provider trial after contention", async t => {
  await withNativeRetry(async ({ cwd, retry, store }) => {
    const provider = await seedProviderTrial(cwd, "fixture-b");
    const claim = ProviderCooldownStore.prototype.claimTrial;
    let foreignClaim: Awaited<ReturnType<typeof claim>> | undefined;
    const fault = t.mock.method(ProviderCooldownStore.prototype, "claimTrial", async function (this: ProviderCooldownStore, ...args: Parameters<typeof claim>) {
      assert.equal(args[0], "fixture-b");
      foreignClaim = await claim.call(provider, "fixture-b");
      assert.ok(foreignClaim.allowed && foreignClaim.claim);
      return claim.apply(this, args);
    });
    try {
      await assert.rejects(retry, /provider fixture-b recovery admission was denied; no request was sent/);
      assert.equal(fault.mock.callCount(), 1);
      assert.ok(foreignClaim?.allowed && foreignClaim.claim);
      assert.equal(providerLease(provider, "fixture-b")?.ownerToken, foreignClaim.claim.ownerToken);
      assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", "cancelled"]]);
    } finally {
      if (foreignClaim?.allowed && foreignClaim.claim) await provider.releaseTrial(foreignClaim.claim);
    }
  });
});

test("native adapter rejects a changed configuration during A settlement", async t => {
  await withNativeRetry(async ({ retry, store, reload }) => {
    const settle = ReliabilityV2Store.prototype.settle;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
      const result = await settle.call(this, request);
      assert.equal(result.status, "settled");
      await reload();
      return result;
    });
    await assert.rejects(retry, settlementRejected);
    assert.equal(fault.mock.callCount(), 1);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
  });
});

test("native adapter rejects a manual selection during A settlement", async t => {
  await withNativeRetry(async ({ retry, store, manualSelect }) => {
    const settle = ReliabilityV2Store.prototype.settle;
    let manual: Promise<unknown> | undefined;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
      const result = await settle.call(this, request);
      assert.equal(result.status, "settled");
      // The event advances manual ownership before waiting for receipt cleanup.
      // Joining it here would deadlock the serialized settlement it is draining.
      manual = manualSelect();
      return result;
    });
    try {
      await assert.rejects(retry, settlementRejected);
      assert.equal(fault.mock.callCount(), 1);
      assert.ok(manual, "manual selection must be emitted during settlement");
    } finally { await manual; }
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
  });
});

// These are simulated host callbacks; a rejected projection must never admit B.
for (const projection of ["wrongOmission", "partialOutput", "compaction", "toolHistory"] as const) {
  test(`native adapter never changes model for ${projection} projection`, async () => {
    await withNativeRetry(async ({ retry, store, b }) => {
      const result = await retry();
      assert.notEqual(result.model, b, `invalid native projection must not dispatch B: ${projection}`);
      assert.ok(receipts(store).every(([model]) => model === "fixture-a/failed"), "no alternate receipt may be created");
    }, 2, projection);
  });
}


const failoverAdvisory = "Bifrost: Automatic retry with another model is disabled by default.\nAsk your agent to enable it in Bifrost.";

for (const mode of [1, 2] as const) {
  test(`native V${mode} disabled failover does not select an alternate or emit the discovery advisory`, async () => {
    await withNativeRetry(async ({ retry, b, setNotify }) => {
      const notices: string[] = [];
      setNotify(message => { notices.push(message); });
      assert.notEqual((await retry()).model, b);
      assert.equal(notices.filter(message => message === failoverAdvisory).length, 0);
      await retry().catch(() => undefined);
      assert.equal(notices.filter(message => message === failoverAdvisory).length, 0);
    }, mode, "exact", undefined, undefined, false);
  });
}

test("default native failover does not advise", async () => {
  await withNativeRetry(async ({ retry, b, setNotify }) => {
    const notices: string[] = [];
    setNotify(message => { notices.push(message); });
    assert.equal((await retry()).model, b);
    assert.ok(!notices.includes(failoverAdvisory));
  });
});
