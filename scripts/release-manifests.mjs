import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function versionTokens(text, kind) {
  let index = 0;
  const versions = [];
  const whitespace = () => { while (/\s/u.test(text[index] ?? "")) index++; };
  function string() {
    const start = index++;
    while (index < text.length) {
      if (text[index] === "\\") { index += 2; continue; }
      if (text[index++] === '"') return { value: JSON.parse(text.slice(start, index)), start, end: index };
    }
    throw new Error("invalid manifest JSON string");
  }
  function value(path, depth = 0) {
    if (depth > 128) throw new Error("manifest JSON nesting too deep");
    whitespace();
    if (text[index] === "{") {
      index++; whitespace(); const keys = new Set();
      if (text[index] === "}") { index++; return; }
      while (true) {
        whitespace(); if (text[index] !== '"') throw new Error("invalid manifest JSON object");
        const key = string().value;
        if (keys.has(key)) throw new Error("duplicate manifest JSON key"); keys.add(key);
        whitespace(); if (text[index++] !== ":") throw new Error("invalid manifest JSON object");
        value([...path, key], depth + 1); whitespace();
        if (text[index] === "}") { index++; return; }
        if (text[index++] !== ",") throw new Error("invalid manifest JSON object");
      }
    }
    if (text[index] === "[") {
      index++; whitespace(); if (text[index] === "]") { index++; return; }
      let item = 0;
      while (true) { value([...path, String(item++)], depth + 1); whitespace(); if (text[index] === "]") { index++; return; } if (text[index++] !== ",") throw new Error("invalid manifest JSON array"); }
    }
    if (text[index] === '"') {
      const token = string();
      const isVersion = kind === "package" ? path.length === 1 && path[0] === "version"
        : path.length === 1 && path[0] === "version" || path.length === 3 && path[0] === "packages" && path[1] === "" && path[2] === "version";
      if (isVersion) {
        if (text.slice(token.start + 1, token.end - 1).includes("\\")) throw new Error("escaped manifest version token");
        versions.push({ value: token.value, start: token.start, end: token.end });
      }
      return;
    }
    const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/u.exec(text.slice(index));
    if (!match) throw new Error("invalid manifest JSON value"); index += match[0].length;
  }
  value([]); whitespace();
  if (index !== text.length || versions.length !== (kind === "package" ? 1 : 2)) throw new Error("manifest version tokens are missing or ambiguous");
  JSON.parse(text);
  return versions;
}

export function regularFile(path) {
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error(`${path} must be a regular non-symlink file`);
  return info;
}

export function readManifests(root, parseVersion) {
  const packagePath = join(root, "package.json");
  const lockPath = join(root, "package-lock.json");
  regularFile(packagePath); regularFile(lockPath);
  const packageText = readFileSync(packagePath, "utf8");
  const lockText = readFileSync(lockPath, "utf8");
  versionTokens(packageText, "package"); versionTokens(lockText, "lock");
  const pkg = JSON.parse(packageText); const lock = JSON.parse(lockText);
  if (lock.name !== pkg.name || lock.packages?.[""]?.name !== pkg.name || lock.version !== pkg.version || lock.packages?.[""]?.version !== pkg.version) throw new Error("package.json and package-lock.json name/version mismatch");
  parseVersion(pkg.version);
  return { pkg, lock, packagePath, lockPath, packageText, lockText };
}
