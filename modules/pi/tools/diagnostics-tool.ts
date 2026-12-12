import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { authorityEvidence } from "../../../runtime-state.ts";
import { cachedExclusionEvidence, currentClassifierEvidence } from "../diagnostic-peeks.ts";
import { observedClassifierSessionId } from "../classifier-context.ts";
import { Type } from "typebox";
import type { BifrostState } from "../state.ts";
import { isBifrostAuto } from "../../../virtual-model.ts";
import { resolvePiAffinityMode } from "../../affinity/mode.ts";
import { affinityEvidence } from "../../affinity/evidence.ts";
import { modelV1Evidence } from "../../../reliability.ts";
import { modelV2Evidence } from "../../../reliability-v2.ts";
import { providerCooldownView, providerEvidence } from "../../../provider-cooldowns.ts";
import { dimoutEvidence } from "../../dimout/diagnostics.ts";
import { diagnosticReport, unavailable, type Evidence } from "../../diagnostics/report.ts";
import { parseRequest, subjects, type ParsedRequest } from "./diagnostics-request.ts";

type DiagnosticState = Pick<BifrostState, "enabled" | "pinned" | "config" | "configGeneration" | "bootstrapModelsInMemory" |
  "legacyClassifierEnabled" | "classifierRuntimeStateIssue" | "reliabilityV2Store" | "reliabilityV2ConfigValid" |
  "reliabilityStore" | "providerCooldownStore" | "economicPolicy" | "economicSnapshot" | "dimoutPolicy" |
  "economicPolicyValid" | "economicDiagnostics" | "getAllowanceDiagnostics" | "getClassifierContextEvidence">;

type Peeks = {
  signInEntry(ctx: ExtensionContext): { readonly at: number; readonly generation: number; readonly excluded: ReadonlySet<string> } | undefined;
  signInTtlMs: number;
  bootstrapActive(ctx: ExtensionContext): boolean;
  classifierSession(ctx: ExtensionContext): { readonly sessionId?: string; readonly controller: { readonly signal: AbortSignal }; readonly override?: boolean; readonly pipelineConfigGeneration?: number; readonly pipelineEnabled?: boolean; readonly pipelineBackend?: string } | undefined;
};

function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function exclusion(state: DiagnosticState, ctx: ExtensionContext, provider: string, now: number, peeks: Peeks): Evidence {
  try {
    return cachedExclusionEvidence(peeks.signInEntry(ctx), provider, now, peeks.signInTtlMs,
      state.configGeneration ?? 0, state.bootstrapModelsInMemory !== true && !peeks.bootstrapActive(ctx) && state.config.signInEligibility === "exclude");
  } catch { return unavailable("cached_sign_in"); }
}

function classifier(state: DiagnosticState, ctx: ExtensionContext, peeks: Peeks): Evidence {
  const session = peeks.classifierSession(ctx);
  return currentClassifierEvidence(session, session ? observedClassifierSessionId(ctx.sessionManager) : undefined,
    state.configGeneration, state.config.classifier?.enabled !== false,
    state.legacyClassifierEnabled, state.classifierRuntimeStateIssue);
}

function authority(state: DiagnosticState, ctx: ExtensionContext): Evidence {
  return authorityEvidence(state.enabled, state.pinned, isBifrostAuto(ctx.model), ctx.model);
}

function modelCircuit(state: DiagnosticState, key: string, now: number): Evidence {
  try {
    return modelV1Evidence(state.reliabilityStore.getState(), state.config.reliability, key, now);
  } catch { return unavailable("model_v1"); }
}

function providerCircuit(state: DiagnosticState, provider: string, now: number): Evidence {
  try {
    if (!state.providerCooldownStore) return unavailable("provider_cooldown");
    const snapshot = state.providerCooldownStore.store.readSnapshot();
    return providerEvidence(providerCooldownView(snapshot, provider, usagePause(state), now), snapshot.revision);
  } catch { return unavailable("provider_cooldown"); }
}

function usagePause(state: DiagnosticState): boolean {
  return state.config.reliability?.cooldownOnAllowanceExhausted !== false && state.config.reliability?.allowanceCooldownScope !== "model";
}

function sharedProviderEvidence(state: DiagnosticState, provider: string, now: number, snapshot: ReturnType<NonNullable<DiagnosticState["reliabilityV2Store"]>["readSnapshot"]>): Evidence {
  try { return providerEvidence(providerCooldownView(snapshot, provider, usagePause(state), now), snapshot.revision); }
  catch { return unavailable("provider_cooldown"); }
}

function providerAfterV2Failure(state: DiagnosticState, provider: string, now: number, signal?: AbortSignal): Evidence {
  const store = state.reliabilityV2Store;
  const providerStore = state.providerCooldownStore?.store;
  if (cancelled(signal) || (store && providerStore?.path === store.path)) return unavailable("provider_cooldown");
  return providerCircuit(state, provider, now);
}

function modelV2Circuit(snapshot: Parameters<typeof modelV2Evidence>[0], key: string, now: number): Evidence {
  try { return modelV2Evidence(snapshot, key, now); }
  catch { return unavailable("model_v2"); }
}

function v2Circuits(state: DiagnosticState, provider: string, model: string, now: number, signal?: AbortSignal): Evidence[] {
  const store = state.reliabilityV2Store;
  if (!store || state.reliabilityV2ConfigValid === false) return [unavailable("model_v2"), providerAfterV2Failure(state, provider, now, signal)];
  let snapshot;
  try { snapshot = store.readSnapshot(); }
  catch { return [unavailable("model_v2"), providerAfterV2Failure(state, provider, now, signal)]; }
  const evidence = [modelV2Circuit(snapshot, provider + "/" + model, now)];
  if (cancelled(signal)) return evidence;
  const providerStore = state.providerCooldownStore?.store;
  if (providerStore === store) return [...evidence, sharedProviderEvidence(state, provider, now, snapshot)];
  if (providerStore?.path === store.path) return [...evidence, unavailable("provider_cooldown", "store_identity_uncertain")];
  return [...evidence, providerCircuit(state, provider, now)];
}

function economics(state: DiagnosticState, tier: string, now: number): Evidence[] {
  const source = "economics";
  const { economicPolicy: policy, economicSnapshot: snapshot, dimoutPolicy: dimout } = state;
  if (state.economicPolicyValid === false) return [unavailable(source, "invalid_policy")];
  if (dimout?.enabled !== true) return [{ source, status: "disabled" }];
  const rule = Object.hasOwn(dimout.tiers, tier) ? dimout.tiers[tier] : undefined;
  if (!rule || !policy || !snapshot) return [unavailable(source, "missing_rule_or_evidence")];
  const diagnostics = state.getAllowanceDiagnostics?.() ?? state.economicDiagnostics ?? [];
  return dimoutEvidence(dimout, policy, snapshot, tier, rule, now, diagnostics);
}

function reliability(state: DiagnosticState, ctx: ExtensionContext, request: Extract<ParsedRequest, { subject: "reliability" }>, now: number, peeks: Peeks, signal?: AbortSignal): Evidence[] {
  const cachedSignIn = exclusion(state, ctx, request.provider, now, peeks);
  if (state.config.reliability?.enabled === false) return [cachedSignIn, { source: "reliability", status: "disabled" }];
  const evidence = [cachedSignIn];
  if (cancelled(signal)) return evidence;
  if (request.model !== undefined && state.config.reliability?.stateVersion === 2) return [...evidence, ...v2Circuits(state, request.provider, request.model, now, signal)];
  if (request.model !== undefined) evidence.push(modelCircuit(state, request.provider + "/" + request.model, now));
  if (!cancelled(signal)) evidence.push(providerCircuit(state, request.provider, now));
  return evidence;
}

function affinity(state: DiagnosticState, ctx: ExtensionContext): Evidence {
  const mode = resolvePiAffinityMode(state.config.affinity?.mode, isBifrostAuto(ctx.model) && state.enabled && state.pinned !== true ? "auto" : "physical");
  return affinityEvidence(mode.mode, mode.source);
}

function collect(state: DiagnosticState, ctx: ExtensionContext, request: ParsedRequest, now: number, peeks: Peeks, signal?: AbortSignal): Evidence[] {
  switch (request.subject) {
    case "summary": return [authority(state, ctx)];
    case "classifier": return [classifier(state, ctx, peeks), ...(state.getClassifierContextEvidence?.(ctx) ?? [])];
    case "economics": return economics(state, request.tier!, now);
    case "affinity": {
      return [affinity(state, ctx)];
    }
    case "inventory": return [unavailable("inventory", "bounded_host_read_unavailable")];
    case "history": return [{ source: "history", status: "unknown", reason: "historical_cause_not_retained" }];
    case "reliability": {
      return reliability(state, ctx, request, now, peeks, signal);
    }
  }
}

export function createDiagnosticsTool(state: DiagnosticState, peeks: Peeks) {
  return {
    name: "bifrost_diagnostics", label: "Bifrost diagnostics",
    description: "Read current Bifrost evidence without changing routing or configuration. Use one subject; reliability needs provider and optional model ID, economics needs tier and includes safe allowance-window IDs and remaining ratios. Unknown or unavailable facts do not prove eligibility. Use bifrost_config for configuration changes.",
    parameters: Type.Object({ subject: Type.Optional(Type.Union(subjects.map(subject => Type.Literal(subject)))),
      provider: Type.Optional(Type.String({ maxLength: 256 })), model: Type.Optional(Type.String({ maxLength: 256 })), tier: Type.Optional(Type.String({ maxLength: 256 })) }, { additionalProperties: false }),
    executionMode: "sequential" as const,
    async execute(_id: string, params: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) {
      const request = parseRequest(params);
      if (!request) return { content: [{ type: "text" as const, text: "Invalid diagnostic subject or selectors." }], details: {}, isError: true };
      const now = Date.now(), generation = state.configGeneration ?? 0;
      let evidence: Evidence[];
      try { evidence = cancelled(signal) ? [unavailable("request", "cancelled")] : collect(state, ctx, request, now, peeks, signal); }
      catch { evidence = [unavailable("request")]; }
      if (cancelled(signal) || generation !== (state.configGeneration ?? 0)) evidence = [unavailable("request", cancelled(signal) ? "cancelled" : "scope_changed")];
      const report = diagnosticReport(request, now, generation, evidence);
      return { content: [{ type: "text" as const, text: JSON.stringify(report) }], details: report };
    },
  };
}
