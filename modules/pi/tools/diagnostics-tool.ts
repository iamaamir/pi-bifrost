import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { authorityEvidence, classifierEvidence, resolveClassifierEnablement } from "../../../runtime-state.ts";
import { Type } from "@earendil-works/pi-ai";
import type { BifrostState } from "../../../commands.ts";
import { isBifrostAuto } from "../../../virtual-model.ts";
import { affinityEvidence, resolvePiAffinityMode } from "../../../affinity.ts";
import { modelV1Evidence } from "../../../reliability.ts";
import { modelV2Evidence } from "../../../reliability-v2.ts";
import { providerCooldownView, providerEvidence } from "../../../provider-cooldowns.ts";
import { inspectDimoutRule } from "../../dimout/diagnostics.ts";
import { diagnosticReport, identifier, unavailable, type Evidence } from "../../diagnostics/report.ts";
import { parseRequest, subjects, type Request } from "./diagnostics-request.ts";

type DiagnosticState = Pick<BifrostState, "enabled" | "pinned" | "config" | "configGeneration" | "bootstrapModelsInMemory" |
  "legacyClassifierEnabled" | "classifierRuntimeStateIssue" | "reliabilityV2Store" | "reliabilityV2ConfigValid" |
  "reliabilityStore" | "providerCooldownStore" | "economicPolicy" | "economicSnapshot" | "dimoutPolicy" |
  "economicPolicyValid" | "economicDiagnostics">;

type Peeks = {
  signInEntry(ctx: ExtensionContext): { readonly at: number; readonly generation: number; readonly excluded: ReadonlySet<string> } | undefined;
  signInTtlMs: number;
  bootstrapActive(ctx: ExtensionContext): boolean;
  classifierSession(ctx: ExtensionContext): { readonly sessionId?: string; readonly controller: { readonly signal: AbortSignal }; readonly override?: boolean } | undefined;
};

function exclusion(state: DiagnosticState, ctx: ExtensionContext, provider: string, now: number, peeks: Peeks): Evidence {
  const entry = peeks.signInEntry(ctx);
  const current = !state.bootstrapModelsInMemory && !peeks.bootstrapActive(ctx) && state.config.signInEligibility === "exclude"
    && entry?.generation === (state.configGeneration ?? 0) && now >= entry.at && now - entry.at < peeks.signInTtlMs;
  return current && entry.excluded.has(provider)
    ? { source: "cached_sign_in", status: "available", facts: { excluded: true, checkedAt: entry.at } }
    : { source: "cached_sign_in", status: "unknown" };
}

function classifier(state: DiagnosticState, ctx: ExtensionContext, peeks: Peeks): Evidence {
  const session = peeks.classifierSession(ctx);
  const configured = state.config.classifier?.enabled !== false;
  if (!session || session.controller.signal.aborted || !session.sessionId || session.sessionId !== ctx.sessionManager.getSessionId()) {
    return classifierEvidence(configured);
  }
  const effective = resolveClassifierEnablement(configured, state.legacyClassifierEnabled, session.override, state.classifierRuntimeStateIssue);
  return classifierEvidence(configured, effective);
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
    return providerEvidence(state.providerCooldownStore.read(provider, usagePause(state), now));
  } catch { return unavailable("provider_cooldown"); }
}

function usagePause(state: DiagnosticState): boolean {
  return state.config.reliability?.cooldownOnAllowanceExhausted !== false && state.config.reliability?.allowanceCooldownScope !== "model";
}

function v2Circuits(state: DiagnosticState, provider: string, model: string, now: number, signal?: AbortSignal): Evidence[] {
  const store = state.reliabilityV2Store;
  if (!store || state.reliabilityV2ConfigValid === false) return [unavailable("model_v2"), providerCircuit(state, provider, now)];
  let snapshot;
  try { snapshot = store.readSnapshot(); }
  catch {
    return [unavailable("model_v2"), state.providerCooldownStore?.store === store ? unavailable("provider_cooldown") : providerCircuit(state, provider, now)];
  }
  const evidence = [modelV2Evidence(snapshot, provider + "/" + model, now)];
  if (signal?.aborted) return evidence;
  if (state.providerCooldownStore?.store !== store) return [...evidence, providerCircuit(state, provider, now)];
  try { evidence.push(providerEvidence(providerCooldownView(snapshot, provider, usagePause(state), now))); }
  catch { evidence.push(unavailable("provider_cooldown")); }
  return evidence;
}

function economicInputWithinBounds(policy: NonNullable<DiagnosticState["economicPolicy"]>, snapshot: NonNullable<DiagnosticState["economicSnapshot"]>, diagnostics: NonNullable<DiagnosticState["economicDiagnostics"]>, scopeRef: string): boolean {
  return policy.sources.length <= 256 && snapshot.signals.length <= 256 && diagnostics.length <= 256 &&
    snapshot.signals.every(signal => signal.windows.length <= 32) && (policy.sourceOrder?.[scopeRef]?.length ?? 0) <= 256;
}

function economics(state: DiagnosticState, tier: string, now: number): Evidence {
  const source = "economics";
  const { economicPolicy: policy, economicSnapshot: snapshot, dimoutPolicy: dimout } = state;
  if (state.economicPolicyValid === false) return unavailable(source, "invalid_policy");
  if (!dimout?.enabled) return { source, status: "disabled" };
  const rule = Object.hasOwn(dimout.tiers, tier) ? dimout.tiers[tier] : undefined;
  if (!rule || !policy || !snapshot) return unavailable(source, "missing_rule_or_evidence");
  const diagnostics = state.economicDiagnostics ?? [];
  if (!economicInputWithinBounds(policy, snapshot, diagnostics, rule.scopeRef)) return unavailable(source, "input_limit");
  const fact = inspectDimoutRule(policy, snapshot, tier, rule, now, diagnostics);
  const acquisition = fact.acquisitionReason;
  return { source, status: fact.state === "incomplete" ? "partial" : "available", reason: fact.reason,
    facts: { state: fact.state, mode: dimout.mode, revision: snapshot.revision, validUntil: fact.validUntil,
      ...(acquisition && identifier(acquisition) ? { acquisition } : {}) } };
}

function reliability(state: DiagnosticState, ctx: ExtensionContext, request: Request, now: number, peeks: Peeks, signal?: AbortSignal): Evidence[] {
  if (state.config.reliability?.enabled === false) return [{ source: "reliability", status: "disabled" }];
  const evidence = [exclusion(state, ctx, request.provider!, now, peeks)];
  if (signal?.aborted) return evidence;
  if (request.model && state.config.reliability?.stateVersion === 2) return [...evidence, ...v2Circuits(state, request.provider!, request.model, now, signal)];
  if (request.model) evidence.push(modelCircuit(state, request.provider + "/" + request.model, now));
  if (!signal?.aborted) evidence.push(providerCircuit(state, request.provider!, now));
  return evidence;
}

function affinity(state: DiagnosticState, ctx: ExtensionContext): Evidence {
  const mode = resolvePiAffinityMode(state.config.affinity?.mode, isBifrostAuto(ctx.model) && state.enabled && !state.pinned ? "auto" : "physical");
  return affinityEvidence(mode.mode, mode.source);
}

function collect(state: DiagnosticState, ctx: ExtensionContext, request: Request, now: number, peeks: Peeks, signal?: AbortSignal): Evidence[] {
  switch (request.subject) {
    case "summary": return [authority(state, ctx)];
    case "classifier": return [classifier(state, ctx, peeks)];
    case "economics": return [economics(state, request.tier!, now)];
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
    description: "Read current Bifrost evidence without changing routing or configuration. Use one subject; reliability needs provider and optional model ID, economics needs tier. Unknown or unavailable facts do not prove eligibility. Use bifrost_config for configuration changes.",
    parameters: Type.Object({ subject: Type.Optional(Type.Union(subjects.map(subject => Type.Literal(subject)))),
      provider: Type.Optional(Type.String({ maxLength: 256 })), model: Type.Optional(Type.String({ maxLength: 256 })), tier: Type.Optional(Type.String({ maxLength: 256 })) }, { additionalProperties: false }),
    executionMode: "sequential" as const,
    async execute(_id: string, params: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) {
      const request = parseRequest(params);
      if (!request) return { content: [{ type: "text" as const, text: "Invalid diagnostic subject or selectors." }], details: {}, isError: true };
      const now = Date.now(), generation = state.configGeneration;
      let evidence: Evidence[];
      try { evidence = signal?.aborted ? [unavailable("request", "cancelled")] : collect(state, ctx, request, now, peeks, signal); }
      catch { evidence = [unavailable("request")]; }
      if (signal?.aborted || generation !== state.configGeneration) evidence = [unavailable("request", signal?.aborted ? "cancelled" : "scope_changed")];
      const report = diagnosticReport(request, now, generation, evidence);
      return { content: [{ type: "text" as const, text: JSON.stringify(report) }], details: report };
    },
  };
}
