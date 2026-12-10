#!/usr/bin/env node
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTestBinary } from "./resolve-test-binary.mjs";
import { readPinnedVersion, validateInventory } from "./check-pi-version.mjs";
import { terminateProcessGroup } from "./acceptance/core.mjs";

export const REQUIRED_GATES = [
  ["unit", "test"],
  ["typecheck", "typecheck"],
  ["router-build", "build:router"],
  ["pinned-pi-integration", "test:integration"],
  ["pinned-pi-ui", "test:ui"],
  ["pinned-pi-reliability-ui", "test:ui:reliability"],
];
// Unit reads the root package inventory before router-build writes it.
// Keep the UI suites sequential; manifest order is independent of lane order.
const GATE_LANES = [
  ["typecheck", "unit", "router-build"],
  ["pinned-pi-integration"],
  ["pinned-pi-ui", "pinned-pi-reliability-ui"],
];
const MAX_LOG_BYTES = 256 * 1024;
const MAX_STREAM_BYTES = (MAX_LOG_BYTES - 64) / 2;

export function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

export function sourceHash(root) {
  const files = [...new Set(
    git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean),
  )].sort()
    .filter((file) => !file.startsWith(`screenshots${sep}verification${sep}`));
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file).update("\0");
    try {
      const fullPath = join(root, file);
      const stats = lstatSync(fullPath);
      if (stats.isSymbolicLink()) hash.update("symlink\0").update(readlinkSync(fullPath));
      else if (stats.isFile()) hash.update(stats.mode & 0o111 ? "executable\0" : "regular\0").update(readFileSync(fullPath));
      else hash.update("other\0");
    }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
      hash.update("deleted\0");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

function captureStream(limit = MAX_STREAM_BYTES) {
  const segmentLimit = Math.floor(limit / 2);
  let size = 0;
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  return {
    append(chunk) {
      size += chunk.length;
      if (head.length < segmentLimit) {
        const count = Math.min(segmentLimit - head.length, chunk.length);
        head = Buffer.concat([head, chunk.subarray(0, count)]);
        chunk = chunk.subarray(count);
      }
      if (chunk.length) tail = Buffer.concat([tail, chunk]).subarray(-segmentLimit);
    },
    text() {
      if (size <= limit) return Buffer.concat([head, tail]).toString();
      return `${head.toString()}\n[stream output truncated]\n${tail.toString()}`;
    },
  };
}

function boundedOutput(result) {
  const stdout = captureStream();
  const stderr = captureStream();
  stdout.append(Buffer.from(result.stdout ?? ""));
  stderr.append(Buffer.from(result.stderr ?? ""));
  return `${stdout.text()}${result.stderr ? `\n[stderr]\n${stderr.text()}` : ""}`;
}

export function preflight(root) {
  const checkBinary = (name, envVar) => {
    try { resolveTestBinary({ envVar, name, root }); return `${name}: available`; }
    catch { throw new Error(`${name} is missing. Install project dependencies or set ${envVar} to its executable.`); }
  };
  const pinned = readPinnedVersion(root);
  checkBinary("agent-tui", "AGENT_TUI_BIN");
  let pi;
  try { pi = resolveTestBinary({ envVar: "PI_BIN", name: "pi", root }).path; }
  catch { throw new Error(`Pinned Pi is missing. Install project dependencies or set PI_BIN to Pi ${pinned}.`); }
  const version = spawnSync(pi, ["--version"], { encoding: "utf8", timeout: 5000 });
  if (version.status !== 0 || version.stdout.trim() !== pinned) {
    throw new Error(`Pi ${pinned} is required. Install the pinned project dependency or set PI_BIN to Pi ${pinned}.`);
  }
  // A matching executable is not enough: the installed Pi family must all be
  // the same pinned version, including a nested copy npm could dedupe away.
  const inventory = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["query", "*", "--json"], {
    cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (inventory.status !== 0) throw new Error(`npm query failed; cannot confirm the installed Pi family: ${boundedOutput(inventory)}`);
  let parsed;
  try { parsed = JSON.parse(inventory.stdout); }
  catch { throw new Error("npm query returned no parseable inventory; cannot confirm the installed Pi family."); }
  const family = validateInventory(parsed, pinned);
  if (!family.valid) throw new Error(`Installed Pi family is not the pinned ${pinned}: ${family.errors.join("; ")}`);
  const pillow = spawnSync("python3", ["-c", "import PIL"], { encoding: "utf8", timeout: 5000 });
  if (pillow.status !== 0) throw new Error("Python Pillow is required by test:ui. Install it with `python3 -m pip install Pillow`.");
  return `Pi ${pinned} (${family.packages.length} coherent packages), agent-tui, and Python Pillow are available.`;
}

function interruptedGate(signal) {
  return { status: signal.reason === "SIGINT" ? 130 : 143, stdout: "", stderr: `Gate skipped after ${signal.reason}.` };
}

function verificationError(signal, error) {
  if (signal?.aborted) return `Verification stopped after ${signal.reason}.`;
  return error;
}

function executeGate(root, script, signal) {
  if (signal?.aborted) return Promise.resolve(interruptedGate(signal));
  const stdout = captureStream();
  const stderr = captureStream();
  return new Promise((resolveResult) => {
    const child = spawn("npm", ["run", script], { cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let settled = false;
    let timedOut = false;
    let termination;
    let forceKill;
    const finish = async (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(forceKill);
      signal?.removeEventListener("abort", terminate);
      const cleaned = termination === undefined || await termination === true;
      const status = !cleaned ? 1 : timedOut ? 124 : signal?.aborted ? interruptedGate(signal).status : result.status;
      const detail = cleaned ? "" : "\nCould not confirm that the gate process group terminated.";
      resolveResult({
        status,
        stdout: stdout.text(),
        stderr: `${stderr.text()}${result.stderr ? `\n${result.stderr}` : ""}${detail}`,
      });
    };
    const killChild = (name) => {
      try { child.kill(name); } catch { /* Child may already have exited. */ }
    };
    const terminate = () => {
      if (termination || forceKill || settled) return;
      // Keep the existing direct-child escalation on Windows.
      if (process.platform === "win32") {
        killChild("SIGTERM");
        forceKill = setTimeout(() => killChild("SIGKILL"), 2000);
        return;
      }
      termination = terminateProcessGroup(child).catch(() => false);
      // A detached descendant can hold inherited pipes open after the gate
      // group settles. Report uncertain close instead of waiting indefinitely.
      void termination.then(() => {
        if (settled) return;
        void finish({ status: 1, stderr: "Gate close was not observed after termination." });
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      });
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, 20 * 60 * 1000);
    signal?.addEventListener("abort", terminate, { once: true });
    child.stdout.on("data", (chunk) => stdout.append(chunk));
    child.stderr.on("data", (chunk) => stderr.append(chunk));
    child.on("error", (error) => { void finish({ status: 1, stderr: error.message }); });
    child.on("close", (code, childSignal) => { void finish({
      status: code ?? 1,
      stderr: timedOut ? "Verification gate timed out after 20 minutes." : childSignal ? `Process ended by ${childSignal}.` : "",
    }); });
  });
}

export function workingTreeClean(root) {
  return git(root, ["status", "--porcelain=v1", "--untracked-files=all"]).length === 0;
}

/** Guard the lane partition at its owner: every required id must appear once. */
export function validateGateLanes(lanes = GATE_LANES, required = REQUIRED_GATES) {
  const ids = lanes.flat();
  const unique = new Set(ids);
  if (ids.length !== required.length || unique.size !== ids.length || !required.every(([id]) => unique.has(id))) {
    throw new Error("GATE_LANES must partition REQUIRED_GATES exactly once");
  }
}

function qualificationInputErrors(expected) {
  const errors = [];
  const sha = /^[a-f0-9]{40}$/u;
  for (const field of ["eventSha", "baseSha", "headSha"]) {
    if (typeof expected?.[field] !== "string" || !sha.test(expected[field])) errors.push(`${field} must be a full commit SHA`);
  }
  if (expected?.eventName !== "pull_request") errors.push("event must be pull_request");
  if (typeof expected?.runId !== "string" || !/^[1-9][0-9]*$/u.test(expected.runId)) errors.push("runId must be a positive decimal ID");
  if (typeof expected?.runAttempt !== "string" || !/^[1-9][0-9]*$/u.test(expected.runAttempt)) errors.push("runAttempt must be a positive decimal ID");
  return errors;
}

function checkoutIdentity(root) {
  try {
    return {
      checkoutSha: git(root, ["rev-parse", "HEAD"]),
      parents: git(root, ["show", "-s", "--format=%P", "HEAD"]).split(" ").filter(Boolean),
    };
  } catch {
    return { checkoutSha: null, parents: [], error: "checked-out commit identity is unavailable" };
  }
}

function qualifyProposedMergeIfRequested(root, expected) {
  if (expected === undefined) return undefined;
  return qualifyProposedMerge(root, expected);
}

function assertProposedMergePreflight(qualification) {
  if (qualification?.status === "failed") throw new Error(qualification.errors.join("; "));
}

function proposedMergeManifest(qualification) {
  return qualification ? { proposedMerge: qualification } : {};
}

function qualifyProposedMerge(root, expected) {
  const errors = qualificationInputErrors(expected);
  const actual = checkoutIdentity(root);
  if (actual.error) errors.push(actual.error);
  if (expected?.eventSha !== actual.checkoutSha) errors.push("checked-out commit does not match the event SHA");
  if (actual.parents.length !== 2 || actual.parents[0] !== expected?.baseSha || actual.parents[1] !== expected?.headSha) {
    errors.push("checked-out commit parents do not match the event base and head");
  }
  return {
    eventName: expected?.eventName ?? null,
    eventSha: expected?.eventSha ?? null,
    baseSha: expected?.baseSha ?? null,
    headSha: expected?.headSha ?? null,
    ...actual,
    runId: expected?.runId ?? null,
    runAttempt: expected?.runAttempt ?? null,
    status: errors.length === 0 ? "passed" : "failed",
    errors,
  };
}

// One admission latch for the existing lanes. A failure closes admission,
// but every already admitted gate must settle before evidence is published.
async function runGateLanes(record, signal) {
  let error;
  const gates = new Map(REQUIRED_GATES.map(([id, script], index) => [id, { script, index }]));
  await Promise.all(GATE_LANES.map(async (lane) => {
    for (const id of lane) {
      if (error || signal?.aborted) break;
      const { script, index } = gates.get(id);
      try {
        if (!(await record(id, script, index))) error ??= `${id} failed; see its log.`;
      } catch (cause) {
        error ??= cause instanceof Error ? cause.message : String(cause);
      }
    }
  }));
  return error;
}

function completeGateRecords(results, error) {
  const recorded = new Set(results.map(({ id }) => id));
  for (const [index, [id, script]] of REQUIRED_GATES.entries()) {
    if (!recorded.has(id)) results.push({ index, id, script, exitCode: null, blocked: error ?? "Gate did not execute." });
  }
}

export async function runVerification({
  root = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  signal,
  execute = ({ script }) => executeGate(root, script, signal),
  checkPreflight = () => preflight(root),
  proposedMerge,
} = {}) {
  root = resolve(root);
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const artifactDir = join(root, "screenshots", "verification", runId);
  const logDir = join(artifactDir, "logs");
  mkdirSync(logDir, { recursive: true });
  const manifestPath = relative(root, join(artifactDir, "result.json"));
  const startedAt = new Date().toISOString();
  const headSha = git(root, ["rev-parse", "HEAD"]);
  const workingTreeCleanAtStart = workingTreeClean(root);
  const sourceHashAtStart = sourceHash(root);
  const qualification = qualifyProposedMergeIfRequested(root, proposedMerge);
  const runPreflight = () => {
    const output = checkPreflight();
    assertProposedMergePreflight(qualification);
    return output;
  };
  const results = [];
  let error;
  let packageJson;
  try {
    packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch (parseError) {
    throw new Error(`Cannot read package scripts: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
  }
  const missingGates = REQUIRED_GATES.filter(([, script]) => !packageJson.scripts?.[script]).map(([, script]) => script);

  const record = async (id, script, index) => {
    const started = new Date().toISOString();
    process.stdout.write(`[verify] ${id}: started\n`);
    let outcome;
    try {
      outcome = script === null
        ? { status: 0, stdout: runPreflight(), stderr: "" }
        : await execute({ root, script, index });
    } catch (cause) {
      outcome = { status: 1, stdout: "", stderr: cause instanceof Error ? cause.message : String(cause) };
    }
    const logPath = relative(root, join(logDir, `${id}.log`));
    writeFileSync(join(root, logPath), boundedOutput(outcome));
    results.push({ index, id, script, exitCode: outcome.status, startedAt: started, endedAt: new Date().toISOString(), logPath });
    process.stdout.write(`[verify] ${id}: ${outcome.status === 0 ? "passed" : "failed"} (log: ${logPath})\n`);
    return outcome.status === 0;
  };

  try {
    if (missingGates.length) throw new Error(`Required verification scripts are missing: ${missingGates.join(", ")}`);
    validateGateLanes();
    if (!(await record("preflight", null, -1))) throw new Error("Verification preflight failed; see its log.");
    error = await runGateLanes(record, signal);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }

  error = verificationError(signal, error);
  // Account for unstarted gates without inventing an execution result.
  completeGateRecords(results, error);
  const sourceHashAtEnd = sourceHash(root);
  const headShaAtEnd = git(root, ["rev-parse", "HEAD"]);
  const workingTreeCleanAtEnd = workingTreeClean(root);
  // Concurrent lanes record gates in completion order; the manifest stays in
  // REQUIRED_GATES declaration order so evidence ordering stays deterministic.
  const orderedGates = [...results].sort((left, right) => left.index - right.index)
    // The index orders the list but is not part of the manifest gate record.
    .map(({ index: _index, ...gate }) => gate);
  const manifest = {
    version: 1,
    headSha,
    headShaAtEnd,
    workingTreeCleanAtStart,
    workingTreeCleanAtEnd,
    revisionChangedDuringRun: headSha !== headShaAtEnd,
    sourceHashAtStart,
    sourceHashAtEnd,
    sourceChangedDuringRun: sourceHashAtStart !== sourceHashAtEnd,
    ...proposedMergeManifest(qualification),
    startedAt,
    endedAt: new Date().toISOString(),
    exitCode: error || !workingTreeCleanAtStart || !workingTreeCleanAtEnd
      || headSha !== headShaAtEnd || sourceHashAtStart !== sourceHashAtEnd
      || orderedGates.some(({ exitCode }) => exitCode !== 0) ? 1 : 0,
    ...(error ? { error } : {}),
    gates: orderedGates,
  };
  writeFileSync(join(root, manifestPath), `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...manifest, manifestPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cancellation = new AbortController();
  const interrupt = (name) => cancellation.abort(name);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const result = await runVerification({ signal: cancellation.signal });
    process.stdout.write(`Verification ${result.exitCode === 0 ? "passed" : "failed"}; manifest: ${result.manifestPath}\n`);
    if (result.error) process.stderr.write(`${result.error}\n`);
    if (result.sourceChangedDuringRun) process.stderr.write("Repository source changed during verification; rerun against a frozen candidate.\n");
    if (result.revisionChangedDuringRun) process.stderr.write("HEAD changed during verification; rerun against a frozen candidate.\n");
    process.exitCode = result.exitCode;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
