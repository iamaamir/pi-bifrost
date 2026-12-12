import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import bifrostExtension from "../index.ts";
import { TYPE_SAFE_API_KEY_ENV } from "../classifier-backends.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { makeModel } from "./helpers.ts";

describe("Auto route classifier fallback notice", () => {
  it("explains a TypeSafe timeout, regex miss, and default tier", async () => {
    const previousCwd = process.cwd();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousApiKey = process.env[TYPE_SAFE_API_KEY_ENV];
    const previousFetch = globalThis.fetch;
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-auto-fallback-reason-"));
    const agentDir = join(cwd, "agent");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const config = {
      enabled: true,
      default: "general",
      strategy: "first",
      classifier: {
        enabled: true,
        backend: "typesafe",
        fallback: "regex",
        typesafe: { timeoutMs: 100, maxAttempts: 1, debug: false },
      },
      cache: { enabled: false },
      debug: { enabled: false },
      models: { quick: ["fixture/quick"], general: ["fixture/generation"] },
      rules: [{ pattern: "MATCH_REGEX", model: "quick" }],
    };
    writeFileSync(join(cwd, ".pi", "bifrost.json"), JSON.stringify(config));

    const generation = makeModel("fixture", "generation");
    const quick = makeModel("fixture", "quick");
    const models: Model<Api>[] = [generation, quick];
    const notifications: Array<{ message: string; type?: string }> = [];
    const sessionManager = { getHeader: () => ({ id: "auto-fallback-reason" }), getBranch: () => [] };
    let definition: VirtualModelDefinition | undefined;
    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      model: { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" },
      modelRegistry: {
        getAvailable: () => models,
        find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
        getProviderAuthStatus: () => ({ configured: false }),
        getAvailableOfType: async () => [],
        refresh: async () => ({ refreshed: [], errors: new Map() }),
      },
      sessionManager,
      ui: {
        theme: { fg: (_color: string, text: string) => text },
        notify: (message: string, type?: string) => { notifications.push({ message, type }); },
        setStatus: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
      },
    } as unknown as ExtensionContext;
    const pi = {
      registerVirtualModel: (registered: VirtualModelDefinition) => { definition = registered; },
      registerCommand: () => {},
      on: () => () => {},
      setModel: async () => true,
    } as unknown as ExtensionAPI;
    const request: ModelRouteRequest = {
      model: ctx.model,
      reason: "user",
      thinkingLevel: "low",
      messages: [{ role: "user", content: [{ type: "text", text: "NO_DETAIL_PROMPT" }] }],
    } as unknown as ModelRouteRequest;

    try {
      process.chdir(cwd);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.env[TYPE_SAFE_API_KEY_ENV] = "test-only-key";
      globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(signal?.reason ?? new Error("aborted"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      })) as typeof fetch;

      bifrostExtension(pi);
      assert.ok(definition?.route);
      const route = definition.route as (request: ModelRouteRequest, context: ExtensionContext) => Promise<{ model: Model<Api> }>;
      assert.equal((await route(request, ctx)).model, generation);
      const notice = notifications.find(({ message }) => message.startsWith("Bifrost auto:"))?.message;
      assert.equal(notice, "Bifrost auto: general → fixture/generation (fallback: TypeSafe timeout → regex no match → default general)");
      assert.doesNotMatch(notice ?? "", /NO_DETAIL_PROMPT|test-only-key/u);

      const regexRequest = {
        ...request,
        messages: [{ role: "user", content: [{ type: "text", text: "MATCH_REGEX" }] }],
      } as unknown as ModelRouteRequest;
      assert.equal((await route(regexRequest, ctx)).model, quick);
      const routeNotices = notifications.filter(({ message }) => message.startsWith("Bifrost auto:")).map(({ message }) => message);
      assert.match(routeNotices[1] ?? "", /^Bifrost auto: quick → fixture\/quick \(fallback: TypeSafe (?:timeout|circuit open) → regex matched\)$/u);
    } finally {
      globalThis.fetch = previousFetch;
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousApiKey === undefined) delete process.env[TYPE_SAFE_API_KEY_ENV];
      else process.env[TYPE_SAFE_API_KEY_ENV] = previousApiKey;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
