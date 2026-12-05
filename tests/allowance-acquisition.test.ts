import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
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
  const ctx = { modelRegistry: {
    find: (provider: string, id: string) => provider === codex.provider ? models.get(id) : undefined,
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: () => undefined,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: token }),
  } } as unknown as ExtensionContext;
  assert.equal((await resolveUsageBinding(ctx, codex, ["a", "b"]))?.apiKey === token, true);
  const mismatch = { ...ctx, modelRegistry: { ...ctx.modelRegistry,
    getApiKeyAndHeaders: async (model: { id: string }) => ({ ok: true, apiKey: model.id === "a" ? token : "other" }),
  } } as unknown as ExtensionContext;
  assert.equal(await resolveUsageBinding(mismatch, codex, ["a", "b"]), undefined);
  const claimless = { ...codex, requestHeaders: () => undefined };
  assert.equal(await resolveUsageBinding(ctx, claimless, ["a"]), undefined, "Codex account header is required");
});

it("publishes provider-specific reported windows through Economics without guessing peers", () => {
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 3600;
  const codexWindows = decodeCodexUsage({ account_id: "fixture-account", rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 18_000, reset_at: reset } } }, now, "fixture-account");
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

it("D498 loss of native binding denies authority rather than retaining fresh facts as malformed metadata", async () => {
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
    assert.deepEqual(result, { kind: "denied", provider: provider.provider });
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
  assert.equal(usageProviders[0]!.decode(payload, now, token), "denied");
  assert.deepEqual(usageProviders[0]!.decode({ rate_limit: payload.rate_limit }, now, token), []);
});
