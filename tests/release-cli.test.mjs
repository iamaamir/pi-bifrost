import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const fixtures = [];
afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });
function run(cwd, bin, args, env = process.env) {
  const result = spawnSync(bin, args, { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, `${bin} ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}
function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "bifrost-release-test-")); fixtures.push(root);
  const repo = join(root, "repo"), bare = join(root, "origin.git"), bin = join(root, "bin"); mkdirSync(repo); mkdirSync(bin);
  run(root, "git", ["init", "--bare", bare]); run(repo, "git", ["init", "-b", "main"]);
  run(repo, "git", ["config", "user.name", "Test"]); run(repo, "git", ["config", "user.email", "test@example.invalid"]);
  run(repo, "git", ["remote", "add", "origin", bare]); mkdirSync(join(repo, "scripts"));
  for (const file of ["release.mjs", "release-manifests.mjs", "release-prepare.mjs"]) copyFileSync(new URL(`../scripts/${file}`, import.meta.url), join(repo, "scripts", file));
  if (options.scriptEdit) writeFileSync(join(repo, "scripts/release.mjs"), options.scriptEdit(readFileSync(join(repo, "scripts/release.mjs"), "utf8")));
  if (options.prepareEdit) writeFileSync(join(repo, "scripts/release-prepare.mjs"), options.prepareEdit(readFileSync(join(repo, "scripts/release-prepare.mjs"), "utf8")));
  const version = "1.2.3", pkg = { name: "release-fixture", version, private: false };
  const lock = { name: pkg.name, version, lockfileVersion: 3, packages: { "": { name: pkg.name, version } } };
  writeFileSync(join(repo, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`); writeFileSync(join(repo, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  run(repo, "git", ["add", "."]); run(repo, "git", ["commit", "-m", "base"]); run(repo, "git", ["push", "-u", "origin", "main"]);
  const commandLog = join(root, "commands.log"), npm = join(bin, "npm");
  const realGit = run(root, "sh", ["-c", "command -v git"]), gitStub = join(bin, "git");
  writeFileSync(gitStub, `#!/bin/sh\nif [ "$1" = remote ] && [ "$2" = get-url ]; then if [ "$3" = --push ]; then [ "$PUSH_MISMATCH" = 1 ] && echo https://github.com/other/repo.git || echo git@github.com:iamaamir/pi-bifrost.git; else echo https://github.com/iamaamir/pi-bifrost.git; fi; exit 0; fi\nif [ "$1" = tag ] && [ "$FAIL_TAG" = 1 ]; then exit 1; fi\nif [ "$1" = -c ] && [ "$3" = push ]; then echo push >> "$PUSH_LOG"; [ "$FAIL_PUSH" = 1 ] && exit 1; fi\nexec ${realGit} "$@"\n`); chmodSync(gitStub, 0o755);
  writeFileSync(npm, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$RECORD_LOG"\ncase "$1" in\nview) echo 'E404' >&2; exit 1 ;;\npack) printf artifact > "$4/release-fixture-1.2.4.tgz"; integrity=$(printf artifact | openssl dgst -sha512 -binary | openssl base64 -A); [ "$BAD_DIGEST" = 1 ] && integrity=wrong; [ "$PACK_SYMLINK" = 1 ] && ln -sf "$LATE_MARKER" "$4/release-fixture-1.2.4.tgz"; printf '[{"name":"release-fixture","version":"1.2.4","filename":"release-fixture-1.2.4.tgz","integrity":"sha512-%s"}]\\n' "$integrity" ;;\npublish) if [ "$SLOW_PUBLISH" = 1 ]; then (sleep 0.15; echo late >> "$LATE_MARKER") & wait; fi; [ "$FAIL_PUBLISH" = 1 ] && exit 1 ;;\nesac\nexit 0\n`); chmodSync(npm, 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RECORD_LOG: commandLog, PUSH_LOG: join(root, "push.log"), ...options.env };
  const exec = (...args) => spawnSync(process.execPath, [join(repo, "scripts/release.mjs"), ...args], { cwd: repo, env, encoding: "utf8" });
  const pkgPath = join(repo, "package.json"), lockPath = join(repo, "package-lock.json");
  return { root, repo, bare, env, exec, pkgPath, lockPath, commands: () => { try { return readFileSync(commandLog, "utf8").trim().split("\n"); } catch { return []; } }, pushes: () => { try { return readFileSync(env.PUSH_LOG, "utf8").trim().split("\n"); } catch { return []; } } };
}
function awaitDelay(milliseconds) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds); }
function lstatMarker(path) { return existsSync(path); }
function commitCurrent(f, message = "fixture mutation") {
  run(f.repo, "git", ["add", "."]); run(f.repo, "git", ["commit", "-m", message]); run(f.repo, "git", ["push", "origin", "main"]);
}
function commitVersion(f) {
  for (const path of [f.pkgPath, f.lockPath]) { const data = JSON.parse(readFileSync(path, "utf8")); data.version = "1.2.4"; if (data.packages) data.packages[""].version = "1.2.4"; writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`); }
  run(f.repo, "git", ["add", "."]); run(f.repo, "git", ["commit", "-m", "version"]); run(f.repo, "git", ["push", "origin", "main"]);
}

describe("release CLI safety boundaries", () => {
  it("prepares only three version tokens and preserves all other bytes", () => {
    const f = fixture();
    const before = [readFileSync(f.pkgPath, "utf8"), readFileSync(f.lockPath, "utf8")];
    const result = f.exec("--prepare", "--patch"); assert.equal(result.status, 0, result.stderr);
    const after = [readFileSync(f.pkgPath, "utf8"), readFileSync(f.lockPath, "utf8")];
    assert.equal(after[0], before[0].replace('"version": "1.2.3"', '"version": "1.2.4"'));
    assert.equal(after[1], before[1].replaceAll('"version": "1.2.3"', '"version": "1.2.4"'));
    assert.equal(f.commands().length, 0);
  });
  it("does not remove pre-existing temp collision", () => {
    const f = fixture({ prepareEdit: (source) => source.replace('`${path}.release-${process.pid}-${Math.random().toString(16).slice(2)}`', '`${path}.release-fixed`') });
    const collision = join(f.repo, "package.json.release-fixed"); writeFileSync(collision, "owned collision"); commitCurrent(f);
    const result = f.exec("--prepare", "--patch"); assert.notEqual(result.status, 0);
    assert.equal(readFileSync(collision, "utf8"), "owned collision");
  });
  it("cleans short-write temp after staged file creation", () => {
    const f = fixture({ prepareEdit: (source) => source.replace('writeFileSync(fd, data);', 'writeFileSync(fd, "partial"); throw new Error("injected short write");') });
    const before = [readFileSync(f.pkgPath), readFileSync(f.lockPath)]; const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0); assert.match(result.stderr, /injected short write/);
    assert.deepEqual([readFileSync(f.pkgPath), readFileSync(f.lockPath)], before);
    assert.equal(readdirSync(f.repo).some((name) => /\.(?:release|rollback)-/.test(name)), false);
  });
  it("restores first manifest when second staged rename fails", () => {
    const f = fixture({ prepareEdit: (source) => source.replace('for (const item of staged) { renameSync(item.update, item.path); item.updateCreated = false; replaced++; }', 'for (const item of staged) { if (replaced === 1) throw new Error("injected second rename failure"); renameSync(item.update, item.path); item.updateCreated = false; replaced++; }') });
    const before = [readFileSync(f.pkgPath), readFileSync(f.lockPath)]; const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0); assert.match(result.stderr, /prior files restored/);
    assert.deepEqual([readFileSync(f.pkgPath), readFileSync(f.lockPath)], before);
    assert.equal(readdirSync(f.repo).some((name) => /\.(?:release|rollback)-/.test(name)), false);
  });
  it("reports retained rollback copy if rollback itself fails", () => {
    const f = fixture({ env: { FAIL_ROLLBACK: "1" }, prepareEdit: (source) => source.replace('for (const item of staged) { renameSync(item.update, item.path); item.updateCreated = false; replaced++; }', 'for (const item of staged) { if (replaced === 1) throw new Error("injected second rename failure"); renameSync(item.update, item.path); item.updateCreated = false; replaced++; }').replace('renameSync(item.backup, item.path); item.backupCreated = false;', 'if (process.env.FAIL_ROLLBACK === "1") throw new Error("injected rollback failure"); renameSync(item.backup, item.path); item.backupCreated = false;') });
    const result = f.exec("--prepare", "--patch"); assert.notEqual(result.status, 0);
    const recovery = /complete recovery copy ([^;]+)/.exec(result.stderr)?.[1]; assert.ok(recovery, result.stderr); assert.equal(readFileSync(recovery, "utf8"), readFileSync(f.pkgPath, "utf8").replace('"version": "1.2.4"', '"version": "1.2.3"'));
  });
  it("reaches and rejects symlink and duplicate-key guards on clean committed fixtures", () => {
    const f = fixture(), external = join(f.root, "outside.json");
    writeFileSync(external, '{"name":"release-fixture","version":"1.2.3"}\n'); rmSync(f.pkgPath); symlinkSync(external, f.pkgPath); commitCurrent(f, "symlink package");
    const symlinkResult = f.exec("--prepare", "--patch"); assert.notEqual(symlinkResult.status, 0); assert.match(symlinkResult.stderr, /regular non-symlink/);
    assert.equal(readFileSync(external, "utf8"), '{"name":"release-fixture","version":"1.2.3"}\n');
    rmSync(f.pkgPath); writeFileSync(f.pkgPath, '{"name":"release-fixture","version":"1.2.3","version":"1.2.3"}\n'); commitCurrent(f, "duplicate version");
    const duplicateResult = f.exec("--prepare", "--patch"); assert.notEqual(duplicateResult.status, 0); assert.match(duplicateResult.stderr, /duplicate manifest JSON key/);
  });
  it("rejects mismatched package and lock versions", () => {
    const f = fixture(); writeFileSync(f.lockPath, readFileSync(f.lockPath, "utf8").replaceAll("1.2.3", "1.2.2"));
    assert.notEqual(f.exec("--prepare", "--patch").status, 0);
  });
  it("accepts canonical origin and rejects mismatched push destination for matching main version", () => {
    const good = fixture(); commitVersion(good);
    const accepted = good.exec("--finalize", "--version", "1.2.4", "--dry-run"); assert.equal(accepted.status, 0, accepted.stderr);
    const bad = fixture({ env: { PUSH_MISMATCH: "1" } }); commitVersion(bad);
    const rejected = bad.exec("--finalize", "--version", "1.2.4"); assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /origin URL|fetch and push destinations/); assert.deepEqual(bad.commands(), []); assert.deepEqual(bad.pushes(), []);
  });
  it("packs to private directory, verifies digest, and publishes only explicit artifact to fixed registry", () => {
    const f = fixture(); commitVersion(f); const result = f.exec("--finalize", "--version", "1.2.4", "--publish");
    assert.equal(result.status, 0, result.stderr); const lines = f.commands(); assert.equal(lines.length, 3);
    assert.match(lines[1], /--pack-destination \/.*\/bifrost-release-[^ ]+ --registry https:\/\/registry\.npmjs\.org\//);
    assert.match(lines[2], /npm/); assert.match(lines[2], /--registry https:\/\/registry\.npmjs\.org\//);
    assert.equal(lstatSync(join(f.repo, "package.json")).isFile(), true);
  });
  it("rejects digest mismatch and archive symlink before tag or push", () => {
    for (const mode of ["BAD_DIGEST", "PACK_SYMLINK"]) {
      const marker = join(tmpdir(), `bifrost-release-target-${process.pid}-${mode}`); writeFileSync(marker, "artifact");
      const f = fixture({ env: { [mode]: "1", LATE_MARKER: marker } }); commitVersion(f);
      const result = f.exec("--finalize", "--version", "1.2.4"); assert.notEqual(result.status, 0);
      assert.match(result.stderr, mode === "BAD_DIGEST" ? /digest does not match/ : /regular non-symlink/);
      assert.deepEqual(f.pushes(), []); assert.equal(run(f.repo, "git", ["tag", "--list"]), ""); rmSync(marker, { force: true });
    }
  });
  it("removes private archive when tag creation outcome is uncertain", () => {
    const existing = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("bifrost-release-") && !name.startsWith("bifrost-release-test-")));
    const f = fixture({ env: { FAIL_TAG: "1" } }); commitVersion(f);
    const result = f.exec("--finalize", "--version", "1.2.4"); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /local tag creation outcome uncertain.*private artifact removed/);
    assert.equal(result.stderr.includes("artifact retained at"), false); assert.deepEqual(f.pushes(), []);
    assert.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith("bifrost-release-") && !name.startsWith("bifrost-release-test-") && !existing.has(name)), []);
  });
  it("does not retry uncertain push", () => {
    const f = fixture({ env: { FAIL_PUSH: "1" } }); commitVersion(f);
    const result = f.exec("--finalize", "--version", "1.2.4", "--publish"); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /tag push outcome uncertain.*no retry attempted.*artifact retained at/);
    assert.equal(f.pushes().length, 1); assert.equal(f.commands().some((line) => line.startsWith("publish ")), false);
  });
  it("timeout reports uncertain publish and delayed child effect is not retried", () => {
    const marker = join(tmpdir(), `bifrost-release-late-${process.pid}`); rmSync(marker, { force: true });
    const f = fixture({ env: { SLOW_PUBLISH: "1", LATE_MARKER: marker }, scriptEdit: (source) => source.replace('{ timeout: 120_000 }); }\n    catch { throw new Error(`tag pushed; publish outcome uncertain;', '{ timeout: 30 }); }\n    catch { throw new Error(`tag pushed; publish outcome uncertain;') });
    commitVersion(f); const start = Date.now();
    const result = f.exec("--finalize", "--version", "1.2.4", "--publish"); const elapsed = Date.now() - start;
    assert.notEqual(result.status, 0); assert.ok(elapsed < 3000, `timeout must bound release wait, observed ${elapsed}ms`);
    assert.match(result.stderr, /publish outcome uncertain.*before any retry/);
    for (let wait = 0; wait < 30 && !lstatMarker(marker); wait++) awaitDelay(20);
    assert.equal(lstatMarker(marker), true, "child effect can settle after command timeout");
    assert.equal(f.commands().filter((line) => line.startsWith("publish ")).length, 1);
    rmSync(marker, { force: true });
  });
  it("does not retry uncertain publish and retains private archive", () => {
    const f = fixture({ env: { FAIL_PUBLISH: "1" } }); commitVersion(f);
    const result = f.exec("--finalize", "--version", "1.2.4", "--publish"); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /outcome uncertain.*artifact retained/); assert.equal(f.commands().filter((line) => line.startsWith("publish ")).length, 1);
  });
});
