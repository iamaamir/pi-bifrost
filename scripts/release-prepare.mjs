import { closeSync, fchmodSync, fchownSync, fstatSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { MAX_MANIFEST_BYTES, readRegularFileSnapshot, versionTokens } from "./release-manifests.mjs";

export function prepareFiles(manifests, target) {
  const replace = (text, tokens) => [...tokens].reverse().reduce((out, token) => out.slice(0, token.start) + JSON.stringify(target) + out.slice(token.end), text);
  const staged = [];
  const retainedRecovery = new Set();
  let failure;
  try {
    for (const [path, text, bytes, identity, kind] of [[manifests.packagePath, manifests.packageText, manifests.packageBytes, manifests.packageIdentity, "package"], [manifests.lockPath, manifests.lockText, manifests.lockBytes, manifests.lockIdentity, "lock"]]) {
      assertUnchanged(path, bytes, identity);
      const installedBytes = Buffer.from(replace(text, versionTokens(text, kind)));
      if (installedBytes.length > MAX_MANIFEST_BYTES) throw new Error(`${path} prepared manifest exceeds bounded file size`);
      const item = { path, bytes, identity, update: `${path}.release-${process.pid}-${Math.random().toString(16).slice(2)}`, backup: `${path}.rollback-${process.pid}`, installedBytes };
      staged.push(item);
      writeExclusive(item.update, item.installedBytes, identity, (snapshot) => { item.updateSnapshot = snapshot; });
      writeExclusive(item.backup, bytes, identity, (snapshot) => { item.backupSnapshot = snapshot; });
    }
    assertStagedFiles(staged);
    replaceStagedFiles(staged, retainedRecovery);
  } catch (error) { failure = error; }

  const uncertainPaths = cleanupStaged(staged, retainedRecovery);
  if (uncertainPaths.length) throw new Error(`release cleanup left changed paths untouched: ${uncertainPaths.join(", ")}${failure ? `; original error: ${failure.message}` : ""}`);
  if (failure) throw failure;
}

function cleanupStaged(staged, retainedRecovery) {
  const uncertain = [];
  for (const item of staged) {
    if (item.updateSnapshot && !removeOwnedFile(item.update, item.updateSnapshot)) uncertain.push(item.update);
    if (item.backupSnapshot && !retainedRecovery.has(item.backup) && !removeOwnedFile(item.backup, item.backupSnapshot)) uncertain.push(item.backup);
  }
  return uncertain;
}

function removeOwnedFile(path, snapshot) {
  if (!pathMayExist(path)) return true;
  if (!snapshot.bytes) return false;
  try {
    readRegularFileSnapshot(path, snapshot);
    // Filesystem has no unlink-if-inode operation; a final replacement between check and unlink cannot be excluded.
    rmSync(path);
    return true;
  } catch { return false; }
}

function pathMayExist(path) {
  try { lstatSync(path); return true; } catch (error) { return error.code !== "ENOENT"; }
}

function assertStagedFiles(staged) {
  for (const item of staged) assertUnchanged(item.path, item.bytes, item.identity);
}

function assertUnchanged(path, bytes, identity) {
  try { readRegularFileSnapshot(path, { bytes, identity }); }
  catch { throw new Error(`manifest changed concurrently; refusing replacement: ${path}`); }
}

function replaceStagedFiles(staged, retainedRecovery) {
  const replaced = [];
  try {
    for (const item of staged) {
      assertUnchanged(item.path, item.bytes, item.identity);
      assertUnchanged(item.update, item.installedBytes, item.updateSnapshot.identity);
      assertUnchanged(item.backup, item.bytes, item.backupSnapshot.identity);
      // A concurrent edit between the ownership check and rename cannot be excluded.
      renameSync(item.update, item.path);
      replaced.push(item);
      item.installedSnapshot = item.updateSnapshot;
      item.updateSnapshot = undefined;
      readRegularFileSnapshot(item.path, item.installedSnapshot);
    }
  } catch (error) {
    const failures = rollbackReplaced(replaced, retainedRecovery);
    if (failures.length) throw new Error(`manifest replacement failed and rollback uncertain; inspect both manifests manually; ${failures.join("; ")}; original error: ${error.message}`);
    throw new Error(`manifest replacement failed; prior files restored: ${error.message}`);
  }
}

function rollbackReplaced(replaced, retainedRecovery) {
  const failures = [];
  for (const item of replaced.reverse()) {
    try {
      readRegularFileSnapshot(item.backup, item.backupSnapshot);
      readRegularFileSnapshot(item.path, item.installedSnapshot);
      renameSync(item.backup, item.path);
      item.backupSnapshot = undefined;
    } catch (error) {
      retainedRecovery.add(item.backup);
      failures.push(`${recoveryNote(item)}; rollback error: ${error.message}`);
    }
  }
  return failures;
}

function recoveryNote(item) {
  try {
    readRegularFileSnapshot(item.backup, item.backupSnapshot);
    return `verified recovery copy ${item.backup}`;
  } catch {
    return pathMayExist(item.backup) ? `unverified recovery path preserved ${item.backup}` : "no recovery copy remains";
  }
}

function writeExclusive(path, data, owner, markCreated) {
  const fd = openSync(path, "wx", owner.mode & 0o777);
  try {
    markCreated({});
    fchownSync(fd, owner.uid, owner.gid);
    fchmodSync(fd, owner.mode & 0o7777);
    writeFileSync(fd, data);
  } finally {
    try {
      const identity = fstatSync(fd);
      const bytes = identity.size <= data.length ? data.subarray(0, identity.size) : undefined;
      markCreated({ identity, bytes });
    } finally { closeSync(fd); }
  }
}
