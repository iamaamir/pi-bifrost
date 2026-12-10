import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { MAX_CONFIG_SOURCE_BYTES } from "../../config.ts";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";

// Observe actual verifier subprocess calls without substituting the verifier.
export async function measureReloadMatrix(harness, faux) {
  const original = childProcess.spawnSync;
  let count = 0;
  childProcess.spawnSync = (...args) => {
    if (String(args[1]?.[1]).includes("const { patterns, canaries, budget }")) count++;
    return original(...args);
  };
  syncBuiltinESMExports();
  try { await assertReloadMatrix(harness, faux, () => count); }
  finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
}

async function assertReloadMatrix(harness, faux, verifierCalls) {
  const high = join(harness.paths.cwd, ".pi", "bifrost-routes.json");
  const low = join(harness.paths.cwd, "bifrost-routes.json");
  const rule = (pattern, model) => ({ pattern, model });
  const general = rule("matrix", "general");
  const quick = rule("matrix", "quick");
  writeFileSync(low, JSON.stringify([general]));
  const stalledVerifier = high + ".stalled-verifier";
  writeFileSync(stalledVerifier, '#!/bin/sh\ncat >/dev/null\nexec sleep 30\n', { mode: 0o755 });
  const cases = [
    { label: "override", rules: [quick, general], tier: "quick", source: "regex" },
    { label: "changed order", rules: [general, quick], tier: "general", source: "regex" },
    { label: "changed target", rules: [quick], tier: "quick", source: "regex" },
    { label: "changed pattern", rules: [rule("not present", "quick"), general], tier: "general", source: "regex" },
    { label: "unchanged", tier: "general", source: "regex" },
    { label: "empty", rules: [], tier: "quick", source: "fallback" },
    { label: "malformed", bytes: "{", tier: "quick", source: "fallback", warning: /contains invalid JSON/ },
    { label: "file below bound", bytes: JSON.stringify([general]).padEnd(MAX_CONFIG_SOURCE_BYTES - 1, " "), tier: "general", source: "regex" },
    { label: "file at bound", bytes: JSON.stringify([general]).padEnd(MAX_CONFIG_SOURCE_BYTES, " "), tier: "general", source: "regex" },
    { label: "file above bound", bytes: JSON.stringify([general]).padEnd(MAX_CONFIG_SOURCE_BYTES + 1, " "), tier: "quick", source: "fallback", warning: /exceeds 10,000,000 bytes/ },
    { label: "policy below bound", rules: Array.from({ length: 255 }, (_, index) => rule(`matrix|never-${index}`, "general")), tier: "general", source: "regex" },
    { label: "policy at bound", rules: Array.from({ length: 256 }, (_, index) => rule(`matrix|never-${index}`, "general")), tier: "general", source: "regex" },
    { label: "policy above bound", rules: Array.from({ length: 257 }, () => general), tier: "quick", source: "fallback", warning: /limit is 256/ },
    { label: "pattern above bound", rules: [rule("a".repeat(4097), "general")], tier: "quick", source: "fallback", warning: /Rule 1: Pattern exceeds 4096/ },
    { label: "target above bound", rules: [rule("matrix", "a".repeat(513))], tier: "quick", source: "fallback", warning: /Rule 1: Target exceeds 512/ },
    { label: "invalid target", rules: [rule("matrix", ""), general], tier: "general", source: "regex", warning: /Invalid target/ },
    { label: "maximum unsafe rules", rules: Array.from({ length: 256 }, (_, i) => rule(`^(a+)+$|never-${i}`, "general")), tier: "quick", source: "fallback", warning: /256 rule\(s\) skipped: Unsafe regex/ },
    { label: "missing verifier", rules: [general], tier: "quick", source: "fallback", verifier: high + ".missing-executable", warning: /Rule verifier could not start/ },
    { label: "budget exhausted", rules: Array.from({ length: 256 }, (_, i) => rule(`matrix|never-${i}`, "general")), tier: "quick", source: "fallback", verifier: stalledVerifier, warning: [/Rule verification timed out/, /10-second budget/] },
    { label: "recovered verifier", rules: [general], tier: "general", source: "regex" },
    { label: "removed override", remove: true, tier: "general", source: "regex" },
  ];
  for (const [index, entry] of cases.entries()) {
    installCase(high, entry);
    await withVerifierCase(entry, () => assertMatrixRoute(harness, faux, entry, index, verifierCalls));
  }
}

function installCase(path, entry) {
  if (entry.remove) rmSync(path);
  else if (entry.bytes !== undefined) writeFileSync(path, entry.bytes);
  else if (entry.rules !== undefined) writeFileSync(path, JSON.stringify(entry.rules));
}

async function withVerifierCase(entry, run) {
  const previous = process.env.BIFROST_PROBE_NODE;
  if (entry.verifier) process.env.BIFROST_PROBE_NODE = entry.verifier;
  try { await run(); }
  finally {
    if (previous === undefined) delete process.env.BIFROST_PROBE_NODE;
    else process.env.BIFROST_PROBE_NODE = previous;
  }
}

async function assertMatrixRoute(harness, faux, entry, index, verifierCalls) {
  const before = harness.invocations.length;
  const prompt = `matrix sample ${index}`;
  const initial = verifierCalls();
  const lines = [];
  const originalError = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  let reloadMs, reloaded;
  try {
    const started = performance.now();
    await harness.session.prompt("/bifrost reload");
    reloadMs = performance.now() - started;
    reloaded = verifierCalls();
    await harness.session.prompt(`/bifrost preview --json ${prompt}`);
  } finally { console.error = originalError; }
  const warnings = lines.filter(line => line.includes(".pi/bifrost-routes.json") && (line.includes("rules disabled") || line.includes("rule(s) skipped")));
  assertAdmissionWarning(entry, warnings);
  const reportLine = lines.find(line => line.startsWith("[bifrost-json] "));
  assert.ok(reportLine, entry.label);
  const report = JSON.parse(reportLine.slice("[bifrost-json] ".length));
  assert.equal(report.tier, entry.tier, entry.label);
  assert.equal(report.source, entry.source, entry.label);
  const prepared = verifierCalls();
  await harness.session.prompt(`/bifrost preview --json ${prompt}`);
  assert.equal(harness.invocations.length, before, "preview must not dispatch");
  faux.setResponses([(_context, _options, _state, model) => {
    harness.invocations.push(`${model.provider}/${model.id}`);
    return fauxAssistantMessage(fauxText("matrix response"));
  }]);
  await harness.session.prompt(prompt);
  const expected = entry.tier === "quick" ? "faux/physical-fast" : "faux/physical-capable";
  assert.deepEqual(harness.invocations.slice(before), [expected], entry.label);
  assert.equal(verifierCalls(), prepared, "warm preview and dispatch must not invoke the verifier");
  console.log(JSON.stringify({ case: entry.label, warnings, tier: report.tier, source: report.source, dispatch: expected, reloadMs, reloadVerifierCalls: reloaded - initial, firstPreviewVerifierCalls: prepared - reloaded, warmVerifierCalls: verifierCalls() - prepared, heapUsed: process.memoryUsage().heapUsed }));
}

function assertAdmissionWarning(entry, warnings) {
  const expected = [entry.warning].flat().filter(Boolean);
  assert.equal(warnings.length, expected.length, entry.label + ": bounded rule diagnostics");
  for (const [i, pattern] of expected.entries()) {
    assert.match(warnings[i], pattern);
    assert.match(warnings[i], /reload/);
    assert.match(warnings[i], /All regex rules disabled|Routing uses remaining rules/);
    assert.ok(warnings[i].length < 400);
  }
}
