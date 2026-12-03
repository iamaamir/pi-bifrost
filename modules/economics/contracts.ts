/**
 * Canonical economic contract types.
 *
 * Declares the DTOs exchanged by economic policy: configured facts (windows and
 * observations), the policy that consumes them (scopes, sources, admission
 * rules, preferences) and shared validation, publication and evaluation
 * results. Runtime behavior stays with the reserve, billing, publication and
 * reconciliation owners; this file holds no logic.
 *
 * Dependency direction: root economic modules import this file. It imports only
 * the module-owned scope and authority types.
 */

import type { EconomicAuthority } from "./authority.ts";
import type { DispatchScope, EconomicHostCapabilities, EconomicScope } from "./scope.ts";

export type AllowanceUnit = "requests" | "tokens" | "credits" | "ratio" | "currency";
export type BillingMode = "subscription" | "metered" | "free" | "unknown";
export type PreferredBillingClass = Exclude<BillingMode, "unknown">;
export type UnknownHandling = "block" | "ignore";

export interface EconomicPreference {
  readonly billingClass: PreferredBillingClass;
}

export interface EconomicSource {
  readonly id: string;
  readonly scopeRef: string;
  /** Authority is declared by the registered source, never by its observations. */
  readonly authority: EconomicAuthority;
}

export interface AllowanceWindow {
  readonly id: string;
  readonly period: {
    readonly id: string;
    /** Adapter-normalized monotonic period order for this source/window. */
    readonly sequence: number;
  };
  readonly unit: AllowanceUnit;
  readonly currency?: string;
  readonly remaining: number;
  readonly limit?: number;
  readonly resetsAt?: number;
}

export interface EconomicSignal {
  readonly sourceId: string;
  readonly scopeRef: string;
  readonly billing: BillingMode;
  readonly observedAt: number;
  readonly expiresAt: number;
  /** Monotonic within this source/scope observation; compared for same periods. */
  readonly revision: number;
  readonly windows: readonly AllowanceWindow[];
}

export interface EconomicWindowWatermark {
  readonly sourceId: string;
  readonly scopeRef: string;
  readonly windowId: string;
  readonly periodId: string;
  readonly periodSequence: number;
  readonly revision: number;
}

export interface EconomicSnapshot {
  readonly revision: number;
  readonly signals: readonly EconomicSignal[];
  /** Retains per-window period order even if a later observation omits that window. */
  readonly watermarks: readonly EconomicWindowWatermark[];
}

export interface ReserveRule {
  readonly id: string;
  readonly scopeRef: string;
  readonly windowId: string;
  readonly reserveRatio: number;
  readonly unknown: UnknownHandling;
}

export interface ReservePolicy {
  readonly mode: "observe" | "policy";
  readonly scopes: Readonly<Record<string, EconomicScope>>;
  readonly sources: readonly EconomicSource[];
  /** Explicit source precedence, keyed only by the local scope alias. */
  readonly sourceOrder?: Readonly<Record<string, readonly string[]>>;
  readonly admission: readonly ReserveRule[];
  readonly preference?: EconomicPreference;
  readonly tierOverrides?: Readonly<Record<string, Readonly<Record<string, Partial<Pick<ReserveRule, "reserveRatio" | "unknown">>>>>>;
}

export interface EconomicDiagnostic {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly repair: string;
  readonly sourceId?: string;
  readonly scopeRef?: string;
  readonly windowId?: string;
  readonly ruleId?: string;
}

export interface EconomicValidationResult {
  readonly valid: boolean;
  readonly diagnostics: readonly EconomicDiagnostic[];
}

export interface PublishObservationResult {
  readonly accepted: boolean;
  readonly code: "observation_accepted" | "observation_duplicate" | "observation_stale" | "observation_period_conflict" | "observation_revision_conflict" | "observation_invalid" | "snapshot_full";
  readonly snapshot: EconomicSnapshot;
  readonly diagnostics: readonly EconomicDiagnostic[];
}

export interface EvaluateReservesInput {
  readonly snapshot: EconomicSnapshot;
  readonly policy: ReservePolicy;
  readonly candidate: DispatchScope;
  readonly requestedTier: string;
  readonly evaluatedTier: string;
  readonly hostCapabilities: EconomicHostCapabilities;
  readonly now: number;
}

export type ReserveRuleStatus = "pass" | "reject" | "unknown";
export type ReserveRuleReason = "above_reserve" | "reserve_reached" | "missing_fact" | "stale_fact" | "invalid_fact" | "source_conflict" | "period_conflict" | "unsupported_scope" | "scope.invalid" | "context.invalid";

export interface ReserveRuleResult {
  readonly ruleId: string;
  readonly scopeRef: string;
  readonly windowId: string;
  readonly status: ReserveRuleStatus;
  readonly reason: ReserveRuleReason;
  readonly unknownHandling: UnknownHandling;
  readonly sourceId?: string;
  readonly periodId?: string;
  readonly remainingRatio?: number;
}

export interface ReserveEvaluation {
  readonly mode: ReservePolicy["mode"];
  readonly disposition: "observed" | "admitted" | "rejected" | "unknown_ignored" | "no_rules";
  readonly wouldReject: boolean;
  readonly results: readonly ReserveRuleResult[];
}

/**
 * Configured economic policy plus the user's static observations.
 *
 * `config.ts` re-exports this type so existing configuration imports keep
 * resolving; ownership lives here so reconciliation and normalization do not
 * depend on the configuration module.
 */
export interface EconomicConfig extends ReservePolicy {
  /** User-entered static/manual observations. No source adapter is inferred. */
  observations?: readonly EconomicSignal[];
}

/** Accepted runtime evidence only; not authored or detached SDK ingress. */
interface AcceptedAllowanceWindow extends AllowanceWindow {
  readonly stamp: Pick<EconomicSignal, "observedAt" | "expiresAt" | "revision">;
}
export interface AcceptedEconomicSignal extends EconomicSignal {
  readonly runtime: true;
  readonly windows: readonly AcceptedAllowanceWindow[];
}

export interface AcceptedEconomicWindowWatermark extends EconomicWindowWatermark {
  readonly conflictedUntil?: number;
}

/** Internal, qualified provider evidence coverage; absence means unknown inventory. */
export interface RuntimeAllowanceBinding {
  readonly provider: string;
  readonly expectedWindowIds?: readonly string[];
}
