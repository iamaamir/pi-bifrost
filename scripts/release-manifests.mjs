import { constants, fstatSync, lstatSync, openSync, closeSync, readSync } from "node:fs";
import { join } from "node:path";
import { parseVersionJson } from "./verification-version-policy.mjs";

// The trusted verification judge will not admit a larger manifest blob.
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

export function regularFile(path) {
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error(`${path} must be a regular non-symlink file`);
  return info;
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;
}

function sameSnapshot(a, b) {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function validateReadStart(path, info, expected) {
  const maxBytes = expected?.bytes?.length ?? expected?.maxBytes ?? MAX_MANIFEST_BYTES;
  if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size > maxBytes) {
    throw new Error(`${path} changed or exceeds bounded file size`);
  }
  if (expected?.identity && !sameIdentity(info, expected.identity)) throw new Error(`${path} identity changed`);
  if (expected?.bytes && info.size !== maxBytes) throw new Error(`${path} size changed`);
  return maxBytes;
}

function readAtMost(fd, maxBytes) {
  const buffer = Buffer.alloc(maxBytes + 1);
  let count = 0, read;
  do {
    read = readSync(fd, buffer, count, buffer.length - count, null);
    count += read;
  } while (read !== 0 && count < buffer.length);
  return { bytes: buffer.subarray(0, count), count };
}

function validateReadEnd(path, before, after, currentPath, count, maxBytes) {
  if (!sameSnapshot(before, after) || !sameSnapshot(after, currentPath) || count !== before.size || count > maxBytes) {
    throw new Error(`${path} changed during bounded read`);
  }
}

export function readRegularFileSnapshot(path, expected) {
  regularFile(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    const maxBytes = validateReadStart(path, before, expected);
    const result = readAtMost(fd, before.size);
    validateReadEnd(path, before, fstatSync(fd), lstatSync(path), result.count, maxBytes);
    if (expected?.bytes && !result.bytes.equals(expected.bytes)) throw new Error(`${path} bytes changed since validated snapshot`);
    return { bytes: result.bytes, identity: before };
  } finally { closeSync(fd); }
}

export function versionTokens(bytes, kind) {
  const parsed = parseVersionJson(bytes, kind);
  return parsed.versions.map(({ value, start, end }) => ({ value, start: start - 1, end: end + 1 }));
}

function manifestsMatch(pkg, lock) {
  return lock.name === pkg.name && lock.packages?.[""]?.name === pkg.name && lock.version === pkg.version && lock.packages?.[""]?.version === pkg.version;
}

export function readManifests(root, parseVersion) {
  const packagePath = join(root, "package.json");
  const lockPath = join(root, "package-lock.json");
  const packageSnapshot = readRegularFileSnapshot(packagePath);
  const lockSnapshot = readRegularFileSnapshot(lockPath);
  const packageBytes = packageSnapshot.bytes;
  const lockBytes = lockSnapshot.bytes;
  const packageText = parseVersionJson(packageBytes, "package").text;
  const lockText = parseVersionJson(lockBytes, "lock").text;
  const pkg = JSON.parse(packageText); const lock = JSON.parse(lockText);
  if (!manifestsMatch(pkg, lock)) throw new Error("package.json and package-lock.json name/version mismatch");
  parseVersion(pkg.version);
  return { pkg, lock, packagePath, lockPath, packageText, lockText, packageBytes, lockBytes, packageIdentity: packageSnapshot.identity, lockIdentity: lockSnapshot.identity };
}
