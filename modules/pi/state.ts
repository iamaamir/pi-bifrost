import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostConfig } from "../../config.ts";
import type { CacheEntry } from "../../cache.ts";
import type { ClassificationPipeline, ClassificationResult, ClassifyOptions } from "../../classification-pipeline.ts";
import type { ClassifierBackend } from "../../classifier-backends.ts";
import type { ClassifierMetricsStore } from "../../classifier-metrics.ts";
import type { EffectiveBackend } from "../../classifier-detection.ts";
import type { DimoutPolicy } from "../dimout/configuration.ts";
import type { EconomicDiagnostic, EconomicSnapshot, ReservePolicy } from "../../economic-signals.ts";
import type { ClassifierEnablement, RuntimeStateIssue } from "../../runtime-state.ts";
import type { ProviderCooldownStore } from "../../provider-cooldowns.ts";
import type { ReliabilityStore } from "../../reliability-store.ts";
import type { ReliabilityV2Store } from "../../reliability-v2-store.ts";
import type { AffinityAnchor } from "../affinity/observation.ts";
import type { Evidence } from "../diagnostics/contracts.ts";

// ── Mutable state shared across commands ────────────────────

/**
 * The runtime state the command adapter and its handlers work against.
 *
 * Pi types appear only as erased type positions (session manager, context), so
 * this contract still loads without the host SDK. Consumers that need less
 * should accept a `Pick` of this interface instead of the whole mutable object.
 */
export interface BifrostState {
  config: BifrostConfig;
  /** New routing config semantics are blocked until an accepted config is installed. */
  tierPolicyValid?: boolean;
  economicSnapshot?: EconomicSnapshot;
  economicPolicy?: ReservePolicy;
  /** Private compatibility provenance retained while economics is absent. */
  economicHistoryPolicy?: ReservePolicy;
  dimoutPolicy?: DimoutPolicy;
  economicPolicyValid?: boolean;
  /** Invalid/unsupported affinity namespace must not silently become legacy routing. */
  affinityConfigValid?: boolean;
  economicDiagnostics?: readonly EconomicDiagnostic[];
  getAllowanceDiagnostics?: () => readonly EconomicDiagnostic[];
  economicQuarantinedSourceRevisions?: ReadonlyMap<string, number>;
  enabled: boolean;
  legacyClassifierEnabled?: boolean;
  classifierRuntimeStateIssue?: RuntimeStateIssue;
  getClassifierEnablementForSession: (
    session: ExtensionContext["sessionManager"],
    config?: BifrostConfig,
  ) => ClassifierEnablement;
  setClassifierSessionOverride: (
    session: ExtensionContext["sessionManager"],
    enabled?: boolean,
  ) => void;
  classifyForSession: (
    ctx: ExtensionContext,
    text: string,
    signal?: AbortSignal,
    options?: ClassifyOptions<import("../../typesafe-classifier.ts").TypeSafeContext>,
  ) => Promise<ClassificationResult>;
  pinned: boolean;
  cacheEntries: CacheEntry[];
  reliabilityStore: ReliabilityStore;
  reliabilityV2Store?: ReliabilityV2Store;
  providerCooldownStore?: ProviderCooldownStore;
  configGeneration?: number;
  /** True when this session generated model memberships from Pi's startup catalog without writing config. */
  bootstrapModelsInMemory?: boolean;
  reliabilityV2ConfigValid?: boolean;
  reliabilityV2StateError?: string;
  onConfigInstalled?: (
    config: BifrostConfig,
    previousConfig: BifrostConfig,
    validatedReload?: boolean,
    ctx?: ExtensionContext,
  ) => void;
  onInitStarted?: (session: ExtensionContext["sessionManager"]) => BifrostConfig | undefined;
  onManualControl?: (
    session: ExtensionContext["sessionManager"],
    action?: "on" | "off" | "pin" | "unpin",
  ) => void;
  /** Read-only projection of the current branch-local successful Auto anchor. */
  getAffinityAnchor?: (ctx: ExtensionContext) => AffinityAnchor | undefined;
  isBootstrapSelectionActive?: (ctx: ExtensionContext) => boolean;
  /**
   * Providers Auto would currently skip for sign-in reasons, read from the
   * session cache. Absent until a turn has resolved it, so a view can say the
   * signal is unresolved instead of implying every provider is ready.
   */
  getSignInExclusions?: (ctx: ExtensionContext) => ReadonlySet<string> | undefined;
  /** Passive context-owner evidence for inspect and the agent tool. */
  getClassifierContextEvidence?: (ctx: ExtensionContext) => readonly Evidence[];
  /** Read-only diagnostic authority snapshot from the classifier-context owner. */
  getClassifierDiagnosticAuthority?: (ctx: ExtensionContext, scoped?: boolean) => { readonly admitted: boolean; readonly reason?: string; readonly isCurrent: () => boolean; readonly publishCurrent: () => boolean };
  classifierMetricsStore: ClassifierMetricsStore;
  extensionDir: string;
  /** Uses the extension instance's sticky detector without locking on context-free facts. */
  effectiveClassifierBackend: (config: BifrostConfig, ctx?: ExtensionContext) => EffectiveBackend;
  getPipeline: (ctx: ExtensionContext) => ClassificationPipeline;
  invalidatePipeline: (session?: ExtensionContext["sessionManager"]) => void;
  reconcileClassifierCacheAuthority?: () => void;
  clearLocalClassifierCaches?: () => void;
  /** Leave Bifrost's virtual selection for its last dispatched physical model. */
  selectPhysicalFromVirtual?: (ctx: ExtensionContext) => Promise<boolean>;
  /** Persist Bifrost's enabled mode while preserving legacy and unknown state fields. */
  saveModeState: () => boolean | void;
  lastRegistryRefreshAt?: number;
  forceRegistryRefresh?: boolean;
  /** Per-provider, content-free registry refresh evidence for offline reconciliation. */
  registryInventoryEvidence?: Readonly<
    Record<string, { status: "complete" | "partial" | "stale"; refreshedAt: number }>
  >;
  /** Recorded when detection fills an absent classifier.backend; status and test report read it (fix 12). */
  classifierDetection?: { backend: ClassifierBackend; reason: string };
}
