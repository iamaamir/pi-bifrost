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

function gate() {
  let enter!: () => void;
  let release!: () => void;
  return {
    entered: new Promise<void>((resolve) => { enter = resolve; }),
    resumed: new Promise<void>((resolve) => { release = resolve; }),
    enter,
    release,
  };
}

describe("registered Auto receipt continuation authority", () => {
  for (const scenario of ["active", "closing", "retired", "admission", "renewal", "owner", "cancelled"] as const) {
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
      const originalClaim = ProviderCooldownStore.prototype.claimTrial;
      const originalRead = ProviderCooldownStore.prototype.read;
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
        await provider.pauseUsage("fixture", Date.now());
        const pauseSnapshot = structuredClone(provider.store.readSnapshot());
        const usageKey = modelScopeKey(providerScopeModelKey("usage", "fixture"));
        pauseSnapshot.scopes[usageKey]!.openUntil = Date.now() - 1;
        writeFileSync(providerReliabilityPath(cwd), JSON.stringify(pauseSnapshot));
        // Both model and provider enter half-open recovery: route owns real leases.
        const snapshot = new ReliabilityV2Store({ path: reliabilityV2Path(cwd), config: reliabilityV2Config(config.reliability), requireInitialized: true });
        const seeded = structuredClone(snapshot.readSnapshot());
        const seededKey = modelScopeKey("fixture/target");
        seeded.scopes[seededKey] = { generation: 1, failures: [Date.now() - 1_000], openUntil: Date.now() - 1 };
        writeFileSync(reliabilityV2Path(cwd), JSON.stringify(seeded));
        const first = { model: ctx.model, reason: "user", thinkingLevel: "low", messages: [user] } as unknown as ModelRouteRequest;
        const firstRoute = definition!.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: unknown }>;
        assert.equal((await firstRoute(first, ctx)).model, model);
        const firstState = snapshot.readSnapshot();
        const dispatchId = Object.keys(firstState.dispatches)[0]!;
        const modelKey = modelScopeKey("fixture/target");
        assert.ok(firstState.scopes[modelKey]?.lease, "actual half-open model lease acquired");
        const providerStore = provider.store;
        assert.ok(providerStore.readSnapshot().scopes[modelScopeKey(providerScopeModelKey("trial", "fixture"))]?.lease,
          "actual half-open provider claim acquired");
        const continuation = { model: ctx.model, reason: "continuation", thinkingLevel: "low", messages: [user], previous: { model, thinkingLevel: "low" } } as unknown as ModelRouteRequest;
        const route = (request: ModelRouteRequest) => (definition!.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: unknown }>)(request, ctx);
        const settle = () => handlers.get("agent_settled")!({} as never, ctx);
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
        if (scenario === "admission") {
          ProviderCooldownStore.prototype.read = function (...args) {
            const result = originalRead.apply(this, args);
            admissionGate.enter();
            return result;
          };
        }
        if (scenario === "renewal") {
          ReliabilityV2Store.prototype.renew = async function (...args) {
            renewalGate.enter();
            await renewalGate.resumed;
            return originalRenew.apply(this, args);
          };
        }
        if (scenario === "owner") {
          (ctx.sessionManager as { getHeader: () => { id: string } }).getHeader = () => ({ id: "session-2" });
        }
        if (scenario === "cancelled") controller.abort();
        const attempt = route(continuation);
        if (scenario === "admission") {
          await admissionGate.entered;
          admissionGate.release();
          settling = settle();
        }
        if (scenario === "renewal") { await renewalGate.entered; settling = settle(); renewalGate.release(); }
        if (scenario === "closing") closingGate.release();
        if (scenario === "active") assert.equal((await attempt).model, model);
        else await assert.rejects(attempt, /receipt|boundary|aborted|cancelled|stale/i);
        if (settling) await settling;
        if (scenario === "cancelled") await settle();
        assertReleased(scenario, snapshot, providerStore, dispatchId, modelKey);
      } finally {
        admissionGate.release(); renewalGate.release(); closingGate.release();
        ProviderCooldownStore.prototype.claimTrial = originalClaim;
        ProviderCooldownStore.prototype.read = originalRead;
        ReliabilityV2Store.prototype.renew = originalRenew;
        ReliabilityV2Store.prototype.abandon = originalAbandon;
        process.chdir(previousCwd);
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      }
    });
  }
});
