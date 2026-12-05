import { getCircuitState, type ReliabilityConfig, type ReliabilityState } from "../../reliability.ts";
import { modelScopeKey, type ReliabilityV2State } from "../../reliability-v2.ts";
import type { ProviderCooldownView } from "../../provider-cooldowns.ts";
import type { ClassifierEnablement } from "../../runtime-state.ts";
import { identifier, unavailable, type Evidence } from "./report.ts";

export function authorityEvidence(enabled: boolean, pinned: boolean, auto: boolean, model?: { provider: string; id: string }): Evidence {
  const key = model && model.provider + "/" + model.id;
  const mode = !enabled ? "off" : pinned ? "pinned" : auto ? "auto" : model ? "physical" : "unknown";
  const known = identifier(key);
  return { source: "runtime", status: known ? "available" : "partial",
    ...(!known ? { reason: "model_identity_unavailable" } : {}),
    facts: { enabled, pinned, mode, ...(known ? { model: key } : {}) } };
}

export function classifierEvidence(configured: boolean, effective?: ClassifierEnablement): Evidence {
  if (!effective) return { source: "classifier", status: "partial", reason: "session_not_observed", facts: { configured } };
  return { source: "classifier", status: "partial", reason: "backend_not_observed",
    facts: { configured, enabled: effective.enabled, enablementSource: effective.source } };
}

export function affinityEvidence(mode: string, source: string): Evidence {
  return { source: "affinity", status: mode === "off" ? "disabled" : "partial",
    ...(mode === "off" ? {} : { reason: "anchor_not_collected" }), facts: { mode, modeSource: source } };
}

export function modelV1Evidence(view: ReliabilityState, config: ReliabilityConfig | undefined, key: string, now: number): Evidence {
  if ((view.models[key]?.failures?.length ?? 0) > 4096) return unavailable("model_v1", "input_limit");
  const circuit = getCircuitState(view, key, now, config);
  return { source: "model_v1", status: "available", facts: { paused: circuit.open, trialActive: circuit.trialActive, halfOpen: circuit.halfOpen, recentFailures: circuit.recentFailures } };
}

export function modelV2Evidence(snapshot: Readonly<ReliabilityV2State>, key: string, now: number): Evidence {
  const scope = snapshot.scopes[modelScopeKey(key)];
  return { source: "model_v2", status: "available", facts: { revision: snapshot.revision,
    paused: (scope?.openUntil ?? 0) > now,
    trialActive: !!scope?.lease && scope.lease.generation === scope.generation && scope.lease.expiresAt > now,
    ...(scope?.openUntil === undefined ? {} : { openUntil: scope.openUntil }) } };
}

export function providerEvidence(view: ProviderCooldownView): Evidence {
  return { source: "provider_cooldown", status: "available", facts: { paused: view.openUntil !== undefined, trialActive: view.trialActive, recoveryPending: view.recoveryPending,
    ...(view.openUntil === undefined ? {} : { openUntil: view.openUntil }) } };
}
