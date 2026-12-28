import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { it } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertCredentialsAbsent, startFauxHarness } from "./faux-harness.mjs";
import { normalize } from "../../cache.ts";

const scratch = process.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
const violations = process.env.BIFROST_TEST_NETWORK_VIOLATIONS;
const scenario = process.env.BIFROST_CONTEXT_ACTIVATION_CASE;
assert.ok(scratch);
assert.ok(violations);
assertCredentialsAbsent("typesafe-activation");
process.env.PI_OFFLINE = "1";

const endpoint = "https://api.typesafe.ai/v1/systemone";
const canary = "activation-synthetic-history";
const heldPrompt = "hold activation classification";
const cachePrompt = "physical cache persistence witness";
const repairPrompt = "fresh repair exchange";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function answer() {
  return Response.json({ model: "jev-1.13.0", answers: { tier: {
    type: "choice", choice: "general", confidence: 0.9, probabilities: { quick: 0.1, general: 0.9 },
  } } });
}

function configFixture(cachePath) {
  return {
    schemaVersion: 2, enabled: true, default: "quick",
    models: { quick: ["faux/fast"], general: ["faux/capable"] },
    classifier: { enabled: true, backend: "typesafe", fallback: "regex",
      minConfidence: 0.8, criteria: { quick: "Small task", general: "Ordinary task" }, context: { enabled: true } },
    affinity: { mode: "off" }, reliability: { enabled: false },
    cache: { enabled: true, path: cachePath, threshold: 1 }, rules: [],
  };
}

async function outputFor(session, command, notices) {
  const lines = [], start = notices.length;
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try { await session.prompt(command); }
  finally { console.error = original; }
  return [...lines, ...notices.slice(start)].join("\n");
}

function report(output) {
  const line = output.split("\n").find(line => line.startsWith("[bifrost-json] "));
  assert.ok(line, output);
  return JSON.parse(line.slice("[bifrost-json] ".length));
}

// Simulate a concurrent external edit AFTER the real command has saved its
// reviewed bytes, before it reads all layers for activation. Never replace
// loadConfigForReload, the transaction, the install function, or the route.
function diskRace() {
  const rename = fs.renameSync, write = fs.writeFileSync;
  let armed, observed = [];
  function afterSave(path) {
    if (!armed || String(path) !== armed.saved) return;
    const { invalid } = armed;
    armed = undefined;
    write(invalid, "{");
    observed.push({ saved: String(path), invalid });
  }
  fs.renameSync = (from, to) => { const result = rename(from, to); afterSave(to); return result; };
  fs.writeFileSync = (path, ...args) => { const result = write(path, ...args); afterSave(path); return result; };
  syncBuiltinESMExports();
  return {
    arm(saved, invalid) {
      assert.equal(armed, undefined);
      // process.cwd() resolves macOS /var aliases; match the same saved file.
      armed = { saved: join(fs.realpathSync(dirname(saved)), basename(saved)), invalid };
    },
    observed,
    restore() { fs.renameSync = rename; fs.writeFileSync = write; syncBuiltinESMExports(); },
  };
}

function uiFixture(notices) {
  const noop = () => {};
  return {
    select: async (_title, choices) => {
      const picked = choices.find(choice => String(choice).startsWith("typesafe"));
      assert.ok(picked, "TypeSafe backend must be offered");
      return picked;
    },
    confirm: async () => true,
    notify: message => notices.push(message),
    theme: { fg: (_color, text) => text },
    setStatus: noop, setWorkingMessage: noop, setWorkingVisible: noop,
    setWorkingIndicator: noop, setHiddenThinkingLabel: noop, setWidget: noop,
    setFooter: noop, setHeader: noop, setTitle: noop, pasteToEditor: noop,
    setEditorText: noop, addAutocompleteProvider: noop, setEditorComponent: noop,
    setToolsExpanded: noop, getEditorComponent: () => undefined,
    input: async () => undefined, editor: async () => undefined,
    getTheme: () => undefined, setTheme: () => ({ success: false, error: "fixture" }),
    getEditorText: () => "",
    getToolsExpanded: () => false,
    getAllThemes: () => [],
    onTerminalInput: () => noop,
    custom: async () => undefined,
  };
}

async function prepareReconcile(session, notices) {
  const preview = await outputFor(session, "/bifrost config reconcile --source user --tier quick --provider faux --refresh --json", notices);
  const plan = report(preview);
  assert.equal(plan.status, "ready", preview);
  assert.ok(plan.changes.length > 0, preview);
  return "/bifrost config reconcile --source user --tier quick --provider faux --apply --proposal " + plan.proposalDigest + " --json";
}

async function checkPhysical(harness, requests, dispatches, cachePath, notices) {
  const { session } = harness;
  await session.setModel(harness.getModel("faux/fast"));
  await session.prompt("/bifrost unpin");
  const before = [requests.length, dispatches.length];
  await session.prompt(cachePrompt);
  assert.deepEqual(requests.slice(before[0]), [cachePrompt], "physical miss must classify prompt only");
  assert.deepEqual(dispatches.slice(before[1]), ["capable"], "physical miss must dispatch classified model");
  const bytes = fs.existsSync(cachePath) ? fs.readFileSync(cachePath, "utf8") : "";
  const rows = bytes.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const entry = rows.find(row => row.normalized === normalize(cachePrompt));
  assert.ok(entry, "physical miss must persist classifier cache entry");
  assert.equal(entry.category, "general");
  assert.equal(typeof entry.semanticKey, "string");
  assert.ok(entry.semanticKey.length > 0);
  assert.doesNotMatch(bytes, /activation-synthetic-history/);
  const reload = await outputFor(session, "/bifrost reload", notices);
  assert.match(reload, /Bifrost config reloaded/);
  const beforeHit = [requests.length, dispatches.length];
  await session.prompt(cachePrompt);
  assert.equal(requests.length, beforeHit[0], "physical persisted cache hit must not classify");
  assert.deepEqual(dispatches.slice(beforeHit[1]), ["capable"]);
  return { entry, reload, miss: requests.slice(before[0]), dispatches: dispatches.slice(before[1]) };
}

async function prepareActivation(session, config, paths, race, notices) {
  if (scenario === "policy") {
    fs.writeFileSync(paths.global, JSON.stringify({ ...config, classifier: { ...config.classifier, totalTimeoutMs: 0 } }));
    return "/bifrost reload";
  }
  if (scenario === "classifier") {
    race.arm(paths.project, paths.global);
    return "/bifrost classifier";
  }
  if (scenario === "reconcile") {
    const command = await prepareReconcile(session, notices);
    race.arm(paths.ownership, paths.project);
    return command;
  }
  assert.equal(scenario, "setup");
  // Use the real native catalog with fixture-only providers. A complete
  // recent synthetic probe report avoids an unrelated model probe campaign.
  const probeRows = ["fast", "capable", "extra"].map(model => ({ provider: "faux", model, status: "ok", cost_input: 0, cost_output: 0, duration_ms: 1 }));
  fs.writeFileSync(join(process.cwd(), ".pi", "bifrost-probe.json"), JSON.stringify(probeRows));
  race.arm(paths.ownership, paths.project);
  return "/bifrost init -g --write";
}

function assertActivationOutput(output, race) {
  if (scenario === "policy") {
    assert.match(output, /totalTimeoutMs must be a safe integer/, "effective policy rejection must reach validator");
    assert.equal(race.observed.length, 0);
  } else {
    assert.equal(race.observed.length, 1, scenario + ": real save must precede external edit: " + output);
    assert.match(output, /global config is not valid JSON|project config is not valid JSON/, scenario + ": post-save activation must reject source");
    if (scenario === "reconcile") assert.equal(report(output).status, "committed");
    if (scenario === "setup") assert.match(output, /Configuration was saved, but could not be activated|Setup information was saved, but configuration could not be activated/);
  }
  assert.match(output, /Classifier history disabled\. Repair the configuration and run \/bifrost reload/, scenario + ": rejected activation must revoke history");
  assert.doesNotMatch(output, /activation-synthetic-history/);
}

async function checkActivation(harness, config, paths, requests, dispatches, held, race, notices) {
  const { session } = harness;
  await session.setModel(harness.getModel("bifrost/auto"));
  await session.prompt("prepare activation witness");
  await session.prompt("confirm activation witness");
  assert.equal((requests.at(-1).previous_exchanges?.at(-1) ?? requests.at(-1).previous_exchange).assistant, canary);
  // Prepare the reviewed reconciliation proposal while idle; inject the
  // external edit only when the command's real transaction commits.
  const command = await prepareActivation(session, config, paths, race, notices);
  const before = [requests.length, dispatches.length];
  const pending = session.prompt(heldPrompt);
  const signal = await Promise.race([held.entered.promise, pending.then(() => { throw new Error("held contextual request did not enter transport"); })]);
  let output;
  try {
    assert.equal((requests.at(-1).previous_exchanges?.at(-1) ?? requests.at(-1).previous_exchange).assistant, canary);
    output = await outputFor(session, command, notices);
    assertActivationOutput(output, race);
    assert.equal(signal.aborted, true, scenario + ": rejected activation must abort stale transport");
  } finally {
    held.release.resolve();
    await Promise.allSettled([pending]);
  }
  assert.deepEqual([requests.length, dispatches.length], [before[0] + 1, before[1]], scenario + ": no retry or stale dispatch");
  const status = await outputFor(session, "/bifrost classifier status", notices);
  assert.match(status, /History\s+Off \(prompt only\)/, scenario + ": history remains revoked");
  // A rejected install preserves last-good unrelated routing configuration.
  await session.prompt("revoked alpha request");
  await session.prompt("revoked beta request");
  assert.deepEqual(requests.slice(-2), ["revoked alpha request", "revoked beta request"], scenario + ": no history after rejection");
  fs.rmSync(paths.project, { force: true });
  fs.writeFileSync(paths.global, JSON.stringify(config));
  const repaired = await outputFor(session, "/bifrost reload", notices);
  assert.match(repaired, /Classifier history: Eligible on Auto \(up to 3 settled exchanges\)/);
  await session.prompt(repairPrompt);
  assert.equal(requests.at(-1), repairPrompt, scenario + ": repair must not reuse old witness");
  await session.prompt("continue after repaired activation");
  assert.deepEqual(requests.at(-1), { prompt: "continue after repaired activation", previous_exchange: { user: repairPrompt, assistant: canary } });
  return { command, output, status, repaired, saves: race.observed, requests, dispatches, aborted: signal.aborted };
}

it("qualifies native activation rejection or physical cache persistence", async () => {
  const agentDir = join(scratch, "home", ".pi", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const paths = { global: join(agentDir, "bifrost.json"), ownership: join(agentDir, "bifrost-reconcile-ownership.json"), project: join(scratch, "workspace", ".pi", "bifrost.json") };
  const cachePath = join(scratch, "cache.jsonl");
  const config = configFixture(cachePath);
  if (scenario === "physical") config.classifier.context.enabled = false;
  fs.writeFileSync(paths.global, JSON.stringify(config));
  const requests = [], dispatches = [], notices = [];
  const held = { entered: deferred(), release: deferred() };
  const originalFetch = globalThis.fetch;
  const race = diskRace();
  globalThis.fetch = async (input, init) => {
    if (String(input) !== endpoint) return originalFetch(input, init);
    assert.equal(init.redirect, "error");
    const state = JSON.parse(init.body).state;
    requests.push(state);
    if (state?.prompt === heldPrompt) {
      held.entered.resolve(init.signal);
      await held.release.promise;
      return new Response("fixture retry", { status: 429, headers: { "retry-after": "0" } });
    }
    return answer();
  };
  let harness;
  try {
    harness = await startFauxHarness({
      scratch, providers: [{ provider: "faux", models: [{ id: "fast" }, { id: "capable" }, { id: "extra" }], response: "unused" }],
      startModel: "faux/fast",
    });
    process.env.TYPESAFE_API_KEY = "fixture-only";
    const faux = harness.providers.get("faux");
    faux.setResponses(Array.from({ length: 32 }, () => (_context, _options, _state, model) => {
      dispatches.push(model.id);
      return fauxAssistantMessage(fauxText(canary));
    }));
    // Pi commands may explicitly request network refresh. Keep the real
    // runtime refresh and result, but limit discovery to the fixture provider
    // with its static inventory. No paid/network discovery is part of D03.
    const refresh = harness.runtime.refresh.bind(harness.runtime);
    harness.runtime.refresh = options => refresh({ ...options, providers: ["faux"], allowNetwork: false });
    if (scenario === "classifier") {
      await harness.session.bindExtensions({ mode: "rpc", uiContext: uiFixture(notices), onError: error => console.error("Native UI extension error:", error) });
    }
    const result = scenario === "physical"
      ? await checkPhysical(harness, requests, dispatches, cachePath, notices)
      : await checkActivation(harness, config, paths, requests, dispatches, held, race, notices);
    assert.equal(fs.readFileSync(violations, "utf8"), "");
    console.log("D03 activation receipt " + JSON.stringify({ scenario, ...result }));
  } finally {
    held.release.resolve();
    harness?.dispose();
    race.restore();
    globalThis.fetch = originalFetch;
  }
});
