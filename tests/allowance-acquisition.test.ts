import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { flushDebug, setupDebug } from "../debug.ts";
import { createActiveAllowanceAcquisition, type ActiveAllowanceResult } from "../modules/allowance-acquisition/pi/acquisition.ts";
import { configuredModelIds, resolveUsageBinding, usageProviders } from "../modules/allowance-acquisition/pi/providers.ts";
import { decodeCodexUsage } from "../modules/allowance-acquisition/protocols/codex.ts";
import { decodeKimiUsage } from "../modules/allowance-acquisition/protocols/kimi.ts";
import { registerDimoutRuntimeSources, publishDimoutRuntimeEvidence } from "../runtime-allowance-composition.ts";
import { emptyEconomicSnapshot } from "../modules/economics/publication.ts";
import type { ReservePolicy } from "../modules/economics/contracts.ts";
import { inspectDimoutConfig } from "../modules/dimout/configuration.ts";
import { assessDimoutRule } from "../modules/dimout/projection.ts";

const token = "e30." + Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url") + ".fixture";

it("binds active reads only to configured native provider models and one credential", async () => {
  const codex = usageProviders.find((item) => item.provider === "openai-codex")!;
  assert.deepEqual(configuredModelIds("openai-codex", [["other/x", "openai-codex/a", "openai-codex/b"]]), ["a", "b"]);
  const models = new Map(["a", "b"].map((id) => [id, { provider: codex.provider, id, api: codex.api, baseUrl: codex.modelBaseUrl }]));
  let authCalls = 0;
  const ctx = { modelRegistry: {
    find: (provider: string, id: string) => provider === codex.provider ? models.get(id) : undefined,
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: () => undefined,
    getApiKeyAndHeaders: async () => { authCalls++; return { ok: true, apiKey: token }; },
  } } as unknown as ExtensionContext;
  const signal = new AbortController().signal;
  const resolved = await resolveUsageBinding(ctx, codex, ["a", "b"], signal);
  assert.equal(resolved.kind, "ok");
  assert.equal(resolved.kind === "ok" && resolved.apiKey === token, true);
  const mismatch = { ...ctx, modelRegistry: { ...ctx.modelRegistry,
    getApiKeyAndHeaders: async (model: { id: string }) => ({ ok: true, apiKey: model.id === "a" ? token : "other" }),
  } } as unknown as ExtensionContext;
  assert.deepEqual(await resolveUsageBinding(mismatch, codex, ["a", "b"], signal), { kind: "unsupported", reason: "mixed_credentials", modelId: "b" });
  const claimless = { ...codex, requestHeaders: () => undefined };
  assert.deepEqual(await resolveUsageBinding(ctx, claimless, ["a"], signal), { kind: "unsupported", reason: "credential_binding_invalid" }, "Codex account header is required");
  const denied = { ...ctx, modelRegistry: { ...ctx.modelRegistry,
    getApiKeyAndHeaders: async () => ({ ok: false }),
  } } as unknown as ExtensionContext;
  assert.deepEqual(await resolveUsageBinding(denied, codex, ["a"], signal), { kind: "denied", reason: "credential_unavailable", modelId: "a" });
  const beforeCancellation = authCalls;
  assert.deepEqual(await resolveUsageBinding(ctx, codex, ["a", "b"], AbortSignal.abort()), { kind: "unavailable" });
  assert.equal(authCalls, beforeCancellation, "pre-cancelled work cannot start native authentication");
});

for (const cancellation of ["retirement", "deadline", "host cancellation"] as const) {
  it(`AX504-01 held native auth stops before the second model after ${cancellation}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const provider = usageProviders[0]!;
    const host = new AbortController();
    const calls: string[] = [], commits: ActiveAllowanceResult[] = [];
    let release!: (value: unknown) => void;
    const held = new Promise(resolve => { release = resolve; });
    const ctx = { signal: host.signal, modelRegistry: {
      find: (_provider: string, id: string) => ({ id, provider: provider.provider, api: provider.api, baseUrl: provider.modelBaseUrl }),
      getRegisteredProviderConfig: () => undefined,
      getRegisteredNativeProvider: () => undefined,
      getApiKeyAndHeaders: async (model: { id: string }) => {
        calls.push(model.id);
        return model.id === "first" ? held : { ok: true, apiKey: token };
      },
    } } as unknown as ExtensionContext;
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected usage GET"); });
    const owner = createActiveAllowanceAcquisition([provider]);
    const demand = () => owner.demand(ctx, { provider, modelIds: ["first", "second"] }, () => !host.signal.aborted, result => commits.push(result));
    try {
      demand();
      assert.deepEqual(calls, ["first"]);
      if (cancellation === "retirement") owner.retire();
      if (cancellation === "deadline") t.mock.timers.tick(15_000);
      if (cancellation === "host cancellation") host.abort();
      assert.equal(owner.active, 1, "unresolved native lookup retains capacity");
      demand();
      assert.deepEqual(calls, ["first"], "retired unresolved lookup cannot be replaced");
      release({ ok: true, apiKey: token });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(calls, ["first"], "no second native auth call after cancellation");
      assert.equal(fetch.mock.callCount(), 0);
      assert.equal(owner.active, 0, "settled native lookup releases capacity");
      assert.deepEqual(commits, cancellation === "deadline" ? [{ kind: "unavailable", provider: provider.provider }] : []);
    } finally { owner.retire(); }
  });
}

it("publishes provider-specific reported windows through Economics without guessing peers", () => {
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 3600;
  const codexWindows = decodeCodexUsage({ account_id: "fixture-account", rate_limit: {
    primary_window: { used_percent: 90, limit_window_seconds: 18_000, reset_at: reset },
    secondary_window: { used_percent: 101, limit_window_seconds: 604800, reset_at: reset },
  } }, now, "fixture-account");
  const kimiPayload = { usage: { limit: "100", used: "90", resetTime: new Date(reset * 1000).toISOString() },
    usages: { limit_7d: { used_ratio: 0.9, reset_time: new Date(reset * 1000).toISOString() } } };
  const kimiWindows = decodeKimiUsage(kimiPayload, now);
  assert.deepEqual(codexWindows.map((window) => window.id), ["5h"]);
  assert.deepEqual(kimiWindows.map((window) => window.id), ["weekly"]);
  const base: ReservePolicy = { mode: "policy", admission: [], sources: [], scopes: {
    codex: { kind: "provider", provider: "openai-codex" }, kimi: { kind: "provider", provider: "kimi-coding" },
  } };
  const parsed = inspectDimoutConfig({ tiers: {
    codex: { scopeRef: "codex", alternatives: ["other/alt"] }, kimi: { scopeRef: "kimi", alternatives: ["other/alt"] },
  } }, base);
  assert.ok(parsed.valid);
  const policy = registerDimoutRuntimeSources(
    registerDimoutRuntimeSources(base, parsed.policy, { provider: "openai-codex", expectedWindowIds: ["5h", "weekly"] }),
    parsed.policy, { provider: "kimi-coding", expectedWindowIds: ["weekly"] });
  assert.ok(policy);
  const first = publishDimoutRuntimeEvidence(emptyEconomicSnapshot(), policy, { provider: "openai-codex", model: "openai-codex/fixture" }, codexWindows, now);
  assert.equal(first.accepted, true);
  assert.deepEqual(assessDimoutRule({ policy, snapshot: first.snapshot, now }, parsed.policy.tiers.codex!).windowIds, ["5h", "weekly"]);
  assert.equal(assessDimoutRule({ policy, snapshot: first.snapshot, now }, parsed.policy.tiers.codex!).state, "pressure", "known pressured window remains independently usable");
  const second = publishDimoutRuntimeEvidence(first.snapshot, policy, { provider: "kimi-coding", model: "kimi-coding/fixture" }, kimiWindows, now);
  assert.equal(second.accepted, true);
  assert.equal(assessDimoutRule({ policy, snapshot: second.snapshot, now }, parsed.policy.tiers.kimi!).state, "pressure");
  assert.deepEqual(decodeKimiUsage({ ...kimiPayload, usages: { limit_7d: { used_ratio: 0, reset_time: new Date(reset * 1000).toISOString() } } }, now), []);
});

it("CR504 decimal percentage preserves inclusive pressure through publication", () => {
  const now = 1000;
  const base: ReservePolicy = { mode: "observe", admission: [], sources: [], scopes: { quota: { kind: "provider", provider: "openai-codex" } } };
  const parsed = inspectDimoutConfig({ tiers: { general: { scopeRef: "quota", windowId: "5h", alternatives: ["other/a"], remainingRatioAtOrBelow: 0.199 } } }, base);
  assert.ok(parsed.valid);
  const policy = registerDimoutRuntimeSources(base, parsed.policy, { provider: "openai-codex", expectedWindowIds: ["5h", "weekly"] });
  assert.ok(policy);
  for (const [used, state] of [[80.1, "pressure"], [80.100000001, "pressure"], [80.099999999, "healthy"]] as const) {
    const windows = decodeCodexUsage({ account_id: "fixture-account", rate_limit: { primary_window: {
      used_percent: used, limit_window_seconds: 18000, reset_at: 3600,
    } } }, now, "fixture-account");
    const published = publishDimoutRuntimeEvidence(emptyEconomicSnapshot(), policy, { provider: "openai-codex", model: "openai-codex/a" }, windows, now);
    assert.equal(published.accepted, true);
    assert.equal(assessDimoutRule({ policy, snapshot: published.snapshot, now }, parsed.policy.tiers.general!).state, state,
      `inclusive decimal threshold must preserve ${used} percent`);
  }
});

it("traces allowance acquisition stages without credentials or raw provider data", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "bifrost-allowance-trace-"));
  const path = join(directory, "trace.jsonl");
  const provider = {
    ...usageProviders.find((item) => item.provider === "kimi-coding")!,
    decode: () => Array.from({ length: 5 }, (_, index) => ({
      id: `window-${index}`, remaining: 0.5, resetsAt: Date.now() + 3_600_000,
    })),
  };
  const apiKey = "fixture-secret-key";
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const payload = {
    usage: { limit: "100", used: "25", resetTime: resetsAt },
    usages: { limit_7d: { used_ratio: 0.25, reset_time: resetsAt } },
    private_response_canary: "raw-provider-response-must-not-be-logged",
  };
  const ctx = { modelRegistry: {
    find: (_provider: string, id: string) => ({ id, provider: provider.provider, api: provider.api, baseUrl: provider.modelBaseUrl }),
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: () => undefined,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey }),
  } } as unknown as ExtensionContext;
  const fetch = t.mock.method(globalThis, "fetch", async (
    _input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${apiKey}`);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  });
  const owner = createActiveAllowanceAcquisition([provider]);
  setupDebug({ enabled: true, path }, directory);
  try {
    const result = await new Promise<ActiveAllowanceResult>((resolve) => {
      owner.demand(ctx, { provider, modelIds: ["fixture-model"] }, () => true, resolve);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await flushDebug(1_000);

    assert.equal(result.kind, "invalid");
    assert.equal(fetch.mock.callCount(), 1);
    const events = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.event), [
      "credential_binding_started", "demand_started", "credential_binding_finished", "usage_request_started",
      "http_response_received", "http_response_body_decoded", "usage_request_finished", "usage_windows_decoded", "demand_settled",
    ]);
    const windows = events.find((event) => event.event === "usage_windows_decoded");
    assert.equal(windows.kind, "invalid");
    assert.equal(windows.windows.length, 4, "trace retains at most four decoded windows");
    assert.ok(windows.windows.every((window: { id?: unknown; remainingRatio?: unknown }) => typeof window.id === "string"
      && typeof window.remainingRatio === "number"));
    const trace = JSON.stringify(events);
    assert.equal(trace.includes(apiKey), false);
    assert.equal(trace.includes(payload.private_response_canary), false);
    assert.equal(trace.includes(JSON.stringify(payload)), false);
  } finally {
    owner.retire();
    await flushDebug(1_000);
    setupDebug({ enabled: false, path }, directory);
    await rm(directory, { recursive: true, force: true });
  }
});

it("D498 loss of native binding reports unsupported authority rather than malformed metadata", async () => {
  const provider = usageProviders[0]!;
  const ctx = { modelRegistry: {
    find: () => undefined,
  } } as unknown as ExtensionContext;
  const owner = createActiveAllowanceAcquisition([provider]);
  try {
    const result = await new Promise<ActiveAllowanceResult>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("missing acquisition outcome")), 1000);
      owner.demand(ctx, { provider, modelIds: ["missing"] }, () => true, (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
    });
    assert.deepEqual(result, { kind: "unsupported", provider: provider.provider });
  } finally {
    owner.retire();
  }
});

it("D498 foreign account response cannot establish allowance evidence", () => {
  const now = Date.now();
  const payload = { account_id: "foreign", rate_limit: { primary_window: {
    used_percent: 90, limit_window_seconds: 18_000, reset_at: Math.floor(now / 1000) + 3600,
  } } };
  assert.deepEqual(decodeCodexUsage(payload, now, "fixture-account"), []);
  assert.equal(usageProviders[0]!.decode(payload, now, token), "denied", "foreign account must revoke binding authority");
  assert.deepEqual(usageProviders[0]!.decode({ rate_limit: payload.rate_limit }, now, token), []);
});
