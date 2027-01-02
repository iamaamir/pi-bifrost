// Diagnostic collection for one extracted tree (pinned judge TypeScript).
// Runs inside the isolated worker container (collect-worker.mjs); the judge
// driver also re-exports it for tests. The tree is read-only data here: the
// strict profile inside it was overlaid by the driver from the judge checkout.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const JUDGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(path.join(JUDGE_ROOT, "package.json"));
const ts = require("typescript");

export const STRICT_CONFIG_NAME = "tsconfig.strict.json";

function flattenMessage(diagnostic) {
  const parts = [];
  const walk = (d) => {
    parts.push(ts.flattenDiagnosticMessageText(d.messageText, " | "));
    for (const next of d.next ?? []) walk(next);
  };
  walk(diagnostic);
  return parts.join(" ; ");
}

function insideTree(rootReal, fileName) {
  let resolved = path.resolve(fileName);
  try { resolved = fs.realpathSync(resolved); } catch { /* keep lexical path */ }
  const rel = path.relative(rootReal, resolved);
  if (rel === "" || rel.startsWith(`..${path.sep}`) || rel === ".." || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

function positionOf(rootReal, diagnostic) {
  if (!diagnostic.file || diagnostic.start === undefined) {
    return { file: null, start: null, length: null };
  }
  const file = insideTree(rootReal, diagnostic.file.fileName);
  if (file === null) return { file: null, start: null, length: null };
  return { file, start: diagnostic.start, length: diagnostic.length ?? 0 };
}

function toRecord(rootReal, diagnostic) {
  const related = (diagnostic.relatedInformation ?? []).map((r) => ({
    code: r.code, category: ts.DiagnosticCategory[r.category], message: flattenMessage(r), ...positionOf(rootReal, r),
  }));
  return {
    tool: "tsc",
    code: diagnostic.code,
    category: ts.DiagnosticCategory[diagnostic.category],
    message: flattenMessage(diagnostic),
    ...positionOf(rootReal, diagnostic),
    related,
  };
}

function recordKey(r) {
  return JSON.stringify([r.tool, r.code, r.category, r.file, r.start, r.length, r.message, r.related]);
}

export function collectDiagnostics(root, configName = STRICT_CONFIG_NAME) {
  const tree = fs.realpathSync(root);
  const configPath = path.join(tree, configName);
  if (!fs.existsSync(configPath)) {
    throw new Error(`strict profile missing: ${configName} not present in tree`);
  }
  const configFailures = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(d) { configFailures.push(d); },
  });
  if (!parsed || parsed.errors.length > 0 || configFailures.length > 0) {
    const codes = [...configFailures, ...(parsed?.errors ?? [])].map((d) => `TS${d.code}`).join(",");
    throw new Error(`strict profile diagnostics: ${codes || "unparseable tsconfig.strict.json"}`);
  }
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    configFileParsingDiagnostics: parsed.errors,
  });
  const records = ts.getPreEmitDiagnostics(program).map((d) => toRecord(tree, d));
  records.sort((a, b) => (recordKey(a) < recordKey(b) ? -1 : recordKey(a) > recordKey(b) ? 1 : 0));
  return {
    records,
    rootFiles: parsed.fileNames.length,
    files: program.getSourceFiles().filter((s) => !s.isDeclarationFile).length,
    version: ts.version,
  };
}
