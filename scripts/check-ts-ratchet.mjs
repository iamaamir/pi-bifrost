// Trusted judge: strict TypeScript profile ratchet (#594, held delivery).
//
//   node scripts/check-ts-ratchet.mjs --target <rev> --candidate <rev> [--repo <path>]
//
// Both revisions are extracted from immutable Git objects into temporary
// worktrees and measured as data. The strict profile (`tsconfig.json` +
// `tsconfig.strict.json`) and the `typescript` module come only from this
// judge checkout; candidate config bytes are overwritten in the extracted
// trees, candidate code is never executed, and no candidate script, plugin
// or lifecycle hook is loaded. Diagnostics under the identical strict
// profile are compared with the bounded same-path matcher
// (scripts/ts-ratchet/matcher.mjs); any new occurrence fails the pair.
//
// Prints exactly one JSON receipt line. Exit codes: 0 passed, 1 failed
// (new diagnostics), 2 invalid (identity, profile, deadline or analysis
// failure). Protected deployment (workflow step + policy enrollment) is a
// separate #566 migration; this file is the candidate judge source.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { matchPair, DEFAULT_LIMITS } from "./ts-ratchet/matcher.mjs";

const JUDGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(JUDGE_ROOT, "package.json"));
const ts = require("typescript");

const STRICT_CONFIG = "tsconfig.strict.json";
const PROFILE_FILES = ["tsconfig.json", STRICT_CONFIG];
const TIME_MS = 120_000;
const MAX_DETAIL_ROWS = 200;
const SHA = /^[a-f0-9]{40}$/u;

// --- Diagnostic collection (pinned judge TypeScript, one extracted tree) ---

function flattenMessage(diagnostic) {
  const parts = [];
  const walk = (d) => {
    parts.push(ts.flattenDiagnosticMessageText(d.messageText, " | "));
    for (const next of d.next ?? []) walk(next);
  };
  walk(diagnostic);
  return parts.join(" ; ");
}

function insideTree(rootReal, fileName) {
  let resolved = path.resolve(fileName);
  try { resolved = fs.realpathSync(resolved); } catch { /* keep lexical path */ }
  const rel = path.relative(rootReal, resolved);
  if (rel === "" || rel.startsWith(`..${path.sep}`) || rel === ".." || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

function positionOf(rootReal, diagnostic) {
  if (!diagnostic.file || diagnostic.start === undefined) {
    return { file: null, start: null, length: null };
  }
  const file = insideTree(rootReal, diagnostic.file.fileName);
  if (file === null) return { file: null, start: null, length: null };
  return { file, start: diagnostic.start, length: diagnostic.length ?? 0 };
}

function toRecord(rootReal, diagnostic) {
  const related = (diagnostic.relatedInformation ?? []).map((r) => ({
    code: r.code, category: ts.DiagnosticCategory[r.category], message: flattenMessage(r), ...positionOf(rootReal, r),
  }));
  return {
    tool: "tsc",
    code: diagnostic.code,
    category: ts.DiagnosticCategory[diagnostic.category],
    message: flattenMessage(diagnostic),
    ...positionOf(rootReal, diagnostic),
    related,
  };
}

function recordKey(r) {
  return JSON.stringify([r.tool, r.code, r.category, r.file, r.start, r.length, r.message, r.related]);
}

export function collectDiagnostics(root, configName = STRICT_CONFIG) {
  const tree = fs.realpathSync(root);
  const configPath = path.join(tree, configName);
  if (!fs.existsSync(configPath)) {
    throw new Error(`strict profile missing: ${configName} not present in tree`);
  }
  const configFailures = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(d) { configFailures.push(d); },
  });
  if (!parsed || parsed.errors.length > 0 || configFailures.length > 0) {
    const codes = [...configFailures, ...(parsed?.errors ?? [])].map((d) => `TS${d.code}`).join(",");
    throw new Error(`strict profile diagnostics: ${codes || "unparseable tsconfig.strict.json"}`);
  }
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    configFileParsingDiagnostics: parsed.errors,
  });
  const records = ts.getPreEmitDiagnostics(program).map((d) => toRecord(tree, d));
  records.sort((a, b) => (recordKey(a) < recordKey(b) ? -1 : recordKey(a) > recordKey(b) ? 1 : 0));
  return {
    records,
    rootFiles: parsed.fileNames.length,
    files: program.getSourceFiles().filter((s) => !s.isDeclarationFile).length,
    version: ts.version,
  };
}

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

function gitRun(repo, args, timeoutMs) {
  return spawnSync("git", ["--no-replace-objects", "-C", repo, ...args], {
    encoding: "utf8", maxBuffer: 1024 * 1024, timeout: Math.max(1, Math.floor(timeoutMs)), env: gitEnv(),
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

// Extract one revision as data, overlay the judge profile, and link the
// judge's pinned dependencies read-only. The tree is removed afterwards.
function withRevisionTree(repo, sha, judgeRoot, deadlineMs, fn) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bifrost-ts-ratchet-"));
  const tree = path.join(scratch, "tree");
  try {
    const added = gitRun(repo, ["worktree", "add", "--detach", "--force", tree, sha], deadlineMs - performance.now());
    if (added.status !== 0) throw new Error("revision extraction unavailable");
    for (const name of PROFILE_FILES) {
      fs.copyFileSync(path.join(judgeRoot, name), path.join(tree, name));
    }
    const judgeModules = path.join(judgeRoot, "node_modules");
    const treeModules = path.join(tree, "node_modules");
    if (fs.existsSync(judgeModules)) {
      if (fs.existsSync(treeModules)) throw new Error("extracted tree already carries node_modules");
      fs.symlinkSync(judgeModules, treeModules, "dir");
    }
    return fn(tree);
  } finally {
    gitRun(repo, ["worktree", "remove", "--force", tree], 10_000);
    fs.rmSync(scratch, { recursive: true, force: true });
    gitRun(repo, ["worktree", "prune"], 10_000);
  }
}

function requireWithinDeadline(deadlineMs) {
  if (performance.now() > deadlineMs) throw new Error("ts-ratchet time bound exceeded");
}

function pairTrees(repo, targetSha, candidateSha, judgeRoot, deadlineMs, fn) {
  return withRevisionTree(repo, targetSha, judgeRoot, deadlineMs, (baseTree) => {
    requireWithinDeadline(deadlineMs);
    return withRevisionTree(repo, candidateSha, judgeRoot, deadlineMs, (candTree) => {
      requireWithinDeadline(deadlineMs);
      return fn(baseTree, candTree);
    });
  });
}

// --- Pair comparison and receipts ---

function invalidReceipt(target, candidate, error, startedAt) {
  return {
    check: "ts-ratchet", status: "invalid", exitCode: 2, error,
    target: { revision: target }, candidate: { revision: candidate },
    wallMs: Math.round(performance.now() - startedAt),
  };
}

function pairReceipt(targetSha, candidateSha, digest, pair, startedAt) {
  const identityOk = pair.identity.baselineIsMatchedPlusRemoved && pair.identity.candidateIsMatchedPlusNew;
  const passed = pair.new === 0 && identityOk && pair.matched <= pair.baseline && pair.removed >= 0;
  const rows = pair.newDetails ?? [];
  return {
    check: "ts-ratchet",
    status: passed ? "passed" : "failed",
    exitCode: passed ? 0 : 1,
    target: { revision: targetSha },
    candidate: { revision: candidateSha },
    profile: { digest, typescriptVersion: ts.version },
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

// limits/now are a test-only seam; the CLI entry point never passes them.
export function compareRevisions(repo, targetRef, candidateRef, opts = {}) {
  const startedAt = performance.now();
  const deadlineMs = startedAt + (opts.timeMs ?? TIME_MS);
  const judgeRoot = opts.judgeRoot ?? JUDGE_ROOT;
  const targetSha = resolveRevision(repo, targetRef, deadlineMs);
  const candidateSha = resolveRevision(repo, candidateRef, deadlineMs);
  if (targetSha === null || candidateSha === null) {
    return invalidReceipt(targetSha, candidateSha, "revision identity unavailable", startedAt);
  }
  let digest;
  try {
    digest = profileDigest(judgeRoot);
  } catch {
    return invalidReceipt(targetSha, candidateSha, "strict profile unavailable", startedAt);
  }
  try {
    const pair = pairTrees(repo, targetSha, candidateSha, judgeRoot, deadlineMs, (baseTree, candTree) => {
      const base = collectDiagnostics(baseTree);
      requireWithinDeadline(deadlineMs);
      const cand = collectDiagnostics(candTree);
      requireWithinDeadline(deadlineMs);
      return matchPair({
        baseRecords: base.records, candRecords: cand.records,
        baseRoot: baseTree, candRoot: candTree, details: true,
      });
    });
    if (pair.fatal) return invalidReceipt(targetSha, candidateSha, `matcher bound: ${pair.fatal}`, startedAt);
    return pairReceipt(targetSha, candidateSha, digest, pair, startedAt);
  } catch (error) {
    const message = error instanceof Error && error.message.includes("time bound")
      ? "ts-ratchet time bound exceeded"
      : "ts-ratchet analysis unavailable";
    return invalidReceipt(targetSha, candidateSha, message, startedAt);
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
