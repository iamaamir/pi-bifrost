import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync, readFileSync } from "node:fs";
import { createAgentSession, ModelRuntime, DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import bifrost from "../../index.ts";

const dir = process.env.BIFROST_PROVENANCE_SCRATCH;
const scenario = process.env.BIFROST_PROVENANCE_SCENARIO;
assert.ok(["extension-tree", "inline-overlap", "slash-overlap", "busy-retry"].includes(scenario), "known provenance scenario required");
const cwd = join(dir, "work"), agentDir = join(dir, "agent");
process.chdir(cwd);
writeFileSync(join(agentDir, "bifrost.json"), JSON.stringify({ schemaVersion: 2, enabled: true,
  default: "general", models: { general: ["faux/one"], extra: ["faux/two"] }, affinity: { mode: "off" },
  classifier: { enabled: true, backend: "typesafe", fallback: "regex", criteria: { general: "ordinary", extra: "other" }, context: { enabled: true },
    ...(scenario === "busy-retry" ? { typesafe: { maxAttempts: 2, timeoutMs: 4000 } } : {}) },
  reliability: { enabled: false }, cache: { enabled: false } }));
const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
const faux = fauxProvider({ provider: "faux", models: [{ id: "one", reasoning: false }, { id: "two", reasoning: false }] });
faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage(fauxText("fixture answer"))));
runtime.registerNativeProvider(faux.provider);
await runtime.setRuntimeApiKey("faux", "fixture-only");
await runtime.refresh({ allowNetwork: false });
const states = [];
const retryPrompt = "physical receiver while other work starts";
const firstSend = Promise.withResolvers(), firstResponse = Promise.withResolvers();
const customStarted = Promise.withResolvers(), releaseCustom = Promise.withResolvers();
function waitFor(promise, message) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Error(message)), 3000).unref())]);
}
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
  const state = JSON.parse(init.body).state;
  states.push(state);
  if (scenario === "busy-retry" && (state?.prompt ?? state) === retryPrompt && states.length === 3) {
    firstSend.resolve();
    await firstResponse.promise;
    return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
  }
  return Response.json({ model: "jev-1.13.0", answers: { tier: { type: "choice", choice: "general", confidence: 1, probabilities: { general: 1, extra: 0 } } } });
};
const held = Promise.withResolvers(), waiting = Promise.withResolvers();
const downstream = pi => {
  if (scenario === "busy-retry") return pi.on("before_agent_start", async event => {
    if (event.messageType !== "custom") return;
    customStarted.resolve();
    await releaseCustom.promise;
  });
  return pi.on("input", async event => {
    if (scenario === "extension-tree" && event.text === "provenance extension A held") { assert.equal(event.source, "extension"); waiting.resolve(); await held.promise; }
    if (scenario !== "extension-tree" && event.text.includes("provenance interactive A held")) { assert.equal(event.source, "interactive"); waiting.resolve(); await held.promise; }
    if (event.text === "provenance interactive C consumed") { assert.equal(event.source, "interactive"); return { action: "handled" }; }
  });
};
const resources = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [bifrost, downstream] });
await resources.reload();
const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: faux.models[0], noTools: "all", resourceLoader: resources });
const noop = () => {};
const uiContext = { getEditorText: () => "", setEditorText: noop, onTerminalInput: () => noop, theme: { fg: (_color, text) => text },
  getTheme: noop, setWidget: noop, setStatus: noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop, notify: noop };
const hostErrors = [];
const diagnostics = [];
const originalConsoleError = console.error;
console.error = (...args) => { diagnostics.push(args.join(" ")); originalConsoleError(...args); };
try {
  await session.bindExtensions({ mode: "tui", uiContext, onError: err => hostErrors.push(err.error) });
  await session.prompt("provenance warmup");
  if (scenario === "busy-retry") await verifyBusyRetry();
  else await verifyAmbiguousHistory();
  assert.deepEqual(hostErrors, []);
  assert.equal(readFileSync(join(dir, "violations"), "utf8"), "");
} finally {
  console.error = originalConsoleError;
  held.resolve();
  firstResponse.resolve();
  releaseCustom.resolve();
  session.dispose();
}

async function verifyBusyRetry() {
  await session.prompt("second warmup");
  const leaf = session.sessionManager.getLeafId();
  const pending = session.prompt(retryPrompt, { streamingBehavior: "followUp" });
  await waitFor(firstSend.promise, "first classifier send missing");
  assert.equal(states.at(-1)?.previous_exchange?.user, "second warmup");
  const other = session.sendCustomMessage({ customType: "fixture", content: "independent extension message", display: false }, { triggerTurn: true });
  await waitFor(customStarted.promise, "custom run did not reach its host boundary");
  assert.equal(session.isIdle, false);
  assert.equal(session.sessionManager.getLeafId(), leaf, "the new run must not have changed the leaf yet");
  firstResponse.resolve();
  await pending;
  releaseCustom.resolve();
  await other;
  assert.equal(states.filter(state => (state?.prompt ?? state) === retryPrompt).length, 1,
    "must not retry-send captured history after Pi starts unrelated work at the same leaf");
  assert.equal(faux.state.callCount, 3, "only the two warmups and the independent custom turn may generate");
  console.log("PASS: busy same-leaf host revoked physical classifier retry");
}

async function verifyAmbiguousHistory() {
  const earlierInput = scenario === "extension-tree"
    ? session.sendUserMessage("provenance extension A held")
    : session.prompt(scenario === "slash-overlap" ? "/unregistered provenance interactive A held" : "general provenance interactive A held");
  await waitFor(waiting.promise, "downstream not reached");
  if (scenario === "extension-tree") {
    await session.sendUserMessage("provenance extension B settles");
    await session.extensionRunner.emit({ type: "session_before_tree" });
  }
  await session.prompt("provenance interactive C consumed");
  held.resolve();
  await earlierInput;
  await session.prompt("provenance classifier receiver");
  assert.equal(typeof states.at(-1) === "string" ? states.at(-1) : states.at(-1)?.prompt, "provenance classifier receiver");
  assert.equal(states.at(-1)?.previous_exchange, undefined, "tainted physical input must make classification prompt-only");
  await session.prompt("/bifrost inspect --json");
  await session.prompt("/bifrost classifier status");
  await session.prompt("/bifrost reload");
  await session.prompt("provenance after reload");
  const reloadedState = states.at(-1);
  assert.equal(typeof reloadedState === "string" ? reloadedState : reloadedState?.prompt, "provenance after reload");
  assert.equal(reloadedState?.previous_exchange, undefined, "taint must persist across reload");
  assert.equal(reloadedState?.previous_exchanges, undefined, "taint must not send plural history after reload");
  const autoModel = runtime.getModel("bifrost", "auto");
  assert.ok(autoModel, "real Pi extension must register Auto model");
  await session.setModel(autoModel);
  await session.prompt("/bifrost inspect --json");
  const result = { states, modelCalls: faux.state.callCount, violations: readFileSync(join(dir, "violations"), "utf8"), hostErrors, diagnostics };
  console.log(JSON.stringify(result));
  assert.deepEqual(hostErrors, []);
  assert.equal(result.violations, "");
  const receiverState = states.find(state => state === "provenance classifier receiver" || state?.prompt === "provenance classifier receiver");
  assert.equal(receiverState?.previous_exchange, undefined, "bypassed interactive A must not reach classifier as history after consumed C");
  assert.equal(receiverState?.previous_exchanges, undefined, "bypassed interactive A must not reach classifier in multi-exchange history");
}
