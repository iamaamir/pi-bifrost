import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fixtureGitEnv } from "./fixtures/git-env.mjs";

const fixtures = [];
afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });
function run(cwd, bin, args, env = fixtureGitEnv()) {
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
  for (const file of ["release.mjs", "release-manifests.mjs", "release-prepare.mjs", "release-tarball.mjs", "verification-version-policy.mjs"]) copyFileSync(new URL(`../scripts/${file}`, import.meta.url), join(repo, "scripts", file));
  if (options.scriptEdit) writeFileSync(join(repo, "scripts/release.mjs"), options.scriptEdit(readFileSync(join(repo, "scripts/release.mjs"), "utf8")));
  if (options.prepareEdit) writeFileSync(join(repo, "scripts/release-prepare.mjs"), options.prepareEdit(readFileSync(join(repo, "scripts/release-prepare.mjs"), "utf8")));
  const version = "1.2.3", pkg = { name: "release-fixture", version, private: false };
  const lock = { name: pkg.name, version, lockfileVersion: 3, packages: { "": { name: pkg.name, version } } };
  writeFileSync(join(repo, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`); writeFileSync(join(repo, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  run(repo, "git", ["add", "."]); run(repo, "git", ["commit", "-m", "base"]); run(repo, "git", ["push", "-u", "origin", "main"]);
  const commandLog = join(root, "commands.log"), npm = join(bin, "npm");
  const realNpm = run(root, "sh", ["-c", "command -v npm"]);
  const realGit = run(root, "sh", ["-c", "command -v git"]), gitStub = join(bin, "git");
  writeFileSync(gitStub, `#!/bin/sh\nif [ "$1" = remote ] && [ "$2" = get-url ]; then if [ "$3" = --push ]; then [ "$PUSH_MISMATCH" = 1 ] && echo https://github.com/other/repo.git || echo "\${REMOTE_URL:-git@github.com:iamaamir/pi-bifrost.git}"; else echo "\${REMOTE_URL:-https://github.com/iamaamir/pi-bifrost.git}"; fi; exit 0; fi\nif [ "$1" = tag ] && [ "$FAIL_TAG" = 1 ]; then exit 1; fi\nif [ "$1" = -c ] && [ "$3" = push ]; then echo push >> "$PUSH_LOG"; [ "$FAIL_PUSH" = 1 ] && exit 1; fi\nexec ${realGit} "$@"\n`); chmodSync(gitStub, 0o755);
  writeFileSync(npm, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$RECORD_LOG"\ncase "$1" in\nview) echo 'E404' >&2; exit 1 ;;\npack) [ "$REAL_PACK" = 1 ] && exec "${realNpm}" "$@"; mkdir -p "$4/package"; [ "$MISSING_MANIFEST" = 1 ] || printf '{"name":"%s","version":"%s"}\\n' "\${PACK_NAME:-release-fixture}" "\${PACK_VERSION:-1.2.4}" > "$4/package/package.json"; [ "$MALICIOUS_ARCHIVE" = 1 ] && ln -s /etc/passwd "$4/package/evil"; COPYFILE_DISABLE=1 tar --format=ustar -cf "$4/package.tar" -C "$4" package; [ "$DUPLICATE_MANIFEST" = 1 ] && COPYFILE_DISABLE=1 tar --format=ustar -rf "$4/package.tar" -C "$4" package/package.json; gzip -c "$4/package.tar" > "$4/release-fixture-1.2.4.tgz"; [ "$CORRUPT_ARCHIVE" = 1 ] && printf corrupt > "$4/release-fixture-1.2.4.tgz"; integrity=$(openssl dgst -sha512 -binary "$4/release-fixture-1.2.4.tgz" | openssl base64 -A); [ "$BAD_DIGEST" = 1 ] && integrity=wrong; [ "$PACK_SYMLINK" = 1 ] && ln -sf "$LATE_MARKER" "$4/release-fixture-1.2.4.tgz"; meta=$(printf '{"name":"release-fixture","version":"1.2.4","filename":"release-fixture-1.2.4.tgz","integrity":"sha512-%s"}' "$integrity"); if [ "$KEYED_PACK" = 1 ]; then printf '{"release-fixture":%s}\\n' "$meta"; else printf '[%s]\\n' "$meta"; fi ;;\npublish) [ -z "$PACK_CAPTURE" ] || cp "$2" "$PACK_CAPTURE"; if [ "$SLOW_PUBLISH" = 1 ]; then (sleep 0.15; echo late >> "$LATE_MARKER") & wait; fi; [ "$FAIL_PUBLISH" = 1 ] && exit 1 ;;\nesac\nexit 0\n`); chmodSync(npm, 0o755);
  const env = { ...fixtureGitEnv(), PATH: `${bin}:${process.env.PATH}`, TMPDIR: root, npm_config_offline: "true", RECORD_LOG: commandLog, PUSH_LOG: join(root, "push.log"), ...options.env };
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
function cleanupRace(mode, target) {
  const inject = mode === "tempInode"
    ? 'writeFileSync(`${item.update}.intruder`, "external temp bytes\\n"); renameSync(`${item.update}.intruder`, item.update)'
    : mode === "tempBytes"
      ? 'writeFileSync(item.update, Buffer.alloc(item.installedBytes.length, 0x42))'
      : 'rmSync(item.backup); symlinkSync(process.env.CLEANUP_TARGET, item.backup)';
  const anchor = mode === "backupSymlink"
    ? 'writeExclusive(item.backup, bytes, identity, (snapshot) => { item.backupSnapshot = snapshot; });'
    : 'writeExclusive(item.update, item.installedBytes, identity, (snapshot) => { item.updateSnapshot = snapshot; });';
  const f = fixture({ env: { CLEANUP_TARGET: target }, prepareEdit: (source) => source.replace('import { closeSync,', 'import { symlinkSync } from "node:fs";\nimport { closeSync,').replace(anchor, `${anchor}\n      if (item.path === manifests.packagePath) { ${inject}; throw new Error("injected cleanup race"); }`) });
  return { f, result: f.exec("--prepare", "--patch") };
}
function concurrentRollback(mode) {
  const faults = {
    inPlace: 'writeFileSync(staged[0].path, "external in-place bytes\\n")',
    replacedInode: 'writeFileSync(`${staged[0].path}.intruder`, "external replacement bytes\\n"); renameSync(`${staged[0].path}.intruder`, staged[0].path)',
    sameContentInode: 'writeFileSync(`${staged[0].path}.intruder`, staged[0].installedBytes); renameSync(`${staged[0].path}.intruder`, staged[0].path)',
    modifiedBackup: 'writeFileSync(staged[0].backup, Buffer.alloc(10 * 1024 * 1024 + 1, 0x42))',
    backupInode: 'writeFileSync(`${staged[0].backup}.intruder`, staged[0].bytes); renameSync(`${staged[0].backup}.intruder`, staged[0].backup)',
  };
  const anchor = '      // A concurrent edit between the ownership check and rename cannot be excluded.';
  const f = fixture({ prepareEdit: (source) => source.replace(anchor, `      if (replaced.length === 1) { ${faults[mode]}; throw new Error("injected second rename failure"); }\n${anchor}`) });
  const unrelatedPath = join(f.repo, "unrelated.txt"); writeFileSync(unrelatedPath, "unrelated stays\n"); commitCurrent(f, "unrelated fixture");
  const originalPackage = readFileSync(f.pkgPath), originalLock = readFileSync(f.lockPath);
  const result = f.exec("--prepare", "--patch");
  const recovery = /(?:verified|unverified) recovery (?:copy|path preserved) ([^;]+)/.exec(result.stderr)?.[1];
  return { f, result, recovery, originalPackage, originalLock, unrelatedPath };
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
  it("preserves file modes with a restrictive umask", () => {
    const f = fixture({ scriptEdit: (source) => source.replace("#!/usr/bin/env node\n", "#!/usr/bin/env node\nprocess.umask(0o077);\n") });
    for (const path of [f.pkgPath, f.lockPath]) chmodSync(path, 0o644);
    const result = f.exec("--prepare", "--patch");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([f.pkgPath, f.lockPath].map((path) => lstatSync(path).mode & 0o777), [0o644, 0o644]);
  });
  it("rejects a concurrent manifest edit at the real prepare boundary without clobbering bytes", () => {
    const f = fixture({ scriptEdit: (source) => source.replace("#!/usr/bin/env node\n", '#!/usr/bin/env node\nimport { readFileSync, writeFileSync } from "node:fs";\n').replace("prepareFiles(manifests, target);", 'writeFileSync(manifests.packagePath, readFileSync(manifests.packagePath, "utf8").replace("\\"private\\": false", "\\"private\\": true")); prepareFiles(manifests, target);') });
    const expectedPackage = readFileSync(f.pkgPath, "utf8").replace('"private": false', '"private": true');
    const expectedLock = readFileSync(f.lockPath);
    const result = f.exec("--prepare", "--patch"); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /manifest changed concurrently/);
    assert.equal(readFileSync(f.pkgPath, "utf8"), expectedPackage);
    assert.deepEqual(readFileSync(f.lockPath), expectedLock);
  });
  it("does not remove pre-existing temp collision", () => {
    const f = fixture({ prepareEdit: (source) => source.replace('`${path}.release-${process.pid}-${Math.random().toString(16).slice(2)}`', '`${path}.release-fixed`') });
    const collision = join(f.repo, "package.json.release-fixed"); writeFileSync(collision, "owned collision"); commitCurrent(f);
    const result = f.exec("--prepare", "--patch"); assert.notEqual(result.status, 0);
    assert.equal(readFileSync(collision, "utf8"), "owned collision");
  });
  it("cleans short-write temp after staged file creation", () => {
    const f = fixture({ prepareEdit: (source) => source.replace('writeFileSync(fd, data);', 'writeFileSync(fd, data.subarray(0, 7)); throw new Error("injected short write");') });
    const before = [readFileSync(f.pkgPath), readFileSync(f.lockPath)]; const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0); assert.match(result.stderr, /injected short write/);
    assert.deepEqual([readFileSync(f.pkgPath), readFileSync(f.lockPath)], before);
    assert.equal(readdirSync(f.repo).some((name) => /\.(?:release|rollback)-/.test(name)), false);
  });
  it("restores first manifest when second staged rename fails", () => {
    const f = fixture({ prepareEdit: (source) => source.replace('renameSync(item.update, item.path);', 'if (replaced.length === 1) throw new Error("injected second rename failure");\n      renameSync(item.update, item.path);') });
    const before = [readFileSync(f.pkgPath), readFileSync(f.lockPath)]; const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0); assert.match(result.stderr, /prior files restored/);
    assert.deepEqual([readFileSync(f.pkgPath), readFileSync(f.lockPath)], before);
    assert.equal(readdirSync(f.repo).some((name) => /\.(?:release|rollback)-/.test(name)), false);
  });
  it("records a completed first rename even when its postcheck throws", () => {
    const f = fixture({ prepareEdit: (source) => source.replace("readRegularFileSnapshot(item.path, item.installedSnapshot);", 'throw new Error("post-rename fault");') });
    const before = [readFileSync(f.pkgPath), readFileSync(f.lockPath)];
    const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /prior files restored.*post-rename fault/);
    assert.deepEqual([readFileSync(f.pkgPath), readFileSync(f.lockPath)], before);
  });
  it("restores the first manifest even if concurrent bytes prevent restoring the second", () => {
    const f = fixture({ prepareEdit: (source) => source.replace("readRegularFileSnapshot(item.path, item.installedSnapshot);", 'if (replaced.length === 2) writeFileSync(item.path, "concurrent lock bytes"); readRegularFileSnapshot(item.path, item.installedSnapshot);') });
    const before = [readFileSync(f.pkgPath), readFileSync(f.lockPath)];
    const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0);
    const recovery = /verified recovery copy ([^;]+)/.exec(result.stderr)?.[1];
    assert.ok(recovery, result.stderr);
    assert.deepEqual(readFileSync(recovery), before[1]);
    assert.deepEqual(readFileSync(f.pkgPath), before[0]);
    assert.equal(readFileSync(f.lockPath, "utf8"), "concurrent lock bytes");
  });
  it("preserves in-place concurrent bytes and verified original backup during rollback", () => {
    const { f, result, recovery, originalPackage, originalLock, unrelatedPath } = concurrentRollback("inPlace");
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.pkgPath, "utf8"), "external in-place bytes\n");
    assert.ok(recovery, result.stderr); assert.equal(result.stderr.includes(`verified recovery copy ${recovery}`), true);
    assert.deepEqual(readFileSync(recovery), originalPackage); assert.deepEqual(readFileSync(f.lockPath), originalLock);
    assert.equal(readFileSync(unrelatedPath, "utf8"), "unrelated stays\n");
  });
  it("preserves replacement inode and verified original backup during rollback", () => {
    const { f, result, recovery, originalPackage, originalLock, unrelatedPath } = concurrentRollback("replacedInode");
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.pkgPath, "utf8"), "external replacement bytes\n");
    assert.ok(recovery, result.stderr); assert.equal(result.stderr.includes(`verified recovery copy ${recovery}`), true);
    assert.deepEqual(readFileSync(recovery), originalPackage); assert.deepEqual(readFileSync(f.lockPath), originalLock);
    assert.equal(readFileSync(unrelatedPath, "utf8"), "unrelated stays\n");
  });
  it("preserves a replacement inode even when bytes match installed content", () => {
    const { f, result, recovery, originalPackage, originalLock } = concurrentRollback("sameContentInode");
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.pkgPath, "utf8"), originalPackage.toString().replace('"version": "1.2.3"', '"version": "1.2.4"'));
    assert.ok(recovery, result.stderr);
    assert.deepEqual(readFileSync(recovery), originalPackage); assert.deepEqual(readFileSync(f.lockPath), originalLock);
  });
  it("retains oversized changed backup as unverified when rollback fails", () => {
    const { f, result, recovery, originalLock, unrelatedPath } = concurrentRollback("modifiedBackup");
    const externalBackup = Buffer.alloc(10 * 1024 * 1024 + 1, 0x42);
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.pkgPath, "utf8").includes('"version": "1.2.4"'), true);
    assert.ok(recovery, result.stderr); assert.equal(result.stderr.includes(`unverified recovery path preserved ${recovery}`), true);
    assert.equal(result.stderr.includes("verified recovery copy"), false);
    assert.deepEqual(readFileSync(recovery), externalBackup); assert.deepEqual(readFileSync(f.lockPath), originalLock);
    assert.equal(readFileSync(unrelatedPath, "utf8"), "unrelated stays\n");
  });
  it("retains same-byte replacement backup inode as unverified", () => {
    const { f, result, recovery, originalLock } = concurrentRollback("backupInode");
    assert.notEqual(result.status, 0); assert.ok(recovery, result.stderr);
    assert.equal(result.stderr.includes(`unverified recovery path preserved ${recovery}`), true);
    assert.equal(result.stderr.includes("verified recovery copy"), false);
    assert.equal(readFileSync(recovery, "utf8"), readFileSync(f.pkgPath, "utf8").replace('"version": "1.2.4"', '"version": "1.2.3"'));
    assert.deepEqual(readFileSync(f.lockPath), originalLock);
  });
  it("preserves changed temp inode and reports cleanup uncertainty", () => {
    const target = join(tmpdir(), `bifrost-release-cleanup-${process.pid}`); writeFileSync(target, "outside target bytes");
    const { f, result } = cleanupRace("tempInode", target);
    const tempPath = /cleanup left changed paths untouched: ([^;]+)/.exec(result.stderr)?.[1];
    assert.notEqual(result.status, 0); assert.ok(tempPath, result.stderr);
    assert.equal(readFileSync(tempPath, "utf8"), "external temp bytes\n");
    assert.equal(readFileSync(target, "utf8"), "outside target bytes");
    assert.equal(readFileSync(f.pkgPath, "utf8").includes('"version": "1.2.3"'), true);
    rmSync(target, { force: true });
  });
  it("keeps same-inode, same-length staging edits during cleanup", () => {
    const { f, result } = cleanupRace("tempBytes");
    const path = /cleanup left changed paths untouched: ([^;]+)/.exec(result.stderr)?.[1];
    assert.notEqual(result.status, 0); assert.ok(path, result.stderr);
    assert.deepEqual(readFileSync(path), Buffer.alloc(readFileSync(f.pkgPath).length, 0x42));
  });
  it("preserves backup symlink and target during cleanup", () => {
    const target = join(tmpdir(), `bifrost-release-cleanup-${process.pid}-link`); writeFileSync(target, "outside symlink target");
    const { result } = cleanupRace("backupSymlink", target);
    const backupPath = /cleanup left changed paths untouched: ([^;]+)/.exec(result.stderr)?.[1];
    assert.notEqual(result.status, 0); assert.ok(backupPath, result.stderr);
    assert.equal(lstatSync(backupPath).isSymbolicLink(), true); assert.equal(readlinkSync(backupPath), target);
    assert.equal(readFileSync(target, "utf8"), "outside symlink target");
    rmSync(target, { force: true });
  });
  it("rejects oversized initial manifest before parsing or changing bytes", () => {
    const f = fixture();
    const bytes = Buffer.concat([Buffer.from('{"name":"release-fixture","version":"1.2.3"}'), Buffer.alloc(10 * 1024 * 1024 + 1, 0x20)]);
    writeFileSync(f.pkgPath, bytes); commitCurrent(f, "oversized manifest");
    const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0); assert.match(result.stderr, /exceeds bounded file size/);
    assert.deepEqual(readFileSync(f.pkgPath), bytes);
  });
  it("bounds late manifest growth after initial snapshot", () => {
    const f = fixture({ scriptEdit: (source) => source.replace("#!/usr/bin/env node\n", '#!/usr/bin/env node\nimport { readFileSync, writeFileSync } from "node:fs";\n').replace("prepareFiles(manifests, target);", 'writeFileSync(manifests.packagePath, Buffer.concat([readFileSync(manifests.packagePath), Buffer.alloc(10 * 1024 * 1024 + 1)])); prepareFiles(manifests, target);') });
    const original = readFileSync(f.pkgPath);
    const expected = Buffer.concat([original, Buffer.alloc(10 * 1024 * 1024 + 1)]);
    const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0); assert.match(result.stderr, /manifest changed concurrently/);
    assert.deepEqual(readFileSync(f.pkgPath), expected);
  });
  it("reports retained rollback copy if rollback itself fails", () => {
    const f = fixture({ env: { FAIL_ROLLBACK: "1" }, prepareEdit: (source) => source.replace('renameSync(item.update, item.path);', 'if (replaced.length === 1) throw new Error("injected second rename failure");\n      renameSync(item.update, item.path);').replace('renameSync(item.backup, item.path);', 'if (process.env.FAIL_ROLLBACK === "1") throw new Error("injected rollback failure"); renameSync(item.backup, item.path);') });
    const result = f.exec("--prepare", "--patch"); assert.notEqual(result.status, 0);
    const recovery = /verified recovery copy ([^;]+)/.exec(result.stderr)?.[1]; assert.ok(recovery, result.stderr); assert.equal(readFileSync(recovery, "utf8"), readFileSync(f.pkgPath, "utf8").replace('"version": "1.2.4"', '"version": "1.2.3"'));
  });
  it("reaches and rejects symlink and duplicate-key guards on clean committed fixtures", () => {
    const f = fixture(), external = join(f.root, "outside.json");
    writeFileSync(external, '{"name":"release-fixture","version":"1.2.3"}\n'); rmSync(f.pkgPath); symlinkSync(external, f.pkgPath); commitCurrent(f, "symlink package");
    const symlinkResult = f.exec("--prepare", "--patch"); assert.notEqual(symlinkResult.status, 0); assert.match(symlinkResult.stderr, /regular non-symlink/);
    assert.equal(readFileSync(external, "utf8"), '{"name":"release-fixture","version":"1.2.3"}\n');
    rmSync(f.pkgPath); writeFileSync(f.pkgPath, '{"name":"release-fixture","version":"1.2.3","version":"1.2.3"}\n'); commitCurrent(f, "duplicate version");
    const duplicateResult = f.exec("--prepare", "--patch"); assert.notEqual(duplicateResult.status, 0); assert.match(duplicateResult.stderr, /duplicate JSON key/);
  });
  it("omits credential-bearing rejected remote URLs from errors and logs", () => {
    const secret = "release-url-secret-canary";
    const f = fixture({ env: { REMOTE_URL: `https://user:${secret}@github.com/other/repo.git` } }); commitVersion(f);
    const result = f.exec("--finalize", "--version", "1.2.4");
    assert.notEqual(result.status, 0);
    assert.equal(`${result.stdout}\n${result.stderr}\n${f.commands().join("\n")}`.includes(secret), false);
  });
  it("rejects mismatched package and lock versions", () => {
    const f = fixture(); writeFileSync(f.lockPath, readFileSync(f.lockPath, "utf8").replaceAll("1.2.3", "1.2.2"));
    commitCurrent(f, "mismatched lockfile version");
    const before = [readFileSync(f.pkgPath), readFileSync(f.lockPath)];
    const result = f.exec("--prepare", "--patch");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /package.json and package-lock.json name\/version mismatch/);
    assert.deepEqual([readFileSync(f.pkgPath), readFileSync(f.lockPath)], before);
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
  it("accepts keyed npm pack metadata and pushes the tag object for verified main", () => {
    const f = fixture({ env: { KEYED_PACK: "1" } }); commitVersion(f);
    const head = run(f.repo, "git", ["rev-parse", "HEAD"]);
    const result = f.exec("--finalize", "--version", "1.2.4");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(run(f.root, "git", ["--git-dir", f.bare, "rev-parse", "refs/tags/v1.2.4^{commit}"]), head);
    assert.match(result.stdout, /Created and pushed tag v1\.2\.4\. No package was published\./);
    assert.match(result.stdout, /ask the repository owner .* Do not rerun --finalize/);
    const retry = f.exec("--finalize", "--version", "1.2.4", "--publish");
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /tag v1\.2\.4 already exists/);
    assert.equal(f.commands().some((line) => line.startsWith("publish ")), false);
  });
  it("uses real offline npm pack with prepack stdout and publishes the built file to a stub", () => {
    const f = fixture({ env: { REAL_PACK: "1" } });
    f.env.PACK_CAPTURE = join(f.root, "captured.tgz");
    const pkg = JSON.parse(readFileSync(f.pkgPath));
    pkg.scripts = { prepack: "echo prepack-output && mkdir -p dist && echo built > dist/router.js" };
    pkg.files = ["dist/router.js"];
    writeFileSync(f.pkgPath, JSON.stringify(pkg));
    writeFileSync(join(f.repo, ".gitignore"), "/dist/\n");
    commitVersion(f);
    const result = f.exec("--finalize", "--version", "1.2.4", "--publish");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(run(f.root, "tar", ["-xOf", f.env.PACK_CAPTURE, "package/dist/router.js"]), "built");
  });
  it("reports phase and artifact ownership when a post-pack main check fails", () => {
    const errors = [/stopped before tag creation; private artifact removed/, /local tag created; no push or publish attempted; artifact retained/, /tag pushed; no publish attempted; inspect retained artifact/];
    for (const [i, expected] of errors.entries()) {
      const f = fixture({ scriptEdit: (source) => source.replace("function assertReleaseHead(version, initialHead) {", `let checkpoint = 0;\nfunction assertReleaseHead(version, initialHead) { if (checkpoint++ === ${i}) throw new Error("authority changed");`) });
      commitVersion(f);
      const result = f.exec("--finalize", "--version", "1.2.4", "--publish");
      assert.notEqual(result.status, 0); assert.match(result.stderr, expected);
      assert.equal(readdirSync(f.root).some((name) => name.startsWith("bifrost-release-")), i > 0);
      assert.equal(run(f.repo, "git", ["tag", "--list"]) !== "", i > 0);
      assert.equal(f.pushes().length, i === 2 ? 1 : 0);
      assert.equal(f.commands().some((line) => line.startsWith("publish ")), false);
    }
  });
  it("rejects digest mismatch and unsafe or corrupt archives before tag or push", () => {
    const failures = { BAD_DIGEST: /digest does not match/, PACK_SYMLINK: /regular non-symlink/, CORRUPT_ARCHIVE: /valid bounded gzip tar/, DUPLICATE_MANIFEST: /duplicate package manifest/, PACK_NAME: /manifest identity does not match/, PACK_VERSION: /manifest identity does not match/, MISSING_MANIFEST: /missing package\/package.json/, MALICIOUS_ARCHIVE: /unsupported tar entry/ };
    for (const [mode, error] of Object.entries(failures)) {
      const marker = join(tmpdir(), `bifrost-release-target-${process.pid}-${mode}`); writeFileSync(marker, "artifact");
      const f = fixture({ env: { [mode]: "1", LATE_MARKER: marker } }); commitVersion(f);
      const result = f.exec("--finalize", "--version", "1.2.4"); assert.notEqual(result.status, 0);
      assert.match(result.stderr, error);
      assert.deepEqual(f.pushes(), []); assert.equal(run(f.repo, "git", ["tag", "--list"]), ""); rmSync(marker, { force: true });
    }
  });
  it("removes private archive when tag creation outcome is uncertain", () => {
    const f = fixture({ env: { FAIL_TAG: "1" } }); commitVersion(f);
    const result = f.exec("--finalize", "--version", "1.2.4"); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /local tag creation outcome uncertain.*private artifact removed/);
    assert.equal(result.stderr.includes("artifact retained at"), false); assert.deepEqual(f.pushes(), []);
    assert.deepEqual(readdirSync(f.root).filter((name) => name.startsWith("bifrost-release-")), []);
  });
  it("does not retry uncertain push", () => {
    const f = fixture({ env: { FAIL_PUSH: "1" } }); commitVersion(f);
    const result = f.exec("--finalize", "--version", "1.2.4", "--publish"); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /tag push outcome uncertain.*no retry attempted.*artifact retained at/);
    assert.equal(f.pushes().length, 1); assert.equal(f.commands().some((line) => line.startsWith("publish ")), false);
  });
  it("timeout reports uncertain publish and delayed child effect is not retried", () => {
    const marker = join(tmpdir(), `bifrost-release-late-${process.pid}`); rmSync(marker, { force: true });
    const f = fixture({ env: { SLOW_PUBLISH: "1", LATE_MARKER: marker }, scriptEdit: (source) => source.replace('["publish", artifact.path, "--registry", REGISTRY], { timeout: 120_000 }', '["publish", artifact.path, "--registry", REGISTRY], { timeout: 30 }') });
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
