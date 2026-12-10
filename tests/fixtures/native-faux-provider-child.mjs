import assert from "node:assert/strict";
import { it } from "node:test";
import { rmSync, writeFileSync } from "node:fs";
import { MAX_CONFIG_SOURCE_BYTES } from "../../config.ts";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";

const scratch = process.env.BIFROST_NATIVE_FAUX_SCRATCH;
assert.ok(scratch);
const expectedModel = process.env.BIFROST_EXPECTED_MODEL;
assert.ok(expectedModel);

it("routes real AgentSession request to configured physical faux model behind preload fence", async () => {
  assertCredentialsAbsent("faux-provider");
  const harness = await startFixture();
  try {
    assert.deepEqual((await harness.runtime.getAvailable("faux")).map(({ id }) => id), ["physical-fast", "physical-capable"]);
    assert.equal(harness.session.model.id, "physical-fast");
    await harness.session.prompt("native faux dispatch marker");
    assert.equal(harness.session.getLastAssistantText(), "native faux response");
    assert.equal(harness.session.model.provider, "faux");
    assert.equal(harness.session.model.id, expectedModel, "unsafe first rule must not override verified later rule");
    const faux = harness.providers.get("faux");
    assert.equal(faux.state.callCount, 1);
    assert.deepEqual(harness.invocations, [`faux/${expectedModel}`]);
    assert.equal(faux.getPendingResponseCount(), 0);
    assert.deepEqual(harness.runtime.getModels("faux").map(({ id }) => id), ["physical-fast", "physical-capable"]);
  } finally {
    harness.dispose();
  }
});

// The reload journey is independent of the child-host bypass check.
it("keeps native preview and dispatch on the admitted policy after reload", { skip: expectedModel !== "physical-capable" }, async () => {
  const harness = await startFixture(join(scratch, "reload-session"));
  try {
    await harness.session.prompt("native faux dispatch marker");
    await assertReload(harness, harness.providers.get("faux"));
    await measureReloadMatrix(harness, harness.providers.get("faux"));
  } finally {
    harness.dispose();
  }
});

function startFixture(directory = scratch) {
  return startFauxHarness({
    scratch: directory,
    bifrost: {
      enabled: true,
      models: { quick: ["faux/physical-fast"], general: ["faux/physical-capable"], frontier: ["faux/physical-capable"] },
      default: "quick",
      classifier: { enabled: false },
      rules: [
        { pattern: "^((native faux dispatch marker)+)+$", model: "faux/physical-fast" },
        { pattern: "native faux dispatch marker", model: "faux/physical-capable" },
      ],
    },
    providers: [{
      provider: "faux",
      models: [{ id: "physical-fast", reasoning: false }, { id: "physical-capable", reasoning: true }],
      response: "native faux response",
    }],
    // Parent routing must switch models; a child must retain this starting model.
    startModel: (runtime) => runtime.getModel("faux", "physical-fast"),
  });
}

async function assertReload(harness, faux) {
  writeFileSync(join(harness.paths.cwd, ".pi", "bifrost-routes.json"), JSON.stringify([
    { pattern: "^((native reload marker)+)+$", model: "general" },
    { pattern: "native reload marker", model: "quick" },
  ]));
  await harness.session.prompt("/bifrost reload");
  const lines = [];
  const originalError = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  try { await harness.session.prompt("/bifrost preview --json native reload marker"); }
  finally { console.error = originalError; }
  const reportLine = lines.find((line) => line.startsWith("[bifrost-json] "));
  assert.ok(reportLine, lines.join("\n"));
  const report = JSON.parse(reportLine.slice("[bifrost-json] ".length));
  assert.equal(report.tier, "quick", "reload preview must reject the unsafe first rule");
  assert.equal(report.source, "regex");
  assert.equal(faux.state.callCount, 1, "preview must not dispatch");
  faux.setResponses([(_context, _options, _state, model) => {
    harness.invocations.push(`${model.provider}/${model.id}`);
    return fauxAssistantMessage(fauxText("reloaded response"));
  }]);
  await harness.session.prompt("native reload marker");
  assert.equal(harness.session.getLastAssistantText(), "reloaded response");
  assert.deepEqual(harness.invocations, ["faux/physical-capable", "faux/physical-fast"], "reload dispatch must use the same admitted rule as preview");
}

// Observe actual verifier subprocess calls without substituting the verifier.
async function measureReloadMatrix(harness, faux) {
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
  const cases = [
    { label: "override", rules: [quick, general], tier: "quick", source: "regex" },
    { label: "changed order", rules: [general, quick], tier: "general", source: "regex" },
    { label: "changed target", rules: [quick], tier: "quick", source: "regex" },
    { label: "changed pattern", rules: [rule("not present", "quick"), general], tier: "general", source: "regex" },
    { label: "unchanged", tier: "general", source: "regex" },
    { label: "empty", rules: [], tier: "quick", source: "fallback" },
    { label: "malformed", bytes: "{", tier: "quick", source: "fallback" },
    { label: "file below bound", bytes: JSON.stringify([general]).padEnd(MAX_CONFIG_SOURCE_BYTES - 1, " "), tier: "general", source: "regex" },
    { label: "file at bound", bytes: JSON.stringify([general]).padEnd(MAX_CONFIG_SOURCE_BYTES, " "), tier: "general", source: "regex" },
    { label: "file above bound", bytes: JSON.stringify([general]).padEnd(MAX_CONFIG_SOURCE_BYTES + 1, " "), tier: "quick", source: "fallback" },
    { label: "policy below bound", rules: Array.from({ length: 255 }, (_, index) => rule(`matrix|never-${index}`, "general")), tier: "general", source: "regex" },
    { label: "policy at bound", rules: Array.from({ length: 256 }, (_, index) => rule(`matrix|never-${index}`, "general")), tier: "general", source: "regex" },
    { label: "policy above bound", rules: Array.from({ length: 257 }, () => general), tier: "quick", source: "fallback" },
    { label: "removed override", remove: true, tier: "general", source: "regex" },
  ];
  for (const [index, entry] of cases.entries()) {
    installCase(high, entry);
    await assertMatrixRoute(harness, faux, entry, index, verifierCalls);
  }
}

function installCase(path, entry) {
  if (entry.remove) rmSync(path);
  else if (entry.bytes !== undefined) writeFileSync(path, entry.bytes);
  else if (entry.rules !== undefined) writeFileSync(path, JSON.stringify(entry.rules));
}

async function assertMatrixRoute(harness, faux, entry, index, verifierCalls) {
  const before = harness.invocations.length;
  const prompt = `matrix sample ${index}`;
  const initial = verifierCalls();
  const started = performance.now();
  await harness.session.prompt("/bifrost reload");
  const reloadMs = performance.now() - started;
  const prepared = verifierCalls();
  const lines = [];
  const originalError = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  try { await harness.session.prompt(`/bifrost preview --json ${prompt}`); }
  finally { console.error = originalError; }
  const reportLine = lines.find(line => line.startsWith("[bifrost-json] "));
  assert.ok(reportLine, entry.label);
  const report = JSON.parse(reportLine.slice("[bifrost-json] ".length));
  assert.equal(report.tier, entry.tier, entry.label);
  assert.equal(report.source, entry.source, entry.label);
  assert.equal(harness.invocations.length, before, "preview must not dispatch");
  faux.setResponses([(_context, _options, _state, model) => {
    harness.invocations.push(`${model.provider}/${model.id}`);
    return fauxAssistantMessage(fauxText("matrix response"));
  }]);
  await harness.session.prompt(prompt);
  const expected = entry.tier === "quick" ? "faux/physical-fast" : "faux/physical-capable";
  assert.deepEqual(harness.invocations.slice(before), [expected], entry.label);
  assert.equal(verifierCalls(), prepared, "warm preview and dispatch must not invoke the verifier");
  console.log(JSON.stringify({ case: entry.label, tier: report.tier, source: report.source, dispatch: expected, reloadMs, reloadVerifierCalls: prepared - initial, warmVerifierCalls: verifierCalls() - prepared, heapUsed: process.memoryUsage().heapUsed }));
}
