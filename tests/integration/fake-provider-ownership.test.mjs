// Cancellation ownership proof for the shared fake-provider launcher.
//
// The reproduced leak: cache-lifecycle and command-privacy each spawned the
// fake provider with `detached: true` and `unref()`. An acceptance gate cancels
// a timed-out suite by signalling the suite's process group; the detached
// provider escaped that boundary and survived with PPID 1 and its own PGID.
//
// This control proves the contract deterministically:
//   1. baseline GREEN  — the shared owner's provider dies with the cancelled
//                        owner group and its creation pid is absent;
//   2. bypass RED      — a private re-introduction of detached+unref leaves a
//                        real orphan, and the named assertion rejects it;
//   3. restored GREEN  — the shared owner passes again.
//
// Supervisor identity: the coordinator test process owns every detached
// provider it spawns and keeps its ChildProcess handle; a worker group owns only
// non-detached (shared) providers. A detached provider is its own group leader
// outside every worker group, so only the coordinator's exact handle may signal
// it. There is no cleanup sweep, process-name match or cleanup after whole-
// system failure (including cancellation of the coordinator itself).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { processGroupExists, terminateProcessGroup } from "../../scripts/acceptance/core.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHARED_OWNER = join(ROOT, "tests", "fixtures", "http-pi-harness.mjs");
const FAKE_SERVER = join(ROOT, "scripts", "fake-provider-server.mjs");
const WIN32 = process.platform === "win32";
const PROVIDER_READY_TIMEOUT_MS = 10_000;
const MIGRATED_PATHS = [
  "tests/integration/cache-lifecycle-acceptance.test.mjs",
  "tests/integration/command-privacy-acceptance.test.mjs",
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

async function waitFor(predicate, boundMs, describeFailure) {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(25);
  }
  throw new Error(typeof describeFailure === "function" ? describeFailure() : describeFailure);
}

// One publisher is used by both workers. Inject the write only to observe the
// visibility boundary deterministically without spawning another process.
function publishCreationReceipt(receiptPath, receipt, write = writeFileSync) {
  const tempPath = receiptPath + ".tmp";
  write(tempPath, JSON.stringify(receipt));
  renameSync(tempPath, receiptPath);
}

// An exited handle may already have had its pid reused. Never signal it.
function providerExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForProviderExit(child, boundMs = 2_000) {
  if (providerExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const onExit = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { child.off("exit", onExit); resolve(); }, boundMs);
    child.once("exit", onExit);
    if (providerExited(child)) onExit();
  });
}

function waitForProviderReadyPort(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const finish = (action) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("detached provider startup timed out"))), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      output += chunk;
      try {
        const ready = JSON.parse(output);
        if (!Number.isInteger(ready?.port)) throw new Error("malformed ready record");
        finish(() => resolve(ready.port));
      } catch { /* wait for the complete startup record */ }
    });
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", () => finish(() => reject(new Error("detached provider exited before startup"))));
  });
}

/**
 * The coordinator spawns and owns the detached provider. Registration happens
 * synchronously after spawn and before any await, so a timeout, error or
 * malformed-ready fault cannot leave an unreclaimable orphan (Crux-01). The
 * returned handle is the sole signal authority; `readyPort` is attached for the
 * worker's receipt only.
 */
async function startOwnedDetachedProvider(ownedProviders, timeoutMs = PROVIDER_READY_TIMEOUT_MS) {
  const child = spawn(process.execPath, [FAKE_SERVER], {
    stdio: ["ignore", "pipe", "ignore"],
    detached: true,
  });
  ownedProviders.add(child); // handle-before-await: never orphan on a startup fault
  child.readyPort = await waitForProviderReadyPort(child, timeoutMs);
  return child;
}

// Terminate one exact detached handle and prove its group is gone. An already
// exited handle is skipped (idempotence; never signal a possibly reused pid).
async function reclaimDetachedProvider(child) {
  if (providerExited(child)) return false;
  const pid = child.pid;
  assert.equal(await terminateProcessGroup(child, { graceMs: 100, cleanupTimeoutMs: 2_000 }), true);
  assert.equal(processGroupExists(pid), false, `owned provider group ${pid} must be absent after reclaim`);
  await waitForProviderExit(child);
  assert.ok(providerExited(child), `owned provider handle ${pid} must observe exit after reclaim`);
  child.stdout?.destroy();
  return true;
}

async function reclaimOwnedProviderHandles(ownedProviders) {
  const failures = [];
  for (const child of ownedProviders) {
    try { await reclaimDetachedProvider(child); } catch (error) { failures.push(error); }
  }
  return failures;
}

const BASELINE_WORKER = `
import { writeFileSync, renameSync } from "node:fs";
import { startFakeProviderServer } from ${JSON.stringify(SHARED_OWNER)};

${publishCreationReceipt.toString()}
const server = await startFakeProviderServer();
publishCreationReceipt(process.argv[2], {
  ownerPid: process.pid,
  serverPid: server.child.pid,
  owner: "shared",
});
setInterval(() => {}, 1000);
`;

// Ownership bypass: the exact pre-fix detached+unref shape. The coordinator
// now owns the provider (argv serverPid/port); the worker only publishes the
// receipt, so the original ownership assertion still goes RED.
const BYPASS_WORKER = `
import { writeFileSync, renameSync } from "node:fs";

${publishCreationReceipt.toString()}
publishCreationReceipt(process.argv[2], {
  ownerPid: process.pid,
  serverPid: Number(process.argv[3]),
  port: Number(process.argv[4]),
  owner: "bypass",
});
setInterval(() => {}, 1000);
`;

const SILENT_WORKER = `setInterval(() => {}, 1000);`;
const PARTIAL_WRITE_WORKER = `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2] + ".tmp", "{");
setInterval(() => {}, 1000);
`;

// Read a creation receipt from its destination or the deterministic sibling temp
// file used by atomic publication. Guarded: an interrupted/partial file yields
// undefined rather than throwing.
function readPublicationReceipt(owned) {
  if (owned.receipt) return owned.receipt;
  for (const candidate of [owned.receiptPath, owned.receiptPath + ".tmp"]) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch { /* partial/interrupted file: ignore */ }
  }
  return undefined;
}

function validateReceipt(receipt, ownerPid, expectedOwner) {
  assert.ok(Number.isInteger(ownerPid) && ownerPid > 0, "actual owner pid must be recorded");
  assert.equal(receipt?.ownerPid, ownerPid, "receipt must identify the actual spawned owner");
  assert.ok(Number.isInteger(receipt.serverPid) && receipt.serverPid > 0,
    "creation-time provider pid must be recorded");
  assert.equal(receipt.owner, expectedOwner, "receipt ownership kind must match the actual worker");
}

function ownedServerPid(receipt, owned) {
  // The coordinator handle, not a receipt field, is the detached provider's
  // authority; a forged or stale pid can never redirect a signal (Crux-02).
  return owned?.provider ? owned.provider.pid : receipt.serverPid;
}

// Terminate one owned provider recorded in a validated receipt, then verify death.
async function killOwnedProvider(receipt, owned) {
  const serverPid = ownedServerPid(receipt, owned);
  if (owned?.provider) {
    assert.equal(receipt.serverPid, serverPid, "receipt provider pid must match the owned handle");
    // Only the owned handle may terminate this group; it skips exited handles
    // so a second visit cannot signal a reused pid (Crux-03).
    await reclaimDetachedProvider(owned.provider);
    return;
  }
  if (receipt.owner === "bypass") {
    assert.equal(await terminateProcessGroup({ pid: serverPid }, { graceMs: 100, cleanupTimeoutMs: 2_000 }), true);
  } else {
    process.kill(serverPid, "SIGKILL");
  }
  await waitFor(() => !isProcessAlive(serverPid), 2_000, "recorded provider must die before reclaim");
}

// Missing-receipt paths always throw. With a coordinator handle (and the fault
// control enabled) the exact provider group is reclaimed and proven absent
// first, but the hard failure is never weakened (Crux-06).
async function reclaimWithoutReceipt(owned, useDirectHandle) {
  if (owned.provider && useDirectHandle) {
    await reclaimDetachedProvider(owned.provider);
    return `cleanup requires the actual owner receipt; reclaimed detached provider ${owned.provider.pid} by owned handle`;
  }
  if (owned.expectedOwner === "bypass") return "cleanup requires the actual owner receipt (bypass)";
  assert.equal(processGroupExists(owned.worker.pid), false, "owner process group must be absent when no receipt exists");
  return "cleanup requires the actual owner receipt";
}

// Reclaim a single owned worker and its provider. Requires a usable, validated
// creation receipt; a missing receipt is a hard failure, never successful cleanup.
async function reclaimOwnedProvider(owned, { useDirectHandle = true } = {}) {
  if (processGroupExists(owned.worker.pid)) {
    assert.equal(await terminateProcessGroup(owned.worker, { graceMs: 100, cleanupTimeoutMs: 2_000 }), true);
  }
  await Promise.race([owned.closed, delay(2_000)]);
  const receipt = readPublicationReceipt(owned);
  if (!receipt) throw new Error(await reclaimWithoutReceipt(owned, useDirectHandle));
  validateReceipt(receipt, owned.worker.pid, owned.expectedOwner);
  if (isProcessAlive(ownedServerPid(receipt, owned))) await killOwnedProvider(receipt, owned);
  assert.equal(owned.isClosed(), true, "owner close must be observed before reclaim");
  ownedProviderAbsent(receipt, "cleanup", owned);
}

// Reclaim every created worker, then the shared safety net over every owned
// provider handle; collect failures and remove scratch only on full success.
async function reclaimAllProviders(runs, scratch, ownedProviders) {
  const failures = [];
  for (const owned of runs) {
    try { await reclaimOwnedProvider(owned); } catch (error) { failures.push(error); }
  }
  failures.push(...await reclaimOwnedProviderHandles(ownedProviders));
  if (failures.length === 0) {
    try { rmSync(scratch, { recursive: true, force: true }); } catch (error) { failures.push(error); }
  }
  return failures;
}

function ownedProviderAbsent(receipt, label, owned) {
  const serverPid = ownedServerPid(receipt, owned);
  assert.equal(processGroupExists(receipt.ownerPid), false,
    `${label}: owner process group must be absent after cancellation`);
  assert.equal(isProcessAlive(serverPid), false,
    `${label}: owned fake provider must be absent after owner cancellation`);
}

function spawnOwnerWorker({ scratch, runs, label, source, expectedOwner, provider, args }) {
  const workerPath = join(scratch, `${label}.mjs`);
  const receiptPath = join(scratch, `${label}.json`);
  writeFileSync(workerPath, source);
  const extraArgs = args ?? (provider ? [String(provider.pid), String(provider.readyPort)] : []);
  const worker = spawn(process.execPath, [workerPath, receiptPath, ...extraArgs], {
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderr = "";
  worker.stderr.setEncoding("utf8");
  worker.stderr.on("data", (chunk) => { stderr += chunk; });
  let closeObserved = false;
  const closed = new Promise((resolve) => worker.once("close", (code, signal) => {
    closeObserved = true;
    resolve({ code, signal });
  }));
  const owned = { worker, closed, receiptPath, receipt: undefined, isClosed: () => closeObserved,
    expectedOwner, provider, stderr: () => stderr };
  runs.push(owned);
  return owned;
}

async function killWorkerGroup(owned) {
  try { process.kill(-owned.worker.pid, "SIGKILL"); } catch { /* group already gone */ }
  await Promise.race([owned.closed, delay(3_000)]);
  await waitFor(() => !processGroupExists(owned.worker.pid), 5_000, "worker group must terminate");
}

async function runCancelledOwner({ scratch, runs, label, source, expectedOwner, hard = true, direct = false, observeGroup = processGroupExists, provider }) {
  const owned = spawnOwnerWorker({ scratch, runs, label, source, expectedOwner, provider });
  const { worker, closed } = owned;
  try {
    await waitFor(() => existsSync(owned.receiptPath), 15_000,
      () => `${label}: worker did not publish its creation receipt (stderr=${owned.stderr().trim()})`);
    const receipt = JSON.parse(readFileSync(owned.receiptPath, "utf8"));
    validateReceipt(receipt, worker.pid, expectedOwner);
    if (provider) assert.equal(receipt.serverPid, provider.pid,
      `${label}: receipt provider pid must match the coordinator-owned handle`);
    owned.receipt = receipt;

    // Hard cancellation is the acceptance gate's escalation: a handler cannot
    // run, so only process-group membership can keep the provider owned.
    let terminated;
    if (direct) {
      worker.kill("SIGTERM");
      await waitFor(() => !processGroupExists(worker.pid), 5_000,
        `${label}: direct owner cancellation must also reap its provider`);
      terminated = true;
    } else if (hard) {
      await killWorkerGroup(owned);
      // Owner close can precede OS reaping of the rest of its group. Require
      // bounded observed absence rather than equating these separate events.
      await waitFor(() => !observeGroup(worker.pid), 5_000,
        `${label}: owner process group must terminate`);
      terminated = true;
    } else {
      // Graceful cancellation also exercises the direct-signal handler path.
      terminated = await terminateProcessGroup(worker, { graceMs: 1_000, cleanupTimeoutMs: 5_000 });
      await Promise.race([closed, delay(2_000)]);
    }
    assert.equal(terminated, true, `${label}: owner process group must terminate`);
    return { receipt, owned };
  } finally {
    // Reclaim only the group this control created, never a pattern or a parent.
    if (processGroupExists(worker.pid)) {
      await terminateProcessGroup(worker, { graceMs: 100, cleanupTimeoutMs: 2_000 });
    }
    worker.stderr.destroy();
    worker.unref();
  }
}

it("owns the fake provider across owner cancellation (baseline GREEN, bypass RED, restored GREEN)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-provider-ownership-"));
  const ownedProviders = new Set();
  const runs = [];
  let pendingError;
  try {
    // 1. Baseline GREEN: the shared owner is cancellation-safe.
    let absentObservations = 0;
    const observeDelayedAbsence = (pid) => {
      const exists = processGroupExists(pid);
      // Conservatively report one extra live observation only after real death.
      // Removing the caller's wait must fail even on a fast-reaping host.
      if (!exists && ++absentObservations === 1) return true;
      return exists;
    };
    const baseline = await runCancelledOwner({ scratch, runs, label: "baseline", source: BASELINE_WORKER, expectedOwner: "shared",
      observeGroup: observeDelayedAbsence });
    assert.ok(absentObservations >= 2, "hard cancellation must observe group absence after the delayed observation");
    assert.doesNotThrow(() => ownedProviderAbsent(baseline.receipt, "baseline"),
      "the shared owner must tear its provider down with the cancelled owner group");

    // 2. Ownership bypass RED: same assertion, old detached+unref shape. The
    // coordinator owns the detached provider; the worker only publishes its pid.
    const provider = await startOwnedDetachedProvider(ownedProviders);
    const bypassRun = await runCancelledOwner({ scratch, runs, label: "bypass", source: BYPASS_WORKER, expectedOwner: "bypass", provider });
    const bypassReceipt = bypassRun.receipt;
    assert.throws(
      () => ownedProviderAbsent(bypassReceipt, "ownership bypass"),
      /owned fake provider must be absent after owner cancellation/,
      "a detached provider that survives its owner must fail the named ownership assertion",
    );
    // Reclaim exactly the coordinator-owned handle, never a receipt field.
    assert.equal(await reclaimDetachedProvider(provider), true,
      "the bypass provider group must terminate under its owned handle");
    assert.equal(processGroupExists(provider.pid), false,
      "the bypass provider group must be absent after handle-based reclamation");

    // 3. Restored GREEN: the shared owner still passes after the fault.
    const restored = await runCancelledOwner({ scratch, runs, label: "restored", source: BASELINE_WORKER, expectedOwner: "shared", hard: false });
    assert.doesNotThrow(() => ownedProviderAbsent(restored.receipt, "restored"),
      "restoring the shared owner must restore cancellation-safe teardown");
    const direct = await runCancelledOwner({ scratch, runs, label: "direct", source: BASELINE_WORKER, expectedOwner: "shared", direct: true });
    ownedProviderAbsent(direct.receipt, "direct owner signal");
  } catch (error) {
    pendingError = error;
    throw error;
  } finally {
    // Keep every creation receipt even if a phase throws before returning.
    // Reclaim scratch only after observed owner close and proven process death.
    const failures = await reclaimAllProviders(runs, scratch, ownedProviders);
    if (failures.length > 0) {
      const cleanupError = new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
      if (pendingError) {
        pendingError.cleanupError = cleanupError;
        pendingError.retainedScratch = scratch;
      } else {
        throw cleanupError;
      }
    }
  }
});

function assertReclaimedFailure(error) {
  return /cleanup requires the actual owner receipt/.test(error.message)
    && /reclaimed detached provider/.test(error.message);
}

it("reclaims a coordinator-owned provider when the worker dies before publication (E02)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-early-"));
  const ownedProviders = new Set();
  try {
    const provider = await startOwnedDetachedProvider(ownedProviders);
    const owned = spawnOwnerWorker({ scratch, runs: [], label: "early", source: SILENT_WORKER, expectedOwner: "bypass", provider });
    await killWorkerGroup(owned);
    assert.equal(existsSync(owned.receiptPath), false, "no destination receipt may exist");
    assert.equal(isProcessAlive(provider.pid), true, "provider must stay live until direct-handle reclaim");
    await assert.rejects(reclaimOwnedProvider(owned), assertReclaimedFailure);
    assert.equal(isProcessAlive(provider.pid), false, "provider must be absent after reclamation in the hard-failure path");
  } finally {
    const failures = await reclaimAllProviders([], scratch, ownedProviders);
    if (failures.length > 0) throw new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
  }
});

it("retains a partial temp write and still reclaims by handle (E03)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-partial-"));
  const ownedProviders = new Set();
  try {
    const provider = await startOwnedDetachedProvider(ownedProviders);
    const owned = spawnOwnerWorker({ scratch, runs: [], label: "partial", source: PARTIAL_WRITE_WORKER, expectedOwner: "bypass", provider });
    await waitFor(() => existsSync(owned.receiptPath + ".tmp"), 5_000, "partial temp write must be observable");
    await killWorkerGroup(owned);
    assert.equal(existsSync(owned.receiptPath), false, "destination must stay absent after a partial write");
    assert.equal(existsSync(owned.receiptPath + ".tmp"), true, "partial temp file must be retained");
    assert.equal(isProcessAlive(provider.pid), true, "provider must stay live until direct-handle reclaim");
    await assert.rejects(reclaimOwnedProvider(owned), assertReclaimedFailure);
    assert.equal(isProcessAlive(provider.pid), false, "provider must be absent after reclamation");
  } finally {
    const failures = await reclaimAllProviders([], scratch, ownedProviders);
    if (failures.length > 0) throw new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
  }
});

it("reclaims a detached provider when its startup record never arrives (Crux-01)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-startup-"));
  const ownedProviders = new Set();
  const runs = [];
  try {
    await assert.rejects(startOwnedDetachedProvider(ownedProviders, 1), /startup timed out/);
    assert.equal(ownedProviders.size, 1, "the spawned handle must stay registered on the timeout path");
    const child = [...ownedProviders][0];
    assert.equal(isProcessAlive(child.pid), true, "provider spawned before the fault must still be live before cleanup");
    assert.deepEqual(await reclaimOwnedProviderHandles(ownedProviders), [], "safety net must reclaim the timed-out provider");
    assert.equal(processGroupExists(child.pid), false, "timed-out provider group must be absent after cleanup");
  } finally {
    const failures = await reclaimAllProviders(runs, scratch, ownedProviders);
    if (failures.length > 0) throw new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
  }
});

async function reclaimSentinel(sentinel) {
  if (sentinel && !providerExited(sentinel)) await reclaimDetachedProvider(sentinel);
}

it("reclaims one run without disturbing a concurrent run or a sentinel (E05/E06)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-concurrent-"));
  const ownedProviders = new Set();
  const runs = [];
  let sentinel;
  try {
    const providerA = await startOwnedDetachedProvider(ownedProviders);
    const providerB = await startOwnedDetachedProvider(ownedProviders);
    sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
    const [runA, runB] = await Promise.all([
      runCancelledOwner({ scratch, runs, label: "concurrent-a", source: BYPASS_WORKER, expectedOwner: "bypass", provider: providerA }),
      runCancelledOwner({ scratch, runs, label: "concurrent-b", source: BYPASS_WORKER, expectedOwner: "bypass", provider: providerB }),
    ]);
    assert.equal(runA.receipt.serverPid, providerA.pid);
    assert.equal(runB.receipt.serverPid, providerB.pid);
    await reclaimOwnedProvider(runA.owned);
    assert.equal(isProcessAlive(providerA.pid), false, "reclaimed run A provider must be absent");
    assert.equal(isProcessAlive(providerB.pid), true, "concurrent run B provider must stay live");
    assert.equal(isProcessAlive(sentinel.pid), true, "separately owned sentinel must stay live");
  } finally {
    await reclaimSentinel(sentinel);
    const failures = await reclaimAllProviders(runs, scratch, ownedProviders);
    if (failures.length > 0) throw new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
  }
});

it("never signals a stale receipt pid when the owned handle disagrees (Crux-02 negative)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-stale-"));
  const ownedProviders = new Set();
  let sentinel;
  try {
    const provider = await startOwnedDetachedProvider(ownedProviders);
    sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
    const owned = spawnOwnerWorker({ scratch, runs: [], label: "stale", source: SILENT_WORKER, expectedOwner: "bypass", provider });
    writeFileSync(owned.receiptPath, JSON.stringify({
      ownerPid: owned.worker.pid, serverPid: sentinel.pid, port: provider.readyPort, owner: "bypass",
    }));
    await assert.rejects(reclaimOwnedProvider(owned), /must match the owned handle/);
    assert.equal(isProcessAlive(sentinel.pid), true, "a stale receipt pid must never be signalled");
    assert.equal(isProcessAlive(provider.pid), true, "the owned provider must stay live when the receipt disagrees");
  } finally {
    await reclaimSentinel(sentinel);
    const failures = await reclaimAllProviders([], scratch, ownedProviders);
    if (failures.length > 0) throw new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
  }
});

it("reclaim is idempotent for an already-exited provider (E07)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-idempotent-"));
  const ownedProviders = new Set();
  const runs = [];
  try {
    const provider = await startOwnedDetachedProvider(ownedProviders);
    assert.equal(await reclaimDetachedProvider(provider), true, "first reclaim must terminate the provider");
    assert.equal(processGroupExists(provider.pid), false, "provider group must be absent after first reclaim");
    assert.equal(await reclaimDetachedProvider(provider), false, "second reclaim must skip the exited handle");
    assert.deepEqual(await reclaimOwnedProviderHandles(ownedProviders), [], "safety net must be a no-op after idempotent reclaim");
  } finally {
    const failures = await reclaimAllProviders(runs, scratch, ownedProviders);
    if (failures.length > 0) throw new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
  }
});

it("sends no group signal for an already-exited owned handle (AXIOM-408-01 negative)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-exited-signal-"));
  try {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await waitForProviderExit(child);
    assert.equal(providerExited(child), true, "owned handle must have exited before the affected path runs");
    const receiptPath = join(scratch, "receipt.json");
    const receipt = { ownerPid: 101, serverPid: child.pid, port: 1, owner: "bypass" };
    writeFileSync(receiptPath, JSON.stringify(receipt));
    const owned = { provider: child, receiptPath };
    const groupSignals = [];
    const originalKill = process.kill;
    process.kill = (pid, signal) => {
      if (pid < 0) groupSignals.push({ pid, signal });
      return originalKill.call(process, pid, signal);
    };
    try {
      await killOwnedProvider(readPublicationReceipt(owned), owned);
    } finally {
      process.kill = originalKill;
    }
    assert.deepEqual(groupSignals, [], "an exited owned handle must never receive a group signal");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("fault control: without direct-handle reclaim the failure persists and the safety net closes the leak (E08)", { skip: WIN32, timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-ownership-fault-"));
  const ownedProviders = new Set();
  try {
    const provider = await startOwnedDetachedProvider(ownedProviders);
    const owned = spawnOwnerWorker({ scratch, runs: [], label: "fault", source: SILENT_WORKER, expectedOwner: "bypass", provider });
    await killWorkerGroup(owned);
    await assert.rejects(reclaimOwnedProvider(owned, { useDirectHandle: false }), /cleanup requires the actual owner receipt/);
    assert.equal(isProcessAlive(provider.pid), true, "fault control: provider must remain live without direct-handle reclaim");
    assert.deepEqual(await reclaimOwnedProviderHandles(ownedProviders), [], "safety net must reclaim the leaked provider");
    assert.equal(isProcessAlive(provider.pid), false, "fault control: provider must be absent after the safety net");
  } finally {
    const failures = await reclaimAllProviders([], scratch, ownedProviders);
    if (failures.length > 0) throw new AggregateError(failures, `unverified provider cleanup; retained ${scratch}`);
  }
});

it("publishes a whole creation receipt only after the shared publisher completes its write", () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-receipt-atomic-"));
  const receiptPath = join(scratch, "receipt.json");
  const receipt = { ownerPid: 101, serverPid: 102, owner: "shared" };
  try {
    publishCreationReceipt(receiptPath, receipt, (path, json) => {
      // Expose the original race deterministically inside the actual write seam.
      writeFileSync(path, "");
      assert.equal(existsSync(receiptPath), false, "destination must be absent during publication");
      writeFileSync(path, json);
      assert.equal(existsSync(receiptPath), false, "destination must be absent until rename");
    });
    assert.deepEqual(JSON.parse(readFileSync(receiptPath, "utf8")), receipt);
    assert.equal(existsSync(receiptPath + ".tmp"), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("recovers interrupted publication only with a usable matching receipt", () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-receipt-recovery-"));
  const receiptPath = join(scratch, "receipt.json");
  const owned = { receiptPath };
  const receipt = { ownerPid: 101, serverPid: 102, owner: "bypass" };
  try {
    assert.equal(readPublicationReceipt(owned), undefined);
    writeFileSync(receiptPath + ".tmp", "{");
    assert.equal(readPublicationReceipt(owned), undefined);
    writeFileSync(receiptPath + ".tmp", JSON.stringify(receipt));
    const recovered = readPublicationReceipt(owned);
    assert.deepEqual(recovered, receipt);
    assert.doesNotThrow(() => validateReceipt(recovered, 101, "bypass"));
    assert.throws(() => validateReceipt(recovered, 101, "shared"), /ownership kind/);
    assert.throws(() => validateReceipt(recovered, 103, "bypass"), /actual spawned owner/);
    assert.throws(() => validateReceipt({ ...recovered, serverPid: 0 }, 101, "bypass"), /provider pid/);
    const published = { ...receipt, serverPid: 104 };
    writeFileSync(receiptPath, JSON.stringify(published));
    assert.deepEqual(readPublicationReceipt(owned), published);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("keeps one fake-provider owner in the two former leak paths", () => {
  for (const relative of MIGRATED_PATHS) {
    const source = readFileSync(join(ROOT, relative), "utf8");
    assert.match(source, /startFakeProviderServer/,
      `${relative} must use the shared fake-provider owner`);
    assert.doesNotMatch(source, /fake-provider-server\.mjs/,
      `${relative} must not re-introduce a duplicate fake-provider launcher`);
    assert.doesNotMatch(source, /async function startFakeServer\s*\(/,
      `${relative} must not re-introduce a local startFakeServer`);
    assert.doesNotMatch(source, /server\?\.shutdown\(/,
      `${relative} must use the shared owner's guarded stop()`);
  }
});
