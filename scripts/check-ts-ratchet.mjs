// Trusted judge: strict TypeScript profile ratchet (#594, held delivery).
//
//   node scripts/check-ts-ratchet.mjs --target <rev> --candidate <rev> [--repo <path>]
//
// Both revisions are extracted from immutable Git objects as plain data:
// the inventory rejects symlink/gitlink/non-regular entries and path
// escapes before anything is written, blobs are written as fresh regular
// files, and the judge profile is overlaid without following links.
// Collection runs in an isolated container (pinned image, no network,
// read-only rootfs and mounts, unprivileged user, tmpfs scratch,
// memory/cpu/pid caps, named container killed and verified settled on
// timeout). The judge checkout and its pinned dependencies are mounted
// read-only; candidate code is never executed. Diagnostics under the
// identical strict profile are compared with the bounded same-path matcher
// (scripts/ts-ratchet/matcher.mjs); any new occurrence fails the pair.
//
// Prints exactly one JSON receipt line. Exit codes: 0 passed, 1 failed
// (new diagnostics), 2 invalid (identity, profile, deadline or analysis
// failure). Protected deployment (workflow step + policy enrollment) is a
// separate #566 migration; this file is the candidate judge source.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { matchPair, DEFAULT_LIMITS } from "./ts-ratchet/matcher.mjs";
import { collectDiagnostics } from "./ts-ratchet/collect.mjs";

export { collectDiagnostics };

const JUDGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const STRICT_CONFIG = "tsconfig.strict.json";
const PROFILE_FILES = ["tsconfig.json", STRICT_CONFIG];
const TIME_MS = 120_000;
const MAX_DETAIL_ROWS = 200;
const SHA = /^[a-f0-9]{40}$/u;
export const WORKER_IMAGE = "node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";
const WORKER_MEMORY = "4g";
const WORKER_CPUS = "2";
const WORKER_PIDS = "128";
const MAX_TREE_ENTRIES = 4_096;
const MAX_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_WORKER_OUTPUT = 64 * 1024 * 1024;

// Diagnostic collection lives in scripts/ts-ratchet/collect.mjs and runs in
// the isolated worker container; the driver re-exports it for tests above.

// --- Judge-owned profile and revision handling ---

function profileDigest(judgeRoot) {
  const entries = PROFILE_FILES.map((name) => {
    const full = path.join(judgeRoot, name);
    if (!fs.existsSync(full)) throw new Error(`judge profile unavailable: ${name}`);
    return [name, createHash("sha256").update(fs.readFileSync(full)).digest("hex")];
  });
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function gitEnv() {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_CONFIG"]) {
    delete env[key];
  }
  return env;
}

function gitRun(repo, args, timeoutMs, maxBuffer = 1024 * 1024) {
  return spawnSync("git", ["--no-replace-objects", "-C", repo, ...args], {
    encoding: "utf8", maxBuffer, timeout: Math.max(1, Math.floor(timeoutMs)), env: gitEnv(),
  });
}

function gitBuffer(repo, args, timeoutMs, maxBuffer) {
  return spawnSync("git", ["--no-replace-objects", "-C", repo, ...args], {
    maxBuffer, timeout: Math.max(1, Math.floor(timeoutMs)), env: gitEnv(),
  });
}

function resolveRevision(repo, ref, deadlineMs) {
  if (typeof ref !== "string" || ref.length === 0) return null;
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) return null;
  const resolved = gitRun(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], remaining);
  const sha = resolved.status === 0 ? resolved.stdout.trim() : "";
  if (!SHA.test(sha)) return null;
  const kind = gitRun(repo, ["cat-file", "-t", sha], deadlineMs - performance.now());
  return kind.status === 0 && kind.stdout.trim() === "commit" ? sha : null;
}

// --- Bounded blob extraction (no checkout machinery, no unsafe entries) ---

function isSafeTreePath(entryPath) {
  if (entryPath.length === 0 || entryPath.startsWith("/") || entryPath.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f]/u.test(entryPath)) return false;
  const parts = entryPath.split("/");
  if (parts[0] === "node_modules") return false;
  return parts.every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git");
}

function parseInventory(text) {
  if (text === "") return [];
  const records = text.split("\0").filter((record) => record !== "");
  if (records.length > MAX_TREE_ENTRIES) throw new Error("tree entry bound exceeded");
  return records.map((record) => {
    const match = /^(\d{6}) (\S+) ([a-f0-9]{40})\t([\s\S]+)$/u.exec(record);
    if (!match) throw new Error("invalid Git inventory record");
    const [, mode, type, id, entryPath] = match;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      throw new Error(`unsafe tree entry: ${entryPath}`);
    }
    if (!isSafeTreePath(entryPath)) throw new Error(`unsafe tree path: ${entryPath}`);
    return { mode, id, path: entryPath };
  });
}

function inventory(repo, sha, deadlineMs) {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) throw new Error("ts-ratchet time bound exceeded");
  const result = gitRun(repo, ["ls-tree", "-r", "-z", "--full-tree", sha], remaining, 1024 * 1024);
  if (result.status !== 0) throw new Error("tree inventory unavailable");
  return parseInventory(result.stdout);
}

function readBlob(repo, entry, deadlineMs, budget) {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) throw new Error("ts-ratchet time bound exceeded");
  const sizeResult = gitRun(repo, ["cat-file", "-s", entry.id], remaining);
  if (sizeResult.status !== 0 || !/^\d+$/u.test(sizeResult.stdout.trim())) {
    throw new Error("blob size unavailable");
  }
  const size = Number(sizeResult.stdout.trim());
  if (!Number.isSafeInteger(size) || size > MAX_BLOB_BYTES || budget.total + size > MAX_TOTAL_BYTES) {
    throw new Error("blob bound exceeded");
  }
  const result = gitBuffer(repo, ["cat-file", "blob", entry.id], deadlineMs - performance.now(), size + 1);
  if (result.status !== 0 || result.stdout.length !== size) throw new Error("blob read incomplete");
  budget.total += size;
  return result.stdout;
}

function overlayProfile(tree, judgeRoot) {
  for (const name of PROFILE_FILES) {
    const dest = path.join(tree, name);
    if (fs.existsSync(dest)) {
      const stat = fs.lstatSync(dest);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`unsafe profile path: ${name}`);
      fs.rmSync(dest);
    }
    fs.writeFileSync(dest, fs.readFileSync(path.join(judgeRoot, name)), { flag: "wx", mode: 0o644 });
  }
}

function extractTree(repo, sha, judgeRoot, deadlineMs, budget, tree) {
  fs.mkdirSync(tree, { recursive: true });
  for (const entry of inventory(repo, sha, deadlineMs)) {
    const bytes = readBlob(repo, entry, deadlineMs, budget);
    const dest = path.join(tree, entry.path);
    if (path.relative(tree, dest).startsWith(`..${path.sep}`)) throw new Error("tree path escape");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes, { flag: "wx", mode: entry.mode === "100755" ? 0o755 : 0o644 });
  }
  overlayProfile(tree, judgeRoot);
  // Empty mountpoint for the judge's read-only node_modules bind mount.
  // Candidate trees carrying node_modules were rejected above; this
  // judge-created directory contains nothing.
  fs.mkdirSync(path.join(tree, "node_modules"), { recursive: true });
}

function withExtractedTree(repo, sha, judgeRoot, deadlineMs, budget, fn) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bifrost-ts-ratchet-"));
  const tree = path.join(scratch, "tree");
  try {
    extractTree(repo, sha, judgeRoot, deadlineMs, budget, tree);
    return fn(tree);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// --- Isolated worker container ---

export function workerContainerArgs({ name, judgeRoot, baseTree, candTree, sideRoot, memory }) {
  return [
    "run", "--rm", "--name", name,
    "--network", "none",
    "--read-only",
    "--user", "65534:65534",
    "--memory", memory,
    "--cpus", WORKER_CPUS,
    "--pids-limit", WORKER_PIDS,
    "--tmpfs", "/scratch:rw,noexec,nosuid,size=256m",
    "-v", `${judgeRoot}:/judge:ro`,
    "-v", `${baseTree}:/work/base:ro`,
    "-v", `${candTree}:/work/cand:ro`,
    "-v", `${judgeRoot}/node_modules:/work/base/node_modules:ro`,
    "-v", `${judgeRoot}/node_modules:/work/cand/node_modules:ro`,
    "-e", "HOME=/scratch",
    "-e", "TMPDIR=/scratch",
    "-w", sideRoot,
    WORKER_IMAGE,
    "node", "/judge/scripts/ts-ratchet/collect-worker.mjs", "--root", sideRoot,
  ];
}

function dockerRun(args, timeoutMs, maxBuffer) {
  return spawnSync("docker", args, {
    encoding: "utf8", maxBuffer,
    timeout: Math.max(1, Math.floor(timeoutMs)),
    env: { PATH: process.env.PATH ?? "" },
  });
}

function settleWorker(name) {
  dockerRun(["kill", name], 10_000, 1024);
  dockerRun(["rm", "-f", name], 10_000, 1024);
  const check = dockerRun(["inspect", name], 10_000, 1024);
  if (check.status === 0) throw new Error("worker container did not settle");
}

function spanValueOk(value) {
  return value === null || (Number.isInteger(value) && value >= 0);
}

function validateRecordShape(record) {
  if (record === null || typeof record !== "object") return false;
  if (!(record.file === null || (typeof record.file === "string" && isSafeTreePath(record.file)))) return false;
  if (!spanValueOk(record.start) || !spanValueOk(record.length)) return false;
  // Related-location leaf records carry no `related` field (collect.mjs).
  return record.related === undefined
    || (Array.isArray(record.related) && record.related.every(validateRecordShape));
}

function validateCollected(value) {
  if (value === null || typeof value !== "object" || !Array.isArray(value.records)) return false;
  if (!Number.isInteger(value.rootFiles) || typeof value.version !== "string") return false;
  return value.records.every(validateRecordShape);
}

function runWorker({ judgeRoot, baseTree, candTree, side, deadlineMs, memory }) {
  const name = `bifrost-ts-${randomUUID().slice(0, 12)}`;
  const sideRoot = side === "base" ? "/work/base" : "/work/cand";
  const startedAt = performance.now();
  const remaining = deadlineMs - startedAt;
  if (remaining <= 0) throw new Error("ts-ratchet time bound exceeded");
  try {
    const result = dockerRun(
      workerContainerArgs({ name, judgeRoot, baseTree, candTree, sideRoot, memory }),
      remaining, MAX_WORKER_OUTPUT,
    );
    if (result.error?.code === "ETIMEDOUT") throw new Error("ts-ratchet time bound exceeded");
    if (result.error || result.status !== 0) throw new Error("worker failed");
    let parsed;
    try { parsed = JSON.parse(result.stdout); } catch { throw new Error("worker output invalid"); }
    if (!validateCollected(parsed)) throw new Error("worker output invalid");
    return { ...parsed, wallMs: Math.round(performance.now() - startedAt) };
  } finally {
    settleWorker(name);
  }
}

function requireWithinDeadline(deadlineMs) {
  if (performance.now() > deadlineMs) throw new Error("ts-ratchet time bound exceeded");
}

function workerSummary(side, collected) {
  return {
    side,
    rootFiles: collected.rootFiles,
    files: collected.files,
    memoryPeakBytes: collected.memoryPeakBytes ?? null,
    wallMs: collected.wallMs,
  };
}

// --- Pair comparison and receipts ---

function invalidReceipt(target, candidate, error, startedAt) {
  return {
    check: "ts-ratchet", status: "invalid", exitCode: 2, error,
    target: { revision: target }, candidate: { revision: candidate },
    wallMs: Math.round(performance.now() - startedAt),
  };
}

function pairReceipt(targetSha, candidateSha, digest, pair, workers, typescriptVersion, startedAt) {
  const identityOk = pair.identity.baselineIsMatchedPlusRemoved && pair.identity.candidateIsMatchedPlusNew;
  const passed = pair.new === 0 && identityOk && pair.matched <= pair.baseline && pair.removed >= 0;
  const rows = pair.newDetails ?? [];
  return {
    check: "ts-ratchet",
    status: passed ? "passed" : "failed",
    exitCode: passed ? 0 : 1,
    target: { revision: targetSha },
    candidate: { revision: candidateSha },
    profile: { digest, typescriptVersion },
    workers,
    pair: {
      baseline: pair.baseline, candidate: pair.candidate, matched: pair.matched,
      removed: pair.removed, new: pair.new, identity: pair.identity, newReasons: pair.newReasons,
      ...(rows.length > 0 ? { newDetails: rows.slice(0, MAX_DETAIL_ROWS), newDetailsTruncated: Math.max(0, rows.length - MAX_DETAIL_ROWS) } : {}),
    },
    counters: pair.counters,
    limits: DEFAULT_LIMITS,
    wallMs: Math.round(performance.now() - startedAt),
  };
}

// Worker messages embed container mount paths (/work/base, /work/cand);
// normalize both sides to one token so payloads stay comparable.
export function normalizeWorkerPaths(records) {
  const rewrite = (value) => value
    .split("/work/base").join("<ROOT>")
    .split("/work/cand").join("<ROOT>");
  return records.map((record) => ({
    ...record,
    message: rewrite(record.message),
    related: (record.related ?? []).map((rel) => ({ ...rel, message: rewrite(rel.message) })),
  }));
}

function runPair(repo, targetSha, candidateSha, judgeRoot, deadlineMs, memory) {
  const budget = { total: 0 };
  return withExtractedTree(repo, targetSha, judgeRoot, deadlineMs, budget, (baseTree) =>
    withExtractedTree(repo, candidateSha, judgeRoot, deadlineMs, budget, (candTree) => {
      const base = runWorker({ judgeRoot, baseTree, candTree, side: "base", deadlineMs, memory });
      requireWithinDeadline(deadlineMs);
      const cand = runWorker({ judgeRoot, baseTree, candTree, side: "candidate", deadlineMs, memory });
      requireWithinDeadline(deadlineMs);
      const pair = matchPair({
        baseRecords: normalizeWorkerPaths(base.records),
        candRecords: normalizeWorkerPaths(cand.records),
        baseRoot: baseTree, candRoot: candTree, details: true,
      });
      return { pair, base, cand };
    }));
}

function digestOrNull(judgeRoot) {
  try {
    return profileDigest(judgeRoot);
  } catch {
    return null;
  }
}

function analysisErrorMessage(error) {
  if (error instanceof Error && error.message.includes("time bound")) return "ts-ratchet time bound exceeded";
  return "ts-ratchet analysis unavailable";
}

// timeMs/containerMemory are test-only seams; the CLI entry point never passes them.
export function compareRevisions(repo, targetRef, candidateRef, opts = {}) {
  const startedAt = performance.now();
  const deadlineMs = startedAt + (opts.timeMs ?? TIME_MS);
  const judgeRoot = opts.judgeRoot ?? JUDGE_ROOT;
  const targetSha = resolveRevision(repo, targetRef, deadlineMs);
  const candidateSha = resolveRevision(repo, candidateRef, deadlineMs);
  if (targetSha === null || candidateSha === null) {
    return invalidReceipt(targetSha, candidateSha, "revision identity unavailable", startedAt);
  }
  const digest = digestOrNull(judgeRoot);
  if (digest === null) return invalidReceipt(targetSha, candidateSha, "strict profile unavailable", startedAt);
  try {
    const outcome = runPair(repo, targetSha, candidateSha, judgeRoot, deadlineMs, opts.containerMemory ?? WORKER_MEMORY);
    if (outcome.pair.fatal) {
      return invalidReceipt(targetSha, candidateSha, `matcher bound: ${outcome.pair.fatal}`, startedAt);
    }
    const workers = [workerSummary("base", outcome.base), workerSummary("candidate", outcome.cand)];
    return pairReceipt(targetSha, candidateSha, digest, outcome.pair, workers, outcome.base.version, startedAt);
  } catch (error) {
    return invalidReceipt(targetSha, candidateSha, analysisErrorMessage(error), startedAt);
  }
}

// --- CLI ---

function parseArgs(argv) {
  const out = { target: null, candidate: null, repo: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg === "--target" || arg === "--candidate" || arg === "--repo") {
      const value = argv[i + 1];
      if (value === undefined) return null;
      out[arg.slice(2)] = value;
      i += 1;
      continue;
    }
    return null;
  }
  return out.target && out.candidate ? out : null;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args === null) {
    console.log(JSON.stringify(invalidReceipt(null, null, "usage: --target <rev> --candidate <rev> [--repo <path>]", performance.now())));
    return 2;
  }
  const receipt = compareRevisions(args.repo, args.target, args.candidate);
  console.log(JSON.stringify(receipt));
  return receipt.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
