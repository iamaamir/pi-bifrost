import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stagePackage, packageCommand, removePackageScope, assertDependencyPackReadOnly } from "./fixtures/isolated-package.mjs";

test("isolated package staging preserves live inputs and refuses ignored package inputs", () => {
  const temp = mkdtempSync(join(tmpdir(), "package-stage-proof-"));
  try {
    const root = join(temp, "root");
    mkdirSync(root);
    const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
    writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n*.log\n");
    writeFileSync(join(root, "router.ts"), "before");
    writeFileSync(join(root, "deleted.ts"), "deleted");
    mkdirSync(join(root, "replaced"));
    writeFileSync(join(root, "replaced", "old.ts"), "old");
    writeFileSync(join(root, "expanded"), "old");
    git("add", ".");
    writeFileSync(join(root, "router.ts"), "modified");
    rmSync(join(root, "deleted.ts"));
    rmSync(join(root, "replaced"), { recursive: true });
    writeFileSync(join(root, "replaced"), "replacement");
    rmSync(join(root, "expanded"));
    mkdirSync(join(root, "expanded"));
    writeFileSync(join(root, "expanded", "new.ts"), "new descendant");
    mkdirSync(join(root, "modules"));
    writeFileSync(join(root, "modules/new.ts"), "new");
    chmodSync(join(root, "modules/new.ts"), 0o755);
    mkdirSync(join(root, "node_modules"));
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/marker"), "shared");
    const a = join(temp, "a");
    stagePackage(root, a);
    assert.equal(readFileSync(join(a, "router.ts"), "utf8"), "modified");
    assert.equal(readFileSync(join(a, "modules/new.ts"), "utf8"), "new");
    if (process.platform !== "win32") assert.equal(statSync(join(a, "modules/new.ts")).mode & 0o111, 0o111);
    assert.equal(existsSync(join(a, "deleted.ts")), false);
    assert.equal(readFileSync(join(a, "replaced"), "utf8"), "replacement");
    assert.equal(readFileSync(join(a, "expanded", "new.ts"), "utf8"), "new descendant");
    assert.equal(existsSync(join(a, "dist")), false);
    mkdirSync(join(a, "dist"));
    writeFileSync(join(a, "dist/marker"), "private");
    assert.equal(readFileSync(join(root, "dist/marker"), "utf8"), "shared");
    writeFileSync(join(root, "modules/private.log"), "never copy");
    const b = join(temp, "b");
    assert.throws(() => stagePackage(root, b), /ignored source\/package inputs/);
    assert.equal(existsSync(b), false);
    rmSync(join(root, "modules/private.log"));
    writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n*.log\n*.local\n");
    for (const name of ["LICENSE.local", "licence.local", "README.local", "COPYING.local"]) {
      const metadata = join(root, name);
      writeFileSync(metadata, "ignored package metadata");
      assert.throws(() => stagePackage(root, b), /ignored source\/package inputs/);
      assert.equal(existsSync(b), false);
      rmSync(metadata);
    }
    // A directory replacement must not turn a linked source or a Git
    // submodule entry into an ordinary directory.
    rmSync(join(root, "expanded"), { recursive: true });
    symlinkSync(join(root, "modules"), join(root, "expanded"), "dir");
    assert.throws(() => stagePackage(root, join(temp, "linked")), /ordinary source files/);
    rmSync(join(root, "expanded"));
    mkdirSync(join(root, "gitlink"));
    git("update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,gitlink");
    assert.throws(() => stagePackage(root, join(temp, "gitlink")), /ordinary source files/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("failed package command preserves private scope; settled command permits cleanup", () => {
  const temp = mkdtempSync(join(tmpdir(), "package-command-proof-"));
  try {
    const failed = join(temp, "failed");
    mkdirSync(failed);
    assert.throws(() => packageCommand(failed, ["run", "not-a-real-script"], { cwd: failed, encoding: "utf8", timeout: 10000, stdio: "pipe" }));
    removePackageScope(failed);
    assert.equal(existsSync(failed), true);
    const ok = join(temp, "ok");
    mkdirSync(ok);
    packageCommand(ok, ["--version"], { cwd: ok, encoding: "utf8", timeout: 10000 });
    removePackageScope(ok);
    assert.equal(existsSync(ok), false);
    assert.throws(() => assertDependencyPackReadOnly({ name: "writer", scripts: { prepare: "write" } }), /lifecycle script/);
    assert.doesNotThrow(() => assertDependencyPackReadOnly({ name: "reader", scripts: { test: "test" } }));
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
