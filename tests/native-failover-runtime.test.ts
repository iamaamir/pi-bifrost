import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, SessionMessageEntry, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import bifrostExtension from "../index.ts";
import { ReliabilityV2Store } from "../reliability-v2-store.ts";
import { reliabilityV2Config, reliabilityV2Path } from "../runtime-reliability-v2.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { errorMessage, makeModel, makeRegistry } from "./helpers.ts";

// Drive the actual registered adapter with an exact simulated Pi retry callback.
// The pinned-Pi integration suite separately establishes the host callback shape.
async function withNativeRetry(run: (fixture: NativeRetryFixture) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-native-runtime-"));
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi"));
  const a = makeModel("fixture-a", "failed");
  const b = makeModel("fixture-b", "healthy");
  const reliability = { stateVersion: 2, failureThreshold: 3, failover: true, retryOnAllowanceExhausted: false } as const;
  writeFileSync(join(cwd, ".pi", "bifrost.json"), JSON.stringify({
    schemaVersion: 2, enabled: true, default: "quick", strategy: "first",
    classifier: { enabled: false }, models: { quick: ["fixture-a/failed", "fixture-b/healthy"] }, reliability,
  }));
  const user = { role: "user", content: [{ type: "text", text: "native retry fixture" }] };
  const branch: SessionMessageEntry[] = [
    { type: "message", id: "user", parentId: "root", timestamp: new Date().toISOString(), message: user as never },
  ];
  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => Promise<unknown>>();
  let definition: VirtualModelDefinition | undefined;
  let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
  const abort = new AbortController();
  let queued = false;
  const ctx = {
    cwd, mode: "rpc", hasUI: false, signal: abort.signal,
    hasPendingMessages: () => queued,
    model: { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" },
    modelRegistry: { ...makeRegistry([a, b]), refresh: async () => ({ refreshed: [], errors: [] }) },
    sessionManager: { getHeader: () => ({ id: "native-fixture" }), getBranch: () => branch },
    ui: { notify: () => {}, setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {} },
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
    await command("reliability migrate --fresh", ctx);
    await handlers.get("agent_start")?.({ type: "agent_start" } as never, ctx);
    await handlers.get("message_start")?.({ type: "message_start", message: user } as never, ctx);
    const route = definition.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: unknown }>;
    const request = { model: ctx.model, reason: "user", thinkingLevel: "low", messages: [user] } as unknown as ModelRouteRequest;
    assert.equal((await route(request, ctx)).model, a);
    const failed = errorMessage({ provider: a.provider, model: a.id, errorMessage: "temporary retryable failure" });
    branch.push({ type: "message", id: "failure", parentId: "user", timestamp: new Date().toISOString(), message: failed });
    await handlers.get("turn_end")?.({ messageEntryId: "failure", message: failed, toolResults: [], toolResultEntryIds: [] } as never, ctx);
    branch.push({ type: "context_edit", targetId: "failure", replacement: null } as never);
    const store = new ReliabilityV2Store({ path: reliabilityV2Path(cwd), config: reliabilityV2Config(reliability), requireInitialized: true });
    await run({
      b, store, abort, queue: () => { queued = true; }, changeBranch: () => { branch.push({ type: "custom" } as never); },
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

interface NativeRetryFixture {
  b: ReturnType<typeof makeModel>;
  store: ReliabilityV2Store;
  abort: AbortController;
  queue: () => void;
  changeBranch: () => void;
  retry: () => Promise<{ model: unknown }>;
}

function receipts(store: ReliabilityV2Store) {
  return Object.values(store.readSnapshot().dispatches).map(receipt => [receipt.scopes[0]?.modelKey, receipt.settledKind]);
}

const settlementRejected = /failed dispatch settlement or routing authority could not be confirmed/;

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
    await assert.rejects(retry, settlementRejected);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
  });
});

test("native adapter rejects an unconfirmed A settlement without admitting B", async t => {
  await withNativeRetry(async ({ retry, store }) => {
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

const invalidations = {
  cancellation: (fixture: NativeRetryFixture) => fixture.abort.abort(),
  queuedActivity: (fixture: NativeRetryFixture) => fixture.queue(),
  projectionChange: (fixture: NativeRetryFixture) => fixture.changeBranch(),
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
      await assert.rejects(fixture.retry, settlementRejected);
      assert.equal(fault.mock.callCount(), 1);
      assert.deepEqual(receipts(fixture.store), [["fixture-a/failed", "failure"]]);
    });
  });
}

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
