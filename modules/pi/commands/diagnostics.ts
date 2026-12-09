import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BIFROST_JSON_PREFIX } from "../../../ui/preview-report.ts";
import {
  inspectDiagnostics,
  safeInteractiveDiagnosticPath,
  validateDiagnostics,
  type BifrostDiagnostic,
  type InspectReport,
  type ValidateDiagnosticsReport,
} from "../../../diagnostics.ts";
import type { AffinityInspectEvidence, EconomicInspectEvidence, ReliabilityV2InspectEvidence } from "../../../diagnostics.ts";
import type { EconomicDiagnostic } from "../../../economic-signals.ts";
import type { DimoutPolicy } from "../../dimout/configuration.ts";
import { inspectDimoutFields } from "../../../modules/dimout/diagnostics.ts";
import { effectiveWindowStamp } from "../../../modules/economics/immutability.ts";
import { dimoutRuleLine } from "../../../ui/dimout-diagnostics.ts";
import { formatDiagnosticTimestamp } from "../../../ui/format.ts";
import { showInspectView } from "../../../ui/inspect-view.ts";
import { inspectAffinityFacts, resolvePiAffinityMode } from "../../../affinity.ts";
import { isBifrostAuto } from "../../../virtual-model.ts";
import { ReliabilityV2StoreError } from "../../../reliability-v2-store.ts";
import { reliabilityV2Config } from "../../../runtime-reliability-v2.ts";
import { projectReliabilityV2ForRouting } from "../../../reliability-v2-routing.ts";
import { inspectReliabilityV2Facts } from "../../../reliability-v2-inspect.ts";
import { projectProviderCooldownsForRouting } from "../../../provider-cooldowns.ts";
import type { BifrostState } from "../state.ts";
import { classifierEnablementFor, log, uiResult } from "./host-ops.ts";

// Pi adapter handlers for the diagnostics commands (/bifrost validate|inspect).
// They own the host effects: capability probes, local sidecar reads, and result
// emission. Report builders stay with diagnostics.ts; routing and admission
// authority stay with their owners. (Split step from #525; previously inline
// in commands.ts. The classifier-status block stays with the classifier
// family because it shares classifierStatusFacts with /bifrost classifier
// status.)

/** State the diagnostics handlers read; no writes, no install/init authority. */
export type DiagnosticsState = Pick<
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
>;

function inspectAffinity(
  state: DiagnosticsState,
  ctx: ExtensionContext,
): AffinityInspectEvidence | undefined {
  const surface = isBifrostAuto(ctx.model) && state.enabled && !state.pinned ? "auto" : "physical";
  const { mode, source } = resolvePiAffinityMode(state.config.affinity?.mode, surface);
  return inspectAffinityFacts(mode, source, mode === "off" ? undefined : state.getAffinityAnchor?.(ctx));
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

function inspectReliabilityV2(state: DiagnosticsState): ReliabilityV2InspectEvidence | undefined {
  if (state.config.reliability?.stateVersion !== 2) return undefined;
  const observationsEnabled = state.config.reliability.observations?.enabled === true;
  try {
    if (!state.reliabilityV2Store)
      throw new ReliabilityV2StoreError("uninitialized_state", "unavailable");
    const snapshot = state.reliabilityV2Store.readSnapshot();
    return inspectReliabilityV2Facts(snapshot, observationsEnabled, state.config.reliability?.cooldownOnAllowanceExhausted ?? true);
  } catch (error) {
    const code = error instanceof ReliabilityV2StoreError ? error.code : "state_unavailable";
    return {
      version: 2,
      status: "unavailable",
      observationsEnabled,
      cooldownOnAllowanceExhausted: state.config.reliability?.cooldownOnAllowanceExhausted ?? true,
      reasonCode: code,
    };
  }
}

function dimoutInspectLines(value?: EconomicInspectEvidence["dimout"]): string[] {
  if (!value) return [];
  const state = value.enabled ? "enabled" : "disabled";
  return [`Dimout: ${state} (${value.tierCount} configured tier${value.tierCount === 1 ? "" : "s"}) · ${value.mode} (${value.modeSource})`,
    ...(value.enabled ? (value.rules ?? []).map((rule) => `  ${dimoutRuleLine(rule)}`) : [])];
}

function dimoutInspectFields(dimout: DimoutPolicy | undefined, state: Pick<DiagnosticsState, "economicPolicy" | "economicSnapshot">, now: number, diagnostics: readonly EconomicDiagnostic[]): Pick<EconomicInspectEvidence, "dimout"> {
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
    ...dimoutInspectFields(state.dimoutPolicy, state, now, diagnostics),
    sources,
    diagnostics: diagnostics.map((item) => ({
      code: item.code,
      severity: item.severity,
      ...(item.sourceId ? { source: item.sourceId } : {}),
      ...(item.scopeRef ? { scope: item.scopeRef } : {}),
    })),
  };
}

function renderDiagnostic(item: BifrostDiagnostic): string {
  const fieldPath = safeInteractiveDiagnosticPath(item.path) ? `path=${item.path}` : "";
  const location = [
    fieldPath,
    item.tier ? `tier=${item.tier}` : "",
    item.entryIndex !== undefined ? `entry=${item.entryIndex}` : "",
    item.ruleIndex !== undefined ? `rule=${item.ruleIndex}` : "",
    item.model ? `model=${item.model}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `  ${item.severity} ${item.code}${location ? ` (${location})` : ""}: ${item.repair}`;
}

export function classifierConflictNote(
  conflict: { readonly saved: boolean; readonly configured: boolean },
  source: string,
): string {
  if (source === "session") return "explicit session-only override is active";
  if (!conflict.configured && conflict.saved)
    return "configured off takes precedence; /bifrost classifier on overrides only this session";
  return "classification paused. /bifrost classifier on or off affects only this session. To resume configured behavior after restart, back up .pi/bifrost-state.json, remove only classifierEnabled, then run /bifrost reload";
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
  lines.push(
    `classifier runtime: ${report.classifier.enabled ? "enabled" : "disabled"} (${report.classifier.source}); configured=${report.classifier.configuredEnabled ? "on" : "off"}; readiness=${report.classifier.readiness}${report.classifier.backend ? `; backend=${report.classifier.backend}` : ""}`,
  );
  if (report.classifier.legacyConflict)
    lines.push(
      `classifier conflict: saved=${report.classifier.legacyConflict.saved}, configured=${report.classifier.legacyConflict.configured}; ${classifierConflictNote(report.classifier.legacyConflict, report.classifier.source)}`,
    );
  if (report.classifier.runtimeStateIssue)
    lines.push(
      `classifier runtime state: invalid (${report.classifier.runtimeStateIssue}); classification is paused by default. Repair .pi/bifrost-state.json: it must be a JSON object, and enabled and classifierEnabled must be booleans if present. Then run /bifrost reload.`,
    );
  for (const error of report.classifier.errors) lines.push(`classifier error: ${error}`);
  return lines;
}

function tierCandidateLines(report: InspectReport): string[] {
  const lines: string[] = [];
  for (const tier of report.tiers) {
    lines.push(`${tier.tier}: ${tier.configuredEntryCount} configured entries`);
    for (const candidate of tier.candidates) {
      const failure = candidate.failureEvidence
        ? `, lastFailure=${candidate.failureEvidence.category}, evidence=${candidate.failureEvidence.evidence}, scope=${candidate.failureEvidence.scope}`
        : "";
      lines.push(
        `  ${candidate.model}: available=${candidate.available}, auth=${candidate.auth}, circuit=${candidate.circuit}${candidate.openUntil === undefined ? "" : ` until ${formatDiagnosticTimestamp(candidate.openUntil)}`}${failure}`,
      );
    }
  }
  return lines;
}

function economicsReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.economics) {
    lines.push(`reserve policy: ${report.economics.mode}`);
    lines.push(...dimoutInspectLines(report.economics.dimout));
    for (const source of report.economics.sources) {
      const age = source.observedAgeMs === undefined ? "" : ` age=${source.observedAgeMs}ms`;
      const periods =
        source.periods
          .map((period) => `${period.window}:${period.period}(${period.applicability})`)
          .join(", ") || "none";
      lines.push(
        `  source=${source.source} scope=${source.scope} authority=${source.authority} freshness=${source.freshness}${age} periods=${periods}`,
      );
    }
    for (const diagnostic of report.economics.diagnostics) {
      lines.push(
        `  ${diagnostic.severity} ${diagnostic.code}${diagnostic.source ? ` source=${diagnostic.source}` : ""}${diagnostic.scope ? ` scope=${diagnostic.scope}` : ""}`,
      );
    }
  }
  return lines;
}

function reliabilityV2ScopeLines(reliability: NonNullable<InspectReport["reliabilityV2"]>): string[] {
  const lines: string[] = [];
  if (reliability.reasonCode) lines.push(`  reason=${reliability.reasonCode}`);
  for (const scope of reliability.scopes ?? []) {
    lines.push(
      `  model=${scope.model} generation=${scope.generation} recentFailures=${scope.recentFailureCount}${scope.openUntil === undefined ? "" : ` openUntil=${formatDiagnosticTimestamp(scope.openUntil)}`}`,
    );
  }
  for (const observation of reliability.observations ?? []) {
    lines.push(
      `  observation model=${observation.model} category=${observation.category} evidence=${observation.categoryEvidence} at=${formatDiagnosticTimestamp(observation.observedAt)}${observation.retryAt === undefined ? "" : ` retryAt=${formatDiagnosticTimestamp(observation.retryAt)}`} source=${observation.source}`,
    );
  }
  if ((reliability.observationCount ?? 0) > 200)
    lines.push(`  ... ${reliability.observationCount! - 200} more observations`);
  return lines;
}

function reliabilityV2ReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.reliabilityV2) {
    const reliability = report.reliabilityV2;
    lines.push(
      `reliability v2: ${reliability.status}${reliability.revision === undefined ? "" : ` revision=${reliability.revision}`} observations=${reliability.observationsEnabled ? "on" : "off"} allowanceCooldown=${reliability.cooldownOnAllowanceExhausted ? "on" : "off"}`,
    );
    lines.push(...reliabilityV2ScopeLines(reliability));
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
      lines.push(
        `  last successful model=${report.affinity.anchor.model} provider=${report.affinity.anchor.provider} at=${report.affinity.anchor.lastSuccessfulAt} age=${report.affinity.anchor.ageMs}ms`,
      );
    }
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
    lines.push(
      `reliability policy: ${report.reliabilityPolicy.enabled ? "enabled" : "disabled"}; usage/billing cooldown=${report.reliabilityPolicy.cooldownOnAllowanceExhausted ? "on" : "off"} (${report.reliabilityPolicy.allowanceCooldownScope} scope); provider rate-limit throttles=on`,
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
    lines.push(...tierCandidateLines(report));
    lines.push(...economicsReportLines(report));
    lines.push(...reliabilityV2ReportLines(report));
    lines.push(...affinityReportLines(report));
  }
  if (report.diagnostics.length === 0) lines.push("diagnostics: none");
  else lines.push("diagnostics:", ...report.diagnostics.map(renderDiagnostic));
  lines.push("----------------");
  return lines;
}

type ReliabilityState = ReturnType<BifrostState["reliabilityStore"]["getState"]>;

function withProviderCooldowns(
  ctx: ExtensionContext,
  state: DiagnosticsState,
  reliabilityState: ReliabilityState,
): ReliabilityState {
  try {
    const registryModels =
      typeof ctx.modelRegistry.getAll === "function"
        ? ctx.modelRegistry.getAll()
        : ctx.modelRegistry.getAvailable();
    return projectProviderCooldownsForRouting(
      reliabilityState,
      state.providerCooldownStore!,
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

function buildDiagnosticsReport(
  command: "validate" | "inspect",
  ctx: ExtensionContext,
  state: DiagnosticsState,
  reliabilityState: ReturnType<BifrostState["reliabilityStore"]["getState"]>,
  classifierRuntime: ReturnType<typeof classifierEnablementFor>,
  affinityEvidence: AffinityInspectEvidence | undefined,
  v2Evidence: ReliabilityV2InspectEvidence | undefined,
) {
  return command === "validate"
      ? validateDiagnostics({
          config: state.config,
          registry: ctx.modelRegistry,
          effectiveClassifierBackend: state.effectiveClassifierBackend(state.config, ctx).backend,
          classifierEnabled: classifierRuntime.enabled,
          classifierEnablementSource: classifierRuntime.source,
          ...(classifierRuntime.legacyConflict
            ? { classifierConflict: classifierRuntime.legacyConflict }
            : {}),
          ...(classifierRuntime.runtimeStateIssue
            ? { classifierRuntimeStateIssue: classifierRuntime.runtimeStateIssue }
            : {}),
        })
      : {
          ...inspectDiagnostics({
            config: state.config,
            registry: ctx.modelRegistry,
            reliabilityState,
            reliabilityConfig: state.config.reliability,
            lastRegistryRefreshAt: state.lastRegistryRefreshAt,
            forceRegistryRefresh: state.forceRegistryRefresh === true,
            classifierEnabled: classifierRuntime.enabled,
            classifierEnablementSource: classifierRuntime.source,
            effectiveClassifierBackend: state.effectiveClassifierBackend(state.config, ctx).backend,
            ...(classifierRuntime.legacyConflict
              ? { classifierConflict: classifierRuntime.legacyConflict }
              : {}),
            ...(classifierRuntime.runtimeStateIssue
              ? { classifierRuntimeStateIssue: classifierRuntime.runtimeStateIssue }
              : {}),
          }),
          economics: inspectEconomicEvidence(state),
          ...(affinityEvidence ? { affinity: affinityEvidence } : {}),
          ...(v2Evidence ? { reliabilityV2: v2Evidence } : {}),
          modelPoolSource: state.bootstrapModelsInMemory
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
  const report = buildDiagnosticsReport(command, ctx, state, reliabilityState, classifierRuntime, affinityEvidence, v2Evidence);
  if (json) {
    console.error(`${BIFROST_JSON_PREFIX}${JSON.stringify(report)}`);
    return;
  }
  const lines = renderDiagnosticLines(report);
  if (command === "inspect")
    lines.splice(
      -1,
      0,
      `model pool source: ${state.bootstrapModelsInMemory ? "Pi catalog (in memory; run /bifrost init to refresh and save)" : "configuration"}`,
    );
  if (report.kind === "inspection" && await showInspectView(ctx, report, state.config)) return;
  await uiResult(ctx, `Bifrost ${command}`, lines);
}
