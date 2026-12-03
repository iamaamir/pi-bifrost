// Temporary #391 characterization. Do not merge a test that expects the gap.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { acquirePackLock, packLockPath } from "./fixtures/pack-lock.mjs";
import { fixtureGitEnv } from "./fixtures/git-env.mjs";
import { REQUIRED_GATES } from "../scripts/verify-release.mjs";

it("research #391: actual acceptance build replaces output while a verified pack lock is held", { timeout: 60_000 }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bifrost-391-proof-")));
  try {
    cpSync(join(process.cwd(), "scripts"), join(root, "scripts"), { recursive: true });
    for (const file of ["package.json", "package-lock.json", ".gitignore"]) {
      cpSync(join(process.cwd(), file), join(root, file));
    }
    mkdirSync(join(root, "tests", "fixtures"), { recursive: true });
    cpSync(join(process.cwd(), "tests", "fixtures", "pack-lock.mjs"), join(root, "tests", "fixtures", "pack-lock.mjs"));
    symlinkSync(realpathSync(join(process.cwd(), "node_modules")), join(root, "node_modules"), "dir");
    // Same owned-copy boundary as the existing acceptance CLI fixture:
    // only unrelated checks are reduced; the executor and actual router build stay intact.
    const acceptancePath = join(root, "scripts", "acceptance.mjs");
    const original = readFileSync(acceptancePath, "utf8");
    const fixture = original.replace(/const SUPPORTING_TESTS = \[([\s\S]*?)\n\];/u, "const SUPPORTING_TESTS = [];")
      .replace(/(id: "terminal-captures"[\s\S]*?required:) true/u, "$1 false");
    assert.ok(fixture.includes("const SUPPORTING_TESTS = [];"));
    assert.notEqual(fixture, original);
    writeFileSync(acceptancePath, fixture);
    const verifierPath = join(root, "scripts", "verify-release.mjs");
    const verifier = readFileSync(verifierPath, "utf8");
    const preflight = verifier.replace("checkPreflight = () => preflight(root),", 'checkPreflight = () => "fixture preflight passed",');
    assert.notEqual(preflight, verifier);
    writeFileSync(verifierPath, preflight);
    writeFileSync(join(root, "scripts", "acceptance", "journeys.mjs"), "export async function runJourneys() { return { cases: [] }; }\n");
    const packagePath = join(root, "package.json");
    const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
    assert.equal(pkg.scripts["build:router"], "node scripts/build-router.mjs");
    for (const [, script] of REQUIRED_GATES) {
      if (script !== "build:router") pkg.scripts[script] = 'node -e "process.exit(0)"';
    }
    writeFileSync(packagePath, JSON.stringify(pkg, null, 2) + "\n");
    writeFileSync(join(root, "fixture-router.ts"), "export const witness: number = 391;\n");
    writeFileSync(join(root, "tsconfig.router-build.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", types: [], skipLibCheck: true, rootDir: ".", outDir: "dist/router", declaration: true },
      include: ["fixture-router.ts"],
    }));
    const witness = 'import { it } from "node:test"; it("fixture event", () => {});\n';
    mkdirSync(join(root, "tests", "integration"));
    writeFileSync(join(root, "tests", "fixture.test.mjs"), witness);
    writeFileSync(join(root, "tests", "integration", "fixture.test.mjs"), witness);
    const git = (...args) => execFileSync("git", args, { cwd: root, env: fixtureGitEnv(), encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    mkdirSync(join(root, ".git", "empty-hooks"));
    git("config", "core.hooksPath", join(root, ".git", "empty-hooks"));
    git("add", "scripts", "tests", "package.json", "package-lock.json", ".gitignore", "fixture-router.ts", "tsconfig.router-build.json");
    git("commit", "-qm", "disposable build lock proof");
    const output = join(root, "dist", "router");
    mkdirSync(output, { recursive: true });
    const marker = join(output, "pack-reader-witness.txt");
    writeFileSync(marker, "must not disappear while the lock is held\n");
    assert.equal(git("status", "--porcelain"), "");
    const release = acquirePackLock(root);
    try {
      const lock = packLockPath(root);
      const owner = readFileSync(lock, "utf8");
      assert.equal(JSON.parse(owner).pid, process.pid);
      // Positive control: a separate process using the real lock cannot acquire it.
      const lockModule = new URL("./fixtures/pack-lock.mjs", import.meta.url).href;
      const competitor = spawnSync(process.execPath, ["--input-type=module", "-e",
        "import { acquirePackLock } from " + JSON.stringify(lockModule) + "; try { const release = acquirePackLock(process.argv[1], { timeoutMs: 150 }); release(); process.exitCode = 3; } catch (error) { if (!/timed out/.test(error.message)) throw error; }", root],
      { cwd: root, encoding: "utf8", timeout: 5000 });
      assert.equal(competitor.error, undefined);
      assert.equal(competitor.status, 0, competitor.stderr);
      assert.equal(readFileSync(lock, "utf8"), owner);
      // Real acceptance CLI, real build-router script and compiler. The parent
      // retains ownership throughout the invocation, not merely during a sleep.
      const result = spawnSync(process.execPath, [acceptancePath, "--profile", "deterministic"], {
        cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true" },
        encoding: "utf8", timeout: 25_000,
      });
      assert.equal(result.error, undefined, result.stderr);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.equal(readFileSync(lock, "utf8"), owner);
      assert.equal(existsSync(marker), false, "the current hosted executor bypasses a held pack lock");
      assert.ok(existsSync(join(output, "fixture-router.js")), "actual compiler output must exist");
      const evidence = result.stdout.match(/^Evidence: (.+)$/m)?.[1];
      assert.ok(evidence, result.stdout);
      const report = JSON.parse(readFileSync(join(root, evidence), "utf8"));
      assert.equal(report.cases.find((item) => item.id === "candidate-stable")?.status, "passed");
      assert.equal(report.cases.find((item) => item.id === "node-test-event-capture")?.status, "passed");
    } finally {
      release();
    }
    assert.equal(existsSync(packLockPath(root)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
