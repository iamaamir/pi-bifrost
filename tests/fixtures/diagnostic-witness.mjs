// Native Pi test witness. The wrapper delegates to the actual shipped extension
// and guards only the execution of its registered diagnostic tool.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function scopeKey(model) { return "model:" + model.length + ":" + model; }

export function writeV2WitnessCases(work) {
  const root = join(work, ".pi");
  const casesDir = join(work, "diagnostic-cases");
  mkdirSync(casesDir, { recursive: true });
  const empty = { version: 2, revision: 1, scopes: {}, dispatches: {}, settledOutcomes: {} };
  writeFileSync(join(root, "bifrost-reliability-v2.json"), JSON.stringify(empty));
  writeFileSync(join(root, "bifrost-provider-reliability.json"), JSON.stringify({ ...empty, revision: 11 }));
  const target = scopeKey("fake/near-limit");
  const scopes = { [target]: { generation: 1, failures: [], openUntil: Date.now() + 600_000 } };
  const failures = Array(10_000).fill(1700000000000);
  for (let i = 0; i < 238; i++) scopes[scopeKey("fake/padding-" + i)] = { generation: 0, failures };
  const valid = JSON.stringify({ ...empty, revision: 7, scopes });
  const near = join(casesDir, "near-limit.json");
  writeFileSync(near, valid);
  const corrupt = join(casesDir, "corrupt.json");
  writeFileSync(corrupt, "{invalid");
  const oversize = join(casesDir, "oversize.json");
  writeFileSync(oversize, " ".repeat(32 * 1024 * 1024 + 1));
  return { "near-limit": near, missing: null, corrupt, oversize };
}

export function createDiagnosticWitness(work, extensionUrl, cases = {}) {
  const extension = join(work, "diagnostic-witness.ts");
  const tracePath = join(work, "diagnostic-trace.jsonl");
  const storeUrl = new URL("./reliability-v2-store.ts", extensionUrl).href;
  writeFileSync(extension, `
import bifrost from ${JSON.stringify(extensionUrl)};
import { ReliabilityV2Store } from ${JSON.stringify(storeUrl)};
import { appendFileSync, copyFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cases = ${JSON.stringify(cases)};
const tracePath = ${JSON.stringify(tracePath)};
function replaceMethod(target, name, replacement, restore) {
  const previous = Object.getOwnPropertyDescriptor(target, name);
  const original = target[name];
  if (typeof original !== "function") throw new Error("Witness method unavailable: " + name);
  Object.defineProperty(target, name, { configurable: true, writable: true, value: replacement(original) });
  restore.push(() => previous ? Object.defineProperty(target, name, previous) : delete target[name]);
}
function stamp(path) {
  if (!existsSync(path)) return null;
  const s = statSync(path);
  return [s.size, s.ino, s.mtimeMs, s.ctimeMs];
}
function stageCase(ctx, params) {
  const path = join(ctx.cwd, ".pi", "bifrost-reliability-v2.json");
  if (!Object.hasOwn(cases, params?.model)) return () => {};
  const before = existsSync(path) ? readFileSync(path) : undefined;
  const fixture = cases[params.model];
  if (fixture) copyFileSync(fixture, path);
  else rmSync(path, { force: true });
  return () => before === undefined ? rmSync(path, { force: true }) : writeFileSync(path, before);
}
async function witnessed(tool, id, params, signal, update, ctx) {
  const restore = [], forbidden = [], guarded = [];
  let storeReads = 0;
  const cancellation = new AbortController();
  if (params?.model === "cancel-before") cancellation.abort();
  const injectCancel = params?.model === "cancel-before" || params?.model === "cancel-between";
  const restoreCase = stageCase(ctx, params);
  const paths = ["bifrost-reliability-v2.json", "bifrost-provider-reliability.json", "bifrost-reliability.json", "bifrost.json", "bifrost-state.json"].map(name => join(ctx.cwd, ".pi", name));
  const before = paths.map(stamp);
  const block = (target, name) => {
    replaceMethod(target, name, () => function () { forbidden.push(name); throw new Error("Forbidden diagnostic accessor: " + name); }, restore);
    guarded.push(name);
  };
  try {
    for (const name of ["getAll", "find", "getAvailable", "getProviderAuthStatus"]) block(ctx.modelRegistry, name);
    block(ctx.sessionManager, "getBranch");
    replaceMethod(ReliabilityV2Store.prototype, "readSnapshot", original => function (...args) {
      storeReads++;
      const value = original.apply(this, args);
      if (params?.model === "cancel-between") cancellation.abort();
      return value;
    }, restore);
    const started = performance.now();
    const maxRssBeforeKiB = process.resourceUsage().maxRSS;
    try {
      return await tool.execute(id, params, injectCancel ? cancellation.signal : signal, update, ctx);
    } finally {
      appendFileSync(tracePath, JSON.stringify({ subject: params?.subject, model: params?.model, forbidden, guarded, storeReads,
        sourceBytes: before[0]?.[0] ?? 0, elapsedMs: performance.now() - started,
        maxRssBeforeKiB, maxRssAfterKiB: process.resourceUsage().maxRSS,
        unchanged: JSON.stringify(before) === JSON.stringify(paths.map(stamp)) }) + "\\n");
    }
  } finally {
    for (const undo of restore.reverse()) undo();
    restoreCase();
  }
}
export default function(pi) {
  bifrost({ ...pi, registerTool(tool) {
    if (tool.name !== "bifrost_diagnostics") return pi.registerTool(tool);
    return pi.registerTool({ ...tool, execute: (...args) => witnessed(tool, ...args) });
  } });
}
`);
  return {
    extension,
    read: () => existsSync(tracePath) ? readFileSync(tracePath, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
  };
}
