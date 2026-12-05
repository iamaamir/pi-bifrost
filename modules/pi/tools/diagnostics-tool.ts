import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveClassifierEnablement } from "../../../runtime-state.ts";
import { Type } from "@earendil-works/pi-ai";
import type { BifrostState } from "../../../commands.ts";
import { isBifrostAuto } from "../../../virtual-model.ts";
import { resolvePiAffinityMode } from "../../../affinity.ts";
import { getCircuitState } from "../../../reliability.ts";
import { modelScopeKey } from "../../../reliability-v2.ts";
import { assessDimoutRule } from "../../../modules/dimout/projection.ts";
import { allowanceScopeReason } from "../../../runtime-allowance-composition.ts";
import { diagnosticReport, identifier, parseRequest, subjects, unavailable, type Evidence, type Request } from "../../../modules/diagnostics/report.ts";

type Peeks = {
  signInEntry(ctx: ExtensionContext): { readonly at: number; readonly generation: number; readonly excluded: ReadonlySet<string> } | undefined;
  signInTtlMs: number;
  classifierSession(ctx: ExtensionContext): { readonly sessionId?: string; readonly controller: { readonly signal: AbortSignal }; readonly override?: boolean } | undefined;
};

function exclusion(state: BifrostState, ctx: ExtensionContext, provider: string, now: number, peeks: Peeks): Evidence {
  const entry = peeks.signInEntry(ctx);
  const current = !state.bootstrapModelsInMemory && state.config.signInEligibility === "exclude"
    && entry?.generation === (state.configGeneration ?? 0) && now - entry.at < peeks.signInTtlMs;
  return current && entry.excluded.has(provider)
    ? { source: "cached_sign_in", status: "available", facts: { excluded: true, checkedAt: entry.at } }
    : { source: "cached_sign_in", status: "unknown" };
}

function classifier(state: BifrostState, ctx: ExtensionContext, peeks: Peeks): Evidence {
  const session = peeks.classifierSession(ctx);
  const configured = state.config.classifier?.enabled !== false;
  if (!session || session.controller.signal.aborted || session.sessionId !== ctx.sessionManager.getSessionId()) {
    return { source: "classifier", status: "partial", facts: { configured } };
  }
  const effective = resolveClassifierEnablement(configured, state.legacyClassifierEnabled, session.override, state.classifierRuntimeStateIssue);
  return { source: "classifier", status: "partial", reason: "backend_not_observed", facts: { configured, enabled: effective.enabled, enablementSource: effective.source } };
}

function authority(state: BifrostState, ctx: ExtensionContext): Evidence {
  const model = ctx.model;
  return { source: "runtime", status: model ? "available" : "partial", facts: {
    enabled: state.enabled, pinned: state.pinned,
    mode: !state.enabled ? "off" : state.pinned ? "pinned" : isBifrostAuto(model) ? "auto" : model ? "physical" : "unknown",
    ...(identifier(model?.provider) && identifier(model?.id) ? { model: model.provider + "/" + model.id } : {}),
  } };
}

function modelCircuit(state: BifrostState, key: string, now: number): Evidence {
  const source = state.config.reliability?.stateVersion === 2 ? "model_v2" : "model_v1";
  try {
    if (source === "model_v2") {
      if (!state.reliabilityV2Store || state.reliabilityV2ConfigValid === false) return unavailable(source);
      const snapshot = state.reliabilityV2Store.readSnapshot();
      const scope = snapshot.scopes[modelScopeKey(key)];
      return { source, status: "available", facts: { revision: snapshot.revision,
        paused: (scope?.openUntil ?? 0) > now,
        trialActive: !!scope?.lease && scope.lease.generation === scope.generation && scope.lease.expiresAt > now,
        ...(scope?.openUntil === undefined ? {} : { openUntil: scope.openUntil }) } };
    }
    const view = state.reliabilityStore.getState();
    if ((view.models[key]?.failures?.length ?? 0) > 4096) return unavailable(source, "input_limit");
    const circuit = getCircuitState(view, key, now, state.config.reliability);
    return { source, status: "available", facts: { paused: circuit.open, trialActive: circuit.trialActive, halfOpen: circuit.halfOpen, recentFailures: circuit.recentFailures } };
  } catch { return unavailable(source); }
}

function providerCircuit(state: BifrostState, provider: string, now: number): Evidence {
  try {
    if (!state.providerCooldownStore) return unavailable("provider_cooldown");
    const view = state.providerCooldownStore.read(provider, state.config.reliability?.cooldownOnAllowanceExhausted !== false && state.config.reliability?.allowanceCooldownScope !== "model", now);
    return { source: "provider_cooldown", status: "available", facts: { paused: view.openUntil !== undefined, trialActive: view.trialActive, recoveryPending: view.recoveryPending,
      ...(view.openUntil === undefined ? {} : { openUntil: view.openUntil }) } };
  } catch { return unavailable("provider_cooldown"); }
}

function economics(state: BifrostState, tier: string, now: number): Evidence {
  const source = "economics";
  const { economicPolicy: policy, economicSnapshot: snapshot, dimoutPolicy: dimout } = state;
  if (state.economicPolicyValid === false) return unavailable(source, "invalid_policy");
  if (!dimout?.enabled) return { source, status: "disabled" };
  const rule = Object.hasOwn(dimout.tiers, tier) ? dimout.tiers[tier] : undefined;
  if (!rule || !policy || !snapshot) return unavailable(source, "missing_rule_or_evidence");
  const diagnostics = state.economicDiagnostics ?? [];
  if (policy.sources.length > 256 || snapshot.signals.length > 256 || diagnostics.length > 256 ||
      snapshot.signals.some(signal => signal.windows.length > 32) || (policy.sourceOrder?.[rule.scopeRef]?.length ?? 0) > 256) return unavailable(source, "input_limit");
  const fact = assessDimoutRule({ policy, snapshot, now }, rule);
  const acquisition = allowanceScopeReason(diagnostics, rule.scopeRef);
  return { source, status: fact.state === "incomplete" ? "partial" : "available", reason: fact.reason,
    facts: { state: fact.state, mode: dimout.mode, revision: snapshot.revision, validUntil: fact.validUntil,
      ...(acquisition && identifier(acquisition) ? { acquisition } : {}) } };
}

function collect(state: BifrostState, ctx: ExtensionContext, request: Request, now: number, peeks: Peeks, signal?: AbortSignal): Evidence[] {
  switch (request.subject) {
    case "summary": return [authority(state, ctx)];
    case "classifier": return [classifier(state, ctx, peeks)];
    case "economics": return [economics(state, request.tier!, now)];
    case "affinity": {
      const mode = resolvePiAffinityMode(state.config.affinity?.mode, isBifrostAuto(ctx.model) && state.enabled && !state.pinned ? "auto" : "physical");
      return [{ source: "affinity", status: mode.mode === "off" ? "disabled" : "partial", reason: "anchor_not_collected", facts: { mode: mode.mode, modeSource: mode.source } }];
    }
    case "inventory": return [unavailable("inventory", "bounded_host_read_unavailable")];
    case "history": return [{ source: "history", status: "unknown", reason: "historical_cause_not_retained" }];
    case "reliability": {
      if (state.config.reliability?.enabled === false) return [{ source: "reliability", status: "disabled" }];
      const evidence = [exclusion(state, ctx, request.provider!, now, peeks)];
      if (request.model) evidence.push(modelCircuit(state, request.provider + "/" + request.model, now));
      if (!signal?.aborted) evidence.push(providerCircuit(state, request.provider!, now));
      return evidence;
    }
  }
}

export function createDiagnosticsTool(state: BifrostState, peeks: Peeks) {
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
