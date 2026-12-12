import * as fs from "node:fs";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import {
  abandonReliabilityV2Dispatch,
  admitReliabilityV2Dispatch,
  claimReliabilityV2HalfOpenScope,
  claimReliabilityV2ScopeTrial,
  clearReliabilityV2ScopeCooldown,
  clearReliabilityV2ScopeCooldowns,
  emptyReliabilityV2State,
  importReliabilityV2ProviderAllowance,
  renewReliabilityV2Leases,
  settleReliabilityV2Dispatch,
  setReliabilityV2ScopeCooldown,
  settleReliabilityV2ScopeTrial,
  validateReliabilityV2State,
  type ReliabilityV2Admission,
  type ReliabilityV2Config,
  type ReliabilityV2LeaseOperation,
  type ReliabilityV2Result,
  type ReliabilityV2SettleRequest,
  type ReliabilityV2State,
} from "./reliability-v2.ts";
import { convertReliabilityV1Snapshot } from "./reliability-migration.ts";
import { writeJsonFile } from "./storage.ts";
import {
  acquireReliabilitySourceFence,
  readReliabilitySourceSnapshot,
  reliabilitySourceFencePath,
  reliabilitySourceSnapshotStillCurrent,
  reliabilitySourceStillAbsent,
  reliabilitySourceFenceOwned,
  releaseReliabilitySourceFence,
  type ReliabilitySourceFenceOwner,
  type ReliabilitySourceSnapshot,
  ReliabilitySourceFenceError,
} from "./reliability-v1-fence.ts";

export type ReliabilityV2StoreErrorCode =
  | "invalid_options"
  | "unsafe_state_target"
  | "corrupt_state"
  | "uninitialized_state"
  | "lock_contended"
  | "orphan_lock"
  | "invalid_lock"
  | "lock_create_failed"
  | "lock_owner_lost"
  | "invalid_migration"
  | "backup_conflict"
  | "backup_write_failed"
  | "state_write_failed"
  | "source_lock_contended"
  | "source_lock_failed"
  | "source_changed"
  | "source_missing"
  | "source_exists";

export class ReliabilityV2StoreError extends Error {
  readonly code: ReliabilityV2StoreErrorCode;

  constructor(code: ReliabilityV2StoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "ReliabilityV2StoreError";
  }
}

export interface ReliabilityV2StoreIo {
  readState(path: string): unknown;
  writeState(path: string, state: ReliabilityV2State): void;
  writeMigrationBackup(path: string, snapshot: Buffer): void;
  writeLock(fd: number, contents: string): void;
}

export interface ReliabilityV2StoreOptions {
  path: string;
  config: ReliabilityV2Config;
  lockTimeoutMs?: number;
  lockPollMs?: number;
  now?: () => number;
  io?: Partial<ReliabilityV2StoreIo>;
  requireInitialized?: boolean;
}

export interface ReliabilityV2MigrationResult {
  status: "seeded" | "already_initialized";
  state: ReliabilityV2State;
}

interface FileIdentity {
  dev: number;
  ino: number;
}

interface LockOwner extends FileIdentity {
  path: string;
  ownerToken: string;
}

interface LockData extends FileIdentity {
  ownerToken: string;
  pid: number;
  createdAt: number;
}

interface DataRecord extends Record<string, unknown> {}

const DEFAULT_LOCK_TIMEOUT_MS = 150;
const DEFAULT_LOCK_POLL_MS = 10;
const MAX_LOCK_TIMEOUT_MS = 5000;
const MAX_LOCK_POLL_MS = 100;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_LOCK_BYTES = 4096;
const MAX_TIMESTAMP = 8.64e15;
const OWNER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isPlainRecord(value: unknown): value is DataRecord {
  if (typeof value !== "object" || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function plainRecord(value: unknown): DataRecord | undefined {
  return isPlainRecord(value) ? value : undefined;
}

function nullRecord(): DataRecord {
  const record: DataRecord = {};
  Object.setPrototypeOf(record, null);
  return record;
}

function noFollowFlag(): number {
  const flag: unknown = Reflect.get(constants, "O_NOFOLLOW");
  return typeof flag === "number" ? flag : 0;
}

function throwFailure(failure: unknown): never {
  if (failure instanceof Error) throw failure;
  throw new Error("Reliability v2 operation failed", { cause: failure });
}

function ownData(record: DataRecord, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function exactKeys(record: DataRecord, required: readonly string[], optional: readonly string[] = []): boolean {
  try {
    const keys = Object.keys(record);
    const permitted = new Set([...required, ...optional]);
    return required.every((key) => keys.includes(key))
      && keys.every((key) => permitted.has(key))
      && keys.every((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        return descriptor !== undefined && "value" in descriptor;
      });
  } catch {
    return false;
  }
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMESTAMP;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  try {
    const code: unknown = error.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readBoundedBytes(fd: number, maxBytes: number, kind: "state" | "lock", sizeHint = maxBytes): Buffer {
  const sizeError = kind === "state" ? "corrupt_state" : "invalid_lock";
  const message = "Reliability v2 file exceeds its size limit";
  let output = Buffer.allocUnsafe(Math.max(1, Math.min(maxBytes + 1, sizeHint + 1)));
  let total = 0;
  for (;;) {
    if (total > maxBytes) throw new ReliabilityV2StoreError(sizeError, message);
    if (total < output.length) {
      const count = fs.readSync(fd, output, total, output.length - total, null);
      if (count === 0) break;
      total += count;
    } else if (output.length === maxBytes + 1) {
      throw new ReliabilityV2StoreError(sizeError, message);
    } else {
      const expanded = Buffer.allocUnsafe(Math.min(maxBytes + 1, output.length * 2));
      output.copy(expanded, 0, 0, total);
      output = expanded;
    }
  }
  return output.subarray(0, total);
}

function targetStat(path: string, kind: "state" | "lock" = "state"): fs.Stats | undefined {
  try {
    const stats = fs.lstatSync(path);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new ReliabilityV2StoreError(kind === "state" ? "unsafe_state_target" : "invalid_lock", "Reliability v2 state and lock targets must be regular files");
    }
    return stats;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function readRegularFile(path: string, kind: "state" | "lock"): { text: string; bytes: Buffer; identity: FileIdentity } | undefined {
  const before = targetStat(path, kind);
  if (!before) return undefined;
  let fd: number | undefined;
  try {
    const noFollow = noFollowFlag();
    fd = fs.openSync(path, constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || !sameIdentity(before, opened)) {
      throw new ReliabilityV2StoreError(kind === "state" ? "unsafe_state_target" : "invalid_lock", "Reliability v2 file changed while opening");
    }
    const maxBytes = kind === "state" ? MAX_STATE_BYTES : MAX_LOCK_BYTES;
    if (opened.size > maxBytes) {
      throw new ReliabilityV2StoreError(kind === "state" ? "corrupt_state" : "invalid_lock", "Reliability v2 file exceeds its size limit");
    }
    const bytes = readBoundedBytes(fd, maxBytes, kind, opened.size);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text, bytes, identity: { dev: opened.dev, ino: opened.ino } };
  } catch (error) {
    if (error instanceof ReliabilityV2StoreError) throw error;
    if (errorCode(error) === "ENOENT") return undefined;
    if (errorCode(error) === "ELOOP") {
      throw new ReliabilityV2StoreError(kind === "state" ? "unsafe_state_target" : "invalid_lock", "Refusing to follow a reliability v2 symlink", { cause: error });
    }
    throw error;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* the read result or original failure takes precedence */ }
    }
  }
}

function defaultReadState(path: string): unknown {
  const file = readRegularFile(path, "state");
  if (!file) return undefined;
  try {
    return JSON.parse(file.text) as unknown;
  } catch (error) {
    throw new ReliabilityV2StoreError("corrupt_state", "Reliability v2 state contains invalid JSON", { cause: error });
  }
}

const DEFAULT_IO: ReliabilityV2StoreIo = {
  readState: defaultReadState,
  writeState: writeJsonFile,
  writeMigrationBackup,
  writeLock(fd, contents) {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  },
};

function lockData(file: { text: string; identity: FileIdentity }): LockData | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text) as unknown;
  } catch {
    return undefined;
  }
  const value = plainRecord(parsed);
  if (!value || !exactKeys(value, ["ownerToken", "pid", "createdAt"])) return undefined;
  const ownerToken = ownData(value, "ownerToken");
  const pid = ownData(value, "pid");
  const createdAt = ownData(value, "createdAt");
  if (typeof ownerToken !== "string" || !OWNER_ID.test(ownerToken)
    || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1
    || !timestamp(createdAt)) return undefined;
  return { ownerToken, pid, createdAt, ...file.identity };
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function lockTimeoutError(path: string): ReliabilityV2StoreError {
  let file: ReturnType<typeof readRegularFile>;
  try {
    file = readRegularFile(path, "lock");
  } catch (error) {
    if (error instanceof ReliabilityV2StoreError) return error;
    return new ReliabilityV2StoreError("invalid_lock", "Cannot inspect the existing reliability v2 lock", { cause: error });
  }
  if (!file) return new ReliabilityV2StoreError("lock_contended", "Reliability v2 lock is changing; retry the operation");
  const parsed = lockData(file);
  if (!parsed) return new ReliabilityV2StoreError("invalid_lock", "Reliability v2 lock is malformed; repair it explicitly");
  return pidIsAlive(parsed.pid)
    ? new ReliabilityV2StoreError("lock_contended", "Reliability v2 lock is held by a live process")
    : new ReliabilityV2StoreError("orphan_lock", "Reliability v2 lock belongs to a stopped process; repair it explicitly");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function sameOwner(lockPath: string, owner: LockOwner): boolean {
  const file = readRegularFile(lockPath, "lock");
  if (!file || !sameIdentity(file.identity, owner)) return false;
  const parsed = lockData(file);
  return !!parsed && parsed.ownerToken === owner.ownerToken;
}

function unlinkCreatedLock(owner: LockOwner): void {
  try {
    const stats = fs.lstatSync(owner.path);
    if (stats.isFile() && !stats.isSymbolicLink() && sameIdentity(stats, owner)) fs.unlinkSync(owner.path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function removeCreatedBackup(path: string, identity: FileIdentity): void {
  try {
    const stats = fs.lstatSync(path);
    if (stats.isFile() && !stats.isSymbolicLink() && sameIdentity(stats, identity)) fs.unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function syncDirectory(path: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirname(path), constants.O_RDONLY);
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeMigrationBackup(path: string, snapshot: Buffer): void {
  let fd: number | undefined;
  let identity: FileIdentity | undefined;
  try {
    fd = fs.openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const stats = fs.fstatSync(fd);
    identity = { dev: stats.dev, ino: stats.ino };
    fs.writeFileSync(fd, snapshot);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    syncDirectory(path);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* preserve original backup failure */ }
    }
    if (identity) {
      try { removeCreatedBackup(path, identity); } catch { /* preserve original backup failure */ }
    }
    if (errorCode(error) === "EEXIST") {
      try {
        const existing = readRegularFile(path, "state");
        if (existing !== undefined && existing.bytes.equals(snapshot)) return;
      } catch { /* mismatch, unsafe target, or read failure all require explicit backup repair */ }
      throw new ReliabilityV2StoreError("backup_conflict", "Reliability migration backup exists with different or unsafe bytes");
    }
    throw new ReliabilityV2StoreError("backup_write_failed", "Could not create the reliability migration backup");
  }
}

function releaseLock(owner: LockOwner): void {
  if (!sameOwner(owner.path, owner)) {
    throw new ReliabilityV2StoreError("lock_owner_lost", "Reliability v2 lock ownership changed; the lock was left untouched");
  }
  const current = targetStat(owner.path, "lock");
  if (!current || !sameIdentity(current, owner)) {
    throw new ReliabilityV2StoreError("lock_owner_lost", "Reliability v2 lock identity changed; the lock was left untouched");
  }
  fs.unlinkSync(owner.path);
}

function safeRequest(value: unknown, required: readonly string[], optional: readonly string[] = []): DataRecord | undefined {
  const record = plainRecord(value);
  if (!record) return undefined;
  try {
    const keys = Object.keys(record);
    const permitted = new Set([...required, ...optional]);
    if (required.some((key) => !keys.includes(key)) || keys.some((key) => !permitted.has(key))) return undefined;
    const result: DataRecord = nullRecord();
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (!descriptor || !("value" in descriptor)) return undefined;
      const item: unknown = descriptor.value;
      if (key === "modelKeys" || key === "cooldownModelKeys") {
        const copied = safeDataArray(item, (entry) => typeof entry === "string");
        if (!copied) return undefined;
        result[key] = copied;
      } else if (key === "leaseReferences") {
        const copied = safeDataArray(item, (entry) => {
          const reference = plainRecord(entry);
          return reference !== undefined && exactKeys(reference, ["scopeKey", "generation", "leaseId", "expiresAt", "maxExpiresAt"]);
        });
        if (!copied) return undefined;
        result[key] = copied.map((entry) => {
          const source = plainRecord(entry);
          if (source === undefined) throw new Error("Invalid lease reference entry");
          return Object.assign(nullRecord(), {
            scopeKey: ownData(source, "scopeKey"),
            generation: ownData(source, "generation"),
            leaseId: ownData(source, "leaseId"),
            expiresAt: ownData(source, "expiresAt"),
            maxExpiresAt: ownData(source, "maxExpiresAt"),
          });
        });
      } else if (key === "legacyAllowanceMarkers") {
        const copied = safeDataArray(item, (entry) => {
          const marker = plainRecord(entry);
          return marker !== undefined && exactKeys(marker, ["modelKey", "openUntil", "generation", "observedAt"]);
        });
        if (!copied) return undefined;
        result[key] = copied.map((entry) => {
          const marker = plainRecord(entry);
          if (marker === undefined) throw new Error("Invalid legacy allowance marker entry");
          return Object.assign(nullRecord(), {
            modelKey: ownData(marker, "modelKey"),
            openUntil: ownData(marker, "openUntil"),
            generation: ownData(marker, "generation"),
            observedAt: ownData(marker, "observedAt"),
          });
        });
      } else if (key === "recoveredScopes") {
        const copied = safeDataArray(item, (entry) => {
          const recovered = plainRecord(entry);
          return recovered !== undefined && exactKeys(recovered, ["modelKey", "generation"]);
        });
        if (!copied) return undefined;
        result[key] = copied.map((entry) => {
          const source = plainRecord(entry);
          if (source === undefined) throw new Error("Invalid recovered scope entry");
          return Object.assign(nullRecord(), {
            modelKey: ownData(source, "modelKey"), generation: ownData(source, "generation"),
          });
        });
      } else if (key === "settlement") {
        const settlement = plainRecord(item);
        if (!settlement || !exactKeys(settlement, ["kind"], ["observation", "allowanceExhaustion"])) return undefined;
        const copied: DataRecord = Object.assign(nullRecord(), { kind: ownData(settlement, "kind") });
        for (const key of ["observation", "allowanceExhaustion"] as const) {
          if (Object.prototype.hasOwnProperty.call(settlement, key)) {
            const observation = safeObservation(ownData(settlement, key));
            if (!observation) return undefined;
            copied[key] = observation;
          }
        }
        result[key] = copied;
      } else if (item === null || ["string", "number", "boolean", "undefined"].includes(typeof item)) {
        result[key] = item;
      } else {
        return undefined;
      }
    }
    return result;
  } catch {
    return undefined;
  }
}

function safeObservation(value: unknown): DataRecord | undefined {
  const source = plainRecord(value);
  if (!source || !exactKeys(source,
    ["outcomeId", "modelKey", "category", "categoryEvidence", "scope", "scopeEvidence", "observedAt", "source"], ["retryAt"])) return undefined;
  const scope = plainRecord(ownData(source, "scope"));
  if (!scope || !exactKeys(scope, ["kind", "modelKey"])) return undefined;
  const result: DataRecord = Object.assign(nullRecord(), {
    outcomeId: ownData(source, "outcomeId"),
    modelKey: ownData(source, "modelKey"),
    category: ownData(source, "category"),
    categoryEvidence: ownData(source, "categoryEvidence"),
    scope: Object.assign(nullRecord(), {
      kind: ownData(scope, "kind"),
      modelKey: ownData(scope, "modelKey"),
    }),
    scopeEvidence: ownData(source, "scopeEvidence"),
    observedAt: ownData(source, "observedAt"),
    source: ownData(source, "source"),
  });
  if (Object.prototype.hasOwnProperty.call(source, "retryAt")) result["retryAt"] = ownData(source, "retryAt");
  const scalars = ["outcomeId", "modelKey", "category", "categoryEvidence", "scopeEvidence", "observedAt", "source"]
    .map((key) => ownData(result, key));
  if (Object.prototype.hasOwnProperty.call(source, "retryAt")) scalars.push(ownData(result, "retryAt"));
  return scalars.some((entry) => entry !== undefined && typeof entry !== "string" && typeof entry !== "number")
    ? undefined
    : result;
}

function safeDataArray(value: unknown, validItem: (item: unknown) => boolean): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const lengthRaw: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
    if (typeof lengthRaw !== "number" || !Number.isSafeInteger(lengthRaw) || lengthRaw < 0 || lengthRaw > 10_000) return undefined;
    const length = lengthRaw;
    const result: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor) || !validItem(descriptor.value)) return undefined;
      result.push(descriptor.value);
    }
    return result;
  } catch {
    return undefined;
  }
}

function immutableStateCopy(state: ReliabilityV2State, clone = true): Readonly<ReliabilityV2State> {
  const copy = clone ? structuredClone(state) : state;
  const seen = new WeakSet<object>();
  const freeze = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  freeze(copy);
  return copy;
}

export class ReliabilityV2Store {
  readonly path: string;
  readonly lockPath: string;
  private readonly config: ReliabilityV2Config;
  private readonly io: ReliabilityV2StoreIo;
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly lockPollMs: number;
  private readonly requireInitialized: boolean;

  constructor(options: ReliabilityV2StoreOptions | null | undefined) {
    if (options === null || options === undefined || typeof options.path !== "string" || options.path.length === 0
      || !validateReliabilityV2State(emptyReliabilityV2State(), options.config)) {
      throw new ReliabilityV2StoreError("invalid_options", "Reliability v2 store needs an explicit path and valid configuration");
    }
    const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const lockPollMs = options.lockPollMs ?? DEFAULT_LOCK_POLL_MS;
    if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0 || lockTimeoutMs > MAX_LOCK_TIMEOUT_MS
      || !Number.isSafeInteger(lockPollMs) || lockPollMs < 1 || lockPollMs > MAX_LOCK_POLL_MS
      || (options.requireInitialized !== undefined && typeof options.requireInitialized !== "boolean")) {
      throw new ReliabilityV2StoreError("invalid_options", "Reliability v2 lock wait settings are outside their safe bounds");
    }
    this.path = resolve(options.path);
    this.lockPath = `${this.path}.lock`;
    this.config = Object.freeze({ ...options.config });
    this.io = { ...DEFAULT_IO, ...options.io };
    this.now = options.now ?? Date.now;
    this.lockTimeoutMs = lockTimeoutMs;
    this.lockPollMs = lockPollMs;
    this.requireInitialized = options.requireInitialized ?? false;
  }

  /** Read the latest validated sidecar without locking, writing, or reserving admission. */
  readSnapshot(): Readonly<ReliabilityV2State> {
    // `defaultReadState` returns exclusively owned JSON; custom readers require cloning.
    return immutableStateCopy(this.loadState(), this.io.readState !== DEFAULT_IO.readState);
  }

  async admit(requestValue: Omit<ReliabilityV2Admission, "now">): Promise<ReliabilityV2Result> {
    const request = safeRequest(requestValue, ["ownerToken", "dispatchId", "outcomeId", "modelKeys"], ["legacyAllowanceMarkers"]);
    if (!request) return { status: "invalid", reason: "invalid_admission_request", state: emptyReliabilityV2State() };
    return this.transact((state, now) => admitReliabilityV2Dispatch(state, { ...request, now }, this.config));
  }

  async claimHalfOpenScope(requestValue: {
    ownerToken: string;
    dispatchId: string;
    outcomeId: string;
    modelKey: string;
  }): Promise<ReliabilityV2Result> {
    const request = safeRequest(requestValue, ["ownerToken", "dispatchId", "outcomeId", "modelKey"]);
    if (!request) return { status: "invalid", reason: "invalid_half_open_claim", state: emptyReliabilityV2State() };
    return this.transact((state, now) => claimReliabilityV2HalfOpenScope(state, { ...request, now }, this.config));
  }

  async claimScopeTrial(requestValue: {
    ownerToken: string;
    dispatchId: string;
    outcomeId: string;
    modelKey: string;
    cooldownModelKeys: string[];
  }): Promise<ReliabilityV2Result> {
    const request = safeRequest(requestValue, ["ownerToken", "dispatchId", "outcomeId", "modelKey", "cooldownModelKeys"]);
    if (!request) return { status: "invalid", reason: "invalid_scope_trial_claim", state: emptyReliabilityV2State() };
    return this.transact((state, now) => claimReliabilityV2ScopeTrial(state, { ...request, now }, this.config));
  }

  async setScopeCooldown(modelKey: string, openUntil: number): Promise<ReliabilityV2Result> {
    return this.transact((state, now) => setReliabilityV2ScopeCooldown(
      state, modelKey, openUntil, this.config, now,
    ));
  }

  async importProviderAllowance(providerKey: string, watermarkKey: string, openUntil: number): Promise<ReliabilityV2Result> {
    return this.transact((state, now) => importReliabilityV2ProviderAllowance(
      state, providerKey, watermarkKey, openUntil, this.config, now,
    ));
  }

  async clearScopeCooldown(modelKey: string): Promise<ReliabilityV2Result> {
    return this.transact((state, now) => clearReliabilityV2ScopeCooldown(
      state, modelKey, this.config, now,
    ));
  }

  async clearScopeCooldowns(modelKeys: string[], trialKey: string): Promise<ReliabilityV2Result> {
    return this.transact((state, now) => clearReliabilityV2ScopeCooldowns(
      state, modelKeys, trialKey, this.config, now,
    ));
  }

  async renew(requestValue: Omit<ReliabilityV2LeaseOperation, "now">): Promise<ReliabilityV2Result> {
    const request = safeRequest(requestValue, ["ownerToken", "dispatchId", "outcomeId", "leaseReferences"], ["ttlMs"]);
    if (!request) return { status: "invalid", reason: "invalid_renew_request", state: emptyReliabilityV2State() };
    return this.transact((state, now) => renewReliabilityV2Leases(state, { ...request, now }, this.config));
  }

  async settle(requestValue: Omit<ReliabilityV2SettleRequest, "now">): Promise<ReliabilityV2Result> {
    const request = safeRequest(requestValue, ["ownerToken", "dispatchId", "outcomeId", "settlement"]);
    if (!request) return { status: "invalid", reason: "invalid_settle_request", state: emptyReliabilityV2State() };
    return this.transact((state, now) => settleReliabilityV2Dispatch(state, { ...request, now }, this.config));
  }

  async settleScopeTrial(
    requestValue: Omit<ReliabilityV2SettleRequest, "now">,
    recoveredScopes: Array<{ modelKey: string; generation: number }>,
  ): Promise<ReliabilityV2Result> {
    const request = safeRequest({ ...requestValue, recoveredScopes }, ["ownerToken", "dispatchId", "outcomeId", "settlement", "recoveredScopes"]);
    if (!request) return { status: "invalid", reason: "invalid_scope_trial_settlement", state: emptyReliabilityV2State() };
    const { recoveredScopes: ownedScopes, ...settlementRequest } = request;
    return this.transact((state, now) => settleReliabilityV2ScopeTrial(
      state, { ...settlementRequest, now }, ownedScopes, this.config,
    ));
  }

  async abandon(requestValue: Omit<ReliabilityV2LeaseOperation, "now">): Promise<ReliabilityV2Result> {
    const request = safeRequest(requestValue, ["ownerToken", "dispatchId", "outcomeId", "leaseReferences"]);
    if (!request) return { status: "invalid", reason: "invalid_abandon_request", state: emptyReliabilityV2State() };
    return this.transact((state, now) => abandonReliabilityV2Dispatch(state, { ...request, now }, this.config));
  }

  /**
   * @internal One-purpose initializer used only by explicit v1 migration.
   * With sourcePath, caller bytes are placeholders only and the store reads under the source fence.
   * Source-free snapshots are detached internal/test inputs, not the registered migration path.
   */
  async initializeFromV1Migration(input: { sourceSnapshot: Uint8Array; backupPath: string; sourcePath?: string; requireSourceAbsent?: boolean }): Promise<ReliabilityV2MigrationResult> {
    const inputRecord = plainRecord(input);
    if (!inputRecord || !exactKeys(inputRecord, ["sourceSnapshot", "backupPath"], ["sourcePath", "requireSourceAbsent"])) {
      throw new ReliabilityV2StoreError("invalid_migration", "Reliability migration input is invalid");
    }
    const rawSnapshot = ownData(inputRecord, "sourceSnapshot");
    const rawBackupPath = ownData(inputRecord, "backupPath");
    const rawSourcePath = ownData(inputRecord, "sourcePath");
    const rawRequireSourceAbsent = ownData(inputRecord, "requireSourceAbsent");
    if (!(rawSnapshot instanceof Uint8Array) || rawSnapshot.byteLength > 16 * 1024 * 1024
      || typeof rawBackupPath !== "string" || rawBackupPath.length === 0
      || (rawSourcePath !== undefined && (typeof rawSourcePath !== "string" || rawSourcePath.length === 0))
      || (rawRequireSourceAbsent !== undefined && typeof rawRequireSourceAbsent !== "boolean")
      || (rawRequireSourceAbsent === true && rawSourcePath === undefined)) {
      throw new ReliabilityV2StoreError("invalid_migration", "Reliability migration input is invalid");
    }
    const callerSnapshot = Buffer.from(rawSnapshot);
    const backupPath = resolve(rawBackupPath);
    const sourcePath = rawSourcePath === undefined ? undefined : resolve(rawSourcePath);
    const sourceLockPath = sourcePath === undefined ? undefined : reliabilitySourceFencePath(sourcePath);
    if (backupPath === this.path || backupPath === this.lockPath || backupPath === sourcePath
      || backupPath === sourceLockPath || sourcePath === this.path || sourcePath === this.lockPath
      || sourceLockPath === this.path || sourceLockPath === this.lockPath
      || dirname(backupPath) !== dirname(this.path)) {
      throw new ReliabilityV2StoreError("invalid_migration", "Reliability migration backup path is unsafe");
    }

    // Preserve idempotence and reject corrupt v2 targets before touching source or backup files.
    if (targetStat(this.path)) {
      return { status: "already_initialized", state: this.readSnapshot() };
    }

    let sourceOwner: ReliabilitySourceFenceOwner | undefined;
    if (sourcePath !== undefined) {
      try {
        sourceOwner = await acquireReliabilitySourceFence(sourcePath, { timeoutMs: this.lockTimeoutMs, pollMs: this.lockPollMs });
      } catch (error) {
        throw sourceFenceStoreError(error);
      }
    }

    let owner: LockOwner | undefined;
    let result: ReliabilityV2MigrationResult | undefined;
    let failure: unknown;
    try {
      owner = await this.acquireLock();
      const existing = targetStat(this.path);
      const current = this.loadState(true);
      if (existing) {
        result = { status: "already_initialized", state: current };
      } else {
        let sourceSnapshot = callerSnapshot;
        let sourceProof: ReliabilitySourceSnapshot | undefined;
        if (sourcePath !== undefined) {
          try {
            sourceProof = readReliabilitySourceSnapshot(sourcePath);
          } catch (error) {
            throw sourceFenceStoreError(error);
          }
          if (rawRequireSourceAbsent === true) {
            if (sourceProof !== undefined) throw new ReliabilityV2StoreError("source_exists", "A v1 reliability source exists; fresh initialization was not performed.");
            sourceSnapshot = Buffer.from('{"version":1,"models":{}}\n', "utf8");
          } else {
            if (sourceProof === undefined) throw new ReliabilityV2StoreError("source_missing", "The v1 reliability source is missing; no migration was performed.");
            // The bounded read under the shared source fence is authoritative, not the caller's pre-lock snapshot.
            sourceSnapshot = Buffer.from(sourceProof.bytes);
          }
        }
        let seed: ReliabilityV2State;
        try {
          seed = convertReliabilityV1Snapshot(sourceSnapshot, this.config);
        } catch (error) {
          throw new ReliabilityV2StoreError("invalid_migration", "Reliability v1 snapshot failed strict validation", { cause: error });
        }
        if (!validateReliabilityV2State(seed, this.config)) {
          throw new ReliabilityV2StoreError("invalid_migration", "Reliability v1 snapshot produced invalid v2 state");
        }
        if (sourceOwner && !reliabilitySourceFenceOwned(sourceOwner)) {
          throw new ReliabilityV2StoreError("source_lock_failed", "Reliability v1 source lock ownership changed before backup.");
        }
        if (!sameOwner(this.lockPath, owner)) {
          throw new ReliabilityV2StoreError("lock_owner_lost", "Reliability v2 lock changed before migration backup");
        }
        let existingBackup: fs.Stats | undefined;
        try { existingBackup = targetStat(backupPath); }
        catch { throw new ReliabilityV2StoreError("backup_conflict", "Reliability migration backup path is unsafe or unavailable."); }
        const aliasesSource = existingBackup !== undefined && sourceProof !== undefined && sameIdentity(existingBackup, sourceProof);
        const aliasesSourceLock = existingBackup !== undefined && sourceOwner !== undefined && sameIdentity(existingBackup, sourceOwner);
        const currentV2Lock = targetStat(this.lockPath, "lock");
        const aliasesV2Lock = existingBackup !== undefined && currentV2Lock !== undefined && sameIdentity(existingBackup, currentV2Lock);
        if (aliasesSource || aliasesSourceLock || aliasesV2Lock) {
          throw new ReliabilityV2StoreError("invalid_migration", "Reliability migration paths must refer to separate files.");
        }
        this.io.writeMigrationBackup(backupPath, sourceSnapshot);
        if (!sameOwner(this.lockPath, owner)) {
          throw new ReliabilityV2StoreError("lock_owner_lost", "Reliability v2 lock changed before migration commit");
        }
        if (sourceOwner && !reliabilitySourceFenceOwned(sourceOwner)) {
          throw new ReliabilityV2StoreError("source_lock_failed", "Reliability v1 source lock ownership changed before seed commit.");
        }
        if (sourcePath !== undefined) {
          let sourceStillValid: boolean;
          try {
            sourceStillValid = sourceProof === undefined
              ? reliabilitySourceStillAbsent(sourcePath)
              : reliabilitySourceSnapshotStillCurrent(sourceProof);
          } catch (error) {
            throw sourceFenceStoreError(error);
          }
          if (!sourceStillValid) throw new ReliabilityV2StoreError("source_changed", "The v1 reliability source changed before migration commit; no v2 state was written.");
        }
        try {
          this.assertSafeStateTarget();
          this.io.writeState(this.path, seed);
        } catch (error) {
          if (error instanceof ReliabilityV2StoreError) throw error;
          throw new ReliabilityV2StoreError("state_write_failed", "Reliability v2 migration seed was not committed", { cause: error });
        }
        if (!sameOwner(this.lockPath, owner)) {
          throw new ReliabilityV2StoreError("lock_owner_lost", "Reliability v2 lock changed during migration commit");
        }
        result = { status: "seeded", state: seed };
      }
    } catch (error) {
      failure = error;
    }
    if (owner) {
      try {
        releaseLock(owner);
      } catch (releaseError) {
        if (failure === undefined) failure = releaseError;
        else if (failure instanceof Error) {
          try { Object.defineProperty(failure, "releaseError", { value: releaseError, enumerable: false }); } catch { /* preserve original migration failure */ }
        }
      }
    }
    if (sourceOwner) {
      try {
        releaseReliabilitySourceFence(sourceOwner);
      } catch (releaseError) {
        const safeError = sourceFenceStoreError(releaseError);
        if (failure === undefined) failure = safeError;
        else if (failure instanceof Error) {
          try { Object.defineProperty(failure, "sourceReleaseError", { value: safeError, enumerable: false }); } catch { /* preserve original migration failure */ }
        }
      }
    }
    if (failure !== undefined) throwFailure(failure);
    if (result === undefined) throw new ReliabilityV2StoreError("corrupt_state", "Reliability v2 migration produced no result");
    return result;
  }

  private async transact(mutate: (state: ReliabilityV2State, now: number) => ReliabilityV2Result): Promise<ReliabilityV2Result> {
    const owner = await this.acquireLock();
    let result: ReliabilityV2Result | undefined;
    let failure: unknown;
    try {
      const current = this.loadState();
      const now = this.now();
      result = mutate(current, now);
      if (result.status !== "invalid" && result.state.revision !== current.revision) {
        if (!validateReliabilityV2State(result.state, this.config)) {
          throw new ReliabilityV2StoreError("corrupt_state", "Reliability v2 transition produced invalid state");
        }
        if (!sameOwner(this.lockPath, owner)) {
          throw new ReliabilityV2StoreError("lock_owner_lost", "Reliability v2 lock changed before state commit");
        }
        try {
          this.assertSafeStateTarget();
          this.io.writeState(this.path, result.state);
        } catch (error) {
          throw new ReliabilityV2StoreError("state_write_failed", "Reliability v2 state was not committed", { cause: error });
        }
        if (!sameOwner(this.lockPath, owner)) {
          throw new ReliabilityV2StoreError("lock_owner_lost", "Reliability v2 lock changed during state commit; do not dispatch this admission");
        }
      }
    } catch (error) {
      failure = error;
    }
    try {
      releaseLock(owner);
    } catch (releaseError) {
      if (failure === undefined) failure = releaseError;
      else if (failure instanceof Error) {
        try { Object.defineProperty(failure, "releaseError", { value: releaseError, enumerable: false }); } catch { /* preserve the original transaction failure */ }
      }
    }
    if (failure !== undefined) throwFailure(failure);
    if (result === undefined) throw new ReliabilityV2StoreError("corrupt_state", "Reliability v2 transition produced no result");
    return result;
  }

  private loadState(allowMissing = false): ReliabilityV2State {
    this.assertSafeStateTarget();
    let loaded: unknown;
    try {
      loaded = this.io.readState(this.path);
    } catch (error) {
      if (error instanceof ReliabilityV2StoreError) throw error;
      throw new ReliabilityV2StoreError("corrupt_state", "Cannot read reliability v2 state", { cause: error });
    }
    if (loaded === undefined) {
      if (this.requireInitialized && !allowMissing) {
        throw new ReliabilityV2StoreError("uninitialized_state", "Reliability v2 sidecar is not initialized");
      }
      return emptyReliabilityV2State();
    }
    if (!validateReliabilityV2State(loaded, this.config)) {
      throw new ReliabilityV2StoreError("corrupt_state", "Reliability v2 state failed schema or lease validation");
    }
    return loaded;
  }

  private assertSafeStateTarget(): void {
    const stats = targetStat(this.path);
    if (stats && !stats.isFile()) throw new ReliabilityV2StoreError("unsafe_state_target", "Reliability v2 state target is not a regular file");
  }

  private async acquireLock(): Promise<LockOwner> {
    fs.mkdirSync(dirname(this.path), { recursive: true });
    const started = performance.now();
    for (;;) {
      const ownerToken = randomUUID();
      let fd: number | undefined;
      let owner: LockOwner | undefined;
      try {
        fd = fs.openSync(this.lockPath, "wx", 0o600);
        const identity = fs.fstatSync(fd);
        owner = { path: this.lockPath, ownerToken, dev: identity.dev, ino: identity.ino };
        const createdAt = this.now();
        if (!timestamp(createdAt)) throw new ReliabilityV2StoreError("lock_create_failed", "Invalid clock while creating reliability v2 lock");
        this.io.writeLock(fd, JSON.stringify({ ownerToken, pid: process.pid, createdAt }));
        fs.closeSync(fd);
        fd = undefined;
        return owner;
      } catch (error) {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch { /* preserve lock creation failure */ }
        }
        if (owner) {
          try { unlinkCreatedLock(owner); } catch { /* preserve original failure; any remaining lock fails closed */ }
        }
        if (errorCode(error) !== "EEXIST") {
          if (error instanceof ReliabilityV2StoreError) throw error;
          throw new ReliabilityV2StoreError("lock_create_failed", "Could not create reliability v2 owner lock", { cause: error });
        }
        if (performance.now() - started >= this.lockTimeoutMs) throw lockTimeoutError(this.lockPath);
        await sleep(Math.min(this.lockPollMs, Math.max(1, this.lockTimeoutMs - (performance.now() - started))));
      }
    }
  }
}

function sourceFenceStoreError(error: unknown): ReliabilityV2StoreError {
  if (error instanceof ReliabilitySourceFenceError) {
    if (error.code === "contended" || error.code === "timeout") {
      return new ReliabilityV2StoreError("source_lock_contended", "Reliability v1 source is busy; stop other Pi sessions and retry migration.");
    }
    if (error.code === "source_changed") {
      return new ReliabilityV2StoreError("source_changed", "Reliability v1 source changed during migration; no v2 state was committed.");
    }
    return new ReliabilityV2StoreError("source_lock_failed", "Reliability v1 source is unsafe or its lock could not be verified; no migration was performed.");
  }
  return new ReliabilityV2StoreError("source_lock_failed", "Reliability v1 source lock failed; no migration was performed.");
}
