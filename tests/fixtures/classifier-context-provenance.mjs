import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync, readFileSync } from "node:fs";
import { createAgentSession, ModelRuntime, DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import bifrost from "../../index.ts";

const dir = process.env.BIFROST_PROVENANCE_SCRATCH;
const cwd = join(dir, "work"), agentDir = join(dir, "agent");
process.chdir(cwd);
writeFileSync(join(agentDir, "bifrost.json"), JSON.stringify({ schemaVersion: 2, enabled: true,
  default: "general", models: { general: ["faux/one"], extra: ["faux/two"] }, affinity: { mode: "off" },
  classifier: { enabled: true, backend: "typesafe", fallback: "regex", criteria: { general: "ordinary", extra: "other" }, context: { enabled: true } },
  reliability: { enabled: false }, cache: { enabled: false } }));
const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
const faux = fauxProvider({ provider: "faux", models: [{ id: "one", reasoning: false }, { id: "two", reasoning: false }] });
faux.setResponses(Array.from({ length: 4 }, () => () => fauxAssistantMessage(fauxText("fixture answer"))));
runtime.registerNativeProvider(faux.provider);
await runtime.setRuntimeApiKey("faux", "fixture-only");
await runtime.refresh({ allowNetwork: false });
const states = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
  states.push(JSON.parse(init.body).state);
  return Response.json({ model: "jev-1.13.0", answers: { tier: { type: "choice", choice: "general", confidence: 1, probabilities: { general: 1, extra: 0 } } } });
};
const held = Promise.withResolvers(), waiting = Promise.withResolvers();
const downstream = pi => pi.on("input", async event => {
  if (event.text === "provenance extension A held") { assert.equal(event.source, "extension"); waiting.resolve(); await held.promise; }
  if (event.text === "provenance interactive C consumed") { assert.equal(event.source, "interactive"); return { action: "handled" }; }
});
const resources = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [bifrost, downstream] });
await resources.reload();
const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: faux.models[0], noTools: "all", resourceLoader: resources });
const noop = () => {};
const uiContext = { getEditorText: () => "", onTerminalInput: () => noop, theme: { fg: (_color, text) => text },
  getTheme: noop, setWidget: noop, setStatus: noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop, notify: noop };
const hostErrors = [];
try {
  await session.bindExtensions({ mode: "tui", uiContext, onError: err => hostErrors.push(err.error) });
  const earlierExtension = session.sendUserMessage("provenance extension A held");
  await Promise.race([waiting.promise, new Promise((_, reject) => setTimeout(() => reject(Error("downstream not reached")), 3000).unref())]);
  await session.sendUserMessage("provenance extension B settles");
  await session.extensionRunner.emit({ type: "session_before_tree" });
  await session.prompt("provenance interactive C consumed");
  held.resolve();
  await earlierExtension;
  await session.prompt("provenance classifier receiver");
  const result = { states, modelCalls: faux.state.callCount, violations: readFileSync(join(dir, "violations"), "utf8"), hostErrors };
  console.log(JSON.stringify(result));
  assert.deepEqual(hostErrors, []);
  assert.equal(result.violations, "");
  const finalState = states.at(-1);
  assert.equal(typeof finalState === "string" ? finalState : finalState?.prompt, "provenance classifier receiver");
  assert.equal(finalState?.previous_exchange, undefined, "unproved extension A must not reach classifier as history");
  assert.equal(finalState?.previous_exchanges, undefined, "unproved extension A must not reach classifier in multi-exchange history");
} finally {
  held.resolve();
  session.dispose();
}
