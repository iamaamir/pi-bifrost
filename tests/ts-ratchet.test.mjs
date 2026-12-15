// Boundary tests for the TypeScript strict-profile ratchet (#594).
// Fixture expectations are declared here independently of the matcher;
// mutation controls prove each guard is load-bearing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { matchPair, DEFAULT_LIMITS } from "../scripts/ts-ratchet/matcher.mjs";
import { collectDiagnostics, compareRevisions, workerContainerArgs, normalizeWorkerPaths, WORKER_IMAGE } from "../scripts/check-ts-ratchet.mjs";
import { fixtureGitEnv } from "./fixtures/git-env.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "check-ts-ratchet.mjs");

const FIXTURE_TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext",
    strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true,
  },
  include: ["*.ts"],
});
const FIXTURE_STRICT = JSON.stringify({
  extends: "./tsconfig.json", compilerOptions: {},
  include: ["*.ts"], exclude: ["node_modules"],
});
const FIXTURE_PACKAGE = JSON.stringify({ type: "module" });

function writeTree(root, files) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "tsconfig.json"), FIXTURE_TSCONFIG);
  fs.writeFileSync(path.join(root, "tsconfig.strict.json"), FIXTURE_STRICT);
  fs.writeFileSync(path.join(root, "package.json"), FIXTURE_PACKAGE);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
}

function fixturePair(t, name, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bifrost-ts-ratchet-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseRoot = path.join(dir, "base");
  const candRoot = path.join(dir, "cand");
  writeTree(baseRoot, files.base);
  writeTree(candRoot, files.cand);
  return { baseRoot, candRoot };
}

// --- Qualified matcher fixtures (from 7676460133, expectations unchanged) ---

const FIXTURES = [
  ["F01-unchanged-debt",
    { base: { "a.ts": 'export const value: number = "not a number";\n' }, cand: { "a.ts": 'export const value: number = "not a number";\n' } },
    { matched: 1, new: 0, removed: 0 }],
  ["F02-inserted-line-above-unique-site",
    { base: { "a.ts": '// header\nexport const value: number = "x";\n' }, cand: { "a.ts": '// inserted above\nexport const value: number = "x";\n' } },
    { matched: 1, new: 0, removed: 0 }],
  ["F03-fix-only",
    { base: { "a.ts": '// header\nexport const value: number = "x";\n' }, cand: { "a.ts": '// header\nexport const value: number = 1;\n' } },
    { matched: 0, new: 0, removed: 1 }],
  ["F04-repeated-identical-sites",
    {
      base: { "a.ts": '{ const filler = 1; }\n{ const filler = 1; }\n{ const v: number = "x"; }\n{ const filler = 1; }\n{ const filler = 1; }\n{ const filler = 1; }\n{ const v: number = "x"; }\n{ const filler = 1; }\n{ const filler = 1; }\n{ const filler = 1; }\n' },
      cand: { "a.ts": '{ const filler = 1; }\n{ const filler = 1; }\n{ const v: number = 1; }\n{ const filler = 1; }\n{ const filler = 1; }\n{ const filler = 1; }\n{ const v: number = "x"; }\n{ const filler = 1; }\n{ const filler = 1; }\n{ const filler = 1; }\n' },
    },
    { matched: 0, new: 1, removed: 2 }],
  ["F05-same-count-fix-and-add",
    { base: { "a.ts": 'const first: number = "x";\nconst filler = 1;\n' }, cand: { "a.ts": 'const first: number = 1;\nconst filler = 1;\nconst second: number = "x";\n' } },
    { matched: 0, new: 1, removed: 1 }],
  ["F06-copy",
    { base: { "a.ts": '{ const v: number = "x"; }\n' }, cand: { "a.ts": '{ const v: number = "x"; }\n{ const w: number = "x"; }\n' } },
    { matched: 1, new: 1, removed: 0 }],
  ["F07-changed-span-context",
    { base: { "a.ts": 'const v: number = "x";\n' }, cand: { "a.ts": 'const v: boolean = "x";\n' } },
    { matched: 0, new: 1, removed: 1 }],
  ["F10-unicode",
    { base: { "a.ts": '// ok\nexport const value: number = "x";\n' }, cand: { "a.ts": `// ${"😀".repeat(20)}\nexport const value: number = "x";\n` } },
    { matched: 1, new: 0, removed: 0 }],
  ["F11-changed-related-location-same-file",
    { base: { "a.ts": 'interface Shape { size: number }\nexport const s: Shape = { size: "big" };\n' }, cand: { "a.ts": 'interface Shape {\n  size: number;\n}\nexport const s: Shape = { size: "big" };\n' } },
    { matched: 0, new: 1, removed: 1 }, { requireRelated: true }],
  ["F12-moved-related-location-cross-file",
    {
      base: { "types.ts": "export interface Shape {\n  size: number;\n}\n", "use.ts": 'import type { Shape } from "./types.ts";\nexport const s: Shape = { size: "big" };\n' },
      cand: { "types.ts": "export interface Shape {\n  readonly size: number;\n}\n", "use.ts": 'import type { Shape } from "./types.ts";\nexport const s: Shape = { size: "big" };\n' },
    },
    { matched: 0, new: 1, removed: 1 }, { requireCrossFileRelated: true }],
  ["F13-upstream-message-drift",
    {
      base: { "types.ts": 'export function status(): string { return "ok"; }\n', "use.ts": 'import { status } from "./types.ts";\nexport const n: number = status();\n' },
      cand: { "types.ts": 'export function status(): string | number { return "ok"; }\n', "use.ts": 'import { status } from "./types.ts";\nexport const n: number = status();\n' },
    },
    { matched: 0, new: 1, removed: 1 }, { expectPayloadDrift: true }],
  ["F14-upstream-neutral-type-change",
    {
      base: { "types.ts": "export interface Config { a: string; }\nexport type Unused = string;\n", "use.ts": 'import type { Config } from "./types.ts";\nexport const c: Config = { a: 1 };\n' },
      cand: { "types.ts": "export interface Config { a: string; }\nexport type Unused = string | number;\n", "use.ts": 'import type { Config } from "./types.ts";\nexport const c: Config = { a: 1 };\n' },
    },
    { matched: 1, new: 0, removed: 0 }],
];

for (const [name, files, expected, opts = {}] of FIXTURES) {
  test(`matcher ${name}`, (t) => {
    const { baseRoot, candRoot } = fixturePair(t, name, files);
    const baseRecords = collectDiagnostics(baseRoot).records;
    const candRecords = collectDiagnostics(candRoot).records;
    if (opts.requireRelated) assert.ok(baseRecords.some((r) => r.related.length > 0), "expected a related location");
    if (opts.requireCrossFileRelated) {
      assert.ok(baseRecords.some((r) => r.related.some((x) => x.file !== r.file)), "expected a cross-file related location");
    }
    if (opts.expectPayloadDrift) {
      assert.notEqual(
        baseRecords.map((r) => r.message).join("\n"),
        candRecords.map((r) => r.message).join("\n"),
        "messages must drift",
      );
    }
    const actual = matchPair({ baseRecords, candRecords, baseRoot, candRoot });
    assert.deepEqual({ matched: actual.matched, new: actual.new, removed: actual.removed }, expected);
    assert.deepEqual(actual.identity, { baselineIsMatchedPlusRemoved: true, candidateIsMatchedPlusNew: true });
  });
}

test("matcher F09 multiline span maps through inserted line", (t) => {
  const files = {
    base: { "a.ts": 'declare function union(value: { alpha: string } | { beta: number }): void;\nunion({\n  alpha: 1,\n  beta: 2,\n});\n' },
    cand: { "a.ts": '// inserted above\ndeclare function union(value: { alpha: string } | { beta: number }): void;\nunion({\n  alpha: 1,\n  beta: 2,\n});\n' },
  };
  const { baseRoot, candRoot } = fixturePair(t, "F09", files);
  const baseRecords = collectDiagnostics(baseRoot).records;
  const multi = baseRecords.find((r) => {
    if (!r.file || r.length === 0) return false;
    const source = files.base[r.file];
    return source.slice(0, r.start + r.length).split("\n").length > source.slice(0, r.start).split("\n").length;
  });
  assert.ok(multi, "expected a multiline diagnostic");
  const actual = matchPair({ baseRecords, candRecords: collectDiagnostics(candRoot).records, baseRoot, candRoot });
  assert.deepEqual({ matched: actual.matched, new: actual.new, removed: actual.removed }, { matched: 1, new: 0, removed: 0 });
});

test("matcher F08 zero-width span and F15 multiplicity (synthetic spans over real source)", (t) => {
  const text = "export const anchorValue = 1;\nexport const other = 2;\n";
  const { baseRoot, candRoot } = fixturePair(t, "synthetic", { base: { "a.ts": text }, cand: { "a.ts": text } });
  const start = text.indexOf("anchorValue") + 3;
  const zero = { tool: "tsc", code: 9999, category: "Error", message: "zero-width probe", file: "a.ts", start, length: 0, related: [] };
  const zeroResult = matchPair({ baseRecords: [zero], candRecords: [{ ...zero }], baseRoot, candRoot });
  assert.deepEqual({ matched: zeroResult.matched, new: zeroResult.new, removed: zeroResult.removed }, { matched: 1, new: 0, removed: 0 });
  const dup = matchPair({ baseRecords: [zero], candRecords: [zero, { ...zero }], baseRoot, candRoot });
  assert.deepEqual({ matched: dup.matched, new: dup.new, removed: dup.removed }, { matched: 1, new: 1, removed: 0 });
});

// Mutation controls: disabling each guard must produce the wrong outcome.
test("matcher mutation controls C1-C4 break the expected outcome", (t) => {
  const run = (files, flags) => {
    const { baseRoot, candRoot } = fixturePair(t, "control", files);
    return matchPair({
      baseRecords: collectDiagnostics(baseRoot).records,
      candRecords: collectDiagnostics(candRoot).records,
      baseRoot, candRoot, ...flags,
    });
  };
  const byName = Object.fromEntries(FIXTURES.map(([name, files]) => [name, files]));
  const c1 = run(byName["F04-repeated-identical-sites"], { noAnchor: true });
  assert.deepEqual({ matched: c1.matched, new: c1.new, removed: c1.removed }, { matched: 1, new: 0, removed: 1 });
  const c2base = byName["F01-unchanged-debt"];
  const pair = fixturePair(t, "C2", c2base);
  const rec = collectDiagnostics(pair.baseRoot).records[0];
  const c2 = matchPair({ baseRecords: [rec], candRecords: [rec, { ...rec }], baseRoot: pair.baseRoot, candRoot: pair.candRoot, noConsume: true });
  assert.equal(c2.matched, 2);
  assert.equal(c2.removed, -1); // matched exceeds the single baseline occurrence: consumption is load-bearing
  const c3 = run(byName["F13-upstream-message-drift"], { noPayload: true });
  assert.deepEqual({ matched: c3.matched, new: c3.new, removed: c3.removed }, { matched: 1, new: 0, removed: 0 });
  const c4 = run(byName["F10-unicode"], { mode: "bytes" });
  assert.deepEqual({ matched: c4.matched, new: c4.new, removed: c4.removed }, { matched: 0, new: 1, removed: 1 });
});

// --- Structural bound controls (below-cap accepted, above-cap rejected) ---

test("matcher bounds fail closed above each cap", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bifrost-ts-bounds-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = (start, length, extra = {}) => ({
    tool: "tsc", code: 4242, category: "Error", message: "bound probe", file: "a.ts", start, length, related: [], ...extra,
  });
  const writePair = (name, baseText, candText) => {
    const roots = {};
    for (const [side, text] of [["base", baseText], ["cand", candText]]) {
      const root = path.join(dir, name, side);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, "a.ts"), text);
      roots[side] = root;
    }
    return roots;
  };
  const outcome = (actual) => ({ matched: actual.matched, new: actual.new, removed: actual.removed });
  const limit = (extra) => ({ ...DEFAULT_LIMITS, ...extra });

  // diff edits
  {
    const lines = (changed) => Array.from({ length: 20 }, (_, i) =>
      i === 10 ? "export const targetValue = 1;" : `const pad${String(i).padStart(2, "0")} = ${i < changed ? "2" : "0"};`).join("\n") + "\n";
    const baseText = lines(0);
    const start = baseText.indexOf("targetValue");
    const pos = writePair("edits-pos", baseText, lines(5));
    const neg = writePair("edits-neg", baseText, lines(15));
    assert.deepEqual(outcome(matchPair({ baseRecords: [record(start, 11)], candRecords: [record(start, 11)], ...pos, baseRoot: pos.base, candRoot: pos.cand, limits: limit({ maxEdits: 10 }) })), { matched: 1, new: 0, removed: 0 });
    assert.deepEqual(outcome(matchPair({ baseRecords: [record(start, 11)], candRecords: [record(start, 11)], ...neg, baseRoot: neg.base, candRoot: neg.cand, limits: limit({ maxEdits: 10 }) })), { matched: 0, new: 1, removed: 1 });
  }
  // file bytes
  {
    const small = Array.from({ length: 100 }, (_, i) => `const v${i} = ${i};`).join("\n") + "\nexport const targetValue = 1;\n";
    const big = Array.from({ length: 4000 }, (_, i) => `const padding${i} = ${i};`).join("\n") + "\nexport const targetValue = 1;\n";
    const pos = writePair("bytes-pos", small, small.replace("const v0 = 0;", "const v0 = 9;"));
    const neg = writePair("bytes-neg", big, big.replace("const padding0 = 0;", "const padding0 = 9;"));
    assert.equal(matchPair({ baseRecords: [record(small.indexOf("targetValue"), 11)], candRecords: [record(small.indexOf("targetValue"), 11)], baseRoot: pos.base, candRoot: pos.cand, limits: limit({ maxFileBytes: 65536 }) }).matched, 1);
    assert.equal(matchPair({ baseRecords: [record(big.indexOf("targetValue"), 11)], candRecords: [record(big.indexOf("targetValue"), 11)], baseRoot: neg.base, candRoot: neg.cand, limits: limit({ maxFileBytes: 65536 }) }).new, 1);
  }
  // records cap is fatal, not a pass
  {
    const text = "export const targetValue = 1;\n";
    const roots = writePair("records", text, "// inserted\n" + text);
    const start = text.indexOf("targetValue");
    const actual = matchPair({
      baseRecords: Array.from({ length: 5 }, () => record(start, 11)),
      candRecords: Array.from({ length: 11 }, () => record(start + 12, 11)),
      baseRoot: roots.base, candRoot: roots.cand, limits: limit({ maxRecords: 10 }),
    });
    assert.equal(actual.fatal, "record-cap");
  }
  // related cap counted new
  {
    const text = "export const targetValue = 1;\n";
    const roots = writePair("related", text, "// inserted\n" + text);
    const start = text.indexOf("targetValue");
    const many = (n, at) => Array.from({ length: n }, (_, i) => ({ code: 1, category: "Error", message: `r${i}`, file: "a.ts", start: at, length: 0 }));
    const okResult = matchPair({ baseRecords: [record(start, 11, { related: many(2, start) })], candRecords: [record(start + 12, 11, { related: many(2, start + 12) })], baseRoot: roots.base, candRoot: roots.cand });
    assert.equal(okResult.matched, 1);
    const badResult = matchPair({ baseRecords: [record(start, 11, { related: many(100, start) })], candRecords: [record(start + 12, 11, { related: many(100, start + 12) })], baseRoot: roots.base, candRoot: roots.cand });
    assert.equal(badResult.new, 1);
    assert.equal(badResult.newReasons["related-cap"], 1);
  }
});

test("collector fails closed without a strict profile or with config errors", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bifrost-ts-collect-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a.ts"), "export const value = 1;\n");
  assert.throws(() => collectDiagnostics(dir), /tsconfig\.strict\.json/);
  fs.writeFileSync(path.join(dir, "tsconfig.strict.json"), "{ not json ");
  assert.throws(() => collectDiagnostics(dir));
});

// --- Git-boundary CLI tests ---

function gitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bifrost-ts-git-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...fixtureGitEnv(),
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
  };
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  const commit = (message) => {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  write("tsconfig.json", FIXTURE_TSCONFIG);
  write("tsconfig.strict.json", FIXTURE_STRICT);
  write("package.json", FIXTURE_PACKAGE);
  return { dir, git, write, commit, env };
}

let dockerCache;
function dockerAvailable() {
  if (dockerCache === undefined) {
    const info = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 10_000 });
    if (info.status !== 0) {
      dockerCache = false;
    } else {
      const present = spawnSync("docker", ["image", "inspect", WORKER_IMAGE], { encoding: "utf8", timeout: 10_000 });
      dockerCache = present.status === 0
        || spawnSync("docker", ["pull", WORKER_IMAGE], { encoding: "utf8", timeout: 300_000 }).status === 0;
    }
  }
  return dockerCache;
}
function requireDocker(t) {
  if (!dockerAvailable()) {
    t.skip("docker unavailable: containerized ratchet cannot run");
    return false;
  }
  return true;
}
function survivingWorkers() {
  const r = spawnSync("docker", ["ps", "-aq", "--filter", "name=bifrost-ts-"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "unknown";
}

test("ratchet passes unchanged debt and fails same-count replacement", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit } = gitRepo(t);
  write("a.ts", 'export const value: number = "x";\n');
  const base = commit("base");
  write("b.ts", "export const other = 1;\n");
  const same = commit("unrelated");
  const pass = compareRevisions(dir, base, same);
  assert.equal(pass.status, "passed");
  assert.equal(pass.pair.matched, 1);
  assert.equal(pass.target.revision, base);
  assert.equal(pass.candidate.revision, same);
  assert.match(pass.profile.digest, /^[a-f0-9]{64}$/);

  write("a.ts", "export const value: number = 1;\nexport const added: number = \"x\";\n");
  const replaced = commit("replace debt");
  const fail = compareRevisions(dir, base, replaced);
  assert.equal(fail.status, "failed");
  assert.deepEqual(
    { matched: fail.pair.matched, new: fail.pair.new, removed: fail.pair.removed },
    { matched: 0, new: 1, removed: 1 },
  );
});

test("related-location diagnostics survive the container boundary", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit } = gitRepo(t);
  write("a.ts", 'interface Shape { size: number }\nexport const s: Shape = { size: "big" };\n');
  const base = commit("base with related debt");
  write("b.ts", "export const other = 1;\n");
  const cand = commit("unrelated");
  const result = compareRevisions(dir, base, cand);
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.ok(result.pair.matched >= 1);
  assert.equal(result.pair.new, 0);
  assert.ok(result.workers.every((w) => typeof w.memoryPeakBytes === "number" && w.memoryPeakBytes > 0));
});

test("candidate config manipulation cannot shrink strict scope", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  // Candidate weakens both configs and adds debt the weakened config would hide.
  write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: false }, include: [] }));
  write("tsconfig.strict.json", JSON.stringify({ compilerOptions: {}, include: [] }));
  write("a.ts", 'export const value: number = "x";\n');
  const cand = commit("manipulate");
  const result = compareRevisions(dir, base, cand);
  assert.equal(result.status, "failed");
  assert.equal(result.pair.new, 1);
});

test("divergent base resurrection fails the proposed-merge pair while delta passes", (t) => {
  if (!requireDocker(t)) return;
  const { dir, git, write, commit } = gitRepo(t);
  write("types.ts", 'export function status(): string { return "ok"; }\n');
  write("use.ts", 'import { status } from "./types.ts";\nexport const n: number = status();\n');
  const mergeBase = commit("merge-base");

  git("checkout", "-qb", "head-branch");
  write("use.ts", 'import { status } from "./types.ts";\nexport const n: string = status();\n');
  const head = commit("fix debt");

  git("checkout", "-q", "main");
  write("types.ts", 'export function status(): string | number { return "ok"; }\n');
  const base = commit("diverge upstream type");

  git("merge", "-q", "--no-edit", "head-branch");
  const merge = git("rev-parse", "HEAD");

  const delta = compareRevisions(dir, mergeBase, head);
  assert.equal(delta.status, "passed", JSON.stringify(delta));
  const proposed = compareRevisions(dir, base, merge);
  assert.equal(proposed.status, "failed", JSON.stringify(proposed));
  assert.ok(proposed.pair.new >= 1);
});

test("syntax error in candidate is new debt, never a silent pass", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  write("broken.ts", "export const broken: number = ;\n");
  const cand = commit("break syntax");
  const result = compareRevisions(dir, base, cand);
  assert.equal(result.status, "failed");
  assert.ok(result.pair.new >= 1);
});

test("CLI prints one JSON receipt and maps status to exit code", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit, env } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  write("a.ts", 'export const value: number = "x";\n');
  const cand = commit("add debt");
  const run = spawnSync(process.execPath, [SCRIPT, "--target", base, "--candidate", cand, "--repo", dir], { encoding: "utf8", env });
  assert.equal(run.status, 1, run.stderr);
  const receipt = JSON.parse(run.stdout);
  assert.equal(receipt.check, "ts-ratchet");
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.pair.new, 1);

  const missing = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env, cwd: dir });
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stdout).status, "invalid");
});

// --- Unsafe tree entries: rejected before extraction, overlay cannot escape ---

test("candidate symlink at the profile path is rejected and cannot redirect the overlay", (t) => {
  if (!requireDocker(t)) return;
  const { dir, git, write, commit } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  const sentinel = path.join(path.dirname(dir), `sentinel-${path.basename(dir)}.txt`);
  fs.writeFileSync(sentinel, "do-not-touch");
  t.after(() => fs.rmSync(sentinel, { force: true }));
  fs.rmSync(path.join(dir, "tsconfig.strict.json"));
  fs.symlinkSync(sentinel, path.join(dir, "tsconfig.strict.json"));
  const cand = commit("symlink profile");
  const result = compareRevisions(dir, base, cand);
  assert.equal(result.status, "invalid");
  assert.equal(fs.readFileSync(sentinel, "utf8"), "do-not-touch");
  void git;
});

test("candidate symlink source and gitlink entries are rejected", (t) => {
  if (!requireDocker(t)) return;
  const { dir, git, write, commit } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  fs.symlinkSync("/etc/hostname", path.join(dir, "linked.ts"));
  const linked = commit("symlink source");
  assert.equal(compareRevisions(dir, base, linked).status, "invalid");

  fs.rmSync(path.join(dir, "linked.ts"));
  git("update-index", "--add", "--cacheinfo", `160000,${base},submodule`);
  git("commit", "-qm", "gitlink");
  const gitlinked = git("rev-parse", "HEAD");
  assert.equal(compareRevisions(dir, base, gitlinked).status, "invalid");
});

test("candidate tree carrying node_modules is rejected before extraction", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  write("node_modules/evil.ts", "export const evil = 1;\n");
  const cand = commit("vendored deps");
  assert.equal(compareRevisions(dir, base, cand).status, "invalid");
});

// --- Container worker bounds ---

test("worker path normalization makes both sides comparable", () => {
  const records = [{
    code: 7016, category: "Error", message: "in '/work/cand/scripts/x.mjs' and '/work/base/scripts/x.mjs'",
    file: "a.ts", start: 1, length: 2,
    related: [{ code: 1, category: "Message", message: "see '/work/cand/a.ts'", file: "a.ts", start: 0, length: 0 }],
  }];
  const [normalized] = normalizeWorkerPaths(records);
  assert.equal(normalized.message, "in '<ROOT>/scripts/x.mjs' and '<ROOT>/scripts/x.mjs'");
  assert.equal(normalized.related[0].message, "see '<ROOT>/a.ts'");
  assert.equal(records[0].message.includes("/work/cand"), true); // inputs not mutated
});

test("worker container spec is networkless, read-only, unprivileged and bounded", () => {
  const args = workerContainerArgs({
    name: "bifrost-ts-test",
    judgeRoot: "/judge",
    baseTree: "/work/base",
    candTree: "/work/cand",
    side: "/work/cand",
    memory: "4g",
  });
  const joined = args.join(" ");
  assert.match(joined, /--network none/);
  assert.match(joined, /--read-only/);
  assert.match(joined, /--user 65534:65534/);
  assert.match(joined, /--memory 4g/);
  assert.match(joined, /--pids-limit \d+/);
  assert.match(joined, /\/judge:ro/);
  assert.match(joined, /\/work\/cand:ro/);
  assert.match(joined, /collect-worker\.mjs/);
  assert.doesNotMatch(joined, /--privileged|--network host/u);
  const mounts = args.flatMap((arg, i) => (arg === "-v" ? [args[i + 1]] : []));
  assert.equal(mounts.length, 5);
  assert.ok(mounts.every((mount) => mount.endsWith(":ro")), mounts.join(" "));
});

test("pair deadline kills the worker container and leaves no survivors", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  write("b.ts", "export const other = 2;\n");
  const cand = commit("candidate");
  const result = compareRevisions(dir, base, cand, { timeMs: 30 });
  assert.equal(result.status, "invalid");
  assert.equal(survivingWorkers(), "");
});

test("trusted workflow activates both ratchet pairs with the pinned worker image", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/complexity-gate.yml"), "utf8");
  assert.ok(workflow.includes(`docker pull "${WORKER_IMAGE}"`), "workflow pulls the judge-pinned image");
  assert.match(workflow, /check-ts-ratchet\.mjs --target "\$MERGE_BASE" --candidate "\$HEAD_SHA"/u);
  assert.match(workflow, /check-ts-ratchet\.mjs --target "\$BASE_SHA" --candidate "\$MERGE_SHA"/u);
  assert.match(workflow, /ts-delta\.json/u);
  assert.match(workflow, /ts-merge\.json/u);
  assert.match(workflow, /profile\?\.digest/u);
  assert.match(workflow, /pair\.identity\?\.baselineIsMatchedPlusRemoved === true/u);
});

test("worker memory cap failure is invalid, never a pass", (t) => {
  if (!requireDocker(t)) return;
  const { dir, write, commit } = gitRepo(t);
  write("a.ts", "export const value = 1;\n");
  const base = commit("base");
  write("b.ts", "export const other = 2;\n");
  const cand = commit("candidate");
  const result = compareRevisions(dir, base, cand, { containerMemory: "32m" });
  assert.equal(result.status, "invalid");
  assert.equal(survivingWorkers(), "");
});
