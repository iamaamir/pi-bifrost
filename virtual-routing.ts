import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRouteRequest, ModelRoute } from "@earendil-works/pi-coding-agent";
import type { RoutedModelResolution, SkippedCandidate } from "./routing.ts";
import type { VirtualOverride } from "./virtual-override.ts";

/** Which path dispatched the model — controls half-open trial strictness. */
export type DispatchIntent = "select" | "sticky" | "degrade";

const REASON_LABELS: Record<RouteReasonCode, string> = {
  open_circuit: "open circuit",
  trial_active: "trial in progress",
  provider_not_allowed: "provider not allowed",
  sign_in_unavailable: "provider sign-in unavailable",
  request_attempted: "already attempted in this turn",
  request_candidates_exhausted: "attempted candidates exhausted",
  requested_tier_unhealthy: "tier unhealthy",
  requested_tier_unavailable: "tier unavailable",
  requested_tier_excluded: "reserve policy exclusion",
  requested_tier_provider_excluded: "provider not allowed",
  all_tiers_exhausted: "all tiers exhausted",
};

type RouteReasonCode = SkippedCandidate["reason"] | NonNullable<RoutedModelResolution["fallbackReason"]>;

export function reasonLabel(reason: RouteReasonCode): string {
  return REASON_LABELS[reason];
}

const EXCLUSION_GUIDANCE: Record<SkippedCandidate["reason"], string> = {
  open_circuit: "Check model and provider cooldowns in /bifrost inspect.",
  trial_active: "Check active recovery trials in /bifrost inspect.",
  provider_not_allowed: "Review configured provider restrictions.",
  sign_in_unavailable: "Check provider credentials.",
  request_attempted: "Review the failed turn before resubmitting.",
};

function exclusionGuidance(skipped: readonly SkippedCandidate[]): string {
  return [...new Set(skipped.map((entry) => EXCLUSION_GUIDANCE[entry.reason]))].join(" ");
}

/** Explains what to fix: empty pool, excluded-only pool, or unresolved pool. */
export function poolProblem(
  tier: string,
  pool: string | string[] | undefined,
  skipped?: readonly SkippedCandidate[],
): string {
  const patterns = pool === undefined ? [] : Array.isArray(pool) ? pool : [pool];
  if (patterns.length === 0) {
    return `0 models configured for "${tier}" — add models to bifrost.json or run /bifrost init`;
  }
  if (skipped && skipped.length > 0) {
    const list = skipped.map((entry) => `${entry.key} (${reasonLabel(entry.reason)})`).join(", ");
    return `pool [${patterns.join(", ")}] resolved models, all excluded: ${list}. ${exclusionGuidance(skipped)}`;
  }
  return `pool [${patterns.join(", ")}] resolved 0 available models — check provider credentials and model ids`;
}

/** Report exclusions without implying a reliability state change. */
function describeExclusions(skipped: readonly SkippedCandidate[] | undefined): string {
  if (!skipped || skipped.length === 0) return "";
  return `; excluded ${skipped.map((entry) => `${entry.key} (${reasonLabel(entry.reason)})`).join(", ")}`;
}

/** Fail-closed error that says what to fix: empty pool vs unresolved pool. */
export function noModelError(
  tier: string,
  pool: string | string[] | undefined,
  reason?: RouteReasonCode,
  skipped?: readonly SkippedCandidate[],
  reserveExcluded?: { readonly count: number; readonly reasonCodes: readonly string[]; readonly tiers?: readonly string[] },
): string {
  const suffix = reason ? ` (${reasonLabel(reason)})` : "";
  const reserveCount = reserveExcluded?.count ?? 0;
  const reasonCodes = reserveExcluded?.reasonCodes ?? [];
  const reserveFiltered = reserveCount > 0;
  const reserveTiers = reserveExcluded?.tiers ?? [];
  const fallbackOnly = reserveTiers.length > 0 && reserveTiers.every((reserveTier) => reserveTier !== tier);
  const hasFallbackTier = reserveTiers.some((reserveTier) => reserveTier !== tier);
  const reserveAttribution = fallbackOnly
    ? ` in fallback tier${reserveTiers.length === 1 ? "" : "s"} ${reserveTiers.join(", ")}`
    : hasFallbackTier
      ? ` across tiers ${reserveTiers.join(", ")}`
      : "";
  const configuredPatterns = pool === undefined ? [] : Array.isArray(pool) ? pool : [pool];
  const requestedUnavailableDetail = fallbackOnly && configuredPatterns.length === 0
    ? `; requested tier ${tier} had no resolved models`
    : "";
  // Skips are not all reliability: a sign-in exclusion never reached the
  // provider and wrote no reliability state, so the prefix stays neutral.
  const exclusionDetail = describeExclusions(skipped);
  const problem = reason === "requested_tier_excluded" || reserveFiltered
    ? (reserveFiltered
      ? `reserve policy excluded ${reserveCount} configured candidate(s)${reserveAttribution}${reasonCodes.length ? ` (reasons: ${reasonCodes.join(", ")})` : ""}${requestedUnavailableDetail}${exclusionDetail}. Review reserve policy in /bifrost inspect.`
      : "configured candidates excluded by reserve policy. Review reserve policy in /bifrost inspect.")
    : poolProblem(tier, pool, skipped);
  const availability = reason === "requested_tier_unavailable" && fallbackOnly
    ? "no available physical model"
    : reason === "requested_tier_excluded" || reserveFiltered
      ? "no eligible physical model"
      : "no healthy physical model";
  return `Bifrost: ${availability} for tier ${tier}${suffix}: ${problem}`;
}

export interface VirtualRouteDependencies {
  overrides: VirtualOverride;
  select: (prompt: string, forcedTier?: string, signal?: AbortSignal) => Promise<Model<Api> | undefined>;
  fallback: () => Model<Api> | undefined;
  /** A changed-model retry is a fresh admission, never a sticky dispatch. */
  retryAlternate?: (request: ModelRouteRequest) => Promise<Model<Api> | undefined>;
  /** Last dispatched physical model — session fact, not routing policy. */
  sticky?: () => Model<Api> | undefined;
  onDispatch?: (model: Model<Api>, thinkingLevel: ModelRoute["thinkingLevel"], intent: DispatchIntent) => void;
  /** Async admission fence for receipt-owned runtimes; runs before Pi can invoke a provider. */
  beforeDispatch?: (model: Model<Api>, request: ModelRouteRequest, intent: DispatchIntent) => Promise<void>;
  /** Release dispatch bookkeeping (e.g. claimed half-open trial) when dispatch setup throws. */
  onDispatchFailed?: (model: Model<Api>) => void | Promise<void>;
  /** Visible degrade: kept model when no pool resolves. */
  onDegrade?: (model: Model<Api>) => void;
  routeError?: (detail: string) => Error;
}

function latestUserText(messages: readonly Message[]): string {
  const user = messages.filter((message) => message.role === "user").at(-1);
  if (!user) return "";
  return typeof user.content === "string"
    ? user.content
    : user.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}

/** Trial contention policy: only an explicit selection is fail-closed;
 * sticky/degrade dispatches are documented continuity exceptions. */
export function dispatchTrialPolicy(intent: DispatchIntent): "fail-closed" | "continuity" {
  return intent === "select" ? "fail-closed" : "continuity";
}

export function createVirtualRoute(deps: VirtualRouteDependencies): (request: ModelRouteRequest) => Promise<ModelRoute> {
  return async (request) => {
    const sticky = request.reason === "retry" ? (request.failed ?? request.previous) : request.previous;
    const fail = (detail: string) => deps.routeError ? deps.routeError(detail) : new Error(`Bifrost: ${detail}`);
    const dispatch = async (model: Model<Api>, thinkingLevel: ModelRoute["thinkingLevel"], intent: DispatchIntent): Promise<ModelRoute> => {
      try {
        await deps.beforeDispatch?.(model, request, intent);
        deps.onDispatch?.(model, thinkingLevel, intent);
      } catch (error) {
        try { await deps.onDispatchFailed?.(model); } catch { /* retain the dispatch failure */ }
        throw error;
      }
      return { model, thinkingLevel };
    };
    if (request.reason !== "user") {
      const alternate = request.reason === "retry" ? await deps.retryAlternate?.(request) : undefined;
      if (alternate) return dispatch(alternate, clampThinkingLevel(alternate, request.thinkingLevel), "select");
      const model = sticky?.model ?? deps.fallback();
      if (!model) throw fail("no healthy physical model for virtual request");
      return dispatch(model, clampThinkingLevel(model, sticky?.thinkingLevel ?? request.thinkingLevel), "sticky");
    }

    const prompt = latestUserText(request.messages);
    const forcedTier = deps.overrides.take(prompt);
    const model = await deps.select(prompt, forcedTier, request.signal);
    if (!model) {
      const kept = deps.sticky?.();
      if (!kept) throw fail("no healthy physical model for virtual request");
      deps.onDegrade?.(kept);
      return dispatch(kept, clampThinkingLevel(kept, request.thinkingLevel), "degrade");
    }
    return dispatch(model, clampThinkingLevel(model, request.thinkingLevel), "select");
  };
}
