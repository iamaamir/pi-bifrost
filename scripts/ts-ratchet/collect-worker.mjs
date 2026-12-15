// Isolated collection worker: runs inside the judge's container with the
// judge checkout and one extracted tree mounted read-only, no network, and
// a scrubbed environment. Prints one JSON document on stdout:
//
//   node collect-worker.mjs --root <tree>
//
// Output: { records, rootFiles, files, version, memoryPeakBytes }.
// Any failure exits nonzero with no stdout payload (fail closed upstream).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { collectDiagnostics } from "./collect.mjs";

function parseRoot(argv) {
  const at = argv.indexOf("--root");
  const value = at >= 0 ? argv[at + 1] : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function memoryPeakBytes() {
  try {
    const raw = fs.readFileSync("/sys/fs/cgroup/memory.peak", "utf8").trim();
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

export function main(argv = process.argv.slice(2)) {
  const root = parseRoot(argv);
  if (root === null) return 2;
  const collected = collectDiagnostics(path.resolve(root));
  process.stdout.write(JSON.stringify({ ...collected, memoryPeakBytes: memoryPeakBytes() }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch {
    process.exitCode = 1;
  }
}
