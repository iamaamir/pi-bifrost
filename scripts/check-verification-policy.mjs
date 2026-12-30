// Trusted judge: read immutable Git objects, never candidate modules or config.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const SHA = /^[a-f0-9]{40}$/u;
const TREE_BYTES = 8 * 1024 * 1024;
const TREE_ENTRIES = 16_384;
const BLOB_BYTES = 2 * 1024 * 1024;
const COMPARISON_BYTES = 32 * 1024 * 1024;
const PARSER_NODES = 1_000_000;
const TIME_MS = 120_000;
const REQUIRED = [
  "package.json", "package-lock.json", "tsconfig.json", "tsconfig.router-build.json",
  ".oxlintrc.json", "sgconfig.yml", ".dependency-cruiser.cjs", "knip.jsonc",
  ".jscpd.json", ".gitleaks.toml", ".semgrepignore", ".github/CODEOWNERS",
  ".github/workflows/complexity-gate.yml", ".github/workflows/static-analysis.yml",
  ".github/workflows/verification.yml", "scripts/check-complexity.mjs",
  "scripts/check-verification-policy.mjs", "tests/verification-policy.test.mjs",
  "scripts/verify-release.mjs", "scripts/toolbox.mjs",
];
const ROOTS = [
  "mutation", "rules", "rule-tests", "semgrep", "tests/semgrep",
  "docs/ci", ".github/workflows", ".github/actions",
];
// Protect verification authority and its critical dependencies, not all scripts.
// REQUIRED already contains the core judge, release runner and toolbox.
// Mixed UI harnesses remain protected until their shared authority is separated.
const SCRIPT_AUTHORITIES = [
  // Gate orchestration, discovery and execution.
  "acceptance-deterministic.mjs", "acceptance.mjs", "acceptance/core.mjs",
  "acceptance/journeys.mjs", "acceptance/profiles/contract.mjs",
  "acceptance/profiles/live.mjs", "acceptance/test-event-reporter.mjs",
  "build-router.mjs", "check-contracts.mjs", "check-issue-refs.mjs",
  "check-pi-version.mjs", "check-pr-evidence.mjs", "duplication-audit.mjs",
  "git-hooks/pre-push", "module-tests.mjs", "resolve-test-binary.mjs",
  "run-ui-tests.py", "test-quick.mjs",
  // Evidence, merge and release authority.
  "campaign-run.mjs", "ci-report-attach-crap.mjs", "ci-report-publish.mjs",
  "ci-report.mjs", "crap-history.mjs", "crap-report.mjs", "lint-summary.mjs",
  "merge-controller.mjs", "merge-eligibility.mjs", "release.mjs",
  "routing-release-benchmark.ts", "verification-artifact-id.mjs",
  "verification-collect.mjs", "verification-fault-controls.mjs",
  "verification-plan.mjs", "verification-verdict.mjs", "verification-worker.mjs",
  // Network and secret boundaries, their oracles, and UI harness authority.
  "outbound-guard-lookup.cjs", "scan-gitleaks-pr-history.sh",
  "test-gitleaks-pr-boundaries.sh", "test-outbound-guard.cjs",
  "test-tui-server-process.py", "tui_server_process.py",
  "ui-acceptance-first-use.sh", "ui-reliability-fake-provider.sh",
  "ui-smoke-agent-tui.sh", "ui-smoke.py",
  "ui-tests/01-smoke.test.py", "ui-tests/02-probe-cancel.test.py",
  "ui-tests/03-init-cancel.test.py", "ui-tests/04-server-process.test.py",
].map((name) => `scripts/${name}`);
// Policy oracles, not all behavioral tests. New policy oracles enter via migration.
const ORACLES = `agent-governance acceptance-journeys acceptance-live acceptance-runner
ast-rule-scope check-complexity check-contracts check-issue-refs ci-report-attach-crap
ci-report-publish ci-report complexity-gate-workflow crap-report distributed-evidence-handoff
distributed-verification duplication-audit git-fixture-env isolated-package lint-summary
merge-ancestry merge-controller merge-eligibility module-discovery module-gates-execution
mutation-enrollment mutation-workflow outbound-guard-real outbound-guard-validation outbound-guard
pi-version pr-evidence pr-labels-workflow quality-gates-fault-controls receipt-fixture-stall
resolve-test-binary router-package toolbox tooling-config ui-test-discovery verification-policy
verification-verdict verification-workflow verify-release-native verify-release docs-executable
docs-links docs-guide-map`.split(/\s+/u).map((name) => `tests/${name}.test.mjs`);
const EXACT = new Set([
  ...REQUIRED, ...SCRIPT_AUTHORITIES, ...ORACLES,
  "tests/fixtures/git-env.mjs", "tests/fixtures/isolated-package.mjs",
  "tests/fixtures/outbound-guard-connect-stub.cjs",
  "tests/fixtures/ci-report/real-53-pass-1-block.json",
]);
const CONFIG_NAMES = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc",
  ".gitignore", ".gitattributes", ".gitmodules", ".npmignore", ".ignore", ".eslintignore",
  ".semgrepignore", ".gitleaksignore", ".oxfmtignore", ".prettierignore", ".editorconfig",
  "sgconfig.yml", "sgconfig.yaml", "gitleaks.toml", "zizmor.yml", "zizmor.yaml",
  "actionlint.yml", "actionlint.yaml", "action.yml", "action.yaml", "osv-scanner.toml",
  ".vale.ini", ".lychee.toml", "renovate.json", "skills-lock.json",
]);
const CONFIG_FAMILIES = [
  /^tsconfig(?:\.[^/]+)?\.json$/u,
  /^\.(?:oxlintrc|oxfmtrc|eslintrc|prettierrc|dependency-cruiser|jscpd|knip|gitleaks|zizmor|actionlint|c8rc|osv-scanner)(?:\.[^/]+)?$/u,
  /^(?:oxlint|oxfmt|eslint|prettier|stryker)\.config\.[^/]+$/u,
  /^knip(?:\.[^/]+)?$/u,
];
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const EXECUTABLE = /\.(?:[cm]?[jt]s|[jt]sx|py|sh|bash|rb|pl|ps1|fish|go|rs|java|kt|swift|c|cc|cpp|h|hpp|lua|wasm)$/iu;
// Pinned TypeScript 6.0.3 lowercases single-line pragma names and
// triple-slash XML tag names (addPragmaForMatch/extractPragmas), so
// @ts-nocheck and reference/amd tags match case-insensitively.
// @ts-ignore/@ts-expect-error stay case-sensitive: the pinned compiler
// does not suppress on case variants (verified against tsc 6.0.3).
const MARKERS = [
  /@ts-(?:ignore|expect-error)\b/u,
  /@ts-nocheck\b/iu,
  /(?:oxlint|eslint)-(?:disable|enable)(?:-next-line|-line)?\b/u,
  /\b(?:ast-grep-ignore|nosemgrep|semgrep-ignore)\b/u,
  /\b(?:istanbul|c8)\s+ignore\b/u,
  /\bstryker(?:-|\s+)(?:disable|restore|enable)\b/iu,
  /\b(?:prettier|oxfmt)-ignore(?:-start|-end)?\b/u,
  /^\/\/\/\s*<(?:reference|amd-module|amd-dependency)\b/iu,
  /\bzizmor:\s*ignore\b/u,
];

function fail(message) {
  throw new Error(message);
}

function decode(bytes) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function validPath(path) {
  return path.length > 0 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u.test(path)
    && path.split("/").every((part) => part && part !== "." && part !== "..");
}

function configName(name) {
  return CONFIG_NAMES.has(name) || CONFIG_FAMILIES.some((pattern) => pattern.test(name));
}

export function protectedPath(path) {
  const parts = path.split("/");
  if (ROOTS.some((root) => path === root || path.startsWith(`${root}/`))) return true;
  if (parts.some(configName)) return true;
  if (parts[0] === "modules" && parts.length >= 3 && parts[2] === "mutation.json") return true;
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    if (EXACT.has(prefix)) return true;
  }
  return false;
}

function regular(entry) {
  return entry?.mode === "100644" || entry?.mode === "100755";
}

function equalEntry(left, right) {
  return left?.mode === right?.mode && left?.id === right?.id;
}

function admittedSource(path, entry) {
  if (!EXECUTABLE.test(path) && entry.mode !== "100755") return true;
  const parts = path.split("/");
  if (parts.some((part) => part.startsWith("."))) return false;
  if (/\.(?:test|spec)\.[^/]+$/u.test(path)) {
    return /^(?:tests\/[^/]+\.test\.(?:ts|mjs)|tests\/integration\/.+\.test\.mjs|modules\/[^/]+\/tests\/[^/]+\.test\.(?:ts|mjs))$/u.test(path);
  }
  if (parts.length === 1) return path.endsWith(".ts");
  if (["ui", "modules"].includes(parts[0])) return path.endsWith(".ts");
  // The #566 admission contract names scripts as a known source root. Admit
  // ordinary JS/TS there; host scripts, hidden paths and unsupported
  // extensions still need an explicit owner disposition.
  if (["tests", "examples", "scripts"].includes(parts[0])) {
    return /\.(?:ts|mjs|cjs|js)$/u.test(path);
  }
  return false;
}

// Use parser token boundaries, so comment-shaped strings, regexes, JSX text
// and template contents are not interpreted as comment trivia.
export function hasDirective(text, path, deadline = Infinity, now = () => performance.now()) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length !== 0) fail("source syntax unavailable");
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  const pending = [source];
  let count = 0;
  while (pending.length > 0) {
    const node = pending.pop();
    if (++count > PARSER_NODES) fail("parser node bound exceeded");
    requireWithinDeadline(count, deadline, now);
    const children = node.getChildren(source);
    if (children.length > 0) {
      for (const child of children) pending.push(child);
      continue;
    }
    if (node.kind < ts.SyntaxKind.FirstToken || node.kind > ts.SyntaxKind.LastToken) continue;
    if (directiveTrivia(scanner, node.getFullStart(), node.getStart(source))) return true;
  }
  return false;
}

function requireWithinDeadline(count, deadline, now) {
  if ((count & 1023) !== 0) return;
  if (now() > deadline) fail("verification policy time bound exceeded");
}

function directiveTrivia(scanner, start, end) {
  scanner.setTextPos(start);
  while (scanner.getTextPos() < end) {
    const before = scanner.getTextPos();
    const kind = scanner.scan();
    const stop = scanner.getTextPos();
    if (stop > end || stop <= before) fail("invalid comment trivia");
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) {
      if (MARKERS.some((marker) => marker.test(scanner.getTokenText()))) return true;
    } else if (![ts.SyntaxKind.WhitespaceTrivia, ts.SyntaxKind.NewLineTrivia,
      ts.SyntaxKind.ShebangTrivia].includes(kind)) {
      fail("unexpected source trivia");
    }
  }
  return false;
}

function gitReader(root, deadline, now) {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
    "GIT_CONFIG"]) delete env[key];
  return (args, maxBuffer = TREE_BYTES) => {
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) fail("verification policy time bound exceeded");
    // Suppress Git diagnostics: candidate paths and content are untrusted.
    try {
      return execFileSync("git", ["--no-replace-objects", ...args], {
        cwd: root, maxBuffer, timeout: Math.min(10_000, remaining),
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
    } catch {
      fail(`Git ${args[0]} failed or exceeded its bound`);
    }
  };
}

function gitText(git, args) {
  return decode(git(args)).trim();
}

function requireCommit(git, revision) {
  if (!SHA.test(revision) || gitText(git, ["cat-file", "-t", revision]) !== "commit") {
    fail("expected an exact commit object ID");
  }
}

function parseTreeEntry(record, entries) {
  const match = /^(040000|100644|100755|120000|160000) (tree|blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/u.exec(record);
  if (!match) fail("invalid Git inventory record");
  const [, mode, type, id, path] = match;
  const expectedType = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
  if (type !== expectedType || !validPath(path) || entries.has(path)) {
    fail("invalid Git inventory entry");
  }
  entries.set(path, { mode, id });
}

function retainLeaves(entries) {
  // Directory identities change whenever a child changes. Compare leaves and
  // empty trees only, but validate the full namespace before removing parents.
  const parents = new Set();
  for (const path of entries.keys()) {
    const slash = path.lastIndexOf("/");
    if (slash < 0) continue;
    const parent = path.slice(0, slash);
    if (entries.get(parent)?.mode !== "040000") fail("invalid Git tree hierarchy");
    parents.add(parent);
  }
  for (const parent of parents) entries.delete(parent);
  return entries;
}

function inventory(git, revision) {
  requireCommit(git, revision);
  const bytes = decode(git(["ls-tree", "-r", "-t", "-z", "--full-tree", revision]));
  if (!bytes || !bytes.endsWith("\0")) fail("empty or incomplete Git inventory");
  const records = bytes.slice(0, -1).split("\0");
  if (records.length > TREE_ENTRIES) fail("Git inventory entry bound exceeded");
  const entries = new Map();
  for (const record of records) parseTreeEntry(record, entries);
  return retainLeaves(entries);
}

function policyDigest(entries) {
  const inputs = [...entries].filter(([path]) => protectedPath(path));
  inputs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

function sourceReader(git, deadline, now) {
  let total = 0;
  return (entry, path) => {
    const rawSize = gitText(git, ["cat-file", "-s", entry.id]);
    if (!/^\d+$/u.test(rawSize)) fail("invalid blob size");
    const size = Number(rawSize);
    if (!Number.isSafeInteger(size) || size > BLOB_BYTES || total + size > COMPARISON_BYTES) {
      fail("governed blob read bound exceeded");
    }
    total += size;
    const bytes = git(["cat-file", "blob", entry.id], BLOB_BYTES);
    if (bytes.length !== size) fail("incomplete source blob");
    return hasDirective(decode(bytes), path, deadline, now);
  };
}

function nonregular(entry) {
  return entry !== undefined && !regular(entry);
}

function suppressionChanged(path, previous, next, hasSuppression) {
  return [previous, next].some((entry) => entry !== undefined && hasSuppression(entry, path));
}

// Temporary owner-directed migrations for #591, #595 and #609 (under #566).
// Retire under #605. Match exact path, old/new blob and regular mode; no
// general path exemption.
const ADMITTED_TRANSITIONS = new Map([
  ["scripts/ui-smoke.py", [
    "0606d87bdc0ce074865e1cbb0caa72395ae4c109", "5a980c49a2228a78baf38e0cd0d333471bef3915",
  ]],
  ["tests/bifrost-commands.test.ts", [
    "b6811bf9a7f587010e5888b46bc99d4d7c5b0a98", "f92c83e4c93277a571ac17667599c6ad01f16c05",
  ]],
  ["tests/router-package.test.mjs", [
    "a53b91c2865157157c347e9c104d8011f379b801", "ed8ec9b076ffe2febdbe32dd49f52efd7091d4a7",
  ]],
  // #609 adds the POSIX mkfifo host utility to Knip's documented binary
  // exceptions and to its matching tooling oracle. No other content changes.
  ["knip.jsonc", [
    "11ab998019831ac3a7b3a4237a1611b1c0ac31e8", "4b95c420038c531f2dab0734894f543f5f472827",
  ]],
  ["tests/tooling-config.test.mjs", [
    "1e550c19f8fc56148c927603c21b8dcbe36a95e5", "2915fc217a6702f71224e5d20589d3e902407e73",
  ]],
]);

// #202 adds a bounded history UI scenario to the protected smoke harness.
const HISTORY_UI_TRANSITION = new Map([
  ["scripts/ui-smoke.py", ["5a980c49a2228a78baf38e0cd0d333471bef3915", "50fcae7e6c4cc056ca4a5edd334398b867e0da39"]],
]);

export function changedReason(path, previous, next, hasSuppression) {
  const transitions = [ADMITTED_TRANSITIONS.get(path), HISTORY_UI_TRANSITION.get(path)];
  if (previous?.mode === "100644" && next?.mode === "100644"
    && transitions.some(transition => transition && previous.id === transition[0] && next.id === transition[1])) return null;
  return policyChangeReason(path, previous, next, hasSuppression);
}

function policyChangeReason(path, previous, next, hasSuppression) {
  if (protectedPath(path)) return "protected-input-changed";
  if (nonregular(previous) || nonregular(next)) return "nonregular-entry";
  if (!previous && next && !admittedSource(path, next)) return "unadmitted-source-path";
  if (!SOURCE.test(path)) return null;
  if (suppressionChanged(path, previous, next, hasSuppression)) return "suppression-bearing-blob-changed";
  return null;
}

// Temporary exact #625 release transition; retire under #605 after migration.
function releaseVersionPair(before, after) {
  const pair = [
    ["package.json", "c5d9173f91aab60f3f267b34e8f280b489656279", "e993be31e6a78dc5b5394e4233e12bccbda0d882"],
    ["package-lock.json", "5ba2c7723c9010debcfb68e9e88a09cb7af780f2", "4dbcc78dfbcce14703ddc7d048a4ee87a44dfdd2"],
  ];
  return pair.every(([path, oldId, newId]) => before.get(path)?.mode === "100644"
    && before.get(path)?.id === oldId && after.get(path)?.mode === "100644"
    && after.get(path)?.id === newId);
}

function compare(git, target, candidate, deadline, now) {
  const before = inventory(git, target);
  const after = inventory(git, candidate);
  const missing = REQUIRED.find((path) => !regular(before.get(path)));
  if (missing) {
    return { target, candidate, status: "invalid",
      error: `required baseline input absent: ${missing}; rebase required` };
  }
  const hasSuppression = sourceReader(git, deadline, now);
  const findings = [];
  const admittedReleaseVersionPair = releaseVersionPair(before, after);
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const previous = before.get(path);
    const next = after.get(path);
    if (equalEntry(previous, next)) continue;
    if (admittedReleaseVersionPair && (path === "package.json" || path === "package-lock.json")) continue;
    const reason = changedReason(path, previous, next, hasSuppression);
    if (reason) findings.push({ path, reason });
  }
  return { target, candidate, policyDigest: policyDigest(before), findings,
    status: findings.length === 0 ? "passed" : "failed" };
}

function attemptComparison(git, target, candidate, deadline, now) {
  try {
    return compare(git, target, candidate, deadline, now);
  } catch {
    return { target, candidate, status: "invalid", error: "policy comparison unavailable" };
  }
}

function validateRevisions(git, { base, head, mergeBase, merge }) {
  for (const revision of [base, head, mergeBase, merge]) requireCommit(git, revision);
  if (gitText(git, ["rev-parse", "HEAD"]) !== base) fail("judge checkout is not the base");
  if (gitText(git, ["show", "-s", "--format=%P", merge]) !== `${base} ${head}`) {
    fail("proposed merge parent identity mismatch");
  }
  if (gitText(git, ["merge-base", "--all", base, head]) !== mergeBase) fail("merge-base mismatch");
}

// limits is a test-only seam (injected clock/budget for deterministic
// deadline controls); the CLI entry point never passes it.
export function checkPolicy(root, revisions, limits = {}) {
  const now = limits.now ?? (() => performance.now());
  const deadline = now() + (limits.timeMs ?? TIME_MS);
  const git = gitReader(root, deadline, now);
  validateRevisions(git, revisions);
  const { base, head, mergeBase, merge } = revisions;
  const delta = attemptComparison(git, mergeBase, head, deadline, now);
  const proposedMerge = attemptComparison(git, base, merge, deadline, now);
  const conclusion = conclude(delta, proposedMerge, now() > deadline);
  return { version: 1, ...revisions, delta, proposedMerge, ...conclusion };
}

// Never report success after the declared deadline, even when both
// comparisons passed; preserve their outcomes for evidence.
function conclude(delta, proposedMerge, expired) {
  if (expired) return { status: "failed", error: "verification policy deadline exceeded" };
  const passed = delta.status === "passed" && proposedMerge.status === "passed";
  return { status: passed ? "passed" : "failed" };
}

function run() {
  const { BASE_SHA: base, HEAD_SHA: head, MERGE_BASE: mergeBase, MERGE_SHA: merge } = process.env;
  const identity = { repository: process.env.GITHUB_REPOSITORY, run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT };
  try {
    const report = checkPolicy(process.cwd(), { base, head, mergeBase, merge });
    console.log(JSON.stringify({ ...report, ...identity }));
    process.exitCode = report.status === "passed" ? 0 : 1;
  } catch {
    console.log(JSON.stringify({ version: 1, base, head, mergeBase, merge, ...identity,
      status: "invalid", error: "verification policy identity or input unavailable" }));
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
