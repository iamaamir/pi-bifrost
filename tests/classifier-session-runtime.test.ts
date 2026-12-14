import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import bifrostExtension from "../index.ts";
import { TYPE_SAFE_API_KEY_ENV } from "../classifier-backends.ts";
import { flushDebug } from "../debug.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { makeModel } from "./helpers.ts";

describe("classifier session isolation", () => {
  it("isolates session overrides, in-flight aborts, and pipelines", { timeout: 15_000 }, async () => {
    const previousCwd = process.cwd();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousApiKey = process.env[TYPE_SAFE_API_KEY_ENV];
    const previousFetch = globalThis.fetch;
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-classifier-session-"));
    const agentDir = join(cwd, "agent");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const config = {
      enabled: true,
      default: "quick",
      strategy: "first",
      classifier: {
        enabled: true,
        backend: "typesafe",
        fallback: "prompt",
        model: "fixture/prompt",
        criteria: { quick: "Small, bounded work.", general: "Larger implementation work." },
        totalTimeoutMs: 10_000,
        typesafe: { timeoutMs: 5_000, maxAttempts: 1, debug: false },
      },
      cache: { enabled: true, threshold: 1, ttlHours: 1 },
      models: { quick: ["fixture/quick"], general: ["fixture/general"] },
      rules: [],
    };
    writeFileSync(join(cwd, ".pi", "bifrost.json"), JSON.stringify(config));

    const quick = makeModel("fixture", "quick");
    const general = makeModel("fixture", "general");
    const prompt = makeModel("fixture", "prompt");
    const models: Model<Api>[] = [quick, general, prompt];
    let sessionAId = "session-a";
    const managers = ["session-a", "session-b"].map((id) => ({
      getSessionId: () => id === "session-a" ? sessionAId : id,
      getHeader: () => ({ id }),
      getBranch: () => [],
    }));
    const makeContext = (sessionManager: Pick<typeof managers[number], "getSessionId" | "getHeader"> & Pick<ExtensionContext["sessionManager"], "getBranch">): ExtensionContext => ({
      cwd,
      mode: "rpc",
      hasUI: false,
      model: { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" },
      modelRegistry: {
        getAvailable: () => models,
        find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
        getProviderAuthStatus: () => ({ configured: false }),
        getAvailableOfType: async () => [],
        refresh: async () => ({ refreshed: [], errors: new Map() }),
        streamSimple: () => {
          promptRequests += 1;
          return { result: async () => ({ content: [{ type: "text", text: "general" }] }) };
        },
      },
      sessionManager,
      ui: {
        theme: { fg: (_color: string, text: string) => text },
        notify: () => {},
        setStatus: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
      },
    } as unknown as ExtensionContext);
    const [ctxA, ctxB] = managers.map(makeContext) as [ExtensionContext, ExtensionContext];
    let definition: VirtualModelDefinition | undefined;
    let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
    let sessionStart: ((event: { reason: "new" | "fork" | "resume" | "reload" | "startup" }, ctx: ExtensionContext) => Promise<void>) | undefined;
    let directRequests = 0;
    let promptRequests = 0;
    const pendingSignals = new Map<number, AbortSignal>();
    let releaseSessionA: ((response: Response) => void) | undefined;
    let releaseSessionB: ((response: Response) => void) | undefined;
    const choiceResponse = (choice: string): Response => new Response(JSON.stringify({
      model: "jev-1.13.0",
      answers: { tier: { type: "choice", choice, confidence: 0.95, probabilities: { quick: choice === "quick" ? 0.95 : 0.05, general: choice === "general" ? 0.95 : 0.05 } } },
    }), { status: 200 });

    try {
      process.chdir(cwd);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.env[TYPE_SAFE_API_KEY_ENV] = "test-only-key";
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        directRequests += 1;
        if (directRequests === 3 || directRequests === 4 || directRequests === 7) {
          const requestNumber = directRequests;
          const signal = init?.signal ?? undefined;
          if (signal) pendingSignals.set(requestNumber, signal);
          return await new Promise<Response>((resolve, reject) => {
            if (requestNumber === 3) {
              // Deliberately ignore the abort; settle only after off/on.
              releaseSessionA = resolve;
              return;
            }
            if (requestNumber === 4) releaseSessionB = resolve;
            const abort = () => reject(signal?.reason ?? new Error("aborted"));
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          });
        }
        return choiceResponse(directRequests === 1 ? "quick" : "general");
      }) as typeof fetch;
      const pi = {
        registerVirtualModel: (registered: VirtualModelDefinition) => { definition = registered; },
        registerCommand: (_name: string, options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => { command = options.handler; },
        on: (name: string, handler: typeof sessionStart) => {
          if (name === "session_start") sessionStart = handler;
          return () => {};
        },
        setModel: async () => true,
      } as unknown as ExtensionAPI;
      bifrostExtension(pi);
      assert.ok(definition?.route);
      assert.ok(command);
      const route = definition.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: Model<Api> }>;
      const request = (text: string): ModelRouteRequest => ({
        model: ctxA.model,
        reason: "user",
        thinkingLevel: "low",
        messages: [{ role: "user", content: [{ type: "text", text }] }],
      } as unknown as ModelRouteRequest);

      assert.equal((await route(request("shared prompt"), ctxA)).model, quick);
      assert.equal((await route(request("shared prompt"), ctxB)).model, general, "session B must use its own classifier pipeline");
      assert.equal(directRequests, 2);

      const waitForRequest = async (number: number): Promise<void> => {
        for (let attempt = 0; attempt < 100 && !pendingSignals.has(number); attempt += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.ok(pendingSignals.has(number), `TypeSafe request ${number} started`);
      };
      const pendingRouteA = route(request("pending classification A"), ctxA);
      const rejectedA = assert.rejects(pendingRouteA, /no configured tier|classifier settings changed/i);
      await waitForRequest(3);
      const pendingRouteB = route(request("pending classification B"), ctxB);
      await waitForRequest(4);
      await command("classifier off", ctxA);
      assert.equal(pendingSignals.get(3)?.aborted, true, "session A off aborts its in-flight classifier request");
      assert.equal(pendingSignals.get(4)?.aborted, false, "session A off does not abort session B's classifier request");
      await rejectedA;
      assert.ok(releaseSessionB);
      releaseSessionB(choiceResponse("general"));
      assert.equal((await pendingRouteB).model, general, "session B's in-flight classification completes");
      assert.equal(promptRequests, 0);

      const modelB = await route(request("session B after A opted out"), ctxB);
      assert.equal(modelB.model, general, "session B classifier remains enabled");
      assert.equal(directRequests, 5, "session B still makes its own direct classifier request");
      assert.equal(promptRequests, 0, "aborting direct classification must not start prompt fallback");

      assert.equal((await route(request("shared prompt"), ctxB)).model, general, "B retains its local hit");
      assert.equal(directRequests, 5);
      await command("classifier on", ctxA);
      assert.ok(releaseSessionA);
      releaseSessionA(choiceResponse("quick"));
      assert.equal((await route(request("pending classification A"), ctxA)).model, general, "late old result must not be reused");
      assert.equal(directRequests, 6, "fresh result requires a new request");
      assert.equal((await route(request("pending classification A"), ctxA)).model, general);
      assert.equal(directRequests, 6, "fresh session-local decision is reusable");
      const replacedRoute = route(request("pending old session"), ctxA);
      await waitForRequest(7);
      sessionAId = "session-c";
      await command("classifier status", ctxA);
      assert.equal(pendingSignals.get(7)?.aborted, true, "replacing session aborts old classifier");
      await assert.rejects(replacedRoute, /classifier settings changed/i);
      assert.equal(promptRequests, 0, "replaced session cannot start prompt fallback");

      let selectedBeforeReplacement = false;
      const dispatchContext = {
        ...ctxA,
        hasUI: true,
        ui: { ...ctxA.ui, notify: (message: string) => {
          if (message.startsWith("Bifrost auto:")) {
            selectedBeforeReplacement = true;
            sessionAId = "session-d";
          }
        } },
      } as ExtensionContext;
      await assert.rejects(route(request("replace after selection"), dispatchContext), /changed before dispatch/i);
      assert.equal(selectedBeforeReplacement, true, "session changed after selection and before dispatch");

      assert.ok(sessionStart);
      let sharedBranch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]> = [];
      const sharedManagers = ["shared-a", "shared-b"].map((id) => ({
        getSessionId: () => id,
        getHeader: () => ({ id }),
        getBranch: () => sharedBranch,
      }));
      const [sharedA, sharedB] = sharedManagers.map(makeContext) as [ExtensionContext, ExtensionContext];
      await sessionStart({ reason: "new" }, sharedA);
      await sessionStart({ reason: "new" }, sharedB);
      directRequests = 0;
      let releaseSharedB: ((response: Response) => void) | undefined;
      globalThis.fetch = (async () => {
        directRequests += 1;
        if (directRequests === 2) return await new Promise<Response>((resolve) => { releaseSharedB = resolve; });
        return choiceResponse(directRequests === 1 ? "quick" : "general");
      }) as typeof fetch;
      assert.equal((await route(request("O-T2 shared seed"), sharedA)).model, quick);
      assert.equal((await route(request("O-T2 shared seed"), sharedB)).model, quick, "B is admitted to A's shared cache");
      assert.equal(directRequests, 1, "B's shared hit bypasses classifier");
      const pendingSharedB = route(request("O-T2 B pending write"), sharedB);
      for (let attempt = 0; attempt < 100 && !releaseSharedB; attempt += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.ok(releaseSharedB, "B classification started");
      await command("classifier off", sharedA);
      assert.equal((await route(request("O-T2 shared seed"), sharedB)).model, quick, "O-T2 B retains shared hit after A off");
      assert.equal(directRequests, 2, "B's pending request remains the only new classifier call");
      releaseSharedB(choiceResponse("general"));
      assert.equal((await pendingSharedB).model, general, "O-T2 B pending classification completes and writes");
      assert.equal((await route(request("O-T2 B pending write"), sharedB)).model, general);
      assert.equal(directRequests, 2, "B reuses its write while A is off");
      await command("classifier on", sharedA);
      assert.equal((await route(request("O-T2 shared seed"), sharedA)).model, general, "A cannot reuse pre-off shared entry");
      assert.equal(directRequests, 3);
      assert.equal((await route(request("O-T2 B later write"), sharedB)).model, general);
      assert.equal(directRequests, 4);
      assert.equal((await route(request("O-T2 B later write"), sharedA)).model, general, "B write cannot restore A shared access");
      assert.equal(directRequests, 5, "A classifies independently after B's later write");
      assert.equal((await route(request("O-T2 B later write"), sharedB)).model, general);
      assert.equal(directRequests, 5, "B retains its later shared write");
      await sessionStart({ reason: "new" }, sharedA);
      assert.equal((await route(request("O-T2 B pending write"), sharedA)).model, general);
      assert.equal(directRequests, 6, "O-T4 duplicate new cannot read B's shared write after A off/on");
      const fork = makeContext({ getSessionId: () => "fork", getHeader: () => ({ id: "fork" }), getBranch: () => [] });
      await sessionStart({ reason: "fork" }, fork);
      assert.equal((await route(request("O-T2 shared seed"), fork)).model, general, "O-T4 fork cannot inherit the shared quick decision");
      assert.equal(directRequests, 7, "O-T4 fork must classify instead of reading shared cache");
      assert.equal((await route(request("O-T2 shared seed"), fork)).model, general);
      assert.equal(directRequests, 7, "fork may reuse its fresh local decision");
      async function assertUncertainLifecycles(): Promise<void> {
        assert.ok(sessionStart);
        for (const reason of ["resume", "reload", "startup"] as const) {
          const uncertain = makeContext({ getSessionId: () => reason, getHeader: () => ({ id: reason }), getBranch: () => [] });
          await sessionStart({ reason }, uncertain);
          const before: number = directRequests;
          assert.equal((await route(request("O-T2 shared seed"), uncertain)).model, general, `O-T4 ${reason} cannot inherit shared quick decision`);
          assert.equal(directRequests, before + 1);
          await sessionStart({ reason: "new" }, uncertain);
          assert.equal((await route(request("O-T2 B pending write"), uncertain)).model, general);
          assert.equal(directRequests, before + 2, `O-T4 ${reason} then duplicate new cannot restore shared authority`);
        }
        const missing = makeContext({ getSessionId: () => "", getHeader: () => ({ id: "" }), getBranch: () => [] });
        await sessionStart({ reason: "new" }, missing);
        const beforeMissing = directRequests;
        await route(request("O-T2 shared seed"), missing);
        await route(request("O-T2 shared seed"), missing);
        assert.equal(directRequests, beforeMissing + 2, "O-T4 missing identity bypasses both shared and local reuse");
      }
      await assertUncertainLifecycles();
      sharedBranch = [{ type: "custom", customType: "fixture-branch", data: {}, id: "alternate", parentId: null, timestamp: new Date().toISOString() }];
      const beforeBranch = directRequests;
      await route(request("O-T4 peer write on alternate branch"), sharedB);
      await sessionStart({ reason: "new" }, sharedA);
      await route(request("O-T4 peer write on alternate branch"), sharedA);
      assert.equal(directRequests, beforeBranch + 2, "O-T4 same-identity alternate branch cannot regrant A shared access");
    } finally {
      await flushDebug();
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousApiKey === undefined) delete process.env[TYPE_SAFE_API_KEY_ENV];
      else process.env[TYPE_SAFE_API_KEY_ENV] = previousApiKey;
      globalThis.fetch = previousFetch;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
