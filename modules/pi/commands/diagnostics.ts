import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BIFROST_JSON_PREFIX } from "../../../ui/preview-report.ts";
import {
  inspectDiagnostics,
  safeInteractiveDiagnosticPath,
  validateDiagnostics,
  type AffinityInspectEvidence,
  type BifrostDiagnostic,
  type EconomicInspectEvidence,
  type InspectReport,
  type ReliabilityV2InspectEvidence,
  type ValidateDiagnosticsReport,
} from "../../../diagnostics.ts";
import { inspectDimoutFields } from "../../../modules/dimout/diagnostics.ts";
import type { DimoutPolicy } from "../../dimout/configuration.ts";
import type { EconomicDiagnostic } from "../../../economic-signals.ts";
import { effectiveWindowStamp } from "../../../modules/economics/immutability.ts";
import { dimoutRuleLine } from "../../../ui/dimout-diagnostics.ts";
import { formatDiagnosticTimestamp } from "../../../ui/format.ts";
import { showInspectView } from "../../../ui/inspect-view.ts";
import { affinityModeIsOff, resolvePiAffinityMode } from "../../affinity/mode.ts";
import { inspectAffinityFacts } from "../../affinity/evidence.ts";
import { isBifrostAuto } from "../../../virtual-model.ts";
import { ReliabilityV2StoreError } from "../../../reliability-v2-store.ts";
import { reliabilityV2Config } from "../../../runtime-reliability-v2.ts";
import { projectReliabilityV2ForRouting } from "../../../reliability-v2-routing.ts";
import { inspectReliabilityV2Facts } from "../../../reliability-v2-inspect.ts";
import { projectProviderCooldownsForRouting } from "../../../provider-cooldowns.ts";
import type { BifrostState } from "../state.ts";
import type { ClassifierEnablement } from "../../../runtime-state.ts";
import { classifierConflictNote, classifierEnablementFor, log, uiResult } from "./host-ops.ts";

// Pi adapter handlers for the diagnostics commands (/bifrost validate|inspect).
// They own the host effects: capability probes, local sidecar reads, and result
// emission. Report builders stay with diagnostics.ts; routing and admission
// authority stay with their owners. (Split step from #525; previously inline
// in commands.ts. The classifier-status facts builder lives with the
// classifier family in classifier.ts; this module only reads enablement.)

/**
 * State the diagnostics handlers read; no writes, no install/init authority.
 * Top-level `Readonly<>` makes accidental assignment to a picked property a
 * compile error; nested objects (e.g. `state.config`) stay mutable by owner
 * convention, so treat this as a shallow guard, not deep immutability.
 */
export type DiagnosticsState = Readonly<Pick<
  BifrostState,
  | "config"
  | "enabled"
  | "pinned"
  | "economicPolicyValid"
  | "economicPolicy"
  | "economicSnapshot"
  | "economicDiagnostics"
  | "getAllowanceDiagnostics"
  | "dimoutPolicy"
  | "reliabilityStore"
  | "reliabilityV2Store"
  | "providerCooldownStore"
  | "lastRegistryRefreshAt"
  | "forceRegistryRefresh"
  | "bootstrapModelsInMemory"
  | "getAffinityAnchor"
  | "effectiveClassifierBackend"
  | "getClassifierEnablementForSession"
  | "getClassifierContextEvidence"
>>;

// -- Evidence probe ---------------------------------------------------------------

function inspectAffinity(
  state: DiagnosticsState,
  ctx: ExtensionContext,
): AffinityInspectEvidence | undefined {
  const surface = isBifrostAuto(ctx.model) && state.enabled && !state.pinned ? "auto" : "physical";
  const { mode, source } = resolvePiAffinityMode(state.config.affinity?.mode, surface);
  return inspectAffinityFacts(mode, source, affinityModeIsOff(mode) ? undefined : state.getAffinityAnchor?.(ctx));
}

function parseDiagnosticJsonFlag(
  args: string,
  command: "validate" | "inspect",
): boolean | undefined {
  const rest = args.slice(command.length).trim();
  if (!rest) return false;
  if (rest === "--json") return true;
  return undefined;
}

function hasText(value: string | undefined): value is string {
  return (value ?? "") !== "";
}

function inspectReliabilityV2(state: DiagnosticsState): ReliabilityV2InspectEvidence | undefined {
  if (state.config.reliability?.stateVersion !== 2) return undefined;
  const observationsEnabled = state.config.reliability.observations?.enabled === true;
  try {
    if (!state.reliabilityV2Store)
      throw new ReliabilityV2StoreError("uninitialized_state", "unavailable");
    const snapshot = state.reliabilityV2Store.readSnapshot();
    return inspectReliabilityV2Facts(
      snapshot,
      observationsEnabled,
      state.config.reliability.cooldownOnAllowanceExhausted ?? true,
    );
  } catch (error) {
    const code = error instanceof ReliabilityV2StoreError ? error.code : "state_unavailable";
    return {
      version: 2,
      status: "unavailable",
      observationsEnabled,
      cooldownOnAllowanceExhausted: state.config.reliability.cooldownOnAllowanceExhausted ?? true,
      reasonCode: code,
    };
  }
}

function dimoutInspectLines(value?: EconomicInspectEvidence["dimout"]): string[] {
  if (!value) return [];
  const state = value.enabled ? "enabled" : "disabled";
  const tiers = `${value.tierCount} configured tier${value.tierCount === 1 ? "" : "s"}`;
  const rules = value.enabled ? (value.rules ?? []).map((rule) => `  ${dimoutRuleLine(rule)}`) : [];
  return [`Dimout: ${state} (${tiers}) · ${value.mode} (${value.modeSource})`, ...rules];
}

/**
 * Compatibility export: this exact name/signature was exported from
 * `commands.ts` before the #525 diagnostics extraction and the package
 * wildcard export (`./*`) makes it reachable. Kept so existing importers
 * do not break; new code should call `inspectDimoutFields` directly.
 */
export function dimoutInspectFields(
  dimout: DimoutPolicy | undefined,
  state: DiagnosticsState,
  now: number,
  diagnostics: readonly EconomicDiagnostic[],
): Pick<EconomicInspectEvidence, "dimout"> {
  return inspectDimoutFields(dimout, state.economicPolicy, state.economicSnapshot, now, diagnostics);
}

type EconomicSignal = NonNullable<DiagnosticsState["economicSnapshot"]>["signals"][number];
type EconomicWindow = EconomicSignal["windows"][number];

function economicSourceFreshness(signal: EconomicSignal | undefined, now: number) {
  if (!signal) return "missing" as const;
  if (now < signal.observedAt) return "future" as const;
  if (signal.expiresAt <= now) return "expired" as const;
  return "current" as const;
}

function economicWindowApplicability(signal: EconomicSignal, window: EconomicWindow, now: number) {
  const stamp = effectiveWindowStamp(signal, window);
  if (now < stamp.observedAt) return "future" as const;
  if (stamp.expiresAt <= now) return "expired" as const;
  if (window.resetsAt !== undefined && window.resetsAt <= now) return "reset" as const;
  return "current" as const;
}

function inspectEconomicEvidence(state: DiagnosticsState, now = Date.now()): EconomicInspectEvidence {
  if (state.economicPolicyValid === false) return { mode: "invalid", sources: [], diagnostics: [] };
  if (!state.config.economics) return { mode: "off", sources: [], diagnostics: [] };
  const policy = state.economicPolicy;
  if (!policy) return { mode: "off", sources: [], diagnostics: [] };
  const diagnostics = state.getAllowanceDiagnostics?.() ?? state.economicDiagnostics ?? [];
  const signals = state.economicSnapshot?.signals ?? [];
  const sources = policy.sources.map((source) => {
    const signal = signals.find(
      (item) => item.sourceId === source.id && item.scopeRef === source.scopeRef,
    );
    const freshness = economicSourceFreshness(signal, now);
    const periods = signal
      ? signal.windows.map((window) => ({
          window: window.id,
          period: window.period.id,
          unit: window.unit,
          applicability: economicWindowApplicability(signal, window, now),
        }))
      : [];
    return {
      source: source.id,
      scope: source.scopeRef,
      authority: source.authority,
      freshness,
      ...(signal ? { observedAgeMs: Math.max(0, now - signal.observedAt) } : {}),
      periods,
    };
  });
  return {
    mode: policy.mode,
    ...inspectDimoutFields(
      state.dimoutPolicy,
      state.economicPolicy,
      state.economicSnapshot,
      now,
      diagnostics,
    ),
    sources,
    diagnostics: diagnostics.map((item) => ({
      code: item.code,
      severity: item.severity,
      ...(hasText(item.sourceId) ? { source: item.sourceId } : {}),
      ...(hasText(item.scopeRef) ? { scope: item.scopeRef } : {}),
    })),
  };
}

// -- Text rendering ---------------------------------------------------------------

function renderDiagnostic(item: BifrostDiagnostic): string {
  const fieldPath = hasText(safeInteractiveDiagnosticPath(item.path)) ? `path=${item.path}` : "";
  const location = [
    fieldPath,
    hasText(item.tier) ? `tier=${item.tier}` : "",
    item.entryIndex !== undefined ? `entry=${item.entryIndex}` : "",
    item.ruleIndex !== undefined ? `rule=${item.ruleIndex}` : "",
    hasText(item.model) ? `model=${item.model}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `  ${item.severity} ${item.code}${location ? ` (${location})` : ""}: ${item.repair}`;
}

function diagnosticHeaderLines(
  report: ValidateDiagnosticsReport | InspectReport,
): string[] {
  const lines = [
    report.kind === "validation"
      ? "--- validation (loaded effective config) ---"
      : "--- inspection (local snapshot) ---",
  ];
  if (report.kind === "validation") {
    lines.push("config source: loaded effective config (run /bifrost reload after editing files)");
  }
  const classifier = report.classifier;
  const backend = classifier.backend ? `; backend=${classifier.backend}` : "";
  const configured = classifier.configuredEnabled ? "on" : "off";
  lines.push(
    `classifier runtime: ${classifier.enabled ? "enabled" : "disabled"} (${classifier.source}); ` +
      `configured=${configured}; readiness=${classifier.readiness}${backend}`,
  );
  if (classifier.legacyConflict) {
    const conflict = classifier.legacyConflict;
    const note = classifierConflictNote(conflict, classifier.source);
    lines.push(
      `classifier conflict: saved=${conflict.saved}, configured=${conflict.configured}; ${note}`,
    );
  }
  if (classifier.runtimeStateIssue) {
    lines.push(
      `classifier runtime state: invalid (${classifier.runtimeStateIssue}); classification is paused by default. ` +
        `Repair .pi/bifrost-state.json: it must be a JSON object, and enabled and classifierEnabled must be booleans if present. ` +
        `Then run /bifrost reload.`,
    );
  }
  for (const error of report.classifier.errors) lines.push(`classifier error: ${error}`);
  return lines;
}

function tierCandidateLines(report: InspectReport): string[] {
  const lines: string[] = [];
  for (const tier of report.tiers) {
    lines.push(`${tier.tier}: ${tier.configuredEntryCount} configured entries`);
    for (const candidate of tier.candidates) {
      const evidence = candidate.failureEvidence;
      const failure = evidence
        ? `, lastFailure=${evidence.category}, evidence=${evidence.evidence}, scope=${evidence.scope}`
        : "";
      const openUntil =
        candidate.openUntil === undefined ? "" : ` until ${formatDiagnosticTimestamp(candidate.openUntil)}`;
      lines.push(
        `  ${candidate.model}: available=${candidate.available}, auth=${candidate.auth}, ` +
          `circuit=${candidate.circuit}${openUntil}${failure}`,
      );
    }
  }
  return lines;
}

/**
 * Append lines without spreading: a spread passes every line as a separate
 * argument and throws RangeError past the engine argument limit on large
 * reports; the loop form has no such bound.
 */
function pushLines(target: string[], lines: string[]): void {
  for (const line of lines) target.push(line);
}

function economicsReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.economics) {
    lines.push(`reserve policy: ${report.economics.mode}`);
    pushLines(lines, dimoutInspectLines(report.economics.dimout));
    for (const source of report.economics.sources) {
      const age = source.observedAgeMs === undefined ? "" : ` age=${source.observedAgeMs}ms`;
      const periods =
        source.periods
          .map((period) => `${period.window}:${period.period}(${period.applicability})`)
          .join(", ") || "none";
      lines.push(
        `  source=${source.source} scope=${source.scope} authority=${source.authority} ` +
          `freshness=${source.freshness}${age} periods=${periods}`,
      );
    }
    for (const diagnostic of report.economics.diagnostics) {
      const origin =
        (hasText(diagnostic.source) ? ` source=${diagnostic.source}` : "") +
        (hasText(diagnostic.scope) ? ` scope=${diagnostic.scope}` : "");
      lines.push(`  ${diagnostic.severity} ${diagnostic.code}${origin}`);
    }
  }
  return lines;
}

/** Observations beyond this count are summarized, matching the producer's slice cap. */
const RELIABILITY_V2_OBSERVATION_DISPLAY_LIMIT = 200;

function reliabilityV2ScopeLines(reliability: NonNullable<InspectReport["reliabilityV2"]>): string[] {
  const lines: string[] = [];
  if (hasText(reliability.reasonCode)) lines.push(`  reason=${reliability.reasonCode}`);
  for (const scope of reliability.scopes ?? []) {
    const openUntil =
      scope.openUntil === undefined ? "" : ` openUntil=${formatDiagnosticTimestamp(scope.openUntil)}`;
    lines.push(
      `  model=${scope.model} generation=${scope.generation} ` +
        `recentFailures=${scope.recentFailureCount}${openUntil}`,
    );
  }
  for (const observation of reliability.observations ?? []) {
    const retryAt =
      observation.retryAt === undefined ? "" : ` retryAt=${formatDiagnosticTimestamp(observation.retryAt)}`;
    const observedAt = formatDiagnosticTimestamp(observation.observedAt);
    lines.push(
      `  observation model=${observation.model} category=${observation.category} ` +
        `evidence=${observation.categoryEvidence} at=${observedAt}${retryAt} ` +
        `source=${observation.source}`,
    );
  }
  const observationCount = reliability.observationCount ?? 0;
  if (observationCount > RELIABILITY_V2_OBSERVATION_DISPLAY_LIMIT)
    lines.push(
      `  ... ${observationCount - RELIABILITY_V2_OBSERVATION_DISPLAY_LIMIT} more observations`,
    );
  return lines;
}

function reliabilityV2ReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.reliabilityV2) {
    const reliability = report.reliabilityV2;
    const revision = reliability.revision === undefined ? "" : ` revision=${reliability.revision}`;
    const observations = reliability.observationsEnabled ? "on" : "off";
    const allowanceCooldown = reliability.cooldownOnAllowanceExhausted ? "on" : "off";
    lines.push(
      `reliability v2: ${reliability.status}${revision} observations=${observations} ` +
        `allowanceCooldown=${allowanceCooldown}`,
    );
    pushLines(lines, reliabilityV2ScopeLines(reliability));
  }
  return lines;
}

function affinityReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.affinity) {
    lines.push(
      `affinity: ${report.affinity.mode} (${report.affinity.status}; source=${report.affinity.source})`,
    );
    if (report.affinity.anchor) {
      const anchor = report.affinity.anchor;
      lines.push(
        `  last successful model=${anchor.model} provider=${anchor.provider} ` +
          `at=${anchor.lastSuccessfulAt} age=${anchor.ageMs}ms`,
      );
    }
  }
  return lines;
}

function classifierContextLines(report: InspectReport): string[] {
  const lines: string[] = [];
  for (const evidence of report.classifierContext ?? []) {
    lines.push(evidence.source + ": " + evidence.status + (evidence.reason !== undefined && evidence.reason.length > 0 ? " (" + evidence.reason + ")" : ""));
    for (const [key, value] of Object.entries(evidence.facts ?? {})) lines.push("  " + key + ": " + value);
  }
  return lines;
}

function renderDiagnosticLines(
  report:
    | ValidateDiagnosticsReport
    | InspectReport,
): string[] {
  const lines = [...diagnosticHeaderLines(report)];
  if (report.kind === "inspection") {
    lines.push(`observed: ${formatDiagnosticTimestamp(report.observedAt)}`);
    lines.push(
      `registry: ${report.registry.knownModelCount} known, ${report.registry.availableModelCount} available`,
    );
    const policy = report.reliabilityPolicy;
    lines.push(
      `reliability policy: ${policy.enabled ? "enabled" : "disabled"}; ` +
        `usage/billing cooldown=${policy.cooldownOnAllowanceExhausted ? "on" : "off"} ` +
        `(${policy.allowanceCooldownScope} scope); ` +
        `provider rate-limit throttles=on`,
    );
    if (report.registry.bifrostLastRefreshAgeMs !== undefined) {
      lines.push(
        `Bifrost last registry refresh age: ${report.registry.bifrostLastRefreshAgeMs} ms`,
      );
    }
    lines.push(
      `Registry refresh threshold: ${report.registry.bifrostRegistryRefreshTtlMs / 1000}s`,
    );
    if (report.registry.forceRegistryRefresh) {
      lines.push("Model catalog: refresh needed");
    }
    pushLines(lines, tierCandidateLines(report));
    pushLines(lines, economicsReportLines(report));
    pushLines(lines, reliabilityV2ReportLines(report));
    pushLines(lines, affinityReportLines(report));
    pushLines(lines, classifierContextLines(report));
  }
  if (report.diagnostics.length === 0) lines.push("diagnostics: none");
  else lines.push("diagnostics:", ...report.diagnostics.map(renderDiagnostic));
  lines.push("----------------");
  return lines;
}

type ReliabilityState = ReturnType<BifrostState["reliabilityStore"]["getState"]>;

// -- Report assembly ---------------------------------------------------------------

function withProviderCooldowns(
  ctx: ExtensionContext,
  state: DiagnosticsState,
  reliabilityState: ReliabilityState,
): ReliabilityState {
  const store = state.providerCooldownStore;
  if (!store) return reliabilityState;
  try {
    const registryModels =
      typeof ctx.modelRegistry.getAll === "function"
        ? ctx.modelRegistry.getAll()
        : ctx.modelRegistry.getAvailable();
    return projectProviderCooldownsForRouting(
      reliabilityState,
      store,
      registryModels,
      state.config.reliability?.cooldownOnAllowanceExhausted !== false &&
        state.config.reliability?.allowanceCooldownScope !== "model",
    );
  } catch {
    /* provider state is local-only; an unreadable sidecar adds no health evidence */
    return reliabilityState;
  }
}

function projectedReliabilityState(
  command: "validate" | "inspect",
  ctx: ExtensionContext,
  state: DiagnosticsState,
  v2Evidence: ReliabilityV2InspectEvidence | undefined,
) {
  let reliabilityState = state.reliabilityStore.getState();
  if (
    v2Evidence?.status === "initialized" &&
    state.reliabilityV2Store &&
    state.config.reliability
  ) {
    try {
      reliabilityState = projectReliabilityV2ForRouting(
        state.reliabilityV2Store.readSnapshot(),
        reliabilityV2Config(state.config.reliability),
        Date.now(),
      );
    } catch {
      /* unavailable evidence is reported separately; do not fabricate a health snapshot */
    }
  }
  if (
    command === "inspect" &&
    state.enabled &&
    state.config.reliability?.enabled !== false &&
    state.providerCooldownStore
  ) {
    reliabilityState = withProviderCooldowns(ctx, state, reliabilityState);
  }
  return reliabilityState;
}

function inspectOptionalFields(state: DiagnosticsState) {
  const { reliability } = state.config;
  const { lastRegistryRefreshAt } = state;
  return {
    ...(reliability !== undefined ? { reliabilityConfig: reliability } : {}),
    ...(lastRegistryRefreshAt !== undefined ? { lastRegistryRefreshAt } : {}),
  };
}

function buildDiagnosticsReport(
  command: "validate" | "inspect",
  ctx: ExtensionContext,
  state: DiagnosticsState,
  reliabilityState: ReliabilityState,
  classifierRuntime: ClassifierEnablement,
  affinityEvidence: AffinityInspectEvidence | undefined,
  v2Evidence: ReliabilityV2InspectEvidence | undefined,
) {
  const classifierFields = {
    classifierEnabled: classifierRuntime.enabled,
    classifierEnablementSource: classifierRuntime.source,
    ...(classifierRuntime.legacyConflict
      ? { classifierConflict: classifierRuntime.legacyConflict }
      : {}),
    ...(classifierRuntime.runtimeStateIssue
      ? { classifierRuntimeStateIssue: classifierRuntime.runtimeStateIssue }
      : {}),
  };
  return command === "validate"
    ? validateDiagnostics({
        config: state.config,
        registry: ctx.modelRegistry,
        effectiveClassifierBackend: state.effectiveClassifierBackend(state.config, ctx).backend,
        ...classifierFields,
      })
    : {
        ...inspectDiagnostics({
          config: state.config,
          registry: ctx.modelRegistry,
          reliabilityState,
          ...inspectOptionalFields(state),
          forceRegistryRefresh: state.forceRegistryRefresh === true,
          effectiveClassifierBackend: state.effectiveClassifierBackend(state.config, ctx).backend,
          ...classifierFields,
        }),
        classifierContext: state.getClassifierContextEvidence?.(ctx),
        economics: inspectEconomicEvidence(state),
        ...(affinityEvidence ? { affinity: affinityEvidence } : {}),
        ...(v2Evidence ? { reliabilityV2: v2Evidence } : {}),
        modelPoolSource: state.bootstrapModelsInMemory === true
          ? "session_catalog_in_memory" as const
          : "configured" as const,
      };
}

export async function handleDiagnosticsCommand(
  command: "validate" | "inspect",
  args: string,
  ctx: ExtensionContext,
  state: DiagnosticsState,
): Promise<void> {
  const json = parseDiagnosticJsonFlag(args, command);
  if (json === undefined) {
    log(ctx, `usage: /bifrost ${command} [--json]`, "warning");
    return;
  }
  const v2Evidence = command === "inspect" ? inspectReliabilityV2(state) : undefined;
  const reliabilityState = projectedReliabilityState(command, ctx, state, v2Evidence);
  const affinityEvidence = command === "inspect" ? inspectAffinity(state, ctx) : undefined;
  const classifierRuntime = classifierEnablementFor(state, ctx);
  const report = buildDiagnosticsReport(
    command,
    ctx,
    state,
    reliabilityState,
    classifierRuntime,
    affinityEvidence,
    v2Evidence,
  );
  if (json) {
    console.error(`${BIFROST_JSON_PREFIX}${JSON.stringify(report)}`);
    return;
  }
  const lines = renderDiagnosticLines(report);
  if (command === "inspect")
    lines.splice(
      -1,
      0,
      `model pool source: ${state.bootstrapModelsInMemory === true
        ? "Pi catalog (in memory; run /bifrost init to refresh and save)"
        : "configuration"}`,
    );
  if (report.kind === "inspection" && await showInspectView(ctx, report, state.config)) return;
  await uiResult(ctx, `Bifrost ${command}`, lines);
}
