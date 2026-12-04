import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionContext, AfterProviderResponseEvent, ProviderStreamEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { codexAllowance } from "../modules/allowance-acquisition/pi/codex.ts";
import { createAllowanceObserver, settledUniqueResponse, type AllowanceCapability } from "../modules/allowance-acquisition/pi/observer.ts";
import { registerDimoutRuntimeSources, publishDimoutRuntimeEvidence, runtimeAllowanceScopeBlocker, describeAllowanceScopes, recordAllowanceAttempt } from "../runtime-allowance-composition.ts";
import { emptyEconomicSnapshot, retireRuntimeEconomicEvidence } from "../modules/economics/publication.ts";
import { retireRuntimeEconomicSource } from "../modules/economics/immutability.ts";
import type { ReservePolicy } from "../modules/economics/contracts.ts";
import { inspectDimoutConfig } from "../modules/dimout/configuration.ts";
import { assessDimoutRule, projectDimout } from "../modules/dimout/projection.ts";

// Synthetic second producer. Deliberately distinct header names, status and windows;
// this is a seam control, not a claim of another native provider's qualification.
const fixtureCapability: AllowanceCapability = {
  binding: { provider: "fixture-beta", expectedWindowIds: ["daily", "monthly"] },
  headerNames: ["x-fixture-day", "x-fixture-month"],
  hostRejection: (_pi, ctx) => ctx.mode === "print" ? undefined : "allowance.unsupported_host",
  qualify: (evidence, event, ctx) => settledUniqueResponse(evidence, event, ctx, 201) ? undefined : "allowance.attribution_unavailable",
  decode: (headers, now) => [["daily", "x-fixture-day"], ["monthly", "x-fixture-month"]].flatMap(([id, key]) => {
    if (!id || !key || headers[key] === undefined) return [];
    const remaining = Number(headers[key]);
    return Number.isFinite(remaining) && remaining >= 0 && remaining <= 1 ? [{ id, remaining, resetsAt: now + 60_000 }] : [];
  }),
};

const base: ReservePolicy = { mode: "policy", admission: [], sources: [],
  scopes: { beta: { kind: "provider", provider: "fixture-beta" }, codex: { kind: "provider", provider: "openai-codex" } } };

function policies() {
  const parsed = inspectDimoutConfig({ tiers: {
    beta: { scopeRef: "beta", alternatives: ["other/alt"] },
    codex: { scopeRef: "codex", alternatives: ["other/alt"] },
  } }, base);
  assert.ok(parsed.valid);
  return parsed.policy;
}

function collect(capability: AllowanceCapability, headers: Record<string, string>, options: { unsupported?: boolean; duplicate?: boolean; retired?: boolean; status?: number; beforeFinish?: () => void } = {}) {
  const observer = createAllowanceObserver({} as ExtensionAPI, [codexAllowance, capability]);
  const config = {};
  const message = { role: "assistant", stopReason: "stop", provider: "fixture-beta", model: "main", api: "fixture-api" };
  const ctx = {
    mode: options.unsupported ? "tui" : "print",
    sessionManager: { getSessionId: () => "session", getBranch: () => [{ type: "message", id: "entry", message }] },
  } as unknown as ExtensionContext;
  const response = { status: options.status ?? 201, headers } as AfterProviderResponseEvent;
  observer.start(ctx, 1, config, 1);
  observer.response(response, ctx);
  if (options.duplicate) observer.response(response, ctx);
  observer.stream({ provider: message.provider, model: message.model, api: message.api } as unknown as ProviderStreamEvent, ctx);
  if (options.retired) observer.retire();
  options.beforeFinish?.();
  return observer.finish({ message, messageEntryId: "entry", turnIndex: 1 } as unknown as TurnEndEvent, ctx, config, 1);
}

function publish(capability: AllowanceCapability, headers: Record<string, string>) {
  const result = collect(capability, headers);
  assert.ok(result && !("reason" in result));
  const dimout = policies();
  const policy = registerDimoutRuntimeSources(base, dimout, result.binding)!;
  assert.equal(policy.sources.length, 1, "registration is limited to the qualified provider");
  assert.equal(policy.sources[0]!.scopeRef, "beta");
  const published = publishDimoutRuntimeEvidence(emptyEconomicSnapshot(), policy, result.dispatch, result.windows, result.observedAt);
  assert.ok(published.accepted);
  return { result, policy, dimout, snapshot: published.snapshot };
}

it("second capability traverses shared collection, source binding, canonical publication and pressure projection", () => {
  const { result, policy, dimout, snapshot } = publish(fixtureCapability, {
    "x-fixture-day": "0.8", "x-fixture-month": "0.2", "x-codex-primary-used-percent": "99",
  });
  assert.deepEqual(snapshot.signals[0]!.windows.map((window) => window.id), ["daily", "monthly"]);
  const input = { policy, snapshot, dimout, now: result.observedAt, intent: "automatic_classified_tier" as const,
    requestedTier: "beta", evaluatedTier: "beta", candidates: [
      { provider: "fixture-beta", model: "fixture-beta/main" }, { provider: "other", model: "other/alt" },
    ] };
  assert.equal(assessDimoutRule(input, dimout.tiers.beta!).state, "pressure");
  assert.equal(assessDimoutRule(input, dimout.tiers.codex!).state, "inactive");
  const observed = projectDimout({ ...input, dimout: { ...dimout, mode: "observe" } });
  assert.equal(observed.status, "would_prefer");
  assert.deepEqual(projectDimout(input), { status: "preferred", reason: "pressure_reached", modelKeys: ["other/alt"] });
  const foreign = { provider: "openai-codex", model: "openai-codex/m" };
  assert.equal(publishDimoutRuntimeEvidence(snapshot, policy, foreign, result.windows, result.observedAt).snapshot, snapshot);
  const invalid = publishDimoutRuntimeEvidence(snapshot, policy, result.dispatch, [{ id: "foreign", remaining: 0.1, resetsAt: result.observedAt + 60_000 }], result.observedAt);
  assert.equal(invalid.accepted, false, "known coverage rejects a foreign window");
  assert.equal(invalid.snapshot, snapshot);
  const forged = { ...policy, scopes: { ...policy.scopes, beta: { kind: "provider" as const, provider: foreign.provider } } };
  assert.equal(publishDimoutRuntimeEvidence(snapshot, forged, foreign, result.windows, result.observedAt).accepted, false);
  retireRuntimeEconomicSource(policy.sources[0]!);
  const retired = retireRuntimeEconomicEvidence(snapshot);
  assert.equal(retired.signals.length, 0);
  assert.equal(publishDimoutRuntimeEvidence(retired, policy, result.dispatch, result.windows, result.observedAt).accepted, false);
});

it("coverage comes from the capability, not a fixed window list or runtime provenance", () => {
  const full = publish(fixtureCapability, { "x-fixture-day": "0.8", "x-fixture-month": "0.9" });
  const assessment = (value: ReturnType<typeof publish>) => assessDimoutRule({ ...value, now: value.result.observedAt }, value.dimout.tiers.beta!);
  assert.deepEqual(assessment(full).windowIds, ["daily", "monthly"]);
  assert.equal(assessment(full).state, "healthy");
  const partial = publish(fixtureCapability, { "x-fixture-day": "0.8" });
  assert.deepEqual(assessment(partial).windowIds, ["daily", "monthly"]);
  assert.equal(assessment(partial).state, "incomplete");
  const unknown = publish({ ...fixtureCapability, binding: { provider: "fixture-beta" } }, { "x-fixture-day": "0.8" });
  assert.deepEqual(assessment(unknown).windowIds, ["daily"]);
  assert.equal(assessment(unknown).state, "incomplete");
});

it("second capability cannot use foreign headers, unsupported host, ambiguous response or retired operation", () => {
  for (const options of [{ unsupported: true }, { duplicate: true }, { status: 200 }]) {
    const result = collect(fixtureCapability, { "x-fixture-day": "0.1" }, options);
    assert.deepEqual(result, { reason: options.unsupported ? "allowance.unsupported_host" : "allowance.attribution_unavailable", provider: "fixture-beta" });
  }
  assert.equal(collect(fixtureCapability, { "x-fixture-day": "0.1" }, { retired: true }), undefined);
  const result = collect(fixtureCapability, { "x-codex-primary-used-percent": "99" });
  assert.ok(result && !("reason" in result));
  assert.deepEqual(result.windows, []);
});

it("qualification faults replace only the settled provider diagnostic", () => {
  const faulty = { ...fixtureCapability, qualify() { throw new Error("qualification fault"); } };
  const result = collect(faulty, { "x-fixture-day": "0.1" });
  assert.deepEqual(result, { reason: "allowance.observer_fault", provider: "fixture-beta" });
  assert.ok(result && "reason" in result);
  const dimout = policies();
  const initial = describeAllowanceScopes(base, dimout, [], (provider) => provider === "fixture-beta");
  const prior = recordAllowanceAttempt(base, dimout, initial, "allowance.metadata_unavailable", "fixture-beta");
  const next = recordAllowanceAttempt(base, dimout, prior, result.reason, result.provider);
  assert.equal(next.find((item) => item.scopeRef === "beta")?.code, "allowance.observer_fault");
  assert.equal(next.find((item) => item.scopeRef === "codex")?.code, "allowance.scope_unsupported");
});

it("acquisition configuration diagnostics distinguish unsupported scope, mixed consumers and authored order from unknown evidence", () => {
  const supports = (provider: string) => provider === "fixture-beta";
  assert.equal(runtimeAllowanceScopeBlocker(base, "beta", supports), undefined);
  assert.equal(runtimeAllowanceScopeBlocker(base, "codex", supports), "allowance.scope_unsupported");
  assert.equal(runtimeAllowanceScopeBlocker({ ...base, sourceOrder: { beta: [] } }, "beta", supports), "allowance.scope_explicit_source_order");
  assert.equal(runtimeAllowanceScopeBlocker({ ...base, preference: { billingClass: "subscription" } }, "beta", supports), "allowance.scope_mixed_consumers");
  const full = { ...base, sources: Array.from({ length: 16 }, (_, i) => ({ id: `manual-${i}`, scopeRef: "beta", authority: "declared" as const })) };
  assert.equal(runtimeAllowanceScopeBlocker(full, "beta", supports), "allowance.scope_source_capacity");
});

it("acquisition attempts retain unrelated scope reasons, distinguish unknown metadata and never change facts", () => {
  const dimout = policies();
  const supports = (provider: string) => provider === "fixture-beta";
  const initial = describeAllowanceScopes(base, dimout, [], supports);
  assert.deepEqual(initial.map(({ code, scopeRef }) => ({ code, scopeRef })), [{ code: "allowance.scope_unsupported", scopeRef: "codex" }]);
  const failed = recordAllowanceAttempt(base, dimout, initial, "allowance.metadata_unavailable", "fixture-beta");
  assert.equal(failed.find((item) => item.scopeRef === "beta")?.code, "allowance.metadata_unavailable");
  assert.equal(recordAllowanceAttempt(base, dimout, failed, "allowance.unsupported_provider", "foreign"), failed);
  const unrelated = recordAllowanceAttempt(base, dimout, failed, "allowance.unsupported_provider", "openai-codex");
  assert.equal(unrelated.find((item) => item.scopeRef === "beta")?.code, "allowance.metadata_unavailable");
  const recovered = describeAllowanceScopes(base, dimout, recordAllowanceAttempt(base, dimout, unrelated, undefined, "fixture-beta"), supports);
  assert.equal(recovered.some((item) => item.scopeRef === "beta"), false);
  assert.equal(recovered.some((item) => item.scopeRef === "codex" && item.code === "allowance.scope_unsupported"), true);
  assert.equal(base.sources.length, 0);
});

it("AX477-01 preserves receipt time and rejects expired or future evidence at settlement", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const short = collect(fixtureCapability, { "x-fixture-day": "0.1" }, { beforeFinish: () => t.mock.timers.tick(1000) });
  assert.ok(short && !("reason" in short));
  assert.equal(short.observedAt, 1000);
  const elapsed = collect(fixtureCapability, { "x-fixture-day": "0.1" }, { beforeFinish: () => t.mock.timers.tick(120_000) });
  assert.deepEqual(elapsed, { reason: "allowance.sample_expired", provider: "fixture-beta" });
  const reset = collect(fixtureCapability, { "x-fixture-day": "0.1" }, { beforeFinish: () => t.mock.timers.tick(60_000) });
  assert.deepEqual(reset, { reason: "allowance.sample_expired", provider: "fixture-beta" });
  const reversed = collect(fixtureCapability, { "x-fixture-day": "0.1" }, { beforeFinish: () => t.mock.timers.setTime(1) });
  assert.deepEqual(reversed, { reason: "allowance.sample_expired", provider: "fixture-beta" });
});

it("retains the specific host rejection without accepting allowance evidence", () => {
  const reason = "allowance.unsupported_host_transport";
  const rejected = { ...fixtureCapability, hostRejection: () => reason };
  assert.deepEqual(collect(rejected, { "x-fixture-day": "0.2" }), { reason, provider: "fixture-beta" });
  const faulty = { ...fixtureCapability, hostRejection: () => { throw Error("private host detail"); } };
  assert.deepEqual(collect(faulty, { "x-fixture-day": "0.2" }), { reason: "allowance.observer_fault", provider: "fixture-beta" });
});

it("qualifies Codex host capabilities without package version metadata", () => {
  const registry = Object.assign(Object.create(ModelRegistry.prototype), {
    find() {}, getRegisteredProviderConfig() {}, getRegisteredNativeProvider() {},
  });
  const sessionManager = { getBranch: () => [], getSessionId: () => "fixture" };
  const ctx = { modelRegistry: registry, sessionManager } as unknown as ExtensionContext;
  const pi = { getSettings: () => ({ transport: "sse" }) } as unknown as ExtensionAPI;
  assert.equal(codexAllowance.hostRejection(pi, ctx), undefined);
  assert.equal(codexAllowance.hostRejection({} as ExtensionAPI, ctx), "allowance.unsupported_host_settings");
  assert.equal(codexAllowance.hostRejection({ getSettings: () => ({ transport: "auto" }) } as unknown as ExtensionAPI, ctx), "allowance.unsupported_host_transport");
  assert.equal(codexAllowance.hostRejection(pi, { ...ctx, modelRegistry: {} } as ExtensionContext), "allowance.unsupported_host_registry");
  for (const name of ["find", "getRegisteredProviderConfig", "getRegisteredNativeProvider"]) {
    const missing = Object.assign(Object.create(registry), { [name]: undefined });
    assert.equal(codexAllowance.hostRejection(pi, { ...ctx, modelRegistry: missing }), "allowance.unsupported_host_capability");
  }
  for (const name of ["getBranch", "getSessionId"]) {
    const missing = { ...sessionManager, [name]: undefined };
    assert.equal(codexAllowance.hostRejection(pi, { ...ctx, sessionManager: missing } as unknown as ExtensionContext), "allowance.unsupported_host_capability");
  }
});
