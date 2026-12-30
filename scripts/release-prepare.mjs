import { closeSync, existsSync, fchownSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { regularFile, versionTokens } from "./release-manifests.mjs";

export function prepareFiles(manifests, target) {
  const replace = (text, tokens) => [...tokens].reverse().reduce((out, token) => out.slice(0, token.start) + JSON.stringify(target) + out.slice(token.end), text);
  const staged = [];
  let retainedRecovery;
  try {
    for (const [path, text, kind] of [[manifests.packagePath, manifests.packageText, "package"], [manifests.lockPath, manifests.lockText, "lock"]]) {
      const info = regularFile(path), old = readFileSync(path);
      const tokens = versionTokens(text, kind);
      const next = replace(text, tokens);
      const item = { path, mode: info.mode, uid: info.uid, gid: info.gid, update: `${path}.release-${process.pid}-${Math.random().toString(16).slice(2)}`, backup: `${path}.rollback-${process.pid}`, updateCreated: false, backupCreated: false };
      staged.push(item);
      writeExclusive(item.update, next, item, () => { item.updateCreated = true; });
      writeExclusive(item.backup, old, item, () => { item.backupCreated = true; });
    }
    replaceStagedFiles(staged, (path) => { retainedRecovery = path; });
  } finally {
    for (const item of staged) for (const [path, created] of [[item.update, item.updateCreated], [item.backup, item.backupCreated]]) if (created && path !== retainedRecovery && existsSync(path)) rmSync(path, { force: true });
  }
}

function replaceStagedFiles(staged, retainRecovery) {
  let replaced = 0;
  try {
    for (const item of staged) { renameSync(item.update, item.path); item.updateCreated = false; replaced++; }
    return undefined;
  } catch (error) {
    let recoveryPath;
    try {
      for (let i = replaced - 1; i >= 0; i--) {
        const item = staged[i]; recoveryPath = item.backup;
        renameSync(item.backup, item.path); item.backupCreated = false;
      }
    } catch (rollbackError) {
      retainRecovery(recoveryPath);
      throw new Error(`manifest replacement failed and rollback uncertain; inspect both manifests manually; complete recovery copy ${recoveryPath}; rollback error: ${rollbackError.message}; original error: ${error.message}`);
    }
    throw new Error(`manifest replacement failed; prior files restored: ${error.message}`);
  }
}

function writeExclusive(path, data, owner, markCreated) {
  const fd = openSync(path, "wx", owner.mode & 0o777);
  markCreated();
  try { fchownSync(fd, owner.uid, owner.gid); writeFileSync(fd, data); } finally { closeSync(fd); }
}
