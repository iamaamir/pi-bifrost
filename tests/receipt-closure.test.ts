import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import bifrostExtension from "../index.ts";
import { ProviderCooldownStore, providerScopeModelKey } from "../provider-cooldowns.ts";
import { ReliabilityV2Store } from "../reliability-v2-store.ts";
import { modelScopeKey } from "../reliability-v2.ts";
import { providerReliabilityPath, reliabilityV2Config, reliabilityV2Path } from "../runtime-reliability-v2.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { makeModel } from "./helpers.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

function assertReleased(
  scenario: string, snapshot: ReliabilityV2Store, providerStore: ReliabilityV2Store,
  dispatchId: string, modelKey: string,
) {
  if (scenario === "active") return;
  const finalState = snapshot.readSnapshot();
  assert.ok([undefined, "cancelled"].includes(finalState.dispatches[dispatchId]?.settledKind), "cancel never records success or failure");
  assert.equal(finalState.scopes[modelKey]?.lease, undefined, "no stale model lease");
  assert.equal(providerStore.readSnapshot().scopes[modelScopeKey(providerScopeModelKey("trial", "fixture"))]?.lease, undefined,
    "no stale provider claim");
}

async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture timeout: ${label}`)), 5_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function throwFailures(errors: unknown[]) {
  const unique = [...new Set(errors)];
  if (unique.length === 1) throw unique[0];
  if (unique.length > 1) throw new AggregateError(unique, "Fixture failures");
}

async function drainOwned(operation: Promise<unknown>, label: string) {
  try { await bounded(operation, label); }
  catch (error) {
    // Timeout cannot revoke host work: keep hooks installed until it finishes.
    await operation.catch(() => {});
    throw error;
  }
}

async function cleanupFixture(drain: () => Promise<unknown>, shutdown: () => Promise<unknown>, finish: () => Promise<unknown>) {
  const errors: unknown[] = [];
  try { await drain(); } catch (error) { errors.push(error); }
  try { await drainOwned(shutdown(), "session shutdown"); } catch (error) { errors.push(error); }
  try { await finish(); } catch (error) { errors.push(error); }
  throwFailures(errors);
}

function fixtureWork() {
  const operations: Promise<unknown>[] = [];
  return {
    track<T>(operation: Promise<T>): Promise<T> {
      operations.push(operation);
      void operation.catch(() => {});
      return operation;
    },
    async drain() { await bounded(Promise.allSettled(operations), "drain fixture work"); },
    async finish() { await drainOwned(Promise.allSettled(operations), "finish fixture work"); },
  };
}

function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const resumed = new Promise<void>((resolve) => { release = resolve; });
  return {
    get entered() { return bounded(entered, "barrier entry"); },
    get resumed() { return bounded(resumed, "barrier release"); },
    enter,
    release,
  };
}

async function claimUnrelatedTrial(provider: ProviderCooldownStore, path: string) {
  await provider.pauseUsage("unrelated", Date.now());
  const state = structuredClone(provider.store.readSnapshot());
  state.scopes[modelScopeKey(providerScopeModelKey("usage", "unrelated"))]!.openUntil = Date.now() - 1;
  writeFileSync(path, JSON.stringify(state));
  const result = await provider.claimTrial("unrelated", true);
  assert.ok(result.allowed && result.claim, "unrelated provider claim acquired");
  return result.claim;
}

function installLateClaimGate(admissionGate: ReturnType<typeof gate>) {
  const claimTrial = ProviderCooldownStore.prototype.claimTrial;
  const releaseTrial = ProviderCooldownStore.prototype.releaseTrial;
  let acquired: Awaited<ReturnType<typeof claimTrial>> | undefined;
  let released = false;
  ProviderCooldownStore.prototype.claimTrial = async function (...args) {
    const result = await claimTrial.apply(this, args);
    assert.ok(result.allowed && result.claim, "real late claim acquired");
    acquired = result;
    admissionGate.enter();
    await admissionGate.resumed;
    return result;
  };
  ProviderCooldownStore.prototype.releaseTrial = async function (claim) {
    if (acquired?.allowed && claim === acquired.claim && this === claim.ownerStore) released = true;
    return releaseTrial.call(this, claim);
  };
  return () => assert.ok(released, "exact claim released by its original owner");
}

async function verifyReplacement(route: () => Promise<unknown>, settle: () => Promise<unknown>, shutdown: () => Promise<unknown>) {
  const delayed = gate();
  const acquired = gate();
  const released = gate();
  const replacement = gate();
  const claimTrial = ProviderCooldownStore.prototype.claimTrial;
  const releaseTrial = ProviderCooldownStore.prototype.releaseTrial;
  let calls = 0;
  let replacementReleases = 0;
  let oldClaim: Parameters<typeof releaseTrial>[0] | undefined;
  ProviderCooldownStore.prototype.claimTrial = async function (...args) {
    const first = ++calls === 1;
    if (first) { delayed.enter(); await delayed.resumed; }
    const result = await claimTrial.apply(this, args);
    assert.ok(result.allowed && result.claim, "real provider trial acquired");
    if (!first) { oldClaim = result.claim; acquired.enter(); await acquired.resumed; }
    return result;
  };
  ProviderCooldownStore.prototype.releaseTrial = async function (claim) {
    if (claim === oldClaim) {
      await releaseTrial.call(this, claim);
      released.enter();
      await released.resumed;
    } else if (++replacementReleases === 1) {
      replacement.enter();
      await replacement.resumed;
      await releaseTrial.call(this, claim);
    } else {
      await releaseTrial.call(this, claim);
    }
  };
  const newer = assert.rejects(route(), /receipt is no longer valid/);
  const wait = (barrier: ReturnType<typeof gate>, attempt: Promise<unknown>) => Promise.race([
    barrier.entered, attempt.then(() => assert.fail("route ended before reaching barrier")),
  ]);
  let older: Promise<void> | undefined;
  const errors: unknown[] = [];
  try {
    await wait(delayed, newer);
    older = assert.rejects(route(), /receipt is no longer valid/);
    await wait(acquired, older);
    await bounded(settle(), "replacement settlement");
    acquired.release();
    await wait(released, older);
    delayed.release();
    await wait(replacement, newer);
    released.release();
    await bounded(older, "older rejection assertion");
    assert.equal(replacementReleases, 1, "old cleanup did not release the replacement");
    await bounded(shutdown(), "replacement shutdown");
    assert.equal(replacementReleases, 2, "shutdown still owns the replacement in the same slot");
  } catch (error) {
    errors.push(error);
  } finally {
    delayed.release(); acquired.release(); released.release(); replacement.release();
  }
  const assertions = Promise.allSettled([newer, older]);
  try { await drainOwned(assertions, "replacement assertions"); } catch (error) { errors.push(error); }
  const results = await assertions;
  for (const result of results) {
    if (result.status === "rejected") errors.push(result.reason);
  }
  throwFailures(errors);
}

function restoreProcess(cwd: string, agentDir: string | undefined) {
  process.chdir(cwd);
  if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = agentDir;
}

function clearTrackedIntervals(intervals: Set<ReturnType<typeof setInterval>>, clear: typeof clearInterval) {
  for (const timer of intervals) clear(timer);
}

function needsLateClaim(scenario: string) {
  return scenario === "late-claim" || scenario === "replacement";
}

function installFinalFenceChange(ctx: ExtensionContext, renew: typeof ReliabilityV2Store.prototype.renew) {
  ReliabilityV2Store.prototype.renew = async function (...args) {
    const result = await renew.apply(this, args);
    const session = ctx.sessionManager as { getHeader: () => { id: string } };
    session.getHeader = () => {
      queueMicrotask(() => { session.getHeader = () => ({ id: "session-2" }); });
      return { id: "session-1" };
    };
    return result;
  };
}

async function inspectAffinity(command: (args: string, ctx: ExtensionContext) => Promise<void>, ctx: ExtensionContext) {
  const output: string[] = [];
  const original = console.error;
  console.error = (...values: unknown[]) => { output.push(values.map(String).join(" ")); };
  try { await command("inspect --json", ctx); }
  finally { console.error = original; }
  const marker = output.find((line) => line.startsWith("[bifrost-json] "));
  assert.ok(marker, "affinity inspection emitted");
  const affinity = (JSON.parse(marker.slice("[bifrost-json] ".length)) as { affinity: { anchor?: unknown } }).affinity;
  assert.ok(affinity, "inspect reports actual affinity state");
  return affinity;
}

async function assertAffinityUnchanged(scenario: string, command: (args: string, ctx: ExtensionContext) => Promise<void>, ctx: ExtensionContext, before: unknown) {
  if (scenario !== "active") assert.deepEqual(await inspectAffinity(command, ctx), before, "no affinity state changed");
}

async function finishAttempt(args: {
  scenario: string; attempt: Promise<{ model: unknown }>; model: unknown;
  settle: () => Promise<unknown>; closingGate: ReturnType<typeof gate>;
  admissionGate: ReturnType<typeof gate>; renewalGate: ReturnType<typeof gate>;
  controller: AbortController; ctx: ExtensionContext; settling?: Promise<unknown>;
}) {
  const { scenario, attempt, model, settle, closingGate, admissionGate, renewalGate, controller } = args;
  let { settling } = args;
  if (scenario === "late-claim") { await admissionGate.entered; await bounded(settle(), "late-claim settlement"); admissionGate.release(); }
  if (scenario === "renewal") { await renewalGate.entered; settling = settle(); renewalGate.release(); }
  if (scenario === "parked-cancel") { await renewalGate.entered; controller.abort(); renewalGate.release(); }
  if (scenario === "parked-owner") {
    await renewalGate.entered;
    (args.ctx.sessionManager as { getHeader: () => { id: string } }).getHeader = () => ({ id: "session-2" });
    renewalGate.release();
  }
  if (scenario === "closing") closingGate.release();
  if (scenario === "active") assert.equal((await bounded(attempt, "active route")).model, model);
  else await bounded(assert.rejects(attempt, /receipt|boundary|aborted|cancelled|stale/i), "continuation rejection");
  if (settling) await bounded(settling, "parked settlement");
  if (["cancelled", "parked-cancel", "parked-owner", "final-fence"].includes(scenario)) await bounded(settle(), "final settlement");
}

describe("fixture failure ownership", () => {
  it("preserves every independent error and rethrows lone errors unchanged", () => {
    const body = new Error("body");
    const newer = new Error("newer rejection");
    const older = new Error("older rejection");
    assert.throws(() => throwFailures([body]), (error) => error === body);
    assert.throws(() => throwFailures([body, newer, older]), (error) =>
      error instanceof AggregateError && assert.deepEqual(error.errors, [body, newer, older]) === undefined);
  });

  it("attempts shutdown and final drain even after initial drain failure", async () => {
    const drain = new Error("drain");
    const shutdown = new Error("shutdown");
    let finished = false;
    await assert.rejects(cleanupFixture(
      async () => { throw drain; }, async () => { throw shutdown; }, async () => { finished = true; },
    ), (error) => error instanceof AggregateError && assert.deepEqual(error.errors, [drain, shutdown]) === undefined);
    assert.equal(finished, true, "final ownership drain attempted");
  });

  it("retains ownership after timeout until shutdown completes", async () => {
    let complete = false;
    const operation = new Promise<void>((resolve) => setTimeout(() => { complete = true; resolve(); }, 5_100));
    await assert.rejects(drainOwned(operation, "delayed shutdown"), /Fixture timeout: delayed shutdown/);
    assert.equal(complete, true, "timeout does not return before owned shutdown settles");
  });
});

describe("registered Auto receipt continuation authority", () => {
  for (const scenario of ["active", "closing", "retired", "late-claim", "replacement", "renewal", "parked-cancel", "parked-owner", "final-fence", "owner", "cancelled"] as const) {
    it(`guards ${scenario} receipt continuation without stale effects`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "bifrost-closure-"));
      directories.push(cwd);
      const agentDir = join(cwd, "agent");
      mkdirSync(agentDir);
      mkdirSync(join(cwd, ".pi"));
      const config = {
        schemaVersion: 2, enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
        models: { quick: ["fixture/target"] }, affinity: { mode: "observe" },
        reliability: { stateVersion: 2, failureThreshold: 1, windowMinutes: 10, cooldownMinutes: 1 }, rules: [],
      } as const;
      writeFileSync(join(cwd, ".pi", "bifrost.json"), JSON.stringify(config));
      const model = makeModel("fixture", "target");
      const user = { role: "user", content: [{ type: "text", text: "work" }] };
      const branch = [{ type: "message", id: "user-1", parentId: "root", timestamp: new Date().toISOString(), message: user }];
      const handlers = new Map<string, (event: never, ctx: ExtensionContext) => Promise<unknown>>();
      let definition: VirtualModelDefinition | undefined;
      let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
      const controller = new AbortController();
      const work = fixtureWork();
      const ctx = {
        cwd, mode: "rpc", hasUI: false, signal: controller.signal,
        model: { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" },
        modelRegistry: {
          getAvailable: () => [model], find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
          getAvailableOfType: async () => [], getModelOfType: () => undefined,
          getProviderAuthStatus: () => ({ configured: false }), refresh: async () => ({ refreshed: [], errors: [] }),
        },
        sessionManager: { getHeader: () => ({ id: "session-1" }), getBranch: () => branch },
        ui: { notify: () => {}, setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {} },
      } as unknown as ExtensionContext;
      const pi = {
        registerVirtualModel: (value: VirtualModelDefinition) => { definition = value; },
        registerCommand: (_: string, options: { handler: typeof command }) => { command = options.handler; },
        on: (name: string, handler: (event: never, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(name, handler); return () => {}; },
        setModel: async () => true,
      } as unknown as ExtensionAPI;
      const previousCwd = process.cwd();
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      const intervals = new Set<ReturnType<typeof setInterval>>();
      const setIntervalOriginal = globalThis.setInterval;
      const clearIntervalOriginal = globalThis.clearInterval;
      globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
        const timer = setIntervalOriginal(...args);
        intervals.add(timer);
        return timer;
      }) as typeof setInterval;
      globalThis.clearInterval = ((timer: ReturnType<typeof setInterval>) => {
        intervals.delete(timer);
        clearIntervalOriginal(timer);
      }) as typeof clearInterval;
      const originalClaim = ProviderCooldownStore.prototype.claimTrial;
      const originalRelease = ProviderCooldownStore.prototype.releaseTrial;
      let assertLateRelease = () => {};
      const originalRenew = ReliabilityV2Store.prototype.renew;
      const originalAbandon = ReliabilityV2Store.prototype.abandon;
      const closingGate = gate();
      const admissionGate = gate();
      const renewalGate = gate();
      try {
        process.chdir(cwd);
        process.env.PI_CODING_AGENT_DIR = agentDir;
        bifrostExtension(pi);
        assert.ok(command && definition?.route);
        await command("reliability migrate --fresh", ctx);
        const provider = new ProviderCooldownStore(new ReliabilityV2Store({ path: providerReliabilityPath(cwd), config: reliabilityV2Config(config.reliability) }), 1_000);
        const seedProviderTrial = async () => {
          await provider.pauseUsage("fixture", Date.now());
          const pauseSnapshot = structuredClone(provider.store.readSnapshot());
          const usageKey = modelScopeKey(providerScopeModelKey("usage", "fixture"));
          pauseSnapshot.scopes[usageKey]!.openUntil = Date.now() - 1;
          writeFileSync(providerReliabilityPath(cwd), JSON.stringify(pauseSnapshot));
        };
        if (!needsLateClaim(scenario)) await seedProviderTrial();
        // Both model and provider enter half-open recovery: route owns real leases.
        const snapshot = new ReliabilityV2Store({ path: reliabilityV2Path(cwd), config: reliabilityV2Config(config.reliability), requireInitialized: true });
        const seeded = structuredClone(snapshot.readSnapshot());
        const seededKey = modelScopeKey("fixture/target");
        seeded.scopes[seededKey] = { generation: 1, failures: [Date.now() - 1_000], openUntil: Date.now() - 1 };
        writeFileSync(reliabilityV2Path(cwd), JSON.stringify(seeded));
        const affinityBefore = await inspectAffinity(command!, ctx);
        assert.equal(affinityBefore.anchor, undefined, "initial affinity anchor absent");
        const first = { model: ctx.model, reason: "user", thinkingLevel: "low", messages: [user] } as unknown as ModelRouteRequest;
        const firstRoute = definition!.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: unknown }>;
        assert.equal((await firstRoute(first, ctx)).model, model);
        const firstState = snapshot.readSnapshot();
        const dispatchId = Object.keys(firstState.dispatches)[0]!;
        const modelKey = modelScopeKey("fixture/target");
        assert.ok(firstState.scopes[modelKey]?.lease, "actual half-open model lease acquired");
        const providerStore = provider.store;
        const unrelated = scenario === "late-claim" ? await claimUnrelatedTrial(provider, providerReliabilityPath(cwd)) : undefined;
        if (needsLateClaim(scenario)) await seedProviderTrial();
        else assert.ok(providerStore.readSnapshot().scopes[modelScopeKey(providerScopeModelKey("trial", "fixture"))]?.lease,
          "actual half-open provider claim acquired");
        const continuation = { model: ctx.model, reason: "continuation", thinkingLevel: "low", messages: [user], previous: { model, thinkingLevel: "low" } } as unknown as ModelRouteRequest;
        const route = (request: ModelRouteRequest) => work.track((definition!.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: unknown }>)(request, ctx));
        const settle = () => work.track(handlers.get("agent_settled")!({} as never, ctx));
        let settling: Promise<unknown> | undefined;
        if (scenario === "closing") {
          ReliabilityV2Store.prototype.abandon = async function (...args) {
            closingGate.enter();
            await closingGate.resumed;
            return originalAbandon.apply(this, args);
          };
          settling = settle();
          await closingGate.entered;
        }
        if (scenario === "retired") await settle();
        if (scenario === "late-claim") assertLateRelease = installLateClaimGate(admissionGate);
        if (["renewal", "parked-cancel", "parked-owner"].includes(scenario)) {
          ReliabilityV2Store.prototype.renew = async function (...args) {
            renewalGate.enter();
            await renewalGate.resumed;
            return originalRenew.apply(this, args);
          };
        }
        if (scenario === "final-fence") installFinalFenceChange(ctx, originalRenew);
        if (scenario === "owner") {
          (ctx.sessionManager as { getHeader: () => { id: string } }).getHeader = () => ({ id: "session-2" });
        }
        if (scenario === "cancelled") controller.abort();
        if (scenario === "replacement") {
          await verifyReplacement(() => route(continuation), settle, () => work.track(handlers.get("session_shutdown")!({} as never, ctx)));
        } else {
          const attempt = route(continuation);
          await finishAttempt({ scenario, attempt, model, settle, closingGate, admissionGate, renewalGate, controller, ctx, settling });
        }
        await assertAffinityUnchanged(scenario, command!, ctx, affinityBefore);
        assertLateRelease();
        if (unrelated) {
          assert.ok(providerStore.readSnapshot().scopes[modelScopeKey(providerScopeModelKey("trial", "unrelated"))]?.lease,
            "unrelated provider lease remains owned");
          await provider.releaseTrial(unrelated);
        }
        assertReleased(scenario, snapshot, providerStore, dispatchId, modelKey);
      } finally {
        admissionGate.release(); renewalGate.release(); closingGate.release();
        try {
          await cleanupFixture(() => work.drain(), () => work.track(handlers.get("session_shutdown")!({} as never, ctx)), () => work.finish());
          assert.equal(intervals.size, 0, "shutdown clears every fixture heartbeat");
        } finally {
          globalThis.setInterval = setIntervalOriginal;
          globalThis.clearInterval = clearIntervalOriginal;
          clearTrackedIntervals(intervals, clearIntervalOriginal);
          ProviderCooldownStore.prototype.claimTrial = originalClaim;
          ProviderCooldownStore.prototype.releaseTrial = originalRelease;
          ReliabilityV2Store.prototype.renew = originalRenew;
          ReliabilityV2Store.prototype.abandon = originalAbandon;
          restoreProcess(previousCwd, previousAgentDir);
        }
      }
    });
  }
});
