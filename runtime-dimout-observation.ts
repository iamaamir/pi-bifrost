import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { DimoutObservationEvidence, DimoutProjection } from "./modules/dimout/projection.ts";
import { progressBar } from "./ui/progress-bar.ts";
import { MAX_DIMOUT_RULES } from "./modules/dimout/configuration.ts";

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
  readonly observations: readonly (Latest & { readonly validity: "within_evidence_deadline" | "expired_or_unverified" })[];
}

type TierState = { latest: Latest; episode?: string };
type SessionState = { id: string; generation: number; tiers: Map<string, TierState> };
type Slot = {
  manager: object;
  tier: string;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
};

function safeId(value: string, max = 256): string {
  const clean = value.replace(/[\p{Cc}\p{Cf}]/gu, "�");
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function compactEvidence(evidence: DimoutObservationEvidence): DimoutObservationEvidence {
  return {
    evaluatedAt: evidence.evaluatedAt, observedAt: evidence.observedAt, oldestObservedAt: evidence.oldestObservedAt,
    scopeRef: safeId(evidence.scopeRef), windowId: safeId(evidence.windowId),
    periodId: safeId(evidence.periodId), periodSequence: evidence.periodSequence, sourceId: safeId(evidence.sourceId),
    revision: evidence.revision, authority: evidence.authority, ratio: evidence.ratio, threshold: evidence.threshold,
    validUntil: evidence.validUntil,
  };
}

function widgetLines(ui: ExtensionUIContext, record: Latest, evidence: DimoutObservationEvidence): string[] {
  const theme = ui.theme;
  const omitted = record.alternativeCount - record.alternativeIds.length;
  const alternatives = record.alternativeIds.map((id) => safeId(id, 24));
  const threshold = (evidence.threshold * 100).toFixed(1).replace(/\.0$/, "");
  // The shared bar uses accent for fill and dim for the track.
  const warningBar = progressBar({ fg: (color, text) => theme.fg(color === "accent" ? "warning" : "dim", text) },
    { value: evidence.ratio, max: 1, width: 12 });
  return [
    theme.fg("warning", theme.bold("! Dimout · Allowance pressure")) + theme.fg("muted", " · Observe"),
    theme.fg("muted", `${safeId(evidence.scopeRef, 16)} · ${safeId(evidence.windowId, 16)} · ${threshold}% threshold`),
    ...warningBar.render(36).map((line) => line.trimEnd() + " left"),
    `${record.alternativeCount} eligible alternative${record.alternativeCount === 1 ? "" : "s"}${omitted > 0 ? ` (+${omitted} not listed)` : ""}`,
    alternatives.slice(0, 2).join(" · "),
    ...(alternatives.length > 2 ? [alternatives.slice(2, 4).join(" · ")] : []),
    theme.fg("muted", `Source: ${safeId(evidence.sourceId, 24)} · Fresh at evaluation`),
    "Model selection unchanged.",
    'Ask your agent: "Enable automatic allowance protection."',
  ];
}

/** Pi-only state. One latest record/latch per configured tier; no history.
 * The active registry exists only while an actual widget has a deadline.
 */
export function createDimoutObservations(now = Date.now) {
  let sessions = new WeakMap<object, SessionState>();
  const active = new Map<ExtensionUIContext, Slot>();
  let presentationEpoch = 0;

  function remove(ui: ExtensionUIContext, slot: Slot): void {
    if (active.get(ui) !== slot) return;
    active.delete(ui);
    clearTimeout(slot.timer);
    slot.timer = undefined;
    try { ui.setWidget(WIDGET, undefined); } catch { /* optional UI */ }
  }

  function reset(manager: object): void {
    sessions.delete(manager);
    for (const [ui, slot] of active) {
      if (slot.manager === manager) remove(ui, slot);
    }
  }

  function hideAll(): void {
    presentationEpoch++;
    for (const [ui, slot] of active) remove(ui, slot);
  }

  function resetAll(): void {
    sessions = new WeakMap();
    hideAll();
  }

  function expire(): void {
    for (const [ui, slot] of active) {
      if (slot.deadline <= now()) remove(ui, slot);
    }
  }

  function session(manager: object, id: string, generation: number): SessionState {
    const previous = sessions.get(manager);
    if (previous?.id === id && previous.generation === generation) return previous;
    reset(manager);
    const next = { id, generation, tiers: new Map<string, TierState>() };
    sessions.set(manager, next);
    return next;
  }

  // An awaited physical classification must not repopulate a replaced session.
  function capture(manager: object, id: string, generation: number): () => boolean {
    const owner = session(manager, id, generation);
    const epoch = presentationEpoch;
    return () => sessions.get(manager) === owner && presentationEpoch === epoch;
  }

  function hideTier(manager: object, tier: string): void {
    for (const [ui, slot] of active) {
      if (slot.manager === manager && slot.tier === tier) remove(ui, slot);
    }
  }

  function show(ui: ExtensionUIContext, manager: object, tier: string, latest: Latest, evidence: DimoutObservationEvidence): void {
    // Occupied slots win; a dropped episode is consumed, not queued.
    if (active.has(ui) || [...active.values()].some((slot) => slot.manager === manager)) return;
    const deadline = Math.min(now() + MAX_VISIBLE_MS, evidence.validUntil);
    if (deadline <= now()) return;
    const slot: Slot = { manager, tier, deadline };
    active.set(ui, slot);
    try {
      ui.setWidget(WIDGET, widgetLines(ui, latest, evidence));
      slot.timer = setTimeout(() => remove(ui, slot), Math.min(MAX_VISIBLE_MS, Math.max(0, deadline - now())));
      slot.timer.unref?.();
    } catch {
      remove(ui, slot);
    }
  }

  function record(tier: string, generation: number, projection: DimoutProjection, evidence: DimoutObservationEvidence | undefined): Latest {
    return {
      tier: safeId(tier), generation, recordedAt: now(),
      status: projection.status === "neutral" ? "neutral" : "would_prefer", reason: projection.reason,
      ...(evidence ? { evidence: compactEvidence(evidence) } : {}),
      alternativeIds: projection.status === "would_prefer" ? projection.modelKeys.slice(0, MAX_ALTERNATIVE_IDS).map((key) => safeId(key)) : [],
      alternativeCount: projection.status === "would_prefer" ? projection.modelKeys.length : 0,
    };
  }

  function clearObsoletePresentation(manager: object, tier: string, previous: Latest, latest: Latest, evidence: DimoutObservationEvidence): void {
    const changed = previous.alternativeCount !== latest.alternativeCount ||
      JSON.stringify(previous.alternativeIds) !== JSON.stringify(latest.alternativeIds);
    for (const [ui, slot] of active) {
      if (slot.manager === manager && slot.tier === tier && (changed || slot.deadline > evidence.validUntil)) remove(ui, slot);
    }
  }

  function present(manager: object, tier: string, previous: TierState | undefined, next: TierState, evidence: DimoutObservationEvidence | undefined, ui?: ExtensionUIContext): void {
    if (!evidence || evidence.validUntil <= now()) {
      hideTier(manager, tier);
      return;
    }
    const episode = JSON.stringify([evidence.periodId, evidence.periodSequence]);
    if (previous?.episode === episode) {
      // Do not restart the timer or re-show on changes within one episode.
      clearObsoletePresentation(manager, tier, previous.latest, next.latest, evidence);
      return;
    }
    hideTier(manager, tier);
    next.episode = episode;
    if (ui) show(ui, manager, tier, next.latest, evidence);
  }

  function update(manager: object, id: string, generation: number, tier: string, projection: DimoutProjection, ui?: ExtensionUIContext): void {
    expire();
    if (projection.status === "preferred" || ["disabled", "unconfigured_tier", "bypassed_origin", "fallback_tier"].includes(projection.reason)) return;
    const state = session(manager, id, generation);
    const previous = state.tiers.get(tier);
    if (!previous && state.tiers.size >= MAX_DIMOUT_RULES) return;
    const evidence = projection.status === "would_prefer" ? projection.evidence : undefined;
    const next: TierState = {
      latest: record(tier, generation, projection, evidence),
      episode: projection.reason === "above_threshold" ? undefined : previous?.episode,
    };
    state.tiers.set(tier, next);
    present(manager, tier, previous, next, evidence, ui);
  }

  function inspect(manager: object, id: string, generation: number): DimoutObservationReport {
    expire();
    const state = sessions.get(manager);
    const records = state?.id === id && state.generation === generation
      ? [...state.tiers.values()].map(({ latest }) => latest).sort((a, b) => b.recordedAt - a.recordedAt) : [];
    return {
      state: records.length ? "evaluated" : "not_evaluated",
      total: records.length,
      observations: records.slice(0, MAX_INSPECT_RECORDS).map((latest) => ({
        ...latest,
        validity: latest.evidence && now() >= latest.evidence.evaluatedAt && now() < latest.evidence.validUntil ? "within_evidence_deadline" : "expired_or_unverified",
      })),
    };
  }

  return { capture, update, inspect, expire, hideAll, reset, resetAll };
}
