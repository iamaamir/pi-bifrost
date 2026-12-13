import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { fixtureGitEnv } from "./fixtures/git-env.mjs";
import { checkPolicy, hasDirective, protectedPath } from "../scripts/check-verification-policy.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-verification-policy.mjs", import.meta.url));
const REQUIRED = [
  "package.json", "package-lock.json", "tsconfig.json", "tsconfig.router-build.json",
  ".oxlintrc.json", "sgconfig.yml", ".dependency-cruiser.cjs", "knip.jsonc",
  ".jscpd.json", ".gitleaks.toml", ".semgrepignore", ".github/CODEOWNERS",
  ".github/workflows/complexity-gate.yml", ".github/workflows/static-analysis.yml",
  ".github/workflows/verification.yml", "scripts/check-complexity.mjs",
  "scripts/check-verification-policy.mjs", "tests/verification-policy.test.mjs",
  "scripts/verify-release.mjs", "scripts/toolbox.mjs",
];
const NEGATIVE = "// @ts-expect-error intentional negative fixture\nconst x: number = 'x';\n";

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), "verification-policy-"));
  const env = { ...fixtureGitEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (...args) => execFileSync("git", args, { cwd: root, env,
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
  const put = (path, content) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    for (const path of REQUIRED) put(path, path === "package.json" ? '{"name":"fixture","private":true}\n' : "fixture\n");
    put("router.ts", "export const x = 1;\n");
    put("tests/negative.test.ts", NEGATIVE);
    put("tests/lint-scope.test.ts", "/* eslint-disable */\nconst x=1;\n/* eslint-enable */\nconst y=2;\n");
    put("rules/base.yml", "rule fixture\n");
    put("modules/affinity/mutation.json", '{"targets":[{"file":"mode.ts"}]}\n');
    const base = commit();
    const reset = () => { git("checkout", "-q", "--detach", base); git("clean", "-fdq"); };
    const proposed = (head, tree = git("rev-parse", `${head}^{tree}`)) => {
      const merge = git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge fixture");
      reset();
      return { base, head, mergeBase: base, merge };
    };
    run({ root, git, put, commit, reset, proposed, base, env });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function checkChange(change, expected) {
  fixture(({ root, git, put, commit, proposed }) => {
    change({ root, git, put });
    const report = checkPolicy(root, proposed(commit()));
    const status = expected.length ? "failed" : "passed";
    assert.equal(report.status, status);
    for (const result of [report.delta, report.proposedMerge]) {
      assert.equal(result.status, status);
      assert.deepEqual(result.findings.map(({ path }) => path), expected);
      assert.match(result.policyDigest, /^[a-f0-9]{64}$/u);
    }
  });
}

for (const path of [".oxlintrc.json", "nested/.oxlintrc.jsonc", "sub/oxlint.config.ts",
  "sub/tsconfig.alt.json", "sub/.npmrc", "package-lock.json", "scripts/helper.mjs",
  "rules/new.yml", "rule-tests/new.yml", "semgrep/new.yml", "tests/semgrep/new.js",
  "docs/ci/integration-shard-weights.json", ".github/actions/new/action.yml",
  "nested/action.yaml", ".github/workflows/new.yml", "nested/.semgrepignore",
  "nested/.gitignore", ".gitleaksignore", ".oxfmtrc.json", "modules/affinity/mutation.json",
  "modules/new/mutation.json", "tests/check-contracts.test.mjs",
  "tests/distributed-verification.test.mjs", "tests/router-package.test.mjs",
  "tests/agent-governance.test.mjs", "tests/fixtures/isolated-package.mjs",
  "nested/.oxlintrc.json/replacement", "tests/check-contracts.test.mjs/replacement",
  "renovate.json", "skills-lock.json"]) {
  test(`protected input: ${path}`, () => {
    assert.equal(protectedPath(path), true);
    checkChange(({ put }) => put(path, "changed policy\n"), [path]);
  });
}

test("mutation descriptor deletion requires migration", () => {
  checkChange(({ root }) => rmSync(join(root, "modules/affinity/mutation.json")),
    ["modules/affinity/mutation.json"]);
});

test("normal source and ordinary test additions remain admitted", () => {
  checkChange(({ put }) => {
    put("router.ts", "export const x = 2;\n");
    put("modules/new/tests/ordinary.test.mjs", "export const x = 1;\n");
    put("tests/new.test.ts", "export const x = 1;\n");
    put("README.md", "normal docs\n");
  }, []);
});

test("unadmitted source and misplaced test are rejected", () => {
  checkChange(({ put }) => {
    put("outside/run.ts", "export const x = 1;\n");
    put("modules/new/deep/ordinary.test.ts", "export const x = 1;\n");
  }, ["modules/new/deep/ordinary.test.ts", "outside/run.ts"]);
});

for (const marker of ["// @ts-ignore", "// @ts-nocheck", "// @ts-expect-error deliberate",
  "/* eslint-disable */", "// oxlint-disable-next-line no-debugger",
  "// ast-grep-ignore", "// nosemgrep: no-eval", "/* istanbul ignore next */",
  "/* c8 ignore next */", "// Stryker disable all", "// prettier-ignore",
  "// oxfmt-ignore", '/// <reference types="node" />']) {
  test(`suppression addition: ${marker}`, () => {
    checkChange(({ put }) => put("router.ts", `${marker}\nexport const x = 2;\n`), ["router.ts"]);
  });
}

test("existing suppression relocation, scope change and deletion require migration", () => {
  checkChange(({ put }) => put("tests/negative.test.ts", `\n${NEGATIVE}`), ["tests/negative.test.ts"]);
  checkChange(({ put }) => put("tests/negative.test.ts", NEGATIVE.replace("'x'", "'y'")), ["tests/negative.test.ts"]);
  checkChange(({ root }) => rmSync(join(root, "tests/negative.test.ts")), ["tests/negative.test.ts"]);
});

test("literal strings, regex, JSX and template text are not directives", () => {
  const source = 'const s = "// @ts-ignore"; const r = /\\/\\/ eslint-disable/; const t = `/* nosemgrep */`;';
  assert.equal(hasDirective(source, "test.ts"), false);
  assert.equal(hasDirective('const x = <div>// @ts-ignore</div>;', "test.tsx"), false);
  checkChange(({ put }) => put("router.ts", source), []);
  assert.equal(hasDirective('const t = `${ /* ast-grep-ignore */ 1 }`;', "test.ts"), true);
  assert.equal(hasDirective("const x = 1; // nosemgrep\n", "test.ts"), true);
  assert.equal(hasDirective("const x = 1;\n// eslint-enable\n", "test.ts"), true);
});

test("nonregular entries and protected file-mode changes fail", () => {
  checkChange(({ root }) => {
    symlinkSync("router.ts", join(root, "other.ts"));
    chmodSync(join(root, "package.json"), 0o755);
  }, ["other.ts", "package.json"]);
});

test("delta and proposed merge must each independently pass", () => {
  fixture(({ root, put, commit, proposed, reset, git }) => {
    put(".oxlintrc.json", "weakened\n");
    const badHead = commit();
    const first = checkPolicy(root, proposed(badHead, git("rev-parse", "HEAD~1^{tree}")));
    assert.equal(first.delta.status, "failed");
    assert.equal(first.proposedMerge.status, "passed");
    assert.equal(first.status, "failed");
    put("router.ts", "export const x = 2;\n");
    const goodHead = commit();
    put(".oxlintrc.json", "weakened\n");
    const badTree = git("rev-parse", `${commit()}^{tree}`);
    reset();
    const second = checkPolicy(root, proposed(goodHead, badTree));
    assert.equal(second.delta.status, "passed");
    assert.equal(second.proposedMerge.status, "failed");
    assert.equal(second.status, "failed");
  });
});

for (const [name, change] of [
  ["malformed syntax", ({ put }) => put("router.ts", "const = ;")],
  ["invalid UTF-8", ({ put }) => put("router.ts", Buffer.from([255]))],
  ["hostile path", ({ put }) => put("rules/evil\n::error::fake.yml", "x")],
  ["oversize blob", ({ put }) => put("router.ts", " ".repeat(2 * 1024 * 1024 + 1))],
]) {
  test(`${name} fails closed`, () => {
    fixture(({ root, put, commit, proposed }) => {
      change({ put });
      const report = checkPolicy(root, proposed(commit()));
      assert.equal(report.status, "failed");
      assert.equal(report.delta.status, "invalid");
      assert.equal(report.proposedMerge.status, "invalid");
    });
  });
}

test("stale parent, wrong object type, wrong merge-base and mutable ref are rejected", () => {
  fixture(({ root, put, commit, proposed, git, base }) => {
    put("router.ts", "export const x = 2;\n");
    const head = commit();
    const revision = proposed(head);
    assert.throws(() => checkPolicy(root, { ...revision, merge: head }));
    assert.throws(() => checkPolicy(root, { ...revision, mergeBase: head }));
    assert.throws(() => checkPolicy(root, { ...revision, head: git("rev-parse", `${base}^{tree}`) }));
    assert.throws(() => checkPolicy(root, { ...revision, head: "HEAD" }));
  });
});

test("CLI emits a bound JSON report and nonzero on invalid identity", () => {
  fixture(({ root, put, commit, proposed, env }) => {
    put("router.ts", "export const x = 2;\n");
    const { base, head, mergeBase, merge } = proposed(commit());
    const binding = { ...env, BASE_SHA: base, HEAD_SHA: head, MERGE_BASE: mergeBase,
      MERGE_SHA: merge, GITHUB_REPOSITORY: "fixture/repo", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "2" };
    const good = spawnSync(process.execPath, [SCRIPT], { cwd: root, env: binding, encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
    const report = JSON.parse(good.stdout);
    assert.equal(report.repository, "fixture/repo");
    assert.equal(report.run, "1");
    assert.equal(report.attempt, "2");
    assert.equal(report.status, "passed");
    const bad = spawnSync(process.execPath, [SCRIPT], { cwd: root,
      env: { ...binding, MERGE_SHA: head }, encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.equal(JSON.parse(bad.stdout).status, "invalid");
  });
});

// Exercise the actual shell block. The existing complexity analyzer is a
// controlled boundary stub here; its own suite remains authoritative.
function workflowBlock(name) {
  const workflow = readFileSync(new URL("../.github/workflows/complexity-gate.yml", import.meta.url), "utf8");
  const lines = workflow.split("\n");
  let index = lines.findIndex((line) => line === `      - name: ${name}`);
  assert.notEqual(index, -1);
  while (index < lines.length && lines[index] !== "        run: |") index++;
  assert.ok(index < lines.length);
  const body = [];
  for (index++; lines[index]?.startsWith("          "); index++) body.push(lines[index].slice(10));
  return body.join("\n") + "\n";
}

const POLICY_STUB = `
const env = process.env;
const scope = (target, candidate) => ({ status: "passed", target, candidate,
  policyDigest: "a".repeat(64), findings: [] });
const delta = scope(env.MERGE_BASE, env.HEAD_SHA);
const proposedMerge = scope(env.BASE_SHA, env.MERGE_SHA);
const report = { version: 1, status: "passed", base: env.BASE_SHA, head: env.HEAD_SHA,
  mergeBase: env.MERGE_BASE, merge: env.MERGE_SHA, repository: env.GITHUB_REPOSITORY,
  run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, delta, proposedMerge };
switch (env.POLICY_CONTROL) {
  case "missing": process.exit(0); break;
  case "malformed": console.log("not JSON"); process.exit(0); break;
  case "stale": report.head = env.BASE_SHA; break;
  case "failed-delta": delta.status = "failed"; break;
  case "failed-merge": proposedMerge.status = "failed"; break;
  case "missing-comparison": delete report.proposedMerge; break;
  case "missing-digest": delete delta.policyDigest; break;
  case "hostile-path": delta.findings.push({ path: "bad\\n::error::fake" }); break;
}
console.log(JSON.stringify(report));
`;

function workflowEvidence(control, complexityStatus = "passed") {
  fixture(({ root, put, commit, proposed, env }) => {
    put("router.ts", "export const x = 2;\n");
    const { base, head, mergeBase, merge } = proposed(commit());
    put("scripts/check-verification-policy.mjs", POLICY_STUB);
    put("scripts/check-complexity.mjs", `console.log(JSON.stringify({
      status: process.env.COMPLEXITY_STATUS,
      exitCode: process.env.COMPLEXITY_STATUS === "passed" ? 0 : 1, findings: []
    }));\n`);
    const result = spawnSync("bash", ["-e"], { cwd: root, encoding: "utf8", timeout: 10_000,
      input: workflowBlock("Measure the PR delta and the proposed merge result"),
      env: { ...env, BASE_SHA: base, HEAD_SHA: head, MERGE_BASE: mergeBase, MERGE_SHA: merge,
        RUNNER_TEMP: root, GITHUB_REPOSITORY: "fixture/repo", GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1", POLICY_CONTROL: control, COMPLEXITY_STATUS: complexityStatus } });
    const expected = control === "clean" && complexityStatus === "passed" ? 0 : 1;
    assert.equal(result.status, expected, result.stderr);
    for (const name of ["delta", "merge"]) {
      const evidence = JSON.parse(readFileSync(join(root, "complexity-evidence", `${name}.json`), "utf8"));
      assert.equal(evidence.status, complexityStatus);
    }
    assert.doesNotMatch(result.stdout, /^::error::fake/mu);
  });
}

for (const control of ["clean", "missing", "malformed", "stale", "failed-delta", "failed-merge",
  "missing-comparison", "missing-digest", "hostile-path"]) {
  test(`workflow evidence: ${control}`, () => workflowEvidence(control));
}

test("workflow retains existing complexity rejection", () => workflowEvidence("clean", "failed"));

test("workflow grep distinguishes no match from duplicate and Git failure", () => {
  fixture(({ root, put, commit, base, env }) => {
    put(".github/workflows/other.yml", "name: other\njobs:\n  complexity-trusted:\n    runs-on: ubuntu-latest\n");
    const duplicate = commit();
    const step = workflowBlock("Reject candidate workflows that publish the protected context");
    const run = (head) => spawnSync("bash", ["-e"], { cwd: root, input: step,
      encoding: "utf8", env: { ...env, HEAD_SHA: head }, timeout: 10_000 });
    assert.equal(run(base).status, 0);
    const rejected = run(duplicate);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /publishes the protected complexity-trusted context/u);
    assert.equal(rejected.stdout, "");
    const invalid = run("0".repeat(40));
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Unable to inspect candidate workflow context/u);
  });
});


test("lint enable removal is rejected, even without adding a disable", () => {
  checkChange(({ put }) => put("tests/lint-scope.test.ts", "/* eslint-disable */\nconst x=1;\nconst y=2;\n"),
    ["tests/lint-scope.test.ts"]);
});

test("a protected directory replaced by a symlink is rejected", () => {
  checkChange(({ root }) => {
    rmSync(join(root, "rules"), { recursive: true });
    symlinkSync("router.ts", join(root, "rules"));
  }, ["rules", "rules/base.yml"]);
});

test("historical baseline without the new mandatory policy input fails with rebase guidance", () => {
  fixture(({ root, git, put, commit }) => {
    rmSync(join(root, "scripts/check-verification-policy.mjs"));
    const base = commit();
    put("router.ts", "export const x = 2;\n");
    const head = commit();
    const tree = git("rev-parse", `${head}^{tree}`);
    const merge = git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge fixture");
    git("checkout", "-q", "--detach", base);
    const report = checkPolicy(root, { base, head, mergeBase: base, merge });
    assert.equal(report.status, "failed");
    assert.equal(report.delta.status, "invalid");
    assert.match(report.delta.error, /rebase required/u);
    assert.equal(report.proposedMerge.status, "invalid");
  });
});
