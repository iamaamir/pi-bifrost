export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const PARSER_NODES = 1_000_000;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

function fail(message) {
  throw new Error(message);
}

function decode(bytes) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function escapeEnd(text, end) {
  if (end >= text.length) fail("invalid JSON escape");
  const escape = text.charCodeAt(end++);
  if (escape !== 0x75) {
    if (!'"\\/bfnrt'.includes(String.fromCharCode(escape))) fail("invalid JSON escape");
    return end;
  }
  if (!/^[a-fA-F0-9]{4}$/u.test(text.slice(end, end + 4))) fail("invalid JSON escape");
  return end + 4;
}

function stringEnd(text, index) {
  let end = index + 1;
  while (end < text.length) {
    const code = text.charCodeAt(end++);
    if (code === 0x22) return end;
    if (code < 0x20) fail("invalid JSON string");
    if (code === 0x5c) end = escapeEnd(text, end);
  }
  fail("unterminated JSON string");
}

function jsonString(text, index) {
  if (text[index] !== '"') fail("invalid JSON string");
  const end = stringEnd(text, index);
  return { end, value: JSON.parse(text.slice(index, end)) };
}

function whitespace(state) {
  while (/[\t\n\r ]/u.test(state.text[state.index] ?? "")) state.index++;
}

function parseObjectEntry(state, path, depth, keys) {
  whitespace(state);
  const key = jsonString(state.text, state.index);
  state.index = key.end;
  if (keys.has(key.value)) fail("duplicate JSON key");
  keys.add(key.value);
  whitespace(state);
  if (state.text[state.index++] !== ":") fail("invalid JSON object");
  parseValue(state, [...path, key.value], depth + 1);
}

function parseObject(state, path, depth) {
  state.index++;
  const keys = new Set();
  whitespace(state);
  if (state.text[state.index] === "}") { state.index++; return; }
  while (true) {
    parseObjectEntry(state, path, depth, keys);
    whitespace(state);
    if (state.text[state.index] === "}") { state.index++; return; }
    if (state.text[state.index++] !== ",") fail("invalid JSON object");
  }
}

function parseArray(state, path, depth) {
  state.index++;
  whitespace(state);
  if (state.text[state.index] === "]") { state.index++; return; }
  let element = 0;
  while (true) {
    parseValue(state, [...path, String(element++)], depth + 1);
    whitespace(state);
    if (state.text[state.index] === "]") { state.index++; return; }
    if (state.text[state.index++] !== ",") fail("invalid JSON array");
  }
}

function isVersionPath(kind, path) {
  return (kind === "package" && path.length === 1 && path[0] === "version")
    || (kind === "lock" && ((path.length === 1 && path[0] === "version")
      || (path.length === 3 && path[0] === "packages" && path[1] === "" && path[2] === "version")));
}

function parseString(state, path) {
  const start = state.index;
  const token = jsonString(state.text, start);
  if (isVersionPath(state.kind, path)) {
    if (state.text.slice(start + 1, token.end - 1).includes("\\")) fail("escaped version token");
    state.versions.push({ value: token.value, start: start + 1, end: token.end - 1 });
  }
  state.index = token.end;
}

function parsePrimitive(state) {
  const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/u.exec(state.text.slice(state.index));
  if (!match) fail("invalid JSON value");
  state.index += match[0].length;
}

function parseValue(state, path, depth) {
  if (++state.nodes > PARSER_NODES || depth > 128) fail("JSON parser bound exceeded");
  whitespace(state);
  if (state.text[state.index] === "{") return parseObject(state, path, depth);
  if (state.text[state.index] === "[") return parseArray(state, path, depth);
  if (state.text[state.index] === '"') return parseString(state, path);
  parsePrimitive(state);
}

export function parseVersionJson(input, kind) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  if (bytes.byteLength > MAX_MANIFEST_BYTES) fail("version manifest exceeds size bound");
  const state = { text: typeof input === "string" ? input : decode(bytes), index: 0, nodes: 0, versions: [], kind };
  parseValue(state, [], 0);
  whitespace(state);
  if (state.index !== state.text.length || state.versions.length !== (kind === "package" ? 1 : 2)) {
    fail("invalid version manifest shape");
  }
  return { text: state.text, versions: state.versions };
}

export function parseVersion(raw) {
  const match = typeof raw === "string" && raw.match(VERSION_PATTERN);
  if (!match) throw new Error(`Invalid version "${raw}", expected X.Y.Z`);
  // The release CLI must be able to represent each admitted component exactly.
  const components = match.slice(1).map(Number);
  if (components.some((component) => !Number.isSafeInteger(component))) throw new Error(`Invalid version "${raw}", components must be safe integers`);
  return { major: components[0], minor: components[1], patch: components[2] };
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (const key of ["major", "minor", "patch"]) if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  return 0;
}

function sameOutsideVersion(before, after) {
  if (before.versions.length !== after.versions.length) return false;
  let left = 0;
  let right = 0;
  for (let index = 0; index < before.versions.length; index++) {
    const oldToken = before.versions[index];
    const newToken = after.versions[index];
    if (before.text.slice(left, oldToken.start) !== after.text.slice(right, newToken.start)) return false;
    left = oldToken.end;
    right = newToken.end;
  }
  return before.text.slice(left) === after.text.slice(right);
}

export function trustedVersionUpdate(before, after, readBlob) {
  const names = ["package.json", "package-lock.json"];
  if (names.some((path) => before.get(path)?.mode !== "100644" || after.get(path)?.mode !== "100644")) return false;
  try {
    const oldPackage = parseVersionJson(readBlob(before.get(names[0])), "package");
    const newPackage = parseVersionJson(readBlob(after.get(names[0])), "package");
    const oldLock = parseVersionJson(readBlob(before.get(names[1])), "lock");
    const newLock = parseVersionJson(readBlob(after.get(names[1])), "lock");
    const oldVersions = [oldPackage.versions[0].value, ...oldLock.versions.map(({ value }) => value)];
    const newVersions = [newPackage.versions[0].value, ...newLock.versions.map(({ value }) => value)];
    return oldVersions.every((version) => version === oldVersions[0])
      && newVersions.every((version) => version === newVersions[0])
      && compareVersions(newVersions[0], oldVersions[0]) > 0
      && sameOutsideVersion(oldPackage, newPackage) && sameOutsideVersion(oldLock, newLock);
  } catch {
    return false;
  }
}
