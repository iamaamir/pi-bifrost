import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseVersionJson } from "./verification-version-policy.mjs";

export function regularFile(path) {
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error(`${path} must be a regular non-symlink file`);
  return info;
}

export function versionTokens(bytes, kind) {
  const parsed = parseVersionJson(bytes, kind);
  return parsed.versions.map(({ value, start, end }) => ({ value, start: start - 1, end: end + 1 }));
}

export function readManifests(root, parseVersion) {
  const packagePath = join(root, "package.json");
  const lockPath = join(root, "package-lock.json");
  regularFile(packagePath); regularFile(lockPath);
  const packageBytes = readFileSync(packagePath);
  const lockBytes = readFileSync(lockPath);
  const packageText = parseVersionJson(packageBytes, "package").text;
  const lockText = parseVersionJson(lockBytes, "lock").text;
  const pkg = JSON.parse(packageText); const lock = JSON.parse(lockText);
  if (lock.name !== pkg.name || lock.packages?.[""]?.name !== pkg.name || lock.version !== pkg.version || lock.packages?.[""]?.version !== pkg.version) throw new Error("package.json and package-lock.json name/version mismatch");
  parseVersion(pkg.version);
  return { pkg, lock, packagePath, lockPath, packageText, lockText };
}
