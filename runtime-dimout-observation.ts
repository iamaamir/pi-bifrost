import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { assessDimoutRule, type DimoutFactAssessment, type DimoutObservationEvidence, type DimoutProjection } from "./modules/dimout/projection.ts";
import type { EconomicSnapshot, ReservePolicy } from "./modules/economics/contracts.ts";
import { dimoutWidgetLines } from "./ui/dimout-observation.ts";
import { dimoutReasonText, escapeDimoutId as escapeId } from "./ui/dimout-diagnostics.ts";
import { MAX_DIMOUT_RULES, type DimoutPolicy } from "./modules/dimout/configuration.ts";

const WIDGET = "bifrost-dimout";
const MAX_VISIBLE_MS = 30_000;
const MAX_ALTERNATIVE_IDS = 4;
const MAX_INSPECT_RECORDS = 4;

type Latest = {
  readonly tier: string;
  readonly generation: number;
  readonly recordedAt: number;
  readonly status: "neutral" | "would_prefer";
  readonly reason: string;
  readonly evidence?: DimoutObservationEvidence;
  readonly alternativeIds: readonly string[];
  readonly alternativeCount: number;
};

export interface DimoutObservationReport {
  readonly state: "not_evaluated" | "evaluated";
  readonly total: number;
  readonly rules?: readonly { tier: string; scopeRef?: string; state: DimoutFactAssessment["state"]; reason: string; acquisitionReason?: string; windowIds: readonly string[]; triggeringWindowIds?: readonly string[] }[];
  readonly observations: readonly (Latest & { readonly validity: "within_evidence_deadline" | "expired_or_unverified" })[];
}

type SessionContext = Pick<ExtensionContext, "sessionManager">;
type ObservationContext = Pick<ExtensionContext, "sessionManager" | "mode" | "hasUI" | "ui">;

// Waiting for a usable sample is one cause, not an alert on each failed attempt.
function noticeCause(reason: string): string {
  switch (reason) {
    case "allowance.metadata_unavailable":
    case "allowance.attribution_unavailable": return "missing_fact";
    case "allowance.sample_expired": return "stale_fact";
    case "allowance.unsupported_provider": return "allowance.scope_unsupported";
    case "allowance.scope_observer_fault": return "allowance.observer_fault";
    default: return reason;
  }
}

const EMPTY_REPORT: DimoutObservationReport = { state: "not_evaluated", total: 0, observations: [] };

type TierState = { latest: Latest; episode?: string };
type RuleAvailability = { tier: string; state: DimoutFactAssessment["state"]; reason: string; windowIds: readonly string[]; notifiedCause?: string };
type SessionState = { id: string; generation: number; tiers: Map<string, TierState>; rules: Map<string, RuleAvailability> };
type Slot = {
  ui: ExtensionUIContext;
  tier: string;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
};


function escapeEvidence(evidence: DimoutObservationEvidence): DimoutObservationEvidence {
  return {
    ...evidence,
    scopeRef: escapeId(evidence.scopeRef),
    windowId: escapeId(evidence.windowId),
    periodId: escapeId(evidence.periodId),
    sourceId: escapeId(evidence.sourceId),
    ...(evidence.triggeringWindowIds ? { triggeringWindowIds: evidence.triggeringWindowIds.map((id) => escapeId(id)) } : {}),
  };
}

function presentationKey(record: Latest): string {
  const evidence = record.evidence;
  return JSON.stringify([record.alternativeCount, record.alternativeIds, evidence?.ratio,
    evidence?.threshold, evidence?.scopeRef, evidence?.windowId, evidence?.sourceId,
    evidence?.authority, evidence?.revision]);
}

function pressureEpisode(evidence: DimoutObservationEvidence): string {
  return evidence.triggeringWindowIds ? "any-window-pressure" : JSON.stringify([evidence.periodId, evidence.periodSequence]);
}

// Escape identifiers at the read boundary; retain canonical identities in state.
function reportObservation(latest: Latest, now: number): DimoutObservationReport["observations"][number] {
  const evidence = latest.evidence;
  const fresh = evidence && now >= evidence.evaluatedAt && now < evidence.validUntil;
  return {
    ...latest,
    tier: escapeId(latest.tier),
    evidence: evidence && escapeEvidence(evidence),
    alternativeIds: latest.alternativeIds.map((key) => escapeId(key)),
    validity: fresh ? "within_evidence_deadline" : "expired_or_unverified",
  };
}

/** Pi-only state. One latest record/latch per configured tier; no history.
 * The active registry exists only while an actual widget has a deadline.
 */
export function createDimoutObservations(now = Date.now) {
  let sessions = new WeakMap<object, SessionState>();
  const active = new Map<object, Slot>();
  let presentationEpoch = 0;

  function remove(manager: object, slot: Slot): void {
    if (active.get(manager) !== slot) return;
    active.delete(manager);
    clearTimeout(slot.timer);
    slot.timer = undefined;
    try { slot.ui.setWidget(WIDGET, undefined); } catch { /* optional UI */ }
  }

  function reset(manager: object): void {
    sessions.delete(manager);
    const slot = active.get(manager);
    if (slot) remove(manager, slot);
  }

  function hideAll(): void {
    presentationEpoch++;
    for (const [manager, slot] of active) remove(manager, slot);
  }

  function resetAll(): void {
    sessions = new WeakMap();
    hideAll();
  }

  function expire(): void {
    const time = now();
    for (const [manager, slot] of active) {
      if (slot.deadline <= time) remove(manager, slot);
    }
  }

  function session(manager: object, id: string, generation: number): SessionState {
    const previous = sessions.get(manager);
    if (previous?.id === id && previous.generation === generation) return previous;
    reset(manager);
    const next = { id, generation, tiers: new Map<string, TierState>(), rules: new Map<string, RuleAvailability>() };
    sessions.set(manager, next);
    return next;
  }

  // An awaited physical classification must not repopulate a replaced session.
  function capture(ctx: SessionContext, generation: number, mode: DimoutPolicy["mode"] | undefined, enabled: boolean | undefined): () => boolean {
    if (mode !== "observe" || enabled !== true) return () => false;
    try {
      const manager = ctx.sessionManager;
      const id = manager.getSessionId();
      const owner = session(manager, id, generation);
      const epoch = presentationEpoch;
      return () => ctx.sessionManager === manager && manager.getSessionId() === id
        && sessions.get(manager) === owner && presentationEpoch === epoch;
    } catch { return () => false; }
  }

  function show(ctx: ObservationContext, manager: object, tier: string, latest: Latest, evidence: DimoutObservationEvidence, widgetEnabled: boolean): void {
    if (widgetEnabled !== true || ctx.mode !== "tui" || !ctx.hasUI) return;
    const ui = ctx.ui;
    // Occupied slots win; a dropped episode is consumed, not queued.
    if (active.has(manager) || [...active.values()].some((slot) => slot.ui === ui)) return;
    const deadline = Math.min(now() + MAX_VISIBLE_MS, evidence.validUntil);
    if (deadline <= now()) return;
    const slot: Slot = { ui, tier, deadline };
    active.set(manager, slot);
    try {
      ui.setWidget(WIDGET, dimoutWidgetLines(ui.theme, evidence, latest.alternativeIds, latest.alternativeCount));
      slot.timer = setTimeout(() => remove(manager, slot), Math.min(MAX_VISIBLE_MS, Math.max(0, deadline - now())));
      slot.timer.unref?.();
    } catch {
      remove(manager, slot);
    }
  }

  function record(tier: string, generation: number, projection: DimoutProjection): Latest {
    const alternatives = projection.status === "would_prefer" ? projection.modelKeys : [];
    return {
      tier, generation, recordedAt: now(),
      status: projection.status === "neutral" ? "neutral" : "would_prefer",
      reason: projection.reason,
      evidence: projection.status === "would_prefer" ? projection.evidence : undefined,
      alternativeIds: alternatives.slice(0, MAX_ALTERNATIVE_IDS),
      alternativeCount: alternatives.length,
    };
  }

  function hideTier(manager: object, tier: string): void {
    const slot = active.get(manager);
    if (slot?.tier === tier) remove(manager, slot);
  }

  function present(ctx: ObservationContext, manager: object, tier: string, previous: TierState | undefined, next: TierState, widgetEnabled: boolean): void {
    const evidence = next.latest.evidence;
    if (!evidence || evidence.validUntil <= now()) {
      hideTier(manager, tier);
      return;
    }

    const episode = pressureEpisode(evidence);
    if (previous?.episode === episode) {
      // Changed evidence may close the widget, but never renew its lifetime.
      const slot = active.get(manager);
      if (slot?.tier === tier && (slot.deadline > evidence.validUntil ||
        presentationKey(previous.latest) !== presentationKey(next.latest))) remove(manager, slot);
      return;
    }

    hideTier(manager, tier);
    next.episode = episode;
    show(ctx, manager, tier, next.latest, evidence, widgetEnabled);
  }

  /** The caller authorizes the actual route; this owner contains observation failures. */
  function update(ctx: ObservationContext, generation: number | undefined, tier: string, projection: DimoutProjection | undefined, authorized: () => boolean, widgetEnabled = true): void {
    try {
      expire();
      if (generation === undefined || !projection || !authorized()) return;
      if (projection.status === "preferred" || ["disabled", "unconfigured_tier", "bypassed_origin", "fallback_tier"].includes(projection.reason)) return;
      const manager = ctx.sessionManager;
      const state = session(manager, manager.getSessionId(), generation);
      const previous = state.tiers.get(tier);
      if (!previous && state.tiers.size >= MAX_DIMOUT_RULES) return;
      const next: TierState = {
        latest: record(tier, generation, projection),
        episode: projection.reason === "above_threshold" ? undefined : previous?.episode,
      };
      state.tiers.set(tier, next);
      present(ctx, manager, tier, previous, next, widgetEnabled);
    } catch { /* Observations must not stop routing. */ }
  }

  function assess(ctx: ObservationContext, generation: number, policy: ReservePolicy | undefined, snapshot: EconomicSnapshot | undefined, dimout: DimoutPolicy | undefined, acquisitionReason?: (scopeRef: string) => string | undefined): void {
    try {
      if (!policy || !snapshot || !dimout?.enabled) return;
      const state = session(ctx.sessionManager, ctx.sessionManager.getSessionId(), generation);
      const configured = new Set(Object.keys(dimout.tiers));
      for (const tier of state.rules.keys()) if (!configured.has(tier)) state.rules.delete(tier);
      const notices = new Map<string, string[]>();
      for (const [tier, rule] of Object.entries(dimout.tiers).slice(0, MAX_DIMOUT_RULES)) {
        const fact = assessDimoutRule({ policy, snapshot, now: now() }, rule);
        assessTier(ctx, state, tier, fact, acquisitionReason?.(rule.scopeRef), notices);
      }
      notifyInactiveRules(ctx, notices);
    } catch { /* Evidence presentation grants no routing authority. */ }
  }

  function assessTier(ctx: ObservationContext, state: SessionState, tier: string, fact: DimoutFactAssessment, acquisitionReason: string | undefined, notices: Map<string, string[]>): void {
    const prior = state.rules.get(tier);
    const inactive = fact.state === "inactive";
    const reason = inactive && fact.reason === "missing_fact" ? acquisitionReason ?? fact.reason : fact.reason;
    const next: RuleAvailability = { tier, state: fact.state, reason, windowIds: fact.windowIds,
      notifiedCause: inactive || fact.state === "incomplete" ? prior?.notifiedCause : undefined };
    state.rules.set(tier, next);
    if (inactive && ctx.hasUI) collectInactiveNotice(next, notices);
    if (fact.state === "pressure") return;
    hideTier(ctx.sessionManager, tier);
    if (fact.state === "incomplete") return;
    const record = state.tiers.get(tier);
    if (record) record.episode = undefined;
  }

  function collectInactiveNotice(rule: RuleAvailability, notices: Map<string, string[]>): void {
    const cause = noticeCause(rule.reason);
    if (rule.notifiedCause === cause) return;
    rule.notifiedCause = cause;
    const tiers = notices.get(cause) ?? [];
    tiers.push(rule.tier);
    notices.set(cause, tiers);
  }

  function notifyInactiveRules(ctx: ObservationContext, notices: Map<string, string[]>): void {
    for (const [cause, tiers] of notices) {
      const visible = tiers.slice(0, 4).map((tier) => escapeId(tier, 40)).join(", ");
      const omitted = tiers.length > 4 ? ` (+${tiers.length - 4} more)` : "";
      try { ctx.ui.notify(`Dimout protection inactive for ${visible}${omitted}: ${dimoutReasonText(cause)} Normal routing continues.`, "warning"); } catch { /* optional UI */ }
    }
  }

  function inspect(ctx: SessionContext, generation: number): DimoutObservationReport {
    try {
      const manager = ctx.sessionManager;
      const state = sessions.get(manager);
      if (state?.id !== manager.getSessionId() || state.generation !== generation) return EMPTY_REPORT;
      const records = [...state.tiers.values()].map(({ latest }) => latest).sort((a, b) => b.recordedAt - a.recordedAt);
      const time = now();
      return {
        state: records.length ? "evaluated" : "not_evaluated",
        total: records.length,
        ...(state.rules.size ? { rules: [...state.rules.values()].slice(0, MAX_DIMOUT_RULES).map(({ notifiedCause: _notifiedCause, ...rule }) => ({
          ...rule, tier: escapeId(rule.tier), windowIds: rule.windowIds.map((id) => escapeId(id)),
        })) } : {}),
        observations: records.slice(0, MAX_INSPECT_RECORDS).map((latest) => reportObservation(latest, time)),
      };
    } catch { return EMPTY_REPORT; }
  }

  return { capture, update, assess, inspect, hideAll, reset, resetAll };
}
