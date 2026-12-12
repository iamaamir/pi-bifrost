import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { classifierTotalTimeoutIssue, validateConfig, validateTierPolicyConfig } from "../../../config.ts";
import { loadConfigWithSourceOverride, type ConfigLoadDiagnostic } from "../../../config-load.ts";
import {
  ConfigMigrationError,
  applyConfigMigration,
  parseConfigMigrationArgs,
  planConfigMigration,
  readConfigMigrationSource,
  type ConfigMigrationPlan,
  type ConfigMigrationRequest,
} from "../../../config-migration.ts";
import { BIFROST_JSON_PREFIX } from "../../../ui/preview-report.ts";
import { isVirtualModel } from "../../../virtual-model.ts";
import { REGISTRY_REFRESH_TTL_MS } from "../../../ux-status.ts";
import type { ReconciliationConfigSource, ReconciliationRegistrySnapshot } from "../../../reconciliation-command.ts";
import type { BifrostState } from "../state.ts";
import { log, uiOutput } from "./host-ops.ts";

// Pi adapter code for /bifrost config: the migration handler plus the
// reconciliation adapter helpers it shares (source paths, registry snapshot,
// provider evidence, prospective validation). It owns the host effects for
// those: bounded source reads, registry reads, migration writes and output
// emission. The reconcile dispatcher stays in root commands.ts, and
// reconciliation planning and transactions stay with reconciliation-command.ts
// / reconciliation-store.ts (#235).

/** State subset the config handlers read. */
export type ConfigState = Pick<
  BifrostState,
  "extensionDir" | "registryInventoryEvidence" | "forceRegistryRefresh"
>;

/** Paths a reconciliation source resolves to. */
export function reconciliationPaths(source: ReconciliationConfigSource): {
  configPath: string;
  ownershipPath: string;
  journalPath: string;
} {
  const cwd = process.cwd();
  if (source === "workspace") {
    const metadataDirectory = join(cwd, CONFIG_DIR_NAME);
    return {
      configPath: join(cwd, "bifrost.json"),
      ownershipPath: join(metadataDirectory, "bifrost-reconcile-workspace-ownership.json"),
      journalPath: join(metadataDirectory, "bifrost-reconcile-workspace.journal"),
    };
  }
  const directory = source === "project" ? join(cwd, CONFIG_DIR_NAME) : getAgentDir();
  return {
    configPath: join(directory, "bifrost.json"),
    ownershipPath: join(directory, "bifrost-reconcile-ownership.json"),
    journalPath: join(directory, "bifrost-reconcile.journal"),
  };
}

/** Read the model inventory and known providers; reports registry errors. */
function readRegistryModels(ctx: ExtensionContext): {
  models: ReconciliationRegistrySnapshot["models"];
  knownProviders: Set<string>;
  hasRegistryError: boolean;
} {
  let models: ReconciliationRegistrySnapshot["models"] = [];
  let hasRegistryError = false;
  const knownProviders = new Set<string>();
  try {
    const all = ctx.modelRegistry.getAll();
    models = all.map((model) => ({
      provider: model.provider,
      id: model.id,
      virtual: isVirtualModel(model),
    }));
    for (const model of models) if (!model.virtual) knownProviders.add(model.provider);
  } catch {
    hasRegistryError = true;
  }
  return { models, knownProviders, hasRegistryError };
}

/** Provider-specific registry facts, each failing closed into "unknown". */
function readProviderAuthStatus(ctx: ExtensionContext, provider: string): ReturnType<ExtensionContext["modelRegistry"]["getProviderAuthStatus"]> | undefined {
  return ctx.modelRegistry.getProviderAuthStatus(provider);
}

function validRefreshStatus(status: unknown): boolean {
  return status === "complete" || status === "partial" || status === "stale";
}

function isConfigInstallabilityIssue(code: string | undefined): boolean {
  return code?.startsWith("config.reliability_") === true || code?.startsWith("config.affinity_") === true;
}

function hasText(value: string | undefined): value is string {
  return (value ?? "") !== "";
}

function withRegistryError(ctx: ExtensionContext, hasRegistryError: boolean): boolean {
  if (hasRegistryError) return true;
  try {
    const registryError = ctx.modelRegistry.getError();
    return registryError !== undefined && registryError !== "";
  } catch {
    return true;
  }
}

function readProviderRegistryFacts(
  ctx: ExtensionContext,
  provider: string,
  knownProviders: Set<string>,
  initiallyErrored: boolean,
): { authConfigured: boolean | undefined; hasRegistryError: boolean } {
  let hasRegistryError = initiallyErrored;
  try {
    if (ctx.modelRegistry.getProvider(provider)) knownProviders.add(provider);
  } catch {
    hasRegistryError = true;
  }
  hasRegistryError = withRegistryError(ctx, hasRegistryError);
  let authConfigured: boolean | undefined;
  try {
    const status = readProviderAuthStatus(ctx, provider);
    if (status && typeof status.configured === "boolean") authConfigured = status.configured;
  } catch {
    authConfigured = undefined;
  }
  return { authConfigured, hasRegistryError };
}

/** Registry snapshot of the known providers and models for reconciliation. */
export function reconciliationRegistrySnapshot(
  ctx: ExtensionContext,
  state: ConfigState,
  provider: string,
  now = Date.now(),
): ReconciliationRegistrySnapshot {
  const { models, knownProviders, hasRegistryError: initiallyErrored } = readRegistryModels(ctx);
  const { authConfigured, hasRegistryError } = readProviderRegistryFacts(
    ctx,
    provider,
    knownProviders,
    initiallyErrored,
  );
  const rawEvidence = state.registryInventoryEvidence?.[provider];
  const refreshEvidence =
    rawEvidence &&
    validRefreshStatus(rawEvidence.status) &&
    Number.isFinite(rawEvidence.refreshedAt)
      ? { status: rawEvidence.status, refreshedAt: rawEvidence.refreshedAt }
      : undefined;
  return {
    models,
    knownProviders: [...knownProviders],
    authConfigured,
    hasRegistryError,
    forceRefresh: state.forceRegistryRefresh === true,
    refreshEvidence,
    now,
    freshnessTtlMs: REGISTRY_REFRESH_TTL_MS,
  };
}

interface ProspectiveConfigValidation {
  readonly installable: boolean;
  /** Structural findings reported as warnings: they never veto a write. */
  readonly warnings: readonly ConfigLoadDiagnostic[];
}

/** Validate a config source replacement without writing it. */
export function prospectiveConfigValidation(
  source: ReconciliationConfigSource,
  bytes: Uint8Array,
  state: ConfigState,
): ProspectiveConfigValidation {
  const loaded = loadConfigWithSourceOverride(process.cwd(), state.extensionDir, source, bytes);
  if (loaded.diagnostics.length > 0) return { installable: false, warnings: loaded.warnings };
  const errors = validateTierPolicyConfig(loaded.config).filter(
    (issue) => issue.severity === "error",
  );
  const validation = validateConfig(loaded.config);
  errors.push(
    ...validation.filter(
      (issue) =>
        issue.severity === "error" &&
        isConfigInstallabilityIssue(issue.code),
    ),
  );
  return {
    installable: errors.length === 0 && classifierTotalTimeoutIssue(loaded.config) === undefined,
    warnings: loaded.warnings,
  };
}

/** Whether the replacement would install cleanly, discarding the warnings. */
export function prospectiveConfigInstallable(
  source: ReconciliationConfigSource,
  bytes: Uint8Array,
  state: ConfigState,
): boolean {
  return prospectiveConfigValidation(source, bytes, state).installable;
}

/** Record per-provider registry refresh evidence on the shared state. */
export function setRegistryProviderEvidence(
  state: Pick<BifrostState, "registryInventoryEvidence">,
  provider: string,
  evidence: { readonly status: "complete" | "partial" | "stale"; readonly refreshedAt: number },
): void {
  state.registryInventoryEvidence = Object.freeze({
    ...state.registryInventoryEvidence,
    [provider]: Object.freeze({ status: evidence.status, refreshedAt: evidence.refreshedAt }),
  });
}

function emitConfigMigrationReport(
  ctx: ExtensionContext,
  report: Record<string, unknown>,
  json: boolean,
): void {
  if (json) {
    console.error(`${BIFROST_JSON_PREFIX}${JSON.stringify(report)}`);
    return;
  }
  const lines = [
    `Config migration: ${String(report["status"])} (${String(report["source"])} source).`,
    ...(typeof report["reason"] === "string" ? [`No changes made: ${report["reason"]}.`] : []),
    ...(typeof report["proposalDigest"] === "string"
      ? [`Review digest: ${report["proposalDigest"]}`]
      : []),
    ...(typeof report["backupPath"] === "string" ? [`Exact backup: ${report["backupPath"]}`] : []),
    ...(report["status"] === "committed"
      ? ["Run /bifrost reload to activate the migrated configuration."]
      : []),
  ];
  uiOutput(ctx, lines);
}

/** Read the source and plan the migration; reports the blocked outcome itself. */
function planMigration(
  ctx: ExtensionContext,
  request: ConfigMigrationRequest,
  state: ConfigState,
): { sourcePath: string; sourceBytes: Buffer; plan: Extract<ConfigMigrationPlan, { status: "ready" }> } | undefined {
  const sourcePath = reconciliationPaths(request.source).configPath;
  let sourceBytes: Buffer;
  try {
    sourceBytes = readConfigMigrationSource(sourcePath);
  } catch {
    emitConfigMigrationReport(
      ctx,
      { version: 1, source: request.source, status: "blocked", reason: "source_invalid" },
      request.json,
    );
    return undefined;
  }
  const plan = planConfigMigration(request.source, sourceBytes);
  if (plan.status === "blocked") {
    emitConfigMigrationReport(
      ctx,
      { version: 1, source: request.source, status: "blocked", reason: plan.reason },
      request.json,
    );
    return undefined;
  }
  if (plan.status === "current") {
    emitConfigMigrationReport(ctx, { version: 1, source: request.source, status: "current" }, request.json);
    return undefined;
  }
  if (!prospectiveConfigInstallable(request.source, plan.replacementBytes, state)) {
    emitConfigMigrationReport(
      ctx,
      { version: 1, source: request.source, status: "blocked", reason: "merged_config_invalid" },
      request.json,
    );
    return undefined;
  }
  return { sourcePath, sourceBytes, plan };
}

/** Apply a reviewed proposal, reporting the committed or blocked outcome. */
function applyMigration(
  ctx: ExtensionContext,
  request: ConfigMigrationRequest,
  sourcePath: string,
  sourceBytes: Buffer,
  plan: Extract<ConfigMigrationPlan, { status: "ready" }>,
): void {
  const changes = [{ path: "schemaVersion", from: plan.beforeVersion ?? "absent", to: 2 }];
  try {
    const backupPath = applyConfigMigration({
      sourcePath,
      expectedSourceBytes: sourceBytes,
      replacementBytes: plan.replacementBytes,
    });
    emitConfigMigrationReport(
      ctx,
      {
        version: 1,
        source: request.source,
        status: "committed",
        proposalDigest: plan.proposalDigest,
        backupPath,
        changes,
      },
      request.json,
    );
  } catch (error) {
    const migrationError = error instanceof ConfigMigrationError ? error : undefined;
    emitConfigMigrationReport(
      ctx,
      {
        version: 1,
        source: request.source,
        status: "blocked",
        reason: migrationError?.code ?? "apply_failed",
        ...(hasText(migrationError?.backupPath) ? { backupPath: migrationError.backupPath } : {}),
      },
      request.json,
    );
  }
}

export async function handleConfigMigrationCommand(
  args: string,
  ctx: ExtensionContext,
  state: ConfigState,
): Promise<void> {
  const commandArgs = args.replace(/^config\s+migrate(?:\s+|$)/iu, "");
  const parsed = parseConfigMigrationArgs(commandArgs);
  if (!parsed.ok) {
    log(
      ctx,
      "usage: /bifrost config migrate [--source project|workspace|user] [--apply --proposal <digest>] [--json]",
      "warning",
    );
    return;
  }
  const request = parsed.request;
  const planned = planMigration(ctx, request, state);
  if (!planned) return;
  const { sourcePath, sourceBytes, plan } = planned;

  if (!request.apply) {
    emitConfigMigrationReport(
      ctx,
      {
        version: 1,
        source: request.source,
        status: "ready",
        proposalDigest: plan.proposalDigest,
        changes: [{ path: "schemaVersion", from: plan.beforeVersion ?? "absent", to: 2 }],
      },
      request.json,
    );
    return;
  }
  if (request.proposalDigest !== plan.proposalDigest) {
    emitConfigMigrationReport(
      ctx,
      { version: 1, source: request.source, status: "blocked", reason: "proposal_mismatch" },
      request.json,
    );
    return;
  }
  applyMigration(ctx, request, sourcePath, sourceBytes, plan);
}
