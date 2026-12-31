import { gunzipSync } from "node:zlib";
import { parseVersionJson } from "./verification-version-policy.mjs";

const BLOCK = 512;
const MAX_EXPANDED_BYTES = 100 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

function field(buffer, start, length) {
  const end = buffer.indexOf(0, start);
  return buffer.toString("utf8", start, end < 0 || end >= start + length ? start + length : end);
}

function tarNumber(buffer, start, length) {
  const raw = buffer.toString("ascii", start, start + length).replace(/\0.*$/, "").trim();
  if (!/^[0-7]+$/.test(raw)) throw new Error("packed artifact has malformed tar size or checksum");
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value)) throw new Error("packed artifact tar value exceeds safe range");
  return value;
}

function checkTarChecksum(header) {
  const expected = tarNumber(header, 148, 8);
  let actual = 0;
  for (let i = 0; i < BLOCK; i++) actual += i >= 148 && i < 156 ? 32 : header[i];
  if (actual !== expected) throw new Error("packed artifact has invalid tar header checksum");
}

function checkTarPath(path) {
  if (!path || (path !== "package" && !path.startsWith("package/")) || path.startsWith("/") || path.split("/").some((part) => part === ".." || part === "." || part === "")) throw new Error("packed artifact has unsafe tar path");
}

function tarEntryData(tar, offset, size) {
  if (size > tar.length - offset - BLOCK) throw new Error("packed artifact has truncated tar entry");
  return tar.subarray(offset + BLOCK, offset + BLOCK + size);
}

function isDirectoryEntry(type, size, path) {
  return type === 53 && size === 0 && (path === "package" || path.startsWith("package/"));
}

function tarEntry(tar, offset) {
  const header = tar.subarray(offset, offset + BLOCK);
  checkTarChecksum(header);
  const size = tarNumber(header, 124, 12);
  const type = header[156];
  const prefix = field(header, 345, 155);
  const base = field(header, 0, 100);
  const rawPath = prefix ? `${prefix}/${base}` : base;
  const path = type === 53 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  checkTarPath(path);
  if (type === 0 || type === 48) return { path, size, data: tarEntryData(tar, offset, size) };
  if (isDirectoryEntry(type, size, path)) return { path, size, data: undefined };
  throw new Error("packed artifact contains unsupported tar entry");
}

function assertPackageIdentity(data, name, version) {
  let pkg;
  try { pkg = JSON.parse(parseVersionJson(data, "package").text); } catch { throw new Error("packed artifact has invalid package manifest"); }
  if (pkg.name !== name || pkg.version !== version) throw new Error("packed artifact manifest identity does not match selected package/version");
}

function tarEnd(tar, offset) {
  const header = tar.subarray(offset, offset + BLOCK);
  if (!header.every((byte) => byte === 0)) return false;
  if (tar.length - offset < 2 * BLOCK || tar.subarray(offset).some((byte) => byte !== 0)) throw new Error("packed artifact has an invalid tar end marker");
  return true;
}

function manifestData(entry, prior) {
  if (entry.path !== "package/package.json") return prior;
  if (prior !== undefined) throw new Error("packed artifact has duplicate package manifest");
  if (entry.size > MAX_MANIFEST_BYTES) throw new Error("packed artifact package manifest exceeds size limit");
  return entry.data;
}

function archiveManifest(tar, name, version) {
  let offset = 0;
  let manifest;
  while (offset + BLOCK <= tar.length) {
    if (tarEnd(tar, offset)) {
      if (manifest === undefined) throw new Error("packed artifact is missing package/package.json");
      assertPackageIdentity(manifest, name, version);
      return;
    }
    const entry = tarEntry(tar, offset);
    manifest = manifestData(entry, manifest);
    offset += BLOCK + Math.ceil(entry.size / BLOCK) * BLOCK;
  }
  throw new Error("packed artifact is missing the tar end marker");
}

export function validateTarball(bytes, name, version) {
  let tar;
  try { tar = gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED_BYTES }); } catch { throw new Error("packed artifact is not a valid bounded gzip tar archive"); }
  archiveManifest(tar, name, version);
}
