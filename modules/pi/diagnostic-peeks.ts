import { classifierEvidence, resolveClassifierEnablement, type RuntimeStateIssue } from "../../runtime-state.ts";
import type { Evidence } from "../diagnostics/contracts.ts";

type CachedExclusion = { readonly at: number; readonly generation: number; readonly excluded: ReadonlySet<string> };
type ObservedClassifier = {
  readonly sessionId?: string;
  readonly controller: { readonly signal: AbortSignal };
  readonly override?: boolean;
  readonly pipelineConfigGeneration?: number;
  readonly pipelineEnabled?: boolean;
  readonly pipelineBackend?: string;
};

/** Only a positive, current, non-bootstrap cached exclusion is evidence. */
export function cachedExclusionEvidence(entry: CachedExclusion | undefined, provider: string, now: number, ttl: number, generation: number, admitted: boolean): Evidence {
  if (!admitted || !entry || entry.generation !== generation || now < entry.at || now - entry.at >= ttl) {
    return { source: "cached_sign_in", status: "unknown" };
  }
  if (!entry.excluded.has(provider)) return { source: "cached_sign_in", status: "unknown" };
  return { source: "cached_sign_in", status: "available", sourceObservedAt: entry.at, facts: { excluded: true, checkedAt: entry.at } };
}

/** No initialization, pipeline creation, detection or stale-cache cleanup. */
export function currentClassifierEvidence(session: ObservedClassifier | undefined, sessionId: string | undefined,
  generation: number | undefined, configured: boolean, legacy?: boolean, issue?: RuntimeStateIssue): Evidence {
  const hasSessionId = sessionId !== undefined && sessionId.length > 0;
  if (!session || !hasSessionId || session.sessionId !== sessionId || session.controller.signal.aborted) return classifierEvidence(configured);
  const effective = resolveClassifierEnablement(configured, legacy, session.override, issue);
  return classifierEvidence(configured, effective, currentPipelineBackend(session, generation, effective.enabled));
}

function currentPipelineBackend(session: ObservedClassifier, generation: number | undefined, enabled: boolean): string | undefined {
  return session.pipelineConfigGeneration === generation && session.pipelineEnabled === enabled
    ? session.pipelineBackend : undefined;
}
