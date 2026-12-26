import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, symlinkSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { REPLAY_GUARD_FUNCTIONS, FAULT_PROOFS, runReplayGuardFaultProof } from "../fixtures/replay-fault-control.mjs";
import { writeOutcomeObserver } from "../fixtures/allowance-outcome-observer.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");
const EXTENSION_PATH = join(ROOT, "index.ts");
const FAKE_SERVER = join(ROOT, "scripts", "fake-provider-server.mjs");
const OUTBOUND_GUARD = join(ROOT, "scripts", "test-outbound-guard.cjs");
let fakePort;

function startFakeServer() {
  const child = spawn("node", [FAKE_SERVER], { stdio: ["ignore", "pipe", "ignore"] });
  return new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("fake server start timeout")), 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      try {
        const parsed = JSON.parse(buf);
        if (parsed.port) {
          settled = true;
          clearTimeout(timer);
          resolve({ child, port: parsed.port });
        }
      } catch {
        // partial JSON; wait for more
      }
    });
    child.on("error", (error) => fail(error));
    child.on("close", () => fail(new Error("fake server exited before ready")));
  });
}

function writeFixture({ home, work, port, models, bifrost }) {
  writePiModels({ home, port, models });
  writeFileSync(join(work, "bifrost.json"), JSON.stringify(bifrost));
}

function writePiModels({ home, port, models }) {
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  const providers = {};
  for (const { provider = "fake", ...model } of models) {
    const entry = providers[provider] ??= {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: provider === "openai-codex" ? "openai-codex-responses" : "openai-completions",
      apiKey: provider === "fake" ? "fixture-only" : `fixture-${provider}`,
      models: [],
    };
    entry.models.push(model);
  }
  writeFileSync(
    join(home, ".pi", "agent", "models.json"),
    JSON.stringify({ providers }),
  );
  writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ retry: { enabled: false }, enabledModels: Object.keys(providers).map((provider) => `${provider}/*`) }));
}

function piTestEnv(home, extraEnv = {}) {
  const agentDir = join(home, ".pi", "agent");
  return {
    PATH: process.env.PATH,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    PI_SKIP_VERSION_CHECK: "1",
    PI_OFFLINE: "1",
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${OUTBOUND_GUARD}`.trim(),
    BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${fakePort}`,
    BIFROST_TEST_NETWORK_VIOLATIONS: join(home, "test-network-violations.log"),
    ...extraEnv,
  };
}

function assertNoNetworkViolations(home) {
  const path = join(home, "test-network-violations.log");
  if (!existsSync(path)) return;
  assert.equal(readFileSync(path, "utf8"), "", "test network guard recorded a blocked external request");
}

function listAvailableProviders({ home, work }) {
  return new Promise((resolve, reject) => {
    const child = spawn("pi", ["-e", EXTENSION_PATH, "--list-models"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: piTestEnv(home),
      cwd: work,
    });
    let stdout = "";
    let stderr = "";
    let forceKill;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      forceKill = setTimeout(() => child.kill("SIGKILL"), 1_000);
      reject(new Error("pi model inventory timed out"));
    }, 15_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      try {
        assertNoNetworkViolations(home);
      } catch (error) {
        reject(error);
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

async function fakeStats(port) {
  const response = await fetch(`http://127.0.0.1:${port}/_stats`);
  assert.equal(response.ok, true);
  return response.json();
}

function runAuto({ home, work, messages, model = "bifrost/auto" }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "pi",
      ["-e", EXTENSION_PATH, "--approve", "--no-session", "--no-tools", "--model", model, "-p", ...messages],
      {
        stdio: ["ignore", "pipe", "pipe"],
        // Keep real provider credentials from the developer shell out of the
        // subprocess. The fixture registry should contain only fake providers.
        env: piTestEnv(home),
        cwd: work,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`pi timed out: ${messages.join(" | ")}`));
    }, 120_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // Nonzero exit is a valid outcome under test; callers assert on code/output.
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function createDebugExtension(directory, logPath, enabled = true) {
  mkdirSync(directory, { recursive: true });
  for (const entry of readdirSync(ROOT)) {
    if ([".git", "node_modules", "index.ts", "bifrost.json"].includes(entry)) continue;
    symlinkSync(join(ROOT, entry), join(directory, entry));
  }
  symlinkSync(join(ROOT, "node_modules"), join(directory, "node_modules"));
  copyFileSync(EXTENSION_PATH, join(directory, "index.ts"));
  // The package bifrost.json is an init template, not a runtime layer, so
  // runtime settings cannot be injected through it. Debug logging is enabled
  // programmatically by a wrapper after the real extension initializes.
  writeFileSync(join(directory, "bifrost.json"), readFileSync(join(ROOT, "bifrost.json")));
  const wrapper = [
    'import bifrostExtension from "./index.ts";',
    'import { setupDebug } from "./debug.ts";',
    "",
    "export default function (pi) {",
    "  const extension = bifrostExtension(pi);",
    enabled ? `  setupDebug({ enabled: true, path: ${JSON.stringify(logPath)} }, process.cwd());` : "",
    "  return extension;",
    "}",
    "",
  ].filter((line) => line !== "").join("\n");
  writeFileSync(join(directory, "debug-wrapper.ts"), wrapper);
  return join(directory, "debug-wrapper.ts");
}

async function waitFor(description, condition, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${description}`);
}

async function waitForFile(path, timeoutMs = 5_000, onTimeout = "") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const details = typeof onTimeout === "function" ? await onTimeout() : onTimeout;
  assert.fail(`file was not created: ${path}\n${details}`);
}

function startRpc({ home, work, model = "bifrost/auto", extensionPath = EXTENSION_PATH, extraExtensions = [], noTools = true, extraEnv = {} }) {
  const args = ["-e", extensionPath, ...extraExtensions.flatMap((path) => ["-e", path]), "--approve", "--mode", "rpc", "--no-session"];
  if (noTools) args.push("--no-tools");
  args.push("--model", model);
  const child = spawn("pi", args, {
    cwd: work,
    stdio: ["pipe", "pipe", "pipe"],
    env: piTestEnv(home, extraEnv),
  });
  const records = [];
  let incompleteLine = "";
  let stderr = "";
  const waiters = new Set();
  const notifyWaiters = () => { for (const wake of waiters) wake(); };
  let closeInfo;
  let spawnError;
  const childClosed = new Promise((resolve) => child.once("close", (code, signal) => {
    closeInfo = { code, signal };
    notifyWaiters();
    resolve(closeInfo);
  }));
  child.once("error", (error) => { spawnError = error; notifyWaiters(); });
  child.stdin.on("error", (error) => { spawnError ??= error; notifyWaiters(); });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const lines = `${incompleteLine}${chunk}`.split("\n");
    incompleteLine = lines.pop();
    for (const line of lines) { try { records.push(JSON.parse(line)); } catch { /* malformed output is caught by response timeout */ } }
    notifyWaiters();
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; notifyWaiters(); });
  const wait = (deadline) => new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); waiters.delete(finish); resolve(); };
    const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
    waiters.add(finish);
  });
  async function userTurn(message) {
    const id = `bootstrap-${Date.now()}-${records.length}`;
    const start = records.length;
    const deadline = Date.now() + 30_000;
    child.stdin.write(`${JSON.stringify({ id, type: "prompt", message })}\n`);
    let index = start;
    let started = false;
    while (Date.now() < deadline) {
      while (index < records.length) {
        const record = records[index++];
        if (record.id === id && record.type === "response") {
          assert.equal(record.success, true, JSON.stringify(record));
          started = record.data?.disposition === "started";
          if (!started) return;
        }
        if (started && record.type === "agent_settled") return;
      }
      assert.ifError(spawnError);
      assert.equal(closeInfo, undefined, `Pi RPC exited before settling: ${message}; records=${JSON.stringify(records.map(({ type, id, success, data, error, message: item }) => ({ type, id, success, disposition: data?.disposition, role: item?.role, stopReason: item?.stopReason, error: item?.errorMessage ?? error })))}; stderr=${stderr}`);
      await wait(deadline);
    }
    throw new Error(`Pi RPC timed out: ${message}\n${stderr}`);
  }
  async function waitForClose(timeoutMs = 15_000) {
    const result = await Promise.race([childClosed, new Promise((resolve) => setTimeout(() => resolve(undefined), timeoutMs))]);
    return result;
  }
  async function waitForRecordCount(type, count, description, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (records.filter((record) => record.type === type).length >= count) return;
      assert.ifError(spawnError);
      assert.equal(closeInfo, undefined, `Pi RPC exited before ${description}`);
      await wait(deadline);
    }
    throw new Error(`Pi RPC timed out waiting for ${description}\n${stderr}`);
  }
  async function waitForRecord(predicate, description, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    let index = 0;
    while (Date.now() < deadline) {
      while (index < records.length) {
        const record = records[index++];
        if (predicate(record)) return record;
      }
      assert.ifError(spawnError);
      assert.equal(closeInfo, undefined, `Pi RPC exited before ${description}`);
      await wait(deadline);
    }
    throw new Error(`Pi RPC timed out waiting for ${description}\n${stderr}`);
  }
  async function request(command) {
    const id = `acceptance-rpc-${Date.now()}-${records.length}`;
    const deadline = Date.now() + 15_000;
    child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    let index = records.length;
    while (Date.now() < deadline) {
      while (index < records.length) {
        const record = records[index++];
        if (record.id === id && record.type === "response") {
          assert.equal(record.success, true, JSON.stringify(record));
          return record;
        }
      }
      assert.ifError(spawnError);
      assert.equal(closeInfo, undefined, `Pi RPC exited before ${command.type}`);
      await wait(deadline);
    }
    throw new Error(`Pi RPC timed out waiting for ${command.type}\n${stderr}`);
  }
  let closePromise;
  function close() {
    closePromise ??= (async () => {
      const started = performance.now();
      child.stdin.end();
      await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      const forced = !closeInfo;
      if (forced) { child.kill("SIGKILL"); await childClosed; }
      assert.equal(closeInfo.code, 0, `Pi RPC shutdown: ${JSON.stringify({ ...closeInfo, forced, elapsedMs: Math.round(performance.now() - started) })}\n${stderr}`);
    })();
    return closePromise;
  }
  return { request, userTurn, waitForRecord, waitForRecordCount, waitForClose, close, get stderr() { return stderr; }, get records() { return records; } };
}

function createAcceptanceTool(directory) {
  mkdirSync(directory, { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(directory, "node_modules"));
  const extension = join(directory, "acceptance-counter.ts");
  writeFileSync(extension, `
import { Type } from "@earendil-works/pi-ai";
import { appendFileSync } from "node:fs";
export default function(pi) {
  pi.registerTool({
    name: "acceptance_counter",
    label: "Acceptance Counter",
    description: "Record one synthetic test side effect.",
    parameters: Type.Object({ marker: Type.String() }),
    execute: async (_id, params) => {
      appendFileSync(process.env.BIFROST_TEST_TOOL_COUNTER, JSON.stringify({ marker: params.marker }) + "\\n");
      return { content: [{ type: "text", text: "synthetic counter recorded" }], details: {} };
    },
  });
}
`);
  return extension;
}

async function generationGate(port, action, model) {
  const response = await fetch(`http://127.0.0.1:${port}/_generation-gate/${action}?model=${encodeURIComponent(model)}`, { method: "POST" });
  assert.equal(response.ok, true, `generation gate ${action} failed for ${model}`);
}

function assertNativeToolOutcome({ generations, counterPath, records, first, alternate, switchBeforeTool }) {
  const expected = switchBeforeTool
    ? [`fake/${first}`, `backup/${alternate}`, `backup/${alternate}`]
    : Array(3).fill(`fake/${first}`);
  assert.deepEqual(generations.map(e => `${e.provider}/${e.model}`), expected,
    "native retry and tool continuation must preserve the authorized physical model sequence");
  const effects = readFileSync(counterPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(effects, [{ marker: "synthetic" }], "the committed tool effect must occur exactly once");
  const assistants = records.filter(r => r.type === "message_end" && r.message?.role === "assistant");
  assert.ok(assistants.some(r => r.message.stopReason === "toolUse"));
  assert.equal(assistants.at(-1)?.message.stopReason, switchBeforeTool ? "stop" : "error");
}

function installAutoSafetyConfig({ home, work, port, models, quick, general, healthy = "fake/healthy", stateVersion, debug = false }) {
  writePiModels({ home, port, models });
  writeFileSync(join(work, "bifrost.json"), JSON.stringify({
    ...(stateVersion === 2 ? { schemaVersion: 2 } : {}),
    enabled: true,
    default: "quick",
    strategy: "first",
    categoryStrategies: { quick: "first", general: "first", frontier: "first" },
    classifier: { enabled: false },
    models: { quick, general: general ?? [healthy], frontier: [] },
    reliability: {
      ...(stateVersion === 2 ? { stateVersion: 2 } : {}),
      retryOnAllowanceExhausted: true,
      failover: false,
      failureThreshold: 1,
      windowMinutes: 10,
      cooldownMinutes: 1,
    },
    ...(debug ? { debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" } } : {}),
  }));
}

function readAcceptanceRouteDecisions(work) {
  const path = join(work, ".pi", "bifrost-debug.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((entry) => ["input", "virtual"].includes(entry.module) && entry.event === "route_decision")
    .map((entry) => {
      const decision = entry.decision ?? {};
      return {
        outcome: decision.outcome,
        requestedTier: decision.classification?.tier ?? decision.requested?.tier,
        selectedTier: decision.selectedTier,
        selected: decision.selected,
        fallbackReason: decision.fallbackReason,
      };
    });
}

function emitAcceptanceObservation(event) {
  if (process.env.BIFROST_ACCEPTANCE_EVENTS) {
    appendFileSync(process.env.BIFROST_ACCEPTANCE_EVENTS, `${JSON.stringify(event)}\n`);
  }
}

function categorizeSyntheticError(error) {
  if (typeof error !== "string" || error.length === 0) return "absent";
  if (/usage limit|usage_limit_reached|remaining credits/iu.test(error)) return "allowance";
  if (/no (?:eligible|available|configured) model/iu.test(error)) return "no_eligible_model";
  return "other";
}

it("rejects a pre-recorded network guard violation without an uncaught close error", async () => {
  const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
  const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
  try {
    writePiModels({ home, port: 0, models: [] });
    writeFileSync(join(home, "test-network-violations.log"), "blocked external request fixture\n");
    await assert.rejects(
      listAvailableProviders({ home, work }),
      /test network guard recorded a blocked external request/u,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

function nativeFailoverGenerations(first, scenario) {
  const failed = `fake/${first}`;
  if (scenario === "enabled" || scenario === "default") return [failed, "backup/healthy"];
  return Array(scenario === "disabled" ? 3 : 1).fill(failed);
}

function registerNativeDefaultCases(getPort) {
  for (const stateVersion of [1, 2]) {
    for (const scenario of ["disabled", "enabled", "default", "host-retry-off"]) {
      it(`native failover policy v${stateVersion}: ${scenario}`, async () => {
        const home = mkdtempSync(join(tmpdir(), "bifrost-advisory-home-"));
        const work = mkdtempSync(join(tmpdir(), "bifrost-advisory-work-"));
        const first = "tpm-request-too-large";
        const failover = scenario === "disabled" ? false : scenario === "enabled" ? true : undefined;
        const hostRetry = scenario !== "host-retry-off";
        try {
          writeFixture({ home, work, port: getPort(),
            models: [{ id: first, reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
            bifrost: {
              ...(stateVersion === 2 ? { schemaVersion: 2 } : {}),
              enabled: true, default: "quick", strategy: "first",
              classifier: { enabled: false }, models: { quick: [`fake/${first}`, "backup/healthy"] },
              reliability: { stateVersion, failover, failureThreshold: 20, retryOnAllowanceExhausted: false },
            },
          });
          writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({
            retry: { enabled: hostRetry, maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0 } },
          }));
          const rpc = startRpc({ home, work });
          try {
            if (stateVersion === 2) await rpc.request({ type: "prompt", message: "/bifrost reliability migrate --fresh" });
            const before = await fakeStats(getPort());
            const start = rpc.records.length;
            await rpc.userTurn("synthetic native retry");
            const after = await fakeStats(getPort());
            const generations = after.stats.slice(before.stats.length).filter(entry => entry.kind === "generation");
            const expected = nativeFailoverGenerations(first, scenario);
            assert.deepEqual(generations.map(entry => `${entry.provider}/${entry.model}`), expected);
            const notices = rpc.records.slice(start).filter(entry => entry.type === "extension_ui_request"
              && entry.method === "notify" && entry.message === "Bifrost: Automatic retry with another model is disabled by default.\nAsk your agent to enable it in Bifrost.");
            assert.equal(notices.length, 0);
            assertNoNetworkViolations(home);
          } finally { await rpc.close(); }
        } finally {
          rmSync(home, { recursive: true, force: true });
          rmSync(work, { recursive: true, force: true });
        }
      });
    }
  }
}

function registerNativeToolCases(getPort) {
  // Exercise the real host's tool continuation on either side of a native
  // model transition. Only the initial empty failed generation may switch.
  for (const stateVersion of [1, 2]) {
    for (const switchBeforeTool of [false, true]) {
      it(`native failover v${stateVersion}: ${switchBeforeTool ? "keeps continuation on successful alternate" : "does not switch after committed tool result"}`, async () => {
        const home = mkdtempSync(join(tmpdir(), "bifrost-native-tool-home-"));
        const work = mkdtempSync(join(tmpdir(), "bifrost-native-tool-work-"));
        const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-native-tool-extension-"));
        const counterPath = join(work, "native-tool-counter.jsonl");
        const first = switchBeforeTool ? "tpm-request-too-large" : "native-tool-then-tpm";
        const alternate = switchBeforeTool ? "native-tool-then-stop" : "healthy";
        try {
          writeFixture({ home, work, port: getPort(),
            models: [{ id: first, reasoning: false }, { provider: "backup", id: alternate, reasoning: false }],
            bifrost: {
              schemaVersion: 2, enabled: true, default: "quick", strategy: "first",
              classifier: { enabled: false }, models: { quick: [`fake/${first}`, `backup/${alternate}`] },
              reliability: { stateVersion, failover: true, failureThreshold: 3, retryOnAllowanceExhausted: false },
            },
          });
          writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({
            retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } },
          }));
          const rpc = startRpc({ home, work, noTools: false,
            extraExtensions: [createAcceptanceTool(extensionDir)],
            extraEnv: { BIFROST_TEST_TOOL_COUNTER: counterPath },
          });
          try {
            if (stateVersion === 2) {
              const migration = await rpc.request({ type: "prompt", message: "/bifrost reliability migrate --fresh" });
              assert.equal(migration.data?.disposition, "handled");
            }
            const before = await fakeStats(getPort());
            const start = rpc.records.length;
            await rpc.userTurn("native tool composition; call acceptance_counter once");
            const after = await fakeStats(getPort());
            const generations = after.stats.slice(before.stats.length).filter(entry => entry.kind === "generation");
            assertNativeToolOutcome({ generations, counterPath, records: rpc.records.slice(start), first, alternate, switchBeforeTool });
            assertNoNetworkViolations(home);
          } finally { await rpc.close(); }
        } finally {
          rmSync(home, { recursive: true, force: true });
          rmSync(work, { recursive: true, force: true });
          rmSync(extensionDir, { recursive: true, force: true });
        }
      });
    }
  }
}

describe("auto virtual production path", { timeout: 240_000, concurrency: 1 }, () => {
  let server;
  before(async () => {
    server = await startFakeServer();
    fakePort = server.port;
  });
  after(() => {
    server?.child.kill();
  });

  it("bootstraps a fresh install on the first physical and direct Auto prompt", async () => {
    for (const model of ["fake/healthy", "bifrost/auto"]) {
      const home = mkdtempSync(join(tmpdir(), "bifrost-fresh-home-"));
      const work = mkdtempSync(join(tmpdir(), "bifrost-fresh-work-"));
      try {
        writePiModels({ home, port: server.port, models: [{ id: "healthy", reasoning: false }] });
        const beforeInventory = await fakeStats(server.port);
        const inventory = await listAvailableProviders({ home, work });
        const afterInventory = await fakeStats(server.port);
        assertNoNetworkViolations(home);
        assert.deepEqual(afterInventory.attempts, beforeInventory.attempts, "startup/model inventory must issue zero provider POSTs");
        assert.deepEqual(afterInventory.stats, beforeInventory.stats, "startup/model inventory must issue zero provider POSTs");
        const before = afterInventory;
        assert.equal(inventory.code, 0, inventory.stderr);
        const rows = inventory.stdout
          .split("\n")
          .slice(1)
          .filter((line) => line.trim())
          .map((line) => line.trim().split(/\s+/u));
        assert.ok(rows.length > 0, inventory.stdout);
        assert.deepEqual(
          [...new Set(rows.filter(([provider]) => provider !== "bifrost").map(([provider]) => provider))],
          ["fake"],
          inventory.stdout,
        );
        assert.deepEqual(rows.filter(([provider]) => provider === "bifrost").map(([, model]) => model), ["auto"]);
        for (const [index, prompt] of ["Review this module and suggest one useful improvement", "Explain one design choice in this module"].entries()) {
          if (model === "bifrost/auto" && index === 1) {
            mkdirSync(join(work, ".pi"), { recursive: true });
            // The registered model_select hook persists this owned, routing-neutral
            // mode file; the CLI's --model flag does not emit model_select.
            writeFileSync(join(work, ".pi", "bifrost-state.json"), JSON.stringify({ enabled: true, classifierEnabled: true }));
          }
          const beforePrompt = await fakeStats(server.port);
          const result = await runAuto({ home, work, model, messages: [prompt] });
          const afterPrompt = await fakeStats(server.port);
          const promptStats = afterPrompt.stats.slice(beforePrompt.stats.length);
          assert.equal(result.code, 0, result.stderr);
          assert.match(result.stdout, /healthy/u);
          if (index === 0) {
            assert.match(result.stderr, /Bifrost loaded 1 provisional chat model\(s\) into in-memory pools/u);
          } else {
            assert.doesNotMatch(result.stderr, /Bifrost loaded .* into in-memory pools/u);
          }
          assert.match(result.stderr, /Bifrost(?: auto)?: quick → fake\/healthy/u);
          assert.deepEqual(
            promptStats.reduce((counts, item) => ({ ...counts, [item.kind]: (counts[item.kind] ?? 0) + 1 }), {}),
            index === 0 ? { classifier: 2, generation: 1, probe: 1 } : { classifier: 2, generation: 1 },
            `ordinary ${model} prompt ${index + 1} must match its first-use probe count`,
          );
        }
        const after = await fakeStats(server.port);
        const newStats = after.stats.slice(before.stats.length);
        assert.deepEqual(
          newStats.reduce((counts, item) => ({ ...counts, [item.kind]: (counts[item.kind] ?? 0) + 1 }), {}),
          { classifier: 4, generation: 2, probe: 1 },
          `each one-shot process starts and cancels its own background probe`,
        );
        assert.equal(existsSync(join(work, "bifrost.json")), false);
        const savedConfigPath = join(work, ".pi", "bifrost.json");
        const ownershipPath = join(work, ".pi", "bifrost-reconcile-ownership.json");
        if (existsSync(savedConfigPath)) {
          const savedConfig = JSON.parse(readFileSync(savedConfigPath, "utf8"));
          assert.deepEqual(savedConfig.models.quick, ["fake/healthy"], "a one-shot process can persist only completed verified pools");
          assert.equal(existsSync(ownershipPath), true);
        } else {
          assert.equal(existsSync(ownershipPath), false, "shutdown cancellation must not leave an ownership receipt without config");
        }
        if (model === "bifrost/auto") {
          assert.deepEqual(JSON.parse(readFileSync(join(work, ".pi", "bifrost-state.json"), "utf8")), {
            enabled: true,
            classifierEnabled: true,
          });
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    }
  });

  it("returns the first Auto response before slow probes and later saves only verified pools", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-background-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-background-work-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-background-extension-"));
    const extensionPath = createDebugExtension(extensionDir, ".pi/bifrost-debug.jsonl", false);
    const configPath = join(work, ".pi", "bifrost.json");
    try {
      writePiModels({ home, port: server.port, models: [
        { id: "healthy", reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 } },
        { id: "probe-background-slow-fail", reasoning: false, cost: { input: 20, output: 20, cacheRead: 0, cacheWrite: 0 } },
      ] });
      const before = await fakeStats(server.port);
      const rpc = startRpc({ home, work, extensionPath });
      try {
        await rpc.userTurn("quick say ready");
        const afterFirst = await fakeStats(server.port);
        assert.ok(afterFirst.stats.some((item) => item.kind === "probe" && item.model === "healthy" && item.completed),
          "at least one healthy probe completed before the first user response");
        assert.ok((afterFirst.stats.filter((item) => item.kind === "generation" && item.model === "healthy").length
          - before.stats.filter((item) => item.kind === "generation" && item.model === "healthy").length) >= 1,
        "the first user generation completed while the slow probe was pending");
        assert.ok(afterFirst.stats.some((item) => item.kind === "probe" && item.model === "probe-background-slow-fail" && !item.completed),
          "the slow probe remains pending after the first user response");
        assert.equal(existsSync(configPath), false, "no config is saved from a partial probe result");

        const secondTurn = rpc.userTurn("frontier say ready");
        await waitForFile(configPath, 5_000, async () => JSON.stringify({
          stderr: rpc.stderr,
          notifications: rpc.records.filter((record) => record.type === "extension_ui_request" && record.method === "notify").map((record) => record.message),
          stats: await fakeStats(server.port),
        }));
        await secondTurn;
        const saved = JSON.parse(readFileSync(configPath, "utf8"));
        assert.equal(saved.default, "quick");
        assert.deepEqual(saved.models, { quick: ["fake/healthy"], frontier: [] });
        assert.equal(saved.enabled, true);
        assert.equal(saved.strategy, "first");
        assert.deepEqual(saved.categoryStrategies, { quick: "random", frontier: "first" });
        assert.ok(saved.rules.length > 0);
        assert.ok(saved.rules.every((rule) => Object.hasOwn(saved.models, rule.model)),
          "automatic bootstrap rules must target only saved tiers");
        assert.equal(saved.rules.some((rule) => rule.model === "general"), false);
        assert.deepEqual(saved.classifier, {
          enabled: true,
          model: "fake/healthy",
          method: "auto",
          maxTokens: 20,
          temperature: 0,
          fallbackToRegex: true,
        });
        assert.deepEqual(saved.cache, { enabled: true, maxEntries: 500, threshold: 1 });
        assert.deepEqual(saved.reliability, {
          enabled: true,
          cooldownOnAllowanceExhausted: true,
          failureThreshold: 3,
          windowMinutes: 5,
          cooldownMinutes: 60,
        });
        assert.deepEqual(saved.debug, { enabled: false });

        const beforeVerifiedTurn = await fakeStats(server.port);
        await rpc.userTurn("frontier say after verification");
        const after = await fakeStats(server.port);
        assert.equal((beforeVerifiedTurn.attempts["probe-background-slow-fail"] ?? 0) - (before.attempts["probe-background-slow-fail"] ?? 0), 1,
          "the unchecked slow model receives only its probe while a verified model is available");
        assert.equal(beforeVerifiedTurn.stats.slice(before.stats.length)
          .filter((item) => item.kind === "generation" && item.model === "probe-background-slow-fail").length, 0,
        "neither user prompt is dispatched to the unchecked slow model");
        assert.equal((after.attempts["probe-background-slow-fail"] ?? 0) - (beforeVerifiedTurn.attempts["probe-background-slow-fail"] ?? 0), 0,
          "after the probe result is installed, the next turn excludes the failed model");
        assert.ok((after.attempts.healthy ?? 0) > (beforeVerifiedTurn.attempts.healthy ?? 0),
          "the next turn routes through the verified healthy pool");
      } finally {
        await rpc.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  it("saves a nonempty verified default and routes from it after restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-default-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-default-work-"));
    const configPath = join(work, ".pi", "bifrost.json");
    try {
      writePiModels({ home, port: server.port, models: [
        { id: "fail", reasoning: false, cost: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 } },
        { id: "healthy", reasoning: false, cost: { input: 20, output: 20, cacheRead: 0, cacheWrite: 0 } },
      ] });
      const before = await fakeStats(server.port);
      const rpc = startRpc({ home, work });
      try {
        await rpc.userTurn("frontier say ready");
        await waitForFile(configPath, 10_000, rpc.stderr);
      } finally { await rpc.close(); }

      const saved = JSON.parse(readFileSync(configPath, "utf8"));
      assert.equal(saved.default, "frontier", `default must select a verified nonempty tier: ${JSON.stringify(saved)}`);
      assert.deepEqual(saved.models.frontier, ["fake/healthy"]);

      const beforeRestart = await fakeStats(server.port);
      const restarted = await runAuto({ home, work, messages: ["say ready"] });
      const afterRestart = await fakeStats(server.port);
      assert.equal(restarted.code, 0, restarted.stderr);
      assert.equal(afterRestart.stats.slice(beforeRestart.stats.length).filter((item) => item.kind === "generation").length, 1,
        `a normal Auto prompt after restart should use the verified default; initial stats ${JSON.stringify(before.stats)}`);
      assert.match(restarted.stderr, /Bifrost auto: frontier → fake\/healthy/u);
      assertNoNetworkViolations(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("keeps all-failed probe candidates out of config and does not retry on every prompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-all-failed-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-all-failed-work-"));
    const configPath = join(work, ".pi", "bifrost.json");
    try {
      writePiModels({ home, port: server.port, models: [
        { id: "probe-background-slow-fail", reasoning: false, cost: { input: 20, output: 20, cacheRead: 0, cacheWrite: 0 } },
      ] });
      const before = await fakeStats(server.port);
      const rpc = startRpc({ home, work });
      try {
        await rpc.userTurn("quick say ready");
        assert.equal(existsSync(configPath), false, "an all-failed run must not save an empty default pool");
        const afterFirst = await fakeStats(server.port);
        const probesAfterFirst = afterFirst.stats.filter((item) => item.kind === "probe").length
          - before.stats.filter((item) => item.kind === "probe").length;
        assert.ok(probesAfterFirst >= 1);
        assert.ok(afterFirst.stats.some((item) => item.kind === "probe" && item.completed && item.model === "probe-background-slow-fail"));
        assert.ok(existsSync(join(work, ".pi", "bifrost-probe.json")), "the safe health report explains why setup was not saved");
        const warningText = "No catalog models passed the background health check; starter config was not saved.";
        const warningDeadline = Date.now() + 5_000;
        let warningNotification;
        while (Date.now() < warningDeadline) {
          warningNotification = rpc.records.find((record) => record.type === "extension_ui_request"
            && record.method === "notify" && typeof record.message === "string" && record.message.includes(warningText));
          if (warningNotification) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.ok(warningNotification, `all-failed background setup must notify the user: ${JSON.stringify({
          stderr: rpc.stderr,
          notifications: rpc.records.filter((record) => record.type === "extension_ui_request" && record.method === "notify"),
        })}`);

        await rpc.userTurn("quick say ready again");
        const afterSecond = await fakeStats(server.port);
        assert.equal(afterSecond.stats.filter((item) => item.kind === "probe").length
          - before.stats.filter((item) => item.kind === "probe").length, probesAfterFirst,
        "a complete all-failed result is not retried on each prompt");
        assert.equal(existsSync(configPath), false);
      } finally {
        await rpc.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  for (const stateVersion of [1, 2]) {
    for (const limitedModel of ["rate-limit-429", "spoofed-rate-limit", "spoofed-rate-limit-space"]) {
      for (const physical of stateVersion === 2 ? [false] : [false, true]) {
        it(`temporarily avoids a provider for inferred 429 (${stateVersion}, ${limitedModel}, ${physical ? "physical" : "auto"})`, async () => {
          const home = mkdtempSync(join(tmpdir(), "bifrost-rate-home-"));
          const work = mkdtempSync(join(tmpdir(), "bifrost-rate-work-"));
          try {
            installAutoSafetyConfig({ home, work, port: server.port, stateVersion,
              models: [{ provider: "limited", id: limitedModel, reasoning: false }, { provider: "limited", id: "healthy", reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
              quick: [`limited/${limitedModel}`, "limited/healthy", "backup/healthy"], healthy: "backup/healthy" });
            const rpc = startRpc({ home, work, ...(physical ? { model: `limited/${limitedModel}` } : {}) });
            try {
              if (stateVersion === 2) await rpc.request({ type: "prompt", message: "/bifrost reliability migrate --fresh" });
              const before = await fakeStats(server.port);
              const start = rpc.records.length;
              await rpc.userTurn("quick synthetic rate limit");
              const after = await fakeStats(server.port);
              assert.deepEqual(after.stats.slice(before.stats.length).filter((item) => item.kind === "generation").map(({ provider, model }) => [provider, model]), [["limited", limitedModel]]);
              assert.ok(rpc.records.slice(start).some((item) => item.type === "message_end" && item.message?.errorMessage?.startsWith(limitedModel === "spoofed-rate-limit-space" ? "429 " : "429:")));
              assert.equal(existsSync(join(work, ".pi", "bifrost-provider-reliability.json")), true, "inferred 429 must create a bounded provider pause");
              assert.ok(rpc.records.slice(start).some((item) => item.type === "extension_ui_request" && item.method === "notify" && /inferred.*error text/i.test(item.message ?? "")), "explain the inferred cooldown");
              await rpc.userTurn("quick next user turn");
              const later = await fakeStats(server.port);
              assert.deepEqual(later.stats.slice(before.stats.length).filter((item) => item.kind === "generation").map(({ provider, model }) => [provider, model]), [["limited", limitedModel], ["backup", "healthy"]]);
            } finally { await rpc.close(); }
          } finally { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
        });
      }
    }
  }

  it("does not infer a provider rate limit from an unrelated HTTP 500", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-rate-other-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-rate-other-work-"));
    try {
      installAutoSafetyConfig({ home, work, port: server.port,
        models: [{ provider: "limited", id: "fail", reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
        quick: ["limited/fail", "backup/healthy"], healthy: "backup/healthy" });
      const rpc = startRpc({ home, work });
      try {
        await rpc.userTurn("quick synthetic server failure");
        assert.equal(existsSync(join(work, ".pi", "bifrost-provider-reliability.json")), false);
      } finally { await rpc.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
  });

  it("does not pause a provider after Pi retries an inferred 429 successfully", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-rate-retry-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-rate-retry-work-"));
    try {
      installAutoSafetyConfig({ home, work, port: server.port,
        models: [{ provider: "limited", id: "rate-limit-then-ok", reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
        quick: ["limited/rate-limit-then-ok", "backup/healthy"], healthy: "backup/healthy" });
      writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }));
      const rpc = startRpc({ home, work });
      try {
        const before = await fakeStats(server.port);
        await rpc.userTurn("quick synthetic retry success");
        const after = await fakeStats(server.port);
        assert.deepEqual(after.stats.slice(before.stats.length).filter((item) => item.kind === "generation").map(({ model }) => model), ["rate-limit-then-ok", "rate-limit-then-ok"]);
        assert.equal(existsSync(join(work, ".pi", "bifrost-provider-reliability.json")), false, "successful native retry must not pause the provider");
      } finally { await rpc.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
  });

  registerNativeDefaultCases(() => server.port);

  it("does not replay a failed Auto turn after the provider emitted output", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-partial-output-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-partial-output-work-"));
    try {
      installAutoSafetyConfig({
        home,
        work,
        port: server.port,
        models: [{ id: "partial-allowance", reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
        quick: ["fake/partial-allowance", "backup/healthy"],
        healthy: "backup/healthy",
        debug: true,
      });
      const before = await fakeStats(server.port);
      const rpc = startRpc({ home, work });
      try {
        const start = rpc.records.length;
        await rpc.userTurn("quick synthetic output-effect request");
        const turnRecords = rpc.records.slice(start);
        const assistantEnd = turnRecords.find((record) => record.type === "message_end" && record.message?.role === "assistant");
        const partialDelta = turnRecords.find((record) => record.type === "message_update"
          && record.assistantMessageEvent?.type === "text_delta" && record.assistantMessageEvent.delta?.includes("partial"));
        const after = await fakeStats(server.port);
        const requests = after.stats.slice(before.stats.length).filter((item) => item.kind === "generation");
        emitAcceptanceObservation({
          event: "unsafe_output_diagnostic",
          assistantStopReason: assistantEnd?.message?.stopReason ?? null,
          assistantErrorCategory: categorizeSyntheticError(assistantEnd?.message?.errorMessage),
          partialDeltaObserved: Boolean(partialDelta),
          requests: requests.map(({ provider, model, userMessageDigest, completed }) => ({ provider, model, userMessageDigest, completed })),
          protocol: turnRecords.map(({ type, message, assistantMessageEvent, data }) => ({
            type, role: message?.role, stopReason: message?.stopReason,
            assistantEvent: assistantMessageEvent?.type, disposition: data?.disposition,
          })),
        });
        assert.ok(assistantEnd, JSON.stringify(turnRecords));
        assert.equal(assistantEnd.message.stopReason, "error", "partial provider output followed by a usage-limit error must remain a failed turn");
        assert.match(assistantEnd.message.errorMessage, /usage limit has been reached|usage_limit_reached/iu, "the native Pi transcript must expose the allowance failure");
        assert.ok(partialDelta, "the real Pi stream must expose partial text before the failed turn ends");
        assert.ok(assistantEnd.message.content?.some((part) => part.type === "text" && part.text?.includes("partial output")),
          "the persisted assistant error entry must retain the partial output");
        assert.deepEqual(requests.map((item) => item.model), ["partial-allowance"], "the failed allowance/output-effect turn must not dispatch to an alternate");
        await rpc.userTurn("quick synthetic separate healthy prompt");
        const withIndependentWork = await fakeStats(server.port);
        const separateRequests = withIndependentWork.stats.slice(after.stats.length).filter((item) => item.kind === "generation");
        assert.deepEqual(separateRequests.map((item) => [item.provider, item.model]), [["backup", "healthy"]],
          "the distinct-provider same-tier alternate remains eligible for a separate Auto user turn");
        await rpc.close();
        const routeDecisions = readAcceptanceRouteDecisions(work);
        assert.deepEqual(routeDecisions.map((decision) => [decision.requestedTier, decision.selected]), [
          ["quick", "fake/partial-allowance"], ["quick", "backup/healthy"],
        ], "native route decisions must show the failing and separate healthy prompt both stayed in quick");
        emitAcceptanceObservation({
          event: "unsafe_output_no_replay",
          modelRequests: requests.map((item) => ({ model: item.model, userMessageDigest: item.userMessageDigest, clientClosed: item.clientClosed === true })),
          assistantStopReason: assistantEnd.message.stopReason,
          partialOutputObserved: true,
          allowanceErrorObserved: true,
          alternateGenerationCount: 0,
          routeDecisions,
        });
      } finally { await rpc.close(); }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  registerNativeToolCases(() => server.port);

  it("does not replay an allowance failure after a synthetic tool side effect", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-tool-effect-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-tool-effect-work-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-tool-effect-extension-"));
    const counterPath = join(work, "tool-counter.jsonl");
    try {
      installAutoSafetyConfig({
        home,
        work,
        port: server.port,
        models: [{ id: "tool-then-fail", reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
        quick: ["fake/tool-then-fail", "backup/healthy"],
        healthy: "backup/healthy",
        stateVersion: 2,
        debug: true,
      });
      const before = await fakeStats(server.port);
      const rpc = startRpc({
        home,
        work,
        noTools: false,
        extraExtensions: [createAcceptanceTool(extensionDir)],
        extraEnv: { BIFROST_TEST_TOOL_COUNTER: counterPath },
      });
      try {
        const migration = await rpc.request({ type: "prompt", message: "/bifrost reliability migrate --fresh" });
        assert.equal(migration.data?.disposition, "handled", "the explicitly opted-in v2 reliability store must be initialized before the Auto test");
        const start = rpc.records.length;
        await rpc.userTurn("quick synthetic tool-effect request; call acceptance_counter with marker synthetic");
        const turnRecords = rpc.records.slice(start);
        const assistantEnds = turnRecords.filter((record) => record.type === "message_end" && record.message?.role === "assistant");
        const assistantEnd = assistantEnds.find((record) => record.message.stopReason === "error");
        const toolRows = existsSync(counterPath)
          ? readFileSync(counterPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
          : [];
        const after = await fakeStats(server.port);
        const requests = after.stats.slice(before.stats.length).filter((item) => item.kind === "generation");
        emitAcceptanceObservation({
          event: "unsafe_tool_diagnostic",
          assistantStops: assistantEnds.map((record) => record.message.stopReason),
          errorCategory: categorizeSyntheticError(assistantEnd?.message?.errorMessage),
          toolCalls: toolRows.length,
          requests: requests.map(({ provider, model, userMessageDigest, completed }) => ({ provider, model, userMessageDigest, completed })),
          protocol: turnRecords.map(({ type, message, assistantMessageEvent, data }) => ({
            type, role: message?.role, stopReason: message?.stopReason,
            assistantEvent: assistantMessageEvent?.type, disposition: data?.disposition,
          })),
        });
        assert.ok(assistantEnds.some((record) => record.message.stopReason === "toolUse"), "Pi must execute the provider-requested synthetic tool");
        assert.ok(assistantEnd, "the provider failure after tool output must remain failed");
        assert.deepEqual(toolRows, [{ marker: "synthetic" }], "the synthetic side effect must occur exactly once");
        assert.deepEqual(requests.map((item) => item.model), ["tool-then-fail", "tool-then-fail"],
          "the original turn may reach its selected model for the tool request and post-tool continuation only");
        assert.equal(requests.filter((item) => item.model === "healthy").length, 0, "the original user work must not replay onto the alternate");
        const reliabilityStatePath = join(work, ".pi", "bifrost-reliability-v2.json");
        const reliabilityState = readFileSync(reliabilityStatePath);
        await rpc.userTurn("quick synthetic separate healthy prompt after tool failure");
        const withIndependentWork = await fakeStats(server.port);
        const separateRequests = withIndependentWork.stats.slice(after.stats.length).filter((item) => item.kind === "generation");
        assert.deepEqual(separateRequests.map((item) => [item.provider, item.model]), [["backup", "healthy"]],
          "the distinct-provider same-tier alternate remains eligible for a separate Auto user turn");
        await rpc.close();
        const routeDecisions = readAcceptanceRouteDecisions(work);
        assert.deepEqual(routeDecisions.map((decision) => [decision.requestedTier, decision.selected]), [
          ["quick", "fake/tool-then-fail"], ["quick", "backup/healthy"],
        ], "the v2 Auto control prompt must show the same-tier alternate is eligible after the failed tool turn");
        emitAcceptanceObservation({
          event: "unsafe_tool_no_replay",
          modelRequests: requests.map((item) => ({ model: item.model, userMessageDigest: item.userMessageDigest })),
          toolCalls: toolRows.length,
          toolSideEffect: "synthetic marker recorded once",
          assistantStopReason: assistantEnd.message.stopReason,
          alternateGenerationCount: 0,
          reliabilityStateVersion: 2,
          reliabilityStateSha256: createHash("sha256").update(reliabilityState).digest("hex"),
          routeDecisions,
        });
      } finally { await rpc.close(); }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  for (const stateVersion of [1, 2]) it(`does not retry a queued steering message after tool activity in v${stateVersion}`,
    { skip: stateVersion === 1 && "Flaky Pi RPC shutdown: forced SIGKILL during cleanup (#536); skipped for now" }, async () => {
    const server = await startFakeServer();
    const serverClosed = once(server.child, "close");
    const home = mkdtempSync(join(tmpdir(), "bifrost-steering-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-steering-work-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-steering-extension-"));
    const counterPath = join(work, "tool-counter.jsonl");
    const model = "queue-tool-then-fail";
    try {
      installAutoSafetyConfig({ home, work, port: server.port,
        models: [{ id: model, reasoning: false }, { provider: "failnext", id: "usage-exhausted", reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
        quick: [`fake/${model}`, "failnext/usage-exhausted", "backup/healthy"], healthy: "backup/healthy", stateVersion, debug: true });
      await generationGate(server.port, "hold", model);
      const before = await fakeStats(server.port);
      const rpc = startRpc({ home, work, noTools: false, extraExtensions: [createAcceptanceTool(extensionDir)],
        extraEnv: { BIFROST_TEST_TOOL_COUNTER: counterPath, BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${server.port}` } });
      let testError;
      try {
        if (stateVersion === 2) {
          const migration = await rpc.request({ type: "prompt", message: "/bifrost reliability migrate --fresh" });
          assert.equal(migration.data?.disposition, "handled");
        }
        const start = rpc.records.length;
        const turn = rpc.userTurn("quick synthetic initial tool request").catch((error) => error);
        await waitFor("initial generation held", async () => (await fakeStats(server.port)).stats.slice(before.stats.length)
          .some((item) => item.kind === "generation" && item.model === model && !item.completed));
        const queued = await rpc.request({ type: "steer", message: "quick synthetic queued steering" });
        assert.equal(queued.data?.disposition, "queued", JSON.stringify(queued));
        await generationGate(server.port, "release", model);
        await turn;
        await waitFor("the turn to settle", async () => rpc.records.slice(start).some((record) => record.type === "agent_settled"));
        const after = await fakeStats(server.port);
        const requests = after.stats.slice(before.stats.length).filter((item) => item.kind === "generation");
        assert.equal(readFileSync(counterPath, "utf8").trim().split("\n").length, 1, "the synthetic tool executed once");
        assert.deepEqual(requests.map(({ provider, model: selected }) => [provider, selected]), [["fake", model], ["fake", model]],
          "queued steering after tool activity must not be replayed to an alternate");
        await rpc.userTurn("quick synthetic separate user request");
        const final = await fakeStats(server.port);
        const later = final.stats.slice(after.stats.length).filter((item) => item.kind === "generation");
        assert.deepEqual(later.map(({ provider, model: selected }) => [provider, selected]),
          [["failnext", "usage-exhausted"], ["backup", "healthy"]],
          "a separate settled turn can still retry one empty allowance failure");
      } catch (error) {
        testError = error;
        throw error;
      } finally {
        try {
          await rpc.close();
        } catch (closeError) {
          if (testError instanceof Error) testError.cause ??= closeError;
          else if (testError !== undefined) throw new AggregateError([testError, closeError], "test and Pi RPC cleanup both failed");
          else throw closeError;
        }
      }
    } finally {
      await generationGate(server.port, "release", model);
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      server.child.kill();
      await serverClosed;
    }
  });

  // Owner-authorized #598 quarantine: flaky Pi RPC shutdown tracked in #536.
  // Restore with its acceptance journey after #536 qualification; boolean skip preserves reporter evidence.
  it("does not replay an unsafe tool turn and dispatches its queued follow-up once on a distinct provider",
    { skip: true }, async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-queued-effect-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-queued-effect-work-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-queued-effect-extension-"));
    const counterPath = join(work, "tool-counter.jsonl");
    const model = "queue-tool-then-fail";
    const firstPrompt = "synthetic first request; call acceptance_counter with marker synthetic";
    const queuedPrompt = "synthetic queued independent request";
    try {
      installAutoSafetyConfig({
        home,
        work,
        port: server.port,
        models: [{ id: model, reasoning: false }, { provider: "backup", id: "healthy", reasoning: false }],
        quick: [`fake/${model}`, "backup/healthy"],
        healthy: "backup/healthy",
        debug: true,
      });
      await generationGate(server.port, "hold", model);
      const before = await fakeStats(server.port);
      const observer = writeOutcomeObserver(work);
      const rpc = startRpc({
        home, work, noTools: false, extraExtensions: [createAcceptanceTool(extensionDir), observer.extension],
        extraEnv: { BIFROST_TEST_TOOL_COUNTER: counterPath },
      });
      try {
        const firstStart = rpc.records.length;
        const firstTurn = rpc.userTurn(`quick ${firstPrompt}`).catch((error) => error);
        await waitFor("the first controlled generation to reach the fake-provider gate", async () =>
          (await fakeStats(server.port)).stats.slice(before.stats.length).some((item) => item.kind === "generation" && item.model === model && !item.completed));
        const queued = await rpc.request({ type: "follow_up", message: `quick ${queuedPrompt}` });
        assert.equal(queued.data?.disposition, "queued", JSON.stringify(queued));
        await generationGate(server.port, "release", model);
        await waitFor("the post-tool allowance response to complete", async () => {
          const current = await fakeStats(server.port);
          return current.stats.slice(before.stats.length).filter((item) => item.kind === "generation" && item.model === model).length === 2
            && current.stats.slice(before.stats.length).filter((item) => item.kind === "generation" && item.model === model).every((item) => item.completed);
        });
        await waitFor("the independent queued prompt to generate on the healthy different-provider model", async () => {
          const current = await fakeStats(server.port);
          return current.stats.slice(before.stats.length).some((item) => item.kind === "generation" && item.provider === "backup" && item.model === "healthy" && item.completed);
        });
        await waitFor("the failed original agent turn to settle", async () => rpc.records.slice(firstStart).some((record) => record.type === "agent_settled"));
        const stateResponse = await rpc.request({ type: "get_state" });
        const firstTurnResult = await firstTurn;
        const turnRecords = rpc.records.slice(firstStart);
        const extensionFailure = turnRecords.find((record) => record.type === "extension_error");
        const assistantError = turnRecords.find((record) => record.type === "message_end"
          && record.message?.role === "assistant" && record.message.stopReason === "error");
        const settled = turnRecords.some((record) => record.type === "agent_settled");
        const after = await fakeStats(server.port);
        const requests = after.stats.slice(before.stats.length).filter((item) => item.kind === "generation");
        await rpc.close();
        const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
        const failedEntries = outcome.assistants.filter(entry => entry.provider === "fake" && entry.model === model && entry.stopReason === "error");
        assert.equal(failedEntries.length, 1, "the observer must find the original failed assistant entry");
        assert.deepEqual(outcome.contextEdits, [], "the unsafe tool turn must not edit the actual session context");
        const routeDecisions = readAcceptanceRouteDecisions(work);
        const firstDigest = createHash("sha256").update(firstPrompt).digest("hex");
        const queuedDigest = createHash("sha256").update(queuedPrompt).digest("hex");
        const originalBoundaryRequestCount = requests.filter((item) => item.userMessageDigest === firstDigest).length;
        const queuedBoundaryRequestCount = requests.filter((item) => item.userMessageDigest === queuedDigest).length;
        const toolRows = readFileSync(counterPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
        const event = {
          event: "queued_work_no_replay",
          outcome: "queued_prompt_dispatched_once_after_failed_turn",
          queueDisposition: queued.data?.disposition,
          originalBoundaryRequestCount,
          queuedBoundaryRequestCount,
          toolCalls: toolRows.length,
          contextEdits: outcome.contextEdits,
          failedAssistantEntryId: failedEntries[0].id,
          assistantStopReason: assistantError?.message?.stopReason ?? null,
          assistantErrorObserved: Boolean(assistantError),
          agentSettled: settled,
          promptCompletion: firstTurnResult === undefined ? "resolved" : "rejected",
          isStreaming: stateResponse.data?.isStreaming,
          pendingMessageCount: stateResponse.data?.pendingMessageCount,
          isCompacting: stateResponse.data?.isCompacting,
          routeDecisions,
          extensionError: extensionFailure?.error ? "present" : "absent",
          requestStats: requests.map(({ provider, model: requestModel, userMessageDigest, completed, clientClosed, gateReleased }) => ({
            provider, model: requestModel, userMessageDigest, completed, clientClosed: clientClosed === true, gateReleased: gateReleased === true,
          })),
          protocol: turnRecords.map(({ type, message, assistantMessageEvent, data, error }) => ({
            type,
            role: message?.role,
            stopReason: message?.stopReason,
            assistantEvent: assistantMessageEvent?.type,
            disposition: data?.disposition,
            extensionError: error ? "present" : undefined,
          })),
        };
        emitAcceptanceObservation(event);
        const queuedDebugLog = join(work, ".pi", "bifrost-debug.jsonl");
        const queuedDebug = readFileSync(queuedDebugLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
        assert.ok(!queuedDebug.some((row) => row.event === "allowance_retry_prepared" || row.event === "allowance_retry_consumed"),
          "the unsafe tool turn must not prepare or consume a retry token");
        assert.equal(new Set(toolRows.map((row) => row.marker)).size, toolRows.length,
          "the synthetic tool effect must not be duplicated");
        assert.equal(originalBoundaryRequestCount, 2,
          "the original boundary reached one tool call and one post-tool allowance response only");
        assert.equal(queuedBoundaryRequestCount, 1,
          "the queued independent boundary must be dispatched once after the original failed turn");
        assert.deepEqual(requests.filter((item) => item.userMessageDigest === queuedDigest).map((item) => [item.provider, item.model]), [["backup", "healthy"]],
          "the queued boundary must remain eligible through the healthy distinct-provider model");
        assert.deepEqual(toolRows, [{ marker: "synthetic" }]);
        assert.ok(assistantError, "the native Pi transcript must expose the allowance failure after the synthetic tool result");
        assert.ok(settled, "the original Pi agent turn must reach agent_settled before checking queued state");
        assert.equal(firstTurnResult, undefined, "the prompt helper resolves with no value after agent_settled");
        assert.equal(stateResponse.data?.isStreaming, false, "get_state must show the original turn is no longer streaming");
        assert.equal(stateResponse.data?.pendingMessageCount, 0, "the queued prompt completes and leaves no pending messages");
        assert.deepEqual(routeDecisions.map((decision) => [decision.requestedTier, decision.selected]), [
          ["quick", "fake/queue-tool-then-fail"], ["quick", "backup/healthy"],
        ], "the native route trace must show the original and new queued boundary stayed in quick");
      } finally { await rpc.close(); }
    } finally {
      await generationGate(server.port, "release", model);
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  it("pauses a quota-exhausted background provider before dispatching queued sibling probes", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-background-quota-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-background-quota-work-"));
    const configPath = join(work, ".pi", "bifrost.json");
    const logPath = join(work, "probe-debug.jsonl");
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-debug-extension-"));
    // The timeout witness never responds, so the probe window settles when
    // the default 10s probe timeout aborts it; the config wait below allows
    // for that full window on a busy hosted runner.
    const extensionPath = createDebugExtension(extensionDir, logPath, true);
    const heldModel = "probe-background-held-timeout";
    const probeGate = async (action) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/_probe-gate/${action}?model=${heldModel}`, {
        method: "POST", signal: AbortSignal.timeout(2_000),
      });
      assert.equal(response.ok, true, `owned probe gate ${action} must succeed`);
    };
    try {
      await probeGate("hold");
      writePiModels({ home, port: server.port, models: [
        { provider: "fake", id: "background-credits-exhausted", reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 } },
        ...[heldModel, "sibling-one", "sibling-two", "sibling-three", "sibling-four"].map((id) => ({
          provider: "fake", id, reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 },
        })),
        { provider: "openai-codex", id: "gpt-fixture", reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 } },
        { provider: "good", id: "codex-like-temperature-rejects", reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 } },
        { provider: "good", id: "healthy", reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 } },
      ] });
      // A synthetic future-dated OAuth credential makes the native Codex
      // provider eligible in Pi's model snapshot. Its deliberately invalid
      // token is rejected locally by Pi before any provider request is sent.
      writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: "synthetic-not-a-jwt",
          refresh: "synthetic-refresh-token",
          expires: Date.now() + 60 * 60 * 1000,
        },
      }));
      const before = await fakeStats(server.port);
      const rpc = startRpc({ home, work, extensionPath });
      try {
        await rpc.userTurn("quick say ready");
        await waitForFile(configPath, 15_000, async () => JSON.stringify(await fakeStats(server.port)));
        const saved = JSON.parse(readFileSync(configPath, "utf8"));
        assert.ok(saved.models.quick.includes("good/healthy"), "the successful healthy model remains in the saved quick pool");
        assert.ok(saved.models.quick.every((model) => !model.startsWith("fake/")), "saved pools omit every model from the quota-blocked provider");
        const stats = await fakeStats(server.port);
        const added = stats.stats.slice(before.stats.length);
        const fakeProbes = added.filter((item) => item.provider === "fake" && item.kind === "probe");
        assert.ok(fakeProbes.some((item) => item.model === "background-credits-exhausted"), "the fake provider receives the quota probe");
        assert.ok(fakeProbes.length <= 3, `queued fake-provider probes should stop after the initial concurrency window: ${JSON.stringify(fakeProbes)}`);
        assert.equal(fakeProbes.some((item) => ["sibling-three", "sibling-four"].includes(item.model)), false,
          `after the initial concurrency window, queued siblings must not start: ${JSON.stringify(fakeProbes)}`);
        const heldProbe = fakeProbes.find((item) => item.model === heldModel);
        assert.equal(heldProbe?.completed, false, "the timeout witness must have started without receiving a response");
        assert.notEqual(heldProbe?.gateReleased, true, "the timeout witness must remain held until after the assertions");
        const providerStatePath = join(work, ".pi", "bifrost-provider-reliability.json");
        assert.equal(existsSync(providerStatePath), true, "the confirmed provider quota pause is persisted");
        assert.match(readFileSync(providerStatePath, "utf8"), /fake/u);
        assertNoNetworkViolations(home);
      } finally {
        await rpc.close();
      }
      await probeGate("release");
      const events = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const runIds = new Set(events.filter((event) => event.module === "probe").map((event) => event.runId));
      assert.equal(runIds.size, 1, "one background probe run has one correlation ID");
      const outcomes = events.filter((event) => event.module === "probe" && event.event === "model_result");
      assert.ok(outcomes.some((event) => event.provider === "fake" && event.model === "background-credits-exhausted"
        && event.status === "error" && event.reason === "allowance_exhausted"), JSON.stringify(outcomes));
      assert.ok(outcomes.some((event) => event.provider === "fake" && event.model === heldModel
        && event.status === "timeout" && event.reason === "timeout"), "the held native probe must time out: " + JSON.stringify(outcomes));
      assert.ok(outcomes.some((event) => event.provider === "good" && event.model === "codex-like-temperature-rejects"
        && event.status === "ok"), "the native parameter-compatible probe must succeed before its bounded deadline: " + JSON.stringify(outcomes));
      const codexOutcomes = outcomes.filter((event) => event.provider === "openai-codex");
      const catalog = events.find((event) => event.module === "probe" && event.event === "catalog");
      assert.ok(codexOutcomes.length > 0, "Pi's enabled native Codex models appear in the probe catalog");
      assert.equal(codexOutcomes.length, catalog.providerCounts["openai-codex"]);
      assert.ok(codexOutcomes.every((event) => event.status === "error" && event.reason === "authentication_or_access"), JSON.stringify(codexOutcomes));
      const summary = events.find((event) => event.module === "probe" && event.event === "complete");
      assert.equal(summary.cache, "not_written");
      assert.equal(summary.cacheReason, "incomplete_report");
      assert.ok(summary.ok > 0 && summary.error > 0 && summary.timeout > 0);
      assert.equal(JSON.stringify(events).includes("no remaining credits"), false);
      assert.equal(JSON.stringify(events).includes("probe-only failure"), false);
    } finally {
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("leaves a concurrently created project config untouched", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-config-race-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-config-race-work-"));
    const configPath = join(work, ".pi", "bifrost.json");
    try {
      writePiModels({ home, port: server.port, models: [
        { id: "healthy", reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 } },
        { id: "probe-background-slow-fail", reasoning: false, cost: { input: 20, output: 20, cacheRead: 0, cacheWrite: 0 } },
      ] });
      const rpc = startRpc({ home, work });
      try {
        await rpc.userTurn("quick say ready");
        const userConfig = `${JSON.stringify({ strategy: "first", enabled: false, customSetting: "keep-me" }, null, 2)}\n`;
        mkdirSync(join(work, ".pi"), { recursive: true });
        writeFileSync(configPath, userConfig);
        const reportPath = join(work, ".pi", "bifrost-probe.json");
        await waitForFile(reportPath, 5_000, rpc.stderr);
        assert.equal(readFileSync(configPath, "utf8"), userConfig, "background reconciliation must not replace a newly written user config");
        assert.equal(existsSync(join(work, ".pi", "bifrost-reconcile-ownership.json")), false,
          "a config race must not create an ownership receipt for pools it did not write");
      } finally {
        await rpc.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("fails fresh sessions actionably when no pools are configured", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "healthy", reasoning: false }],
        bifrost: { enabled: true, default: "general", classifier: { enabled: false }, models: { quick: [], general: [], frontier: [] } },
      });
      const { code, stderr } = await runAuto({ home, work, messages: ["hi"] });
      assert.notEqual(code, 0);
      assert.match(stderr, /0 models configured for "general"/);
      assert.match(stderr, /bifrost init/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("dispatches per request with prefix handoff intact", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "fast", reasoning: false }, { id: "strong", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/fast"], frontier: ["fake/strong"] },
          rules: [{ pattern: "hello", model: "quick" }],
        },
      });
      const { code, stderr } = await runAuto({ home, work, messages: ["frontier hello", "hello"] });
      assert.equal(code, 0, stderr);
      assert.match(stderr, /Bifrost auto: frontier → fake\/strong/);
      assert.match(stderr, /Bifrost auto: quick → fake\/fast/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("lets /bifrost off resolve the default-tier model without a prior dispatch", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "fast", reasoning: false }, { id: "strong", reasoning: false }],
        bifrost: {
          enabled: true, default: "general", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/fast"], general: ["fake/strong"] },
        },
      });
      // The first turn is the command itself: nothing ever dispatched through
      // Auto, so leaving it must resolve the default-tier model instead of
      // dead-ending with "select one in /model first" (issue #17 P2).
      const { code, stderr } = await runAuto({ home, work, messages: ["/bifrost off"] });
      assert.equal(code, 0);
      assert.match(stderr, /Bifrost disabled/);
      assert.doesNotMatch(stderr, /no dispatched physical model/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("settles a claimed half-open trial end to end", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "healthy", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/healthy"] },
          reliability: { enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60 },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        },
      });
      // Seed an expired-cooldown circuit: the route must CLAIM a half-open trial.
      mkdirSync(join(work, ".pi"), { recursive: true });
      writeFileSync(join(work, ".pi", "bifrost-reliability.json"), JSON.stringify({
        version: 1,
        models: { "fake/healthy": { failures: [Date.now() - 7_200_000], openUntil: Date.now() - 1_000, trialActive: false } },
      }));
      const { code, stderr } = await runAuto({ home, work, messages: ["hello"] });
      assert.equal(code, 0);
      assert.match(stderr, /Bifrost auto: quick → fake\/healthy/);
      const reliability = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability.json"), "utf8"));
      const record = reliability.models["fake/healthy"];
      assert.equal(record.trialActive, false, "claimed half-open trial must resolve at settle");
      const debugLog = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8");
      assert.match(debugLog, /"event":"trial","entryType":"event","model":"fake\/healthy","allowed":true,"claimed":true/, "seeded half-open trial must actually be claimed");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("surfaces malformed SSE as one failed provider attempt without replay", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-malformed-sse-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-malformed-sse-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [
          { id: "malformed-sse", reasoning: false, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 } },
          { id: "zz-healthy", reasoning: false, cost: { input: 20, output: 20, cacheRead: 0, cacheWrite: 0 } },
        ],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/malformed-sse", "fake/zz-healthy"] },
          categoryStrategies: { quick: "cheapest" },
          reliability: {
            enabled: true, allowanceCooldownScope: "model", retryOnAllowanceExhausted: true,
            failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 60,
          },
        },
      });
      const before = await fakeStats(server.port);
      const result = await runAuto({ home, work, messages: ["malformed transport request"] });
      const after = await fakeStats(server.port);
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout.trim(), "");
      assert.match(result.stderr, /Bifrost auto: quick → fake\/malformed-sse/);
      assert.match(result.stderr, /Error reading response: malformed server-sent event JSON\./);
      assert.equal((after.attempts["malformed-sse"] ?? 0) - (before.attempts["malformed-sse"] ?? 0), 1, result.stderr);
      assert.equal((after.attempts["zz-healthy"] ?? 0) - (before.attempts["zz-healthy"] ?? 0), 0, "parser failure must not trigger allowance recovery");
      const generationStats = after.stats.slice(before.stats.length).filter((item) => item.kind === "generation");
      assert.deepEqual(generationStats.map(({ model }) => model), ["malformed-sse"], "malformed SSE must not trigger additional generation requests");
      assert.equal(generationStats.length, 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("keeps a manual pin after failure and never replays the failed user prompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    let rpc;
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "fast", reasoning: false }, { id: "fail", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/fast"], frontier: ["fake/fail"] },
          reliability: { enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60 },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        },
      });
      rpc = startRpc({ home, work, model: "bifrost/auto" });
      await rpc.request({ type: "set_model", provider: "fake", modelId: "fail" });
      const before = await fakeStats(server.port);
      const firstTurn = rpc.records.length;
      await rpc.userTurn("the manually pinned user request fails");
      assert.ok(rpc.records.slice(firstTurn).some((record) => record.type === "message_end"
        && record.message?.role === "assistant" && record.message.stopReason === "error"),
      "the first pinned request must settle as a provider failure");
      await rpc.userTurn("the fresh follow-up after failure");
      await rpc.userTurn("/bifrost debug");
      assert.match(rpc.stderr, /pinned: true/,
        "status after the follow-up must show that the failed turn did not clear the manual pin");
      assert.match(rpc.stderr, /debug: on/,
        "status must report the effective debug state rather than the raw config object");
      assert.match(rpc.stderr, /debugLog: .*\.pi\/bifrost-debug\.jsonl/,
        "status must print the resolved debug log path");
      assert.match(rpc.stderr, /debugRotation: 10 MiB per file → .*bifrost-debug\.old\.jsonl \(replaced at each rotation\)/,
        "status must print the fixed rotation target and replacement behavior");
      const after = await fakeStats(server.port);
      assert.equal((after.attempts.fail ?? 0) - (before.attempts.fail ?? 0), 2,
        "one failed prompt and one fresh follow-up must produce two total requests, not a replay");
      assert.equal((after.attempts.fast ?? 0) - (before.attempts.fast ?? 0), 0,
        "failure must not unpin Bifrost and route the follow-up to quick/fast");
      const generations = after.stats.slice(before.stats.length).filter((item) => item.kind === "generation");
      assert.deepEqual(generations.map(({ model }) => model), ["fail", "fail"]);
      const debugEvents = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8")
        .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const pinnedBypasses = debugEvents.filter((event) => event.module === "input" && event.event === "bypass" && event.pinned === true);
      assert.ok(pinnedBypasses.length >= 1, "the initial turn must observe the manual pin before physical dispatch");
      await rpc.close();
      rpc = undefined;
    } finally {
      if (rpc) await rpc.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  for (const { stateVersion, enabled, label } of [
    { stateVersion: 1, enabled: true, label: "v1" },
    { stateVersion: 1, enabled: false, label: "v1 with reliability disabled" },
    { stateVersion: 2, enabled: true, label: "v2" },
  ]) it(`does not dispatch a removed last model after reload in ${label}`, async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-removed-model-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-removed-model-work-"));
    const configPath = join(work, "bifrost.json");
    const config = { ...(stateVersion === 2 ? { schemaVersion: 2 } : {}), enabled: true,
      default: "general", strategy: "first", classifier: { enabled: false },
      models: { general: ["backup/healthy"] },
      reliability: { ...(stateVersion === 2 ? { stateVersion: 2 } : {}), enabled } };
    try {
      writeFixture({ home, work, port: server.port, models: [{ provider: "backup", id: "healthy", reasoning: false }], bifrost: config });
      const rpc = startRpc({ home, work });
      try {
        if (stateVersion === 2) await rpc.request({ type: "prompt", message: "/bifrost reliability migrate --fresh" });
        await rpc.userTurn("initial configured generation");
        const before = await fakeStats(server.port);
        for (const models of [
          { general: ["missing-provider/missing-model"] },
          { general: ["missing-provider/missing-model"], frontier: ["backup/healthy"] },
          { general: [] },
        ]) {
          writeFileSync(configPath, JSON.stringify({ ...config, models }));
          await rpc.request({ type: "prompt", message: "/bifrost reload" });
          const start = rpc.records.length;
          await rpc.userTurn("new prompt after model removal");
          const after = await fakeStats(server.port);
          const requests = after.stats.slice(before.stats.length).filter((item) => item.kind === "generation");
          assert.equal(requests.length, 0, "a model outside the selected and fallback pools must not receive a new user prompt");
          assert.ok(rpc.records.slice(start).some((item) => item.type === "message_end" && item.message?.stopReason === "error"),
            "the unavailable pool must be visible as an error");
        }
      } finally { await rpc.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
  });

  it("opens the circuit on failure and visibly degrades to the last dispatched model", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "fail-then-ok", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/fail-then-ok"] },
          reliability: { enabled: true, failureThreshold: 1, windowMinutes: 5, cooldownMinutes: 60 },
        },
      });
      const before = await fakeStats(server.port);
      const { code, stderr } = await runAuto({ home, work, messages: ["hello one", "hello two"] });
      const after = await fakeStats(server.port);
      assert.equal(code, 0);
      assert.match(stderr, /Bifrost auto: quick → fake\/fail-then-ok/);
      assert.match(stderr, /Bifrost: keeping fake\/fail-then-ok/);
      assert.equal((after.attempts["fail-then-ok"] ?? 0) - (before.attempts["fail-then-ok"] ?? 0), 2,
        "the two user turns must produce two provider attempts; Bifrost must not replay the failed prompt");
      const reliability = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability.json"), "utf8"));
      assert.equal(reliability.models["fake/fail-then-ok"].lastFailureSource, "agent_settled");
      assert.equal(reliability.models["fake/fail-then-ok"].failures.length, 1,
        "one settled failure must add exactly one reliability failure; the later clean turn must not add another");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("does not degrade an exhausted explicit tier boundary to the last dispatched model", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "healthy", reasoning: false }],
        bifrost: {
          schemaVersion: 2,
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/healthy"], frontier: ["fake/missing"] },
          tierPolicies: { frontier: { fallbackTiers: [] } },
          rules: [
            { pattern: "warmup", model: "quick" },
            { pattern: "strict-boundary", model: "frontier" },
          ],
        },
      });
      const before = await fakeStats(server.port);
      const { stderr } = await runAuto({ home, work, messages: ["warmup", "strict-boundary"] });
      const after = await fakeStats(server.port);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
        "only the warmup turn may reach the healthy model; the exhausted frontier boundary must not dispatch it");
      assert.match(stderr, /Bifrost auto: quick → fake\/healthy/);
      assert.match(stderr, /no healthy physical model for tier frontier/);
      assert.doesNotMatch(stderr, /Bifrost: keeping fake\/healthy/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("does not send an exhausted reserve-policy turn to Auto's previous model", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-auto-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "healthy", reasoning: false }, { id: "reserved", reasoning: false }],
        bifrost: {
          schemaVersion: 2,
          enabled: true, default: "reserve", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/healthy"], restricted: ["fake/missing"], reserve: ["fake/reserved"] },
          rules: [
            { pattern: "warmup", model: "quick" },
            { pattern: "reserve-task", model: "restricted" },
          ],
          economics: {
            mode: "policy",
            dimout: { mode: "observe", tiers: { quick: { scopeRef: "reserved", windowId: "day", alternatives: ["fake/healthy"] } } },
            scopes: { reserved: { kind: "model", model: "fake/reserved" } },
            sources: [{ id: "manual", scopeRef: "reserved", authority: "declared" }],
            admission: [{ id: "daily", scopeRef: "reserved", windowId: "day", reserveRatio: 0.2, unknown: "block" }],
            observations: [{
              sourceId: "manual", scopeRef: "reserved", billing: "metered", observedAt: Date.now() - 1, expiresAt: Date.now() + 60_000, revision: 1,
              windows: [{ id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.1 }],
            }],
          },
        },
      });
      const before = await fakeStats(server.port);
      const { stderr } = await runAuto({ home, work, messages: ["warmup", "reserve-task"] });
      const after = await fakeStats(server.port);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
        "the warmup may reach its selected model once");
      assert.equal((after.attempts.reserved ?? 0) - (before.attempts.reserved ?? 0), 0,
        "a reserve-excluded candidate must never reach the fake provider");
      assert.match(stderr, /no eligible physical model for tier restricted \(reserve policy exclusion\)/);
      assert.match(stderr, /reserve policy excluded 1 configured candidate\(s\) in fallback tier reserve \(reasons: reserve_reached\)/);
      assert.doesNotMatch(stderr, /resolved 0 available models|check provider credentials/);
      assert.doesNotMatch(stderr, /reserve-task|0\.1/);
      assert.doesNotMatch(stderr, /Bifrost: keeping fake\/healthy/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});

// This is an integrity anchor plus executable fault proofs — see
// tests/fixtures/replay-fault-control.mjs for the guard inventory, the named
// proof specs, and the still-outstanding follow-ups.
describe("G03 replay guard integrity anchor", () => {
  for (const mode of ["v1", "v2"]) it(`proves consumed steering activity blocks replay in ${mode}`,
    { skip: mode === "v1" && "Flaky Pi RPC shutdown: forced SIGKILL during cleanup (#536); skipped for now" }, async () => {
    const proof = FAULT_PROOFS[`consumedSteering${mode.toUpperCase()}`];
    const receipt = await runReplayGuardFaultProof({ root: ROOT, proof });
    assert.equal(receipt.guard, proof.guard);
    assert.notEqual(receipt.mutantSha256, receipt.baselineSha256);
    assert.equal(receipt.restoredSha256, receipt.baselineSha256);
    assert.equal(receipt.phases.green, 0);
    assert.equal(receipt.phases.red, 1);
    assert.equal(receipt.phases.restoredGreen, 0);
  });

  it("records the candidate source hash and proves isSideEffectFreeAllowanceFailure faults the output-effect no-replay assertion", async () => {
    const source = readFileSync(EXTENSION_PATH, "utf8");
    const hash = createHash("sha256").update(source).digest("hex");
    for (const fn of REPLAY_GUARD_FUNCTIONS) {
      assert.ok(source.includes(`function ${fn}`), `missing production replay guard: ${fn}`);
    }

    const receipt = await runReplayGuardFaultProof({ root: ROOT, log: (message) => process.stderr.write(`${message}\n`) });
    assert.equal(receipt.guard, "isSideEffectFreeAllowanceFailure");
    assert.equal(receipt.baselineSha256, hash);
    assert.notEqual(receipt.mutantSha256, receipt.baselineSha256, "the guard bypass must change the source hash");
    assert.equal(receipt.restoredSha256, hash, "the proof must restore the baseline source");
    assert.equal(receipt.phases.green, 0);
    assert.equal(receipt.phases.red, 1);
    assert.equal(receipt.phases.restoredGreen, 0);
  });

  // Temporary owner-authorized quarantine (#536): restored-green Pi RPC shutdown can time out.
  // Keep the inner no-replay test and restore this fault proof after the shutdown defect is fixed.
  it("proves autoBoundaryStillActive faults the synthetic tool side-effect no-replay assertion", { skip: "Temporary quarantine: Pi RPC shutdown (#536)" }, async () => {
    const proof = FAULT_PROOFS.autoBoundaryToolSideEffect;
    const hash = createHash("sha256").update(readFileSync(EXTENSION_PATH, "utf8")).digest("hex");
    const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\n`) });

    assert.equal(receipt.guard, proof.guard);
    assert.equal(receipt.testName, proof.testName);
    assert.equal(receipt.baselineSha256, hash);
    assert.notEqual(receipt.mutantSha256, receipt.baselineSha256, "the auto-boundary fault must change the source hash");
    assert.equal(receipt.restoredSha256, hash, "the proof must restore the baseline source");
    assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
    assert.equal(receipt.phases.green, 0);
    assert.equal(receipt.phases.red, 1);
    assert.equal(receipt.phases.restoredGreen, 0);
  });
});
