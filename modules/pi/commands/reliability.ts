import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { schemaVersionAtLeast, validateConfig } from "../../../config.ts";
import { emptyReliabilityState } from "../../../reliability.ts";
import {
  createProviderCooldownStore,
  createReliabilityV2Store,
  reliabilityV2Path,
} from "../../../runtime-reliability-v2.ts";
import type { ProviderCooldownStore } from "../../../provider-cooldowns.ts";
import { providerScopeModelKey } from "../../../provider-cooldowns.ts";
import { ReliabilityV2StoreError, type ReliabilityV2Store } from "../../../reliability-v2-store.ts";
import type { BifrostState } from "../state.ts";
import { log } from "./host-ops.ts";

// Pi adapter handler for /bifrost reliability: list provider cooldowns, reset
// one provider, or prepare the v2 sidecar migration. It owns the host effects
// (sidecar reads/writes, locks, log output); reliability policy and both
// stores stay with their owners. `readBoundedRegularSnapshot` stays in the root
// adapter because init/reconciliation shares it (#235).

/**
 * The BifrostState subset the handler reads or writes. Unlike read-only
 * families this cannot be `Readonly<>`: reset/v2 stores are assignable at
 * runtime and the v2 migration records the prepared store on success.
 */
export type ReliabilityState = Pick<
  BifrostState,
  "config" | "providerCooldownStore" | "reliabilityV2ConfigValid" | "reliabilityV2Store" | "reliabilityStore"
>;

const RELIABILITY_SUB = "reliability";

function cooldownLine(item: {
  readonly providerId: string;
  readonly openUntil?: number;
  readonly trialActive?: boolean;
  readonly recoveryPending?: boolean;
}): string {
  const until =
    item.openUntil === undefined ? "cooldown expired" : `paused until ${new Date(item.openUntil).toISOString()}`;
  const trial = item.trialActive === true ? "; recovery trial active" : item.recoveryPending === true ? "; recovery trial available" : "";
  return `  ${item.providerId}: ${until}${trial}`;
}

function cooldownStore(state: ReliabilityState): ProviderCooldownStore {
  return state.providerCooldownStore ?? createProviderCooldownStore(process.cwd(), state.config.reliability);
}

function showCooldowns(ctx: ExtensionContext, state: ReliabilityState): void {
  try {
    const paused = cooldownStore(state).list();
    if (paused.length === 0) {
      log(ctx, "No provider cooldowns or recovery trials are active.");
      return;
    }
    log(ctx, ["Provider cooldowns:", ...paused.map(cooldownLine)].join("\n"));
  } catch {
    log(
      ctx,
      "Provider cooldown state is invalid or unavailable; inspect the project .pi provider reliability sidecar.",
      "error",
    );
  }
}

/** Provider IDs from the registry (best effort) plus every configured model key. */
function configuredEntries(value: string | string[] | undefined): string | string[] {
  return value ?? [];
}

function hasText(value: string | undefined): value is string {
  return (value ?? "") !== "";
}

function knownProviders(state: ReliabilityState, ctx: ExtensionContext): Set<string> {
  const known = new Set<string>();
  try {
    for (const model of ctx.modelRegistry.getAll()) known.add(model.provider);
  } catch {
    /* configured provider IDs remain available below */
  }
  for (const tiers of Object.values(state.config.models ?? {})) {
    for (const key of configuredEntries(tiers)) known.add(key.slice(0, key.indexOf("/")));
  }
  if (hasText(state.config.default)) {
    for (const key of state.config.models?.[state.config.default] ?? []) known.add(key.slice(0, key.indexOf("/")));
  }
  return known;
}

function resetOutcomeMessage(providerId: string, result: "reset" | "trial_active" | "already_clear"): string {
  if (result === "trial_active") return `Provider ${providerId} has an active recovery trial; cooldown reset was stopped.`;
  if (result === "reset") return `Provider ${providerId} cooldown was reset.`;
  return `Provider ${providerId} has no active cooldown.`;
}

async function resetProvider(
  ctx: ExtensionContext,
  state: ReliabilityState,
  rest: string,
): Promise<void> {
  const providerId = /^reset\s+--provider\s+([A-Za-z0-9][A-Za-z0-9._:+@-]{0,200})$/u.exec(rest)?.[1];
  if (!hasText(providerId)) {
    log(ctx, "usage: /bifrost reliability reset --provider <provider-id>", "warning");
    return;
  }
  const known = knownProviders(state, ctx);
  try {
    providerScopeModelKey("usage", providerId);
  } catch {
    log(ctx, "Provider ID is outside the supported reliability namespace.", "warning");
    return;
  }
  try {
    const store = cooldownStore(state);
    if (!known.has(providerId) && !store.list().some((item) => item.providerId === providerId)) {
      log(ctx, `Provider ${providerId} is not configured or present in cooldown state; nothing was reset.`, "warning");
      return;
    }
    log(ctx, resetOutcomeMessage(providerId, await store.reset(providerId)));
  } catch {
    log(ctx, `Provider ${providerId} cooldown could not be reset; provider state was left unchanged.`, "error");
  }
}

/** Config preconditions for the v2 migration; logs the repair message when unmet. */
function migrationAllowed(ctx: ExtensionContext, state: ReliabilityState): boolean {
  const stateVersion = state.config.reliability?.stateVersion;
  const errors = validateConfig(state.config).filter(
    (issue) => issue.severity === "error" && issue.code?.startsWith("config.reliability_") === true,
  );
  const allowed =
    errors.length === 0 &&
    Boolean(state.reliabilityV2ConfigValid) &&
    !(stateVersion === 2 && !schemaVersionAtLeast(state.config.schemaVersion, 2));
  if (!allowed) {
    log(ctx, "Repair the reliability settings and validate the config before preparing the v2 sidecar.", "error");
  }
  return allowed;
}

/** Prepare or reuse the v2 sidecar. Returns the store to migrate into, or undefined when done. */
function prepareV2Store(
  ctx: ExtensionContext,
  state: ReliabilityState,
  stateVersion: number | undefined,
): ReliabilityV2Store | undefined {
  let store: ReliabilityV2Store;
  try {
    store = createReliabilityV2Store(process.cwd(), state.config.reliability);
  } catch {
    log(ctx, "Reliability migration could not prepare a safe sidecar location; no files were changed.", "error");
    return undefined;
  }
  try {
    store.readSnapshot();
    if (stateVersion === 2) state.reliabilityV2Store = store;
    log(ctx, "Reliability v2 sidecar already exists and was left unchanged.");
    return undefined;
  } catch (error) {
    if (!(error instanceof ReliabilityV2StoreError) || error.code !== "uninitialized_state") {
      log(ctx, "An existing reliability v2 sidecar is invalid or unsafe; repair it explicitly before migration.", "error");
      return undefined;
    }
  }
  return store;
}

function migrationFailureMessage(code: string): string {
  switch (code) {
    case "source_lock_contended":
      return "Reliability migration stopped safely because its v1 source lock is busy. Stop other Pi sessions that may write the source and ensure this session has no active or queued generation. If the lock remains, inspect the exact default `.pi/bifrost-reliability.json.migration.lock` or custom `reliability.path` plus `.migration.lock`; remove only a proven stale lock, never based on age or PID alone. V1 state and backup were left untouched; no v2 state was committed.";
    case "source_missing":
      return "No v1 reliability file exists; pass --fresh only if you intend to initialize an empty v2 sidecar.";
    case "source_exists":
      return "--fresh is allowed only when no v1 reliability file exists; existing v1 state was left unchanged.";
    case "source_changed":
      return "Reliability migration stopped because the v1 source changed during migration. No v2 state was committed; review the source and retry.";
    default:
      return `Reliability migration stopped safely (${code}); existing files were preserved.`;
  }
}

async function migrate(
  ctx: ExtensionContext,
  state: ReliabilityState,
  fresh: boolean,
): Promise<void> {
  if (!migrationAllowed(ctx, state)) return;
  const store = prepareV2Store(ctx, state, state.config.reliability?.stateVersion);
  if (!store) return;
  // The store treats this as a detached placeholder when sourcePath is provided and reads the
  // authoritative bounded source only after it owns the cooperative v1 source fence.
  const snapshot = Buffer.from(JSON.stringify(emptyReliabilityState()) + "\n", "utf8");
  try {
    const destination = reliabilityV2Path(process.cwd());
    const backupPath = join(dirname(destination), "bifrost-reliability-v1.json.backup");
    const result = await store.initializeFromV1Migration({
      sourceSnapshot: snapshot,
      sourcePath: state.reliabilityStore.path,
      backupPath,
      requireSourceAbsent: fresh,
    });
    state.reliabilityV2Store = store;
    log(
      ctx,
      result.status === "seeded"
        ? "Reliability v2 sidecar initialized. Auto routing can now use receipt-owned circuit trials; model selection was not changed."
        : "Reliability v2 sidecar already exists and was left unchanged.",
    );
  } catch (error) {
    const code = error instanceof ReliabilityV2StoreError ? error.code : "migration_failed";
    log(ctx, migrationFailureMessage(code), "error");
  }
}

export async function handleReliabilityCommand(
  args: string,
  ctx: ExtensionContext,
  state: ReliabilityState,
): Promise<void> {
  const rest = args.trim().slice(RELIABILITY_SUB.length).trim();
  if (!rest) return showCooldowns(ctx, state);
  if (rest.startsWith("reset ")) return resetProvider(ctx, state, rest);
  if (rest !== "migrate" && rest !== "migrate --fresh") {
    log(ctx, "usage: /bifrost reliability [reset --provider <provider-id> | migrate [--fresh]]", "warning");
    return;
  }
  await migrate(ctx, state, rest === "migrate --fresh");
}
