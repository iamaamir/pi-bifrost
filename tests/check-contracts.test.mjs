import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const checkerPath = join(repoRoot, "scripts", "check-contracts.mjs");
const checkerSource = readFileSync(checkerPath, "utf8");
const roots = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture({ index, debug = "export const debug = true;\n" }) {
  const root = mkdtempSync(join(tmpdir(), "bifrost-contract-check-"));
  roots.push(root);
  writeFileSync(join(root, "index.ts"), index);
  writeFileSync(join(root, "debug.ts"), debug);
  return root;
}

function runChecker(cwd, script = checkerPath) {
  try {
    const stdout = execFileSync(process.execPath, [script], { cwd, encoding: "utf8" });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return { status: error.status, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

const readPatternsBlock = /const readPatterns = \[[\s\S]*?\n\];/u;
const dotOnly = "const readPatterns = [/process\\.env\\.(PI_SUBAGENT_[A-Z0-9_]+)/g];";
const partialBracket = "const readPatterns = [/process\\.env\\[[\"'](PI_SUBAGENT_[A-Z0-9_]+)/g];";

function mutate(anchor, replacement) {
  assert.equal(readPatternsBlock.test(checkerSource), true, "readPatterns fault anchor must exist");
  const source = checkerSource.replace(readPatternsBlock, replacement);
  assert.notEqual(source, checkerSource, `mutant ${anchor} must differ from the shipped checker`);
  return source;
}

function runMutant(source, cwd) {
  const mutant = join(cwd, `mutant-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(mutant, source);
  return runChecker(cwd, mutant);
}

describe("contract checker literal reads", () => {
  it("accepts a dot-notation producer read", () => {
    const root = fixture({ index: 'if (process.env.PI_SUBAGENT_CHILD === "1") run();\n' });
    const result = runChecker(root);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Subagent environment contract OK: PI_SUBAGENT_CHILD/u);
  });

  it("accepts a double-quoted bracket producer read", () => {
    const root = fixture({ index: 'if (process.env["PI_SUBAGENT_CHILD"] === "1") run();\n' });
    const result = runChecker(root);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /PI_SUBAGENT_CHILD/u);
  });

  it("accepts a single-quoted, whitespace-padded bracket producer read", () => {
    const root = fixture({ index: "if (process.env[ 'PI_SUBAGENT_CHILD' ] === \"1\") run();\n" });
    assert.equal(runChecker(root).status, 0);
  });

  it("accepts mixed forms across both contract sources", () => {
    const root = fixture({
      index: 'const a = process.env.PI_SUBAGENT_CHILD;\nconst b = process.env["PI_SUBAGENT_CHILD"];\n',
      debug: "const c = process.env['PI_SUBAGENT_CHILD'];\n",
    });
    assert.equal(runChecker(root).status, 0);
  });

  it("rejects an unsupported name read by dot notation", () => {
    const root = fixture({
      index: 'process.env.PI_SUBAGENT_CHILD === "1";\nprocess.env.PI_SUBAGENT_RUN_ID;\n',
    });
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /index\.ts: unsupported subagent environment contract/u);
    assert.match(result.stderr, /PI_SUBAGENT_RUN_ID/u);
  });

  it("rejects an unsupported name read by double-quoted bracket notation", () => {
    const root = fixture({
      index: 'process.env["PI_SUBAGENT_CHILD"] === "1";\nprocess.env["PI_SUBAGENT_CHILD_AGENT"];\n',
    });
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /index\.ts: unsupported subagent environment contract/u);
    assert.match(result.stderr, /PI_SUBAGENT_CHILD_AGENT/u);
  });

  it("rejects an unsupported name read by single-quoted bracket notation", () => {
    const root = fixture({
      index: "process.env['PI_SUBAGENT_CHILD'] === '1';\nprocess.env['PI_SUBAGENT_PARENT_DEPTH'];\n",
      debug: "process.env['PI_SUBAGENT_EXTRA'];\n",
    });
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /debug\.ts: unsupported subagent environment contract/u);
    assert.match(result.stderr, /PI_SUBAGENT_EXTRA/u);
  });

  it("fails when no producer read exists in any supported form", () => {
    const root = fixture({ index: "export const start = () => process.env.HOME;\n" });
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No PI_SUBAGENT_CHILD producer contract read found/u);
  });

  it("does not treat partial or computed bracket text as a producer read", () => {
    const root = fixture({
      index: [
        'const suffix = "_CHILD";',
        'process.env["PI_SUBAGENT_CHILD" + suffix];',
        'process.env["PI_SUBAGENT_CHILD];',
        "process.env['PI_SUBAGENT_CHILD;",
        "process.env.PI_SUBAGENT_;\n",
      ].join("\n"),
    });
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No PI_SUBAGENT_CHILD producer contract read found/u);
  });

  it("keeps the repository sources passing", () => {
    const result = runChecker(repoRoot);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /PI_SUBAGENT_CHILD/u);
  });
});

describe("contract checker fault sensitivity", () => {
  it("fails a bracket producer read when only dot notation is recognized", () => {
    const root = fixture({ index: 'if (process.env["PI_SUBAGENT_CHILD"] === "1") run();\n' });
    assert.equal(runChecker(root).status, 0);
    assert.equal(runMutant(mutate("dot-only", dotOnly), root).status, 1);
  });

  it("accepts a partial-prefix match when the bracket pattern is weakened", () => {
    const root = fixture({ index: "process.env['PI_SUBAGENT_CHILD;\n" });
    assert.equal(runChecker(root).status, 1);
    assert.equal(runMutant(mutate("partial-prefix", partialBracket), root).status, 0);
  });
});
