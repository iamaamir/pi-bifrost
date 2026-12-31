import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { fixtureGitEnv } from "./fixtures/git-env.mjs";
import { changedReason, checkPolicy, hasDirective, protectedPath } from "../scripts/check-verification-policy.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-verification-policy.mjs", import.meta.url));
const VERSION_POLICY = fileURLToPath(new URL("../scripts/verification-version-policy.mjs", import.meta.url));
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

function copyReleaseTools(put) {
  for (const file of ["release.mjs", "release-manifests.mjs", "release-prepare.mjs", "release-tarball.mjs", "verification-version-policy.mjs"]) {
    put(`scripts/${file}`, readFileSync(new URL(`../scripts/${file}`, import.meta.url)));
  }
}

function fixture(run, seed = () => {}) {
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
    for (const path of REQUIRED) {
      if (path === "package.json") put(path, '{"name":"fixture","version":"1.2.3","private":true}\n');
      else if (path === "package-lock.json") put(path, '{"name":"fixture","version":"1.2.3","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.2.3"}}}\n');
      else put(path, "fixture\n");
    }
    put("router.ts", "export const x = 1;\n");
    put("tests/negative.test.ts", NEGATIVE);
    put("tests/lint-scope.test.ts", "/* eslint-disable */\nconst x=1;\n/* eslint-enable */\nconst y=2;\n");
    put("rules/base.yml", "rule fixture\n");
    put("scripts/fake-provider-server.mjs", "export const fixture = 1;\n");
    put("scripts/bench.mjs", "export const iterations = 1;\n");
    put("scripts/test-init-cancel-tui.py", "assert True\n");
    put("scripts/verification-worker.mjs", "export const worker = 1;\n");
    put("modules/affinity/mutation.json", '{"targets":[{"file":"mode.ts"}]}\n');
    seed(put);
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

function checkVersionChange(change, expected) {
  fixture(({ root, git, put, commit, proposed }) => {
    change({ root, git, put });
    const report = checkPolicy(root, proposed(commit()));
    assert.equal(report.status, expected.length ? "failed" : "passed");
    for (const result of [report.delta, report.proposedMerge]) {
      assert.equal(result.status, expected.length ? "failed" : "passed");
      assert.deepEqual(result.findings.map(({ path }) => path), expected);
    }
  });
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

test("durable version-only manifest and lock update is admitted", () => {
  checkVersionChange(({ put }) => {
    put("package.json", '{"name":"fixture","version":"1.2.4","private":true}\n');
    put("package-lock.json", '{"name":"fixture","version":"1.2.4","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.2.4"}}}\n');
  }, []);
});

test("CLI-prepared versions pass both comparisons against a diverged base", () => {
  fixture(({ root, git, put, commit, reset, base: mergeBase, env }) => {
    const release = spawnSync(process.execPath, ["scripts/release.mjs", "--prepare", "--patch"], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
    assert.equal(release.status, 0, release.stderr);
    const head = commit();
    reset();
    put("README.md", "parallel documentation change\n");
    const base = commit();
    const tree = git("merge-tree", "--write-tree", base, head);
    const merge = git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge fixture");
    const result = checkPolicy(root, { base, head, mergeBase, merge });
    assert.equal(result.delta.status, "passed", JSON.stringify(result.delta));
    assert.equal(result.proposedMerge.status, "passed", JSON.stringify(result.proposedMerge));
    assert.deepEqual(result.delta.findings, []);
    assert.deepEqual(result.proposedMerge.findings, []);
  }, copyReleaseTools);
});

test("version-only admission rejects ambiguous JSON, syntax, token, whitespace and extra-field edits", () => {
  const nextPackage = '{"name":"fixture","version":"1.2.4","private":true}\n';
  const nextLock = '{"name":"fixture","version":"1.2.4","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.2.4"}}}\n';
  for (const [name, change] of [
    ["duplicate root key", ({ put }) => put("package.json", '{"name":"fixture","version":"1.2.4","version":"1.2.4","private":true}\n')],
    ["duplicate nested key", ({ put }) => put("package-lock.json", nextLock.replace('"packages":{"":{"name":"fixture",', '"packages":{"":{"name":"fixture","version":"1.2.4",'))],
    ["comment", ({ put }) => put("package.json", '{/*x*/"name":"fixture","version":"1.2.4","private":true}\n')],
    ["trailing comma", ({ put }) => put("package.json", nextPackage.replace("true}", "true,}"))],
    ["escaped version", ({ put }) => put("package.json", nextPackage.replace("1.2.4", "1\\u002e2.4"))],
    ["escaped version key", ({ put }) => put("package.json", nextPackage.replace('"version"', '"vers\\u0069on"'))],
    ["whitespace change", ({ put }) => put("package.json", nextPackage.replace(",", ", "))],
    ["extra field", ({ put }) => put("package.json", nextPackage.replace("true}", 'true,"extra":1}'))],
  ]) test(`version-only admission rejects ${name}`, () => checkVersionChange(({ put }) => {
    put("package.json", nextPackage); put("package-lock.json", nextLock); change({ put });
  }, ["package-lock.json", "package.json"]));
});

function putVersions(put, version) {
  put("package.json", `{"name":"fixture","version":"${version}","private":true}\n`);
  put("package-lock.json", `{"name":"fixture","version":"${version}","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"${version}"}}}\n`);
}

test("version-only admission accepts the largest safe component in each position", () => {
  checkVersionChange(({ put }) => putVersions(put, "9007199254740991.9007199254740991.9007199254740991"), []);
});

for (const version of ["9007199254740992.0.0", "2.9007199254740992.0", "2.0.9007199254740992"]) {
  test(`version-only admission rejects the unsafe component in ${version}`, () => {
    checkVersionChange(({ put }) => putVersions(put, version), ["package-lock.json", "package.json"]);
  });
}

test("version-only admission rejects an unsafe previous version", () => {
  fixture(({ root, put, commit, proposed }) => {
    putVersions(put, "2.0.0");
    const report = checkPolicy(root, proposed(commit()));
    for (const result of [report.delta, report.proposedMerge]) {
      assert.equal(result.status, "failed");
      assert.deepEqual(result.findings.map(({ path }) => path), ["package-lock.json", "package.json"]);
    }
  }, (put) => putVersions(put, "1.2.9007199254740992"));
});

test("version-only delta cannot hide stale or partial proposed-merge state", () => {
  fixture(({ root, put, commit, proposed, reset, git }) => {
    put("package.json", '{"name":"fixture","version":"1.2.4","private":true}\n');
    put("package-lock.json", '{"name":"fixture","version":"1.2.4","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.2.4"}}}\n');
    const head = commit();
    put("package.json", '{"name":"fixture","version":"1.2.5","private":true}\n');
    const partialTree = git("rev-parse", `${commit()}^{tree}`);
    reset();
    const report = checkPolicy(root, proposed(head, partialTree));
    assert.equal(report.delta.status, "passed");
    assert.equal(report.proposedMerge.status, "failed");
    assert.deepEqual(report.proposedMerge.findings.map(({ path }) => path), ["package-lock.json", "package.json"]);
  });
});

test("version-only admission requires both files regular and unchanged modes", () => {
  fixture(({ root, put, commit, proposed }) => {
    put("package.json", '{"name":"fixture","version":"1.2.4","private":true}\n');
    put("package-lock.json", '{"name":"fixture","version":"1.2.4","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.2.4"}}}\n');
    chmodSync(join(root, "package.json"), 0o755);
    const report = checkPolicy(root, proposed(commit()));
    assert.equal(report.status, "failed");
    assert.deepEqual(report.delta.findings.map(({ path }) => path), ["package-lock.json", "package.json"]);
  });
});

test("manifest/lock version predicate rejects partial, mismatched, descending and metadata changes", () => {
  const validPackage = '{"name":"fixture","version":"1.2.4","private":true}\n';
  const validLock = '{"name":"fixture","version":"1.2.4","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.2.4"}}}\n';
  for (const [name, change, expected] of [
    ["partial", ({ put }) => put("package.json", validPackage), ["package.json"]],
    ["mismatch", ({ put }) => { put("package.json", validPackage); put("package-lock.json", validLock.replaceAll("1.2.4", "1.2.5")); }, ["package-lock.json", "package.json"]],
    ["descending", ({ put }) => { put("package.json", validPackage.replace("1.2.4", "1.2.2")); put("package-lock.json", validLock.replaceAll("1.2.4", "1.2.2")); }, ["package-lock.json", "package.json"]],
    ["metadata", ({ put }) => { put("package.json", validPackage.replace('"private":true', '"private":false')); put("package-lock.json", validLock); }, ["package-lock.json", "package.json"]],
  ]) test(`version update rejects ${name}`, () => checkVersionChange(change, expected));
});

for (const path of [".oxlintrc.json", "nested/.oxlintrc.jsonc", "sub/oxlint.config.ts",
  "sub/tsconfig.alt.json", "sub/.npmrc", "package-lock.json", "scripts/verification-worker.mjs",
  "scripts/release-manifests.mjs", "scripts/release-prepare.mjs", "scripts/release-tarball.mjs",
  "scripts/verification-verdict.mjs", "scripts/verification-version-policy.mjs", "scripts/acceptance/core.mjs",
  "scripts/module-tests.mjs", "scripts/test-outbound-guard.cjs", "scripts/outbound-guard-lookup.cjs",
  "scripts/scan-gitleaks-pr-history.sh", "scripts/run-ui-tests.py",
  "scripts/ui-smoke.py", "scripts/tui_server_process.py", "scripts/ui-tests/01-smoke.test.py",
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

test("existing ordinary fixture and development scripts can change", () => {
  for (const path of ["scripts/fake-provider-server.mjs", "scripts/bench.mjs",
    "scripts/test-init-cancel-tui.py"]) assert.equal(protectedPath(path), false);
  checkChange(({ put }) => {
    put("scripts/fake-provider-server.mjs", "export const fixture = 2;\n");
    put("scripts/bench.mjs", "export const iterations = 2;\n");
    put("scripts/test-init-cancel-tui.py", "assert 1 == 1\n");
  }, []);
});

test("changing or removing verification authority remains prohibited", () => {
  checkChange(({ put }) => put("scripts/verification-worker.mjs", "export const worker = 2;\n"),
    ["scripts/verification-worker.mjs"]);
  checkChange(({ root }) => rmSync(join(root, "scripts/verification-worker.mjs")),
    ["scripts/verification-worker.mjs"]);
});

test("ordinary script source is admitted under the known scripts root", () => {
  checkChange(({ put }) => {
    put("scripts/new-helper.mjs", "export const helper = 1;\n");
    put("scripts/scorer/case.ts", "export const scorer = 1;\n");
  }, []);
});

test("new host scripts, hidden paths and suppression still reject", () => {
  checkChange(({ put }) => put("scripts/new-host.sh", "#!/bin/sh\n"), ["scripts/new-host.sh"]);
  checkChange(({ put }) => put("scripts/new-host.py", "print(1)\n"), ["scripts/new-host.py"]);
  checkChange(({ put }) => put("scripts/.hidden.mjs", "export const x = 1;\n"),
    ["scripts/.hidden.mjs"]);
  checkChange(({ put }) => put("scripts/suppressed.mjs", "// @ts-nocheck\nexport const x = 1;\n"),
    ["scripts/suppressed.mjs"]);
  checkChange(({ put }) => put("scripts/fake-provider-server.mjs",
    "// @ts-nocheck\nexport const fixture = 2;\n"),
    ["scripts/fake-provider-server.mjs"]);
});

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

test("pinned tsc 6.0.3: nocheck pragma is case-insensitive, ignore is not", () => {
  const tsc = fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "ts-pragma-"));
  try {
    writeFileSync(join(dir, "tsconfig.json"), '{"compilerOptions":{"strict":true,"noEmit":true,"skipLibCheck":true,"types":[]},"include":["a.ts"]}\n');
    const err = 'const x: number = "s";\nexport { x };\n';
    const run = (source) => {
      writeFileSync(join(dir, "a.ts"), source);
      return spawnSync(tsc, ["--noEmit"], { cwd: dir, encoding: "utf8" }).status;
    };
    assert.equal(run(err), 2);
    assert.equal(run(`// @TS-NOCHECK\n${err}`), 0);
    assert.equal(run(`// @Ts-NoCheck\n${err}`), 0);
    assert.equal(run(`// @TS-IGNORE\n${err}`), 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("case-variant native pragmas: nocheck and reference tags match, ignore does not", () => {
  assert.equal(hasDirective("// @TS-NOCHECK\nconst x = 1;\n", "a.ts"), true);
  assert.equal(hasDirective("// @Ts-NoCheck\nconst x = 1;\n", "a.ts"), true);
  assert.equal(hasDirective("// @TS-IGNORE\nconst x = 1;\n", "a.ts"), false);
  assert.equal(hasDirective("// @TS-EXPECT-ERROR\nconst x = 1;\n", "a.ts"), false);
  assert.equal(hasDirective('/// <REFERENCE path="x.ts" />\nconst x = 1;\n', "a.ts"), true);
  assert.equal(hasDirective('/// <ReFeReNcE no-default-lib="true" />\nconst x = 1;\n', "a.ts"), true);
  checkChange(({ put }) => put("router.ts", "// @TS-NOCHECK\nexport const x = 2;\n"), ["router.ts"]);
  checkChange(({ put }) => put("router.ts", '/// <REFERENCE path="x.ts" />\nexport const x = 2;\n'), ["router.ts"]);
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

// Envelope shaped like the real analyzer (check/target.revision/
// candidate.revision/exitCode/findings); COMPLEXITY_CONTROL injects one
// identity fault at a time so the workflow validator must reject it.
function complexityStub() {
  return `const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const envelope = { check: "complexity", status: process.env.COMPLEXITY_STATUS,
  exitCode: process.env.COMPLEXITY_STATUS === "passed" ? 0 : 1,
  target: { revision: arg("--target") }, candidate: { revision: arg("--candidate") }, findings: [] };
switch (process.env.COMPLEXITY_CONTROL) {
  case "missing-identity": delete envelope.target; delete envelope.candidate; break;
  case "wrong-check": envelope.check = "something-else"; break;
  case "swapped": [envelope.target.revision, envelope.candidate.revision] =
    [envelope.candidate.revision, envelope.target.revision]; break;
  case "mismatched": envelope.target.revision = envelope.candidate.revision; break;
  case "findings-present": envelope.findings = [{ rule: "budget", file: "a.ts", message: "over" }]; break;
}
console.log(JSON.stringify(envelope));
`;
}

function workflowEvidence(control, complexityStatus = "passed", complexityControl = "clean") {
  fixture(({ root, put, commit, proposed, env }) => {
    put("router.ts", "export const x = 2;\n");
    const { base, head, mergeBase, merge } = proposed(commit());
    put("scripts/check-verification-policy.mjs", POLICY_STUB);
    put("scripts/check-complexity.mjs", complexityStub());
    const result = spawnSync("bash", ["-e"], { cwd: root, encoding: "utf8", timeout: 10_000,
      input: workflowBlock("Measure the PR delta and the proposed merge result"),
      env: { ...env, BASE_SHA: base, HEAD_SHA: head, MERGE_BASE: mergeBase, MERGE_SHA: merge,
        RUNNER_TEMP: root, GITHUB_REPOSITORY: "fixture/repo", GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1", POLICY_CONTROL: control, COMPLEXITY_STATUS: complexityStatus,
        COMPLEXITY_CONTROL: complexityControl } });
    const expected = control === "clean" && complexityStatus === "passed" && complexityControl === "clean" ? 0 : 1;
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

for (const complexityControl of ["missing-identity", "wrong-check", "swapped", "mismatched", "findings-present"]) {
  test(`workflow rejects complexity envelope: ${complexityControl}`, () => workflowEvidence("clean", "passed", complexityControl));
}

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

// AX593-04: the REAL comparator through the actual workflow shell block
// (only the complexity analyzer is stubbed, at its declared boundary).
function workflowRealComparator(negative) {
  fixture(({ root, put, commit, proposed, env }) => {
    if (negative) put(".oxlintrc.json", "weakened\n");
    else put("router.ts", "export const x = 2;\n");
    const { base, head, mergeBase, merge } = proposed(commit());
    put("scripts/check-verification-policy.mjs", readFileSync(SCRIPT, "utf8"));
    put("scripts/verification-version-policy.mjs", readFileSync(VERSION_POLICY, "utf8"));
    symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"));
    put("scripts/check-complexity.mjs", complexityStub());
    const result = spawnSync("bash", ["-e"], { cwd: root, encoding: "utf8", timeout: 30_000,
      input: workflowBlock("Measure the PR delta and the proposed merge result"),
      env: { ...env, BASE_SHA: base, HEAD_SHA: head, MERGE_BASE: mergeBase, MERGE_SHA: merge,
        RUNNER_TEMP: root, GITHUB_REPOSITORY: "fixture/repo", GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1", COMPLEXITY_STATUS: "passed", COMPLEXITY_CONTROL: "clean" } });
    assert.equal(result.status, negative ? 1 : 0, result.stderr);
    const policy = JSON.parse(readFileSync(join(root, "complexity-evidence", "policy.json"), "utf8"));
    assert.equal(policy.status, negative ? "failed" : "passed");
    assert.equal(policy.delta.target, mergeBase);
    assert.equal(policy.delta.candidate, head);
    assert.equal(policy.proposedMerge.target, base);
    assert.equal(policy.proposedMerge.candidate, merge);
    const expected = negative ? [{ path: ".oxlintrc.json", reason: "protected-input-changed" }] : [];
    assert.deepEqual(policy.delta.findings, expected);
    assert.deepEqual(policy.proposedMerge.findings, expected);
  });
}

test("workflow block runs the real comparator: clean passes with bound evidence", () => workflowRealComparator(false));
test("workflow block runs the real comparator: protected change fails with findings", () => workflowRealComparator(true));

function expectInvalid(report) {
  assert.equal(report.status, "failed");
  assert.equal(report.delta.status, "invalid");
  assert.equal(report.proposedMerge.status, "invalid");
}

test("aggregate changed-byte bound fails closed", () => {
  fixture(({ root, put, commit, proposed }) => {
    for (let i = 0; i < 17; i++) put(`bulk${i}.ts`, " ".repeat(2_000_000));
    expectInvalid(checkPolicy(root, proposed(commit())));
  });
});

test("parser node bound fails closed below the blob byte cap", () => {
  // 700k statements at 2 bytes each = 1,400,000 bytes, strictly below the
  // 2 MiB per-blob cap, so rejection can only come from the traversal
  // bound — the earlier "a;\n" form (2,100,000 bytes) proved the byte cap.
  const source = "a;".repeat(700_000);
  assert.equal(Buffer.byteLength(source), 1_400_000);
  assert.ok(Buffer.byteLength(source) < 2 * 1024 * 1024);
  assert.throws(() => hasDirective(source, "router.ts"), /parser node bound/u);
  assert.equal(hasDirective("a;".repeat(200_000), "router.ts"), false);
  fixture(({ root, put, commit, proposed }) => {
    put("router.ts", source);
    expectInvalid(checkPolicy(root, proposed(commit())));
  });
});

function hugeTreeReport(linesFor, run) {
  fixture(({ root, git, base, env }) => {
    const blob = git("rev-parse", `${base}:router.ts`);
    const tree = execFileSync("git", ["mktree"], { cwd: root, env,
      input: linesFor(blob), encoding: "utf8", timeout: 30_000 }).trim();
    const head = git("commit-tree", tree, "-p", base, "-m", "huge tree");
    const merge = git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge");
    git("checkout", "-q", "--detach", base);
    run(checkPolicy(root, { base, head, mergeBase: base, merge }));
  });
}

test("tree entry bound fails closed", () => {
  hugeTreeReport((blob) => `${Array.from({ length: 16_385 }, (_, i) => `100644 blob ${blob}\tf${i}`).join("\n")}\n`,
    expectInvalid);
});

test("tree byte bound fails closed", () => {
  hugeTreeReport((blob) => `100644 blob ${blob}\t${"a".repeat(9_000_000)}\n`, expectInvalid);
});

test("deadline: exhausted budget never passes; completion check preserves outcomes", () => {
  fixture(({ root, put, commit, proposed }) => {
    put("router.ts", "export const x = 2;\n");
    const revisions = proposed(commit());
    assert.throws(() => checkPolicy(root, revisions, { timeMs: 0 }));
    const t0 = 1_000_000;
    let calls = 0;
    const clean = checkPolicy(root, revisions, { timeMs: 60_000, now: () => { calls++; return t0; } });
    assert.equal(clean.status, "passed");
    let n = 0;
    const expired = checkPolicy(root, revisions, { timeMs: 60_000,
      now: () => { n++; return n >= calls ? t0 + 120_000 : t0; } });
    assert.equal(expired.status, "failed");
    assert.match(expired.error, /deadline/u);
    assert.equal(expired.delta.status, "passed");
    assert.equal(expired.proposedMerge.status, "passed");
  });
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

// The remaining #591 blockers receive only exact transition admission.
for (const [path, before, after] of [
  ["scripts/ui-smoke.py",
    "0606d87bdc0ce074865e1cbb0caa72395ae4c109",
    "5a980c49a2228a78baf38e0cd0d333471bef3915"],
  ["tests/bifrost-commands.test.ts",
    "b6811bf9a7f587010e5888b46bc99d4d7c5b0a98",
    "f92c83e4c93277a571ac17667599c6ad01f16c05"],
]) {
  test(`#591 exact transition: ${path}`, () => {
    const previous = { mode: "100644", id: before };
    const next = { mode: "100644", id: after };
    const suppressed = () => true;
    assert.equal(changedReason(path, previous, next, suppressed), null);
    const alternatives = [
      [next, previous],
      [{ ...previous, id: "0".repeat(40) }, next],
      [previous, { ...next, id: "0".repeat(40) }],
      [undefined, next], [previous, undefined],
      [{ ...previous, mode: "100755" }, next],
      [previous, { ...next, mode: "100755" }],
    ];
    for (const [a, b] of alternatives) {
      assert.notEqual(changedReason(path, a, b, suppressed), null);
    }
    assert.notEqual(changedReason("tests/other.test.ts", previous, next, suppressed), null);
  });
}

test("#202 admits only the exact bounded-history UI transition", () => {
  const path = "scripts/ui-smoke.py";
  const previous = { mode: "100644", id: "5a980c49a2228a78baf38e0cd0d333471bef3915" };
  const next = { mode: "100644", id: "50fcae7e6c4cc056ca4a5edd334398b867e0da39" };
  const suppressed = () => true;
  assert.equal(changedReason(path, previous, next, suppressed), null);
  for (const [a, b] of [
    [next, previous],
    [{ ...previous, id: "0".repeat(40) }, next],
    [previous, { ...next, id: "0".repeat(40) }],
    [undefined, next], [previous, undefined],
    [{ ...previous, mode: "100755" }, next],
    [previous, { ...next, mode: "100755" }],
    [{ ...previous, mode: "120000" }, next],
    [previous, { ...next, mode: "120000" }],
  ]) assert.equal(changedReason(path, a, b, suppressed), "protected-input-changed");
  assert.equal(changedReason("scripts/run-ui-tests.py", previous, next, suppressed), "protected-input-changed");
});

// #609 tooling admission (POSIX mkfifo host utility), admitted under #566.
for (const [path, before, after] of [
  ["knip.jsonc",
    "11ab998019831ac3a7b3a4237a1611b1c0ac31e8",
    "4b95c420038c531f2dab0734894f543f5f472827"],
  ["tests/tooling-config.test.mjs",
    "1e550c19f8fc56148c927603c21b8dcbe36a95e5",
    "2915fc217a6702f71224e5d20589d3e902407e73"],
]) {
  test(`#609 exact transition: ${path}`, () => {
    const previous = { mode: "100644", id: before };
    const next = { mode: "100644", id: after };
    const suppressed = () => true;
    assert.equal(changedReason(path, previous, next, suppressed), null);
    const alternatives = [
      [next, previous],
      [{ ...previous, id: "0".repeat(40) }, next],
      [previous, { ...next, id: "0".repeat(40) }],
      [undefined, next], [previous, undefined],
      [{ ...previous, mode: "100755" }, next],
      [previous, { ...next, mode: "100755" }],
    ];
    for (const [a, b] of alternatives) {
      assert.notEqual(changedReason(path, a, b, suppressed), null);
    }
    assert.notEqual(changedReason("tests/other.test.ts", previous, next, suppressed), null);
  });
}

// #595 packed-consumer oracle transition (issue #439), admitted under #566.
test("#595 exact transition: tests/router-package.test.mjs", () => {
  const path = "tests/router-package.test.mjs";
  const previous = { mode: "100644", id: "a53b91c2865157157c347e9c104d8011f379b801" };
  const next = { mode: "100644", id: "ed8ec9b076ffe2febdbe32dd49f52efd7091d4a7" };
  const suppressed = () => true;
  assert.equal(changedReason(path, previous, next, suppressed), null);
  const alternatives = [
    [next, previous],
    [{ ...previous, id: "0".repeat(40) }, next],
    [previous, { ...next, id: "0".repeat(40) }],
    [undefined, next], [previous, undefined],
    [{ ...previous, mode: "100755" }, next],
    [previous, { ...next, mode: "100755" }],
  ];
  for (const [a, b] of alternatives) {
    assert.notEqual(changedReason(path, a, b, suppressed), null);
  }
  assert.notEqual(changedReason("tests/other.test.ts", previous, next, suppressed), null);
});

test("arbitrary UI harness and suppression-bearing test changes still reject", () => {
  checkChange(({ put }) => {
    put("scripts/ui-smoke.py", "print('fake')\n");
    put("tests/bifrost-commands.test.ts", NEGATIVE);
  }, ["scripts/ui-smoke.py", "tests/bifrost-commands.test.ts"]);
});
