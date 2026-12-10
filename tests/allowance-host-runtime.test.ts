import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import bifrost from "../index.ts";
import { makeModel } from "./helpers.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const token = (id: string) => "e30." + Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: id } })).toString("base64url") + ".fixture";
type Hook = (event: any, ctx: ExtensionContext) => Promise<unknown>;

function harness(t: TestContext, pool: string | string[] = ["openai-codex/a"]) {
  const previousCwd = process.cwd(), previousAgent = process.env.PI_CODING_AGENT_DIR;
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-allowance-host-")), agent = join(cwd, "agent");
  mkdirSync(agent); mkdirSync(join(cwd, ".pi"));
  const config = { schemaVersion: 2, enabled: true, default: "general", models: { general: pool }, rules: [], classifier: { enabled: false },
    economics: { mode: "observe", admission: [], sources: [], scopes: { quota: { kind: "provider", provider: "openai-codex" } },
      dimout: { tiers: { general: { scopeRef: "quota", windowId: "5h", alternatives: ["openai-codex/a"], allowSameScope: true, maxAgeMs: 30000 } } } } };
  const path = join(cwd, ".pi", "bifrost.json");
  writeFileSync(path, JSON.stringify(config));
  process.chdir(cwd); process.env.PI_CODING_AGENT_DIR = agent;
  const models = ["a", "b"].map(id => ({ ...makeModel("openai-codex", id), api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }));
  const authCalls: string[] = [], reads: string[] = [];
  const keys = new Map(models.map(model => [model.id, token("fixture")]));
  const handlers = new Map<string, Hook>();
  let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
  const ctx = { cwd, mode: "print", hasUI: false, model: models[0], signal: new AbortController().signal,
    sessionManager: { getSessionId: () => "allowance", getHeader: () => ({ id: "allowance" }), getBranch: () => [] },
    modelRegistry: { getAvailable: () => models, getAll: () => models, find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
      getRegisteredProviderConfig: () => undefined, getRegisteredNativeProvider: () => undefined,
      getProviderAuthStatus: () => ({ configured: true }), getAvailableOfType: async () => [], getModelsOfType: () => [],
      refresh: async () => ({ refreshed: [], errors: new Map() }),
      getApiKeyAndHeaders: async (model: { id: string }) => { authCalls.push(model.id); return { ok: true, apiKey: keys.get(model.id) }; },
    }, ui: { setStatus() {}, setWidget() {}, notify() {}, setWorkingMessage() {}, setWorkingVisible() {} },
  } as unknown as ExtensionContext;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(init?.method, "GET");
    reads.push(String(input));
    return Response.json({ account_id: "fixture", rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 18000, reset_at: reset } } });
  });
  bifrost({ on: (name: string, handler: Hook) => handlers.set(name, handler), registerVirtualModel() {},
    registerCommand(name: string, definition: { handler: typeof command }) { if (name === "bifrost") command = definition.handler; },
  } as unknown as ExtensionAPI);
  const event = (name: string) => handlers.get(name)!({}, ctx);
  t.after(async () => {
    try { await event("session_shutdown"); } finally {
      process.chdir(previousCwd);
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  async function inspect() {
    const lines: string[] = [], old = console.error;
    console.error = (...args) => { lines.push(args.join(" ")); };
    try { await command("inspect --json", ctx); } finally { console.error = old; }
    const json = lines.find(line => line.startsWith("[bifrost-json] "));
    assert.ok(json);
    return JSON.parse(json.slice("[bifrost-json] ".length));
  }
  return { ctx, models, keys, authCalls, reads, event, inspect, command, path, config };
}

for (const pool of ["openai-codex/a", ["openai-codex/a"], ["openai-codex/a", "codex"]]) {
  it(`CR504 host acquisition uses routing pool semantics ${JSON.stringify(pool)}`, async t => {
    const h = harness(t, pool);
    await h.event("session_start"); await flush();
    assert.equal(h.reads.length, 1, "accepted scalar and pattern pools must acquire");
    assert.deepEqual(h.authCalls, Array.isArray(pool) && pool.includes("codex") ? ["a", "b"] : ["a"], "every routed physical model must be validated");
    assert.equal((await h.inspect()).economics.sources.length, 1);
  });
}

for (const mismatch of ["credential", "origin", "api"] as const) {
  it(`CR504 host rejects unqualified pattern candidate ${mismatch}`, async t => {
    const h = harness(t, ["openai-codex/a", "codex"]);
    if (mismatch === "credential") h.keys.set("b", token("other"));
    if (mismatch === "origin") h.models[1]!.baseUrl = "https://unsupported.invalid";
    if (mismatch === "api") h.models[1]!.api = "openai-completions";
    await h.event("session_start"); await flush();
    assert.equal(h.reads.length, 0, "unqualified expanded candidate must prevent provider acquisition");
    assert.equal((await h.inspect()).economics.sources.length, 0);
  });
}

it("CR504 host refresh honors the configured max age without inspection reads", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = harness(t);
  await h.event("session_start"); await flush();
  t.mock.timers.tick(30000);
  await h.event("turn_start"); await flush();
  assert.equal(h.reads.length, 1, "maximum-age equality remains fresh");
  t.mock.timers.tick(1000);
  await h.inspect();
  assert.equal(h.reads.length, 1, "inspection remains read-only after configured expiry");
  // The spacing clock is monotonic, so advance it with the same elapsed time.
  const start = performance.now();
  t.mock.method(performance, "now", () => start + 31000);
  await h.event("turn_start"); await flush();
  assert.equal(h.reads.length, 2, "eligible demand must renew configured stale evidence");
  assert.equal((await h.inspect()).economics.dimout.rules[0].state, "pressure");
});

it("CR504 host reload and disable preserve Retry-After until its exact boundary", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = harness(t), read = globalThis.fetch, start = performance.now();
  let elapsed = 0, attempts = 0;
  t.mock.method(performance, "now", () => start + elapsed);
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    attempts++;
    if (attempts === 1) return new Response("{}", { status: 429, headers: { "retry-after": "180" } });
    return read(input, init);
  });
  await h.event("session_start"); await flush();
  await h.command("reload", h.ctx); await flush();
  await h.command("off", h.ctx);
  await h.command("on", h.ctx); await flush();
  assert.equal(attempts, 1, "reload and re-enable must preserve provider Retry-After");
  elapsed = 179999; t.mock.timers.tick(elapsed);
  await h.event("turn_start"); await flush();
  await h.inspect();
  assert.equal(attempts, 1, "demand and inspection must not bypass the retry deadline");
  elapsed++; t.mock.timers.tick(1);
  await h.event("turn_start"); await flush();
  assert.equal(attempts, 2, "the exact retry deadline must admit one fresh demand");
  assert.equal((await h.inspect()).economics.dimout.rules[0].state, "pressure");
});

it("CR504 duplicate native session activation keeps its startup read", async t => {
  const h = harness(t);
  await h.event("session_start"); await flush();
  assert.equal(h.reads.length, 1, "the first activation starts one usage read");
  // A host may notify session_start twice for the same bound replacement. The
  // second notification must not retire the live read and start another.
  await h.event("session_start"); await flush();
  assert.equal(h.reads.length, 1, "a duplicate activation must keep the startup read");
  assert.equal((await h.inspect()).economics.sources.length, 1);
});

it("CR504 host reports a configured model removed from the registry as unsupported", async t => {
  const h = harness(t, ["openai-codex/a", "openai-codex/removed"]);
  await h.event("session_start"); await flush();
  const evidence = (await h.inspect()).economics;
  assert.ok(evidence.diagnostics.some((item: { code: string }) => item.code === "allowance.unsupported_binding"),
    "a removed configured model must retire facts and report unsupported binding");
  assert.equal(h.reads.length, 0, "an unresolvable binding must not start a usage GET");
  assert.equal(evidence.sources.length, 0);
});

it("CR504 retired startup cannot admit work after its asynchronous cleanup", async t => {
  const h = harness(t);
  const pendingStart = h.event("session_start");
  const pendingShutdown = h.event("session_shutdown");
  await pendingStart; await pendingShutdown; await flush();
  assert.equal(h.authCalls.length, 0, "retired startup must not start native credential work");
  assert.equal(h.reads.length, 0, "retired startup must not acquire allowance");
  await h.event("session_start"); await flush();
  assert.equal(h.reads.length, 1, "the next authorized activation must still acquire");
});
