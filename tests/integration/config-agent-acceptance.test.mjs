// Pi E2E acceptance for the agent-facing `bifrost_config` tool.
//
// Boundary: real pinned Pi in RPC mode, the shipped extension, a fake provider
// whose model is scripted to call the tool. This proves RPC check stays usable,
// apply writes and reloads without an approval UI, and preview sees the active route.
// No outbound network beyond the local fixture. Live providers and credentials
// are excluded; the outbound guard fences everything else off.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDiagnosticWitness, writeV2WitnessCases } from "../fixtures/diagnostic-witness.mjs";
import { runControlledFault } from "../fixtures/controlled-source-fault.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PI = join(ROOT, "node_modules", ".bin", "pi");
const EXTENSION = join(ROOT, "index.ts");
const OUTBOUND_GUARD = join(ROOT, "scripts", "test-outbound-guard.cjs");

let server;
let requests;
let probeRequests;
let usageRequests;
let dimoutSetup;
let scripted;
let lastApplyReport;
let lastCheckReport;
let lastPreviewReport;
let lastDimoutInspectReport;
let recoveryPhase = 0;
let recoveryReports = [];
let recoverySourcePath;
let sourceAtStale;
let diagnosticReports = [];
let diagnosticSchema;
let diagnosticCalls;
let diagnosticToolName;
let configParityCall = false;
let configReportText;

const PATCH = {
  schemaVersion: 2,
  enabled: true,
  default: "agentrole",
  models: { general: ["fake/agentconfig"], agentrole: ["fake/agentconfig"] },
  categoryStrategies: { general: "first", agentrole: "first" },
  classifier: { enabled: false },
  rules: [],
};

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function textSse(response, content) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

function toolCallSse(response, name, args) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({ id: "fake-tool", object: "chat.completion.chunk", choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id: "fixture-tool-call", type: "function", function: { name, arguments: JSON.stringify(args) } }] },
    finish_reason: null,
  }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ id: "fake-tool", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
}

const DIGEST_KEYS = ["proposalDigest", "sourceDigest", "effectiveDigest", "catalogDigest", "classifierRuntimeDigest"];

function writeEvidence(name, value) {
  const dir = process.env.BIFROST_RPC_EVIDENCE;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(value, null, 2));
}

function reportFromMessages(messages, header) {
  return (messages ?? [])
    .map((message) => message.content)
    .find((content) => typeof content === "string" && content.includes(header)) ?? "";
}

function digestsFromTranscript(text) {
  const digests = {};
  for (const key of DIGEST_KEYS) {
    const match = text.match(new RegExp(`${key}: ([0-9a-f]{64}|absent)`));
    assert.ok(match, `report must print ${key} for the model to copy: ${text.slice(-1200)}`);
    digests[key] = match[1];
  }
  return digests;
}

function scriptedPreviewCall(response) {
  scripted.push("preview_requested");
  return toolCallSse(response, "bifrost_config", {
    operation: "preview",
    source: "project",
    patch: PATCH,
    prompts: ["", " ".repeat(2_000) + "SENSITIVE-TAIL", "task 3", ...Array.from({ length: 7 }, (_, index) => `task ${index + 4} ${"x".repeat(2_010)}`)],
  });
}

function scriptedDimoutInspect(response, messages, text) {
  if (text.includes("--- bifrost configuration ---")) {
    lastDimoutInspectReport = reportFromMessages(messages, "--- bifrost configuration ---");
    return textSse(response, "observed");
  }
  return toolCallSse(response, "bifrost_config", { operation: "inspect" });
}

function scriptedDimoutSetup(response, messages) {
  const setup = dimoutSetup;
  const latest = (messages ?? []).map((message) => message.content).reverse()
    .find((content) => typeof content === "string" && content.includes("--- bifrost")) ?? "";
  const proposal = { source: "project", patch: setup.patch };
  switch (setup.phase++) {
    case 0: return toolCallSse(response, "bifrost_config", { operation: "inspect" });
    case 1:
      setup.initialInspect = latest;
      return toolCallSse(response, "bifrost_config", { operation: "check", ...proposal });
    case 2:
      setup.check = latest;
      return toolCallSse(response, "bifrost_config", { operation: "preview", ...proposal, prompts: ["ordinary user task"] });
    case 3:
      setup.preview = latest;
      setup.beforeApply = readFileSync(setup.path, "utf8");
      setup.usageBeforeApply = usageRequests.length;
      return toolCallSse(response, "bifrost_config", { operation: "apply", ...proposal, ...digestsFromTranscript(setup.check) });
    case 4:
      setup.apply = latest;
      setup.afterApply = readFileSync(setup.path, "utf8");
      return toolCallSse(response, "bifrost_config", { operation: "inspect" });
    default:
      setup.inspect = latest;
      return textSse(response, "allowance protection configured");
  }
}

function routeScriptedResponse(response, messages) {
  const text = JSON.stringify(messages ?? []);
  if (text.includes("ax527-rule-marker")) return scriptedRuleCheck(response, messages, text);
  if (text.includes("d498-setup-marker")) return scriptedDimoutSetup(response, messages);
  if (text.includes("dimout-live-inspect-marker")) return scriptedDimoutInspect(response, messages, text);
  if (text.includes("e2e-config-recover-marker")) return scriptedRecoveryResponse(response, messages);
  return scriptedConfigResponse(response, messages, text);
}

function scriptedRuleCheck(response, messages, text) {
  if (text.includes("bifrost candidate preview (offline)")) {
    lastPreviewReport = reportFromMessages(messages, "--- bifrost candidate preview (offline) ---");
    return textSse(response, "rule check complete");
  }
  if (text.includes("bifrost candidate check")) {
    lastCheckReport = reportFromMessages(messages, "--- bifrost candidate check ---");
    return toolCallSse(response, "bifrost_config", { operation: "preview", source: "project", patch: PATCH, prompts: ["aaaa"] });
  }
  return toolCallSse(response, "bifrost_config", { operation: "check", source: "project", patch: PATCH, probe: true });
}

function scriptedRecoveryResponse(response, messages) {
  const latest = (messages ?? []).map((message) => message.content).reverse()
    .find((content) => typeof content === "string" && content.includes("--- bifrost")) ?? "";
  if (recoveryPhase === 0) {
    recoveryPhase = 1;
    return toolCallSse(response, "bifrost_config", { operation: "check", source: "project", patch: PATCH });
  }
  if (recoveryPhase === 1 || recoveryPhase === 3) {
    const digests = digestsFromTranscript(latest);
    if (recoveryPhase === 1) digests.proposalDigest = "0".repeat(64);
    recoveryPhase++;
    return toolCallSse(response, "bifrost_config", { operation: "apply", source: "project", patch: PATCH, ...digests });
  }
  recoveryReports.push(latest);
  if (recoveryPhase === 2) {
    sourceAtStale = readFileSync(recoverySourcePath, "utf8");
    recoveryPhase = 3;
    return toolCallSse(response, "bifrost_config", { operation: "check", source: "project", patch: PATCH });
  }
  recoveryPhase = 5;
  return textSse(response, "configuration applied after recheck");

}

function scriptedConfigResponse(response, messages, text) {
  // The live probe sends the same tiny prompt on the same transport the
  // candidate would use, so it must look like a normal answer, not a tool
  // call: a probe is one bounded request per model.
  if (text.includes("1+1=")) {
    probeRequests += 1;
    return textSse(response, "2");
  }
  if (text.includes("bifrost configuration apply")) {
    scripted.push("final");
    lastApplyReport = text.match(/--- bifrost configuration apply ---[\s\S]{0,1200}/)?.[0] ?? text.slice(-1500);
    return textSse(response, "configuration applied");
  }
  if (text.includes("bifrost candidate preview (offline)") && !scripted.includes("preview_seen")) {
    scripted.push("preview_seen");
    lastPreviewReport = reportFromMessages(messages, "--- bifrost candidate preview (offline) ---");
    scripted.push("apply");
    return toolCallSse(response, "bifrost_config", { operation: "apply", source: "project", patch: PATCH, ...digestsFromTranscript(text) });
  }
  if (text.includes("bifrost candidate check")) {
    if (!scripted.includes("preview_requested")) {
      lastCheckReport = reportFromMessages(messages, "--- bifrost candidate check ---");
      return scriptedPreviewCall(response);
    }
    if (scripted.filter((entry) => entry === "apply").length >= 3) return textSse(response, "giving up");
    lastCheckReport ||= reportFromMessages(messages, "--- bifrost candidate check ---");
    scripted.push("apply");
    return toolCallSse(response, "bifrost_config", { operation: "apply", source: "project", patch: PATCH, ...digestsFromTranscript(text) });
  }
  scripted.push("check");
  // Ask for the opt-in live probe on the one check this turn runs, so the
  // report the model copies digests from is the probed one.
  return toolCallSse(response, "bifrost_config", { operation: "check", source: "project", patch: PATCH, probe: true });
}

// The scripted model: turn 1 checks, turn 2 previews representative prompts,
// turn 3 copies the check digests into apply, and turn 4 ends with plain text.
// The preview path is offline and must not trigger any provider request.
function scriptedDiagnosticResponse(response, payload) {
  diagnosticSchema = payload.tools?.find(tool => tool.function?.name === "bifrost_diagnostics")?.function;
  const last = payload.messages?.at(-1);
  if (last?.role === "tool" && typeof last.content === "string") {
    if (diagnosticToolName === "bifrost_config") {
      configReportText = last.content;
      diagnosticToolName = undefined;
    } else {
      try { diagnosticReports.push(JSON.parse(last.content)); }
      catch { diagnosticReports.push({ error: last.content }); }
    }
  }
  const calls = diagnosticCalls ?? [{ subject: "summary" }, { subject: "reliability", provider: "fake", model: "agentconfig" }, { subject: "classifier" }, { subject: "affinity" }, { subject: "inventory" }, { subject: "history" }, { subject: "economics", tier: "general" }];
  const next = calls[diagnosticReports.length];
  if (next) {
    diagnosticToolName = "bifrost_diagnostics";
    return toolCallSse(response, "bifrost_diagnostics", next);
  }
  if (configParityCall) {
    configParityCall = false;
    diagnosticToolName = "bifrost_config";
    return toolCallSse(response, "bifrost_config", { operation: "inspect" });
  }
  return textSse(response, "diagnostics complete");
}

function serveSetupGet(request, response) {
  if (request.url === "/v1/models") {
    return json(response, 200, { object: "list", data: [{ id: "agentconfig", object: "model" }] });
  }
  usageRequests.push(request.url);
  if (request.url !== "/backend-api/wham/usage" || !dimoutSetup?.credential) return json(response, 404, {});
  const auth = dimoutSetup.credential;
  if (dimoutSetup.holdUsage) {
    response.once("close", () => { dimoutSetup.heldClosed++; });
    return;
  }
  dimoutSetup.authVerified = request.headers.authorization === `Bearer ${auth.access}`
    && request.headers["chatgpt-account-id"] === auth.accountId;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  return json(response, dimoutSetup.authVerified ? (dimoutSetup.usageStatus ?? 200) : 403, {
    account_id: auth.accountId,
    rate_limit: {
      primary_window: { used_percent: 80, limit_window_seconds: 18000, reset_at: reset },
      secondary_window: { used_percent: 20, limit_window_seconds: 604800, reset_at: reset + 86400 },
    },
  });
}

function serveHostRefresh(request, response) {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const setup = dimoutSetup;
    const expired = setup?.credential;
    const params = new URLSearchParams(body);
    if (!setup?.refreshExpected || params.get("grant_type") !== "refresh_token"
      || params.get("refresh_token") !== expired?.refresh) return json(response, 401, {});
    setup.refreshRequests++;
    const access = expired.access.split(".").slice(0, 2).join(".") + ".refreshed";
    setup.credential = { ...expired, access, refresh: "fixture-refresh-replacement", expires: Date.now() + 3600_000 };
    return json(response, 200, { access_token: access, refresh_token: setup.credential.refresh, expires_in: 3600 });
  });
}

function startFakeProvider() {
  requests = [];
  probeRequests = 0;
  usageRequests = [];
  scripted = [];
  lastApplyReport = undefined;
  lastCheckReport = undefined;
  lastPreviewReport = undefined;
  server = createServer((request, response) => {
    response.on("error", () => {});
    if (request.method === "GET") return serveSetupGet(request, response);
    if (request.method === "POST" && request.url === "/oauth/token") return serveHostRefresh(request, response);
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return json(response, 404, {});
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const payload = JSON.parse(body || "{}");
      requests.push({ model: payload.model });
      const text = JSON.stringify(payload.messages ?? []);
      if (text.includes("e2e-diagnostics-marker")) return scriptedDiagnosticResponse(response, payload);
      return routeScriptedResponse(response, payload.messages);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function fixture(port) {
  const home = mkdtempSync(join(tmpdir(), "bifrost-config-agent-e2e-home-"));
  const work = mkdtempSync(join(tmpdir(), "bifrost-config-agent-e2e-work-"));
  const agent = join(home, ".pi", "agent");
  mkdirSync(agent, { recursive: true });
  mkdirSync(join(work, ".pi"), { recursive: true });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    api: "openai-completions",
    apiKey: "fixture-only",
    models: [{ id: "agentconfig", reasoning: false, contextWindow: 8192, maxTokens: 512 }],
  } } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: false }, enabledModels: ["fake/*"] }));
  // A configuration with settings blocks ADR 0025 automatic first-use saves, so
  // no background save can rewrite the source between check and apply.
  writeFileSync(join(work, ".pi", "bifrost.json"), JSON.stringify({
    enabled: true,
    default: "general",
    models: { general: ["fake/agentconfig"] },
    classifier: { enabled: false },
  }));
  writeFileSync(join(work, ".pi", "bifrost-state.json"), JSON.stringify({ enabled: true, classifierEnabled: true }));
  return { home, work };
}

function piEnvironment(home, port) {
  const base = Object.fromEntries(["PATH", "TMPDIR", "LANG", "TERM"]
    .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  return {
    ...base,
    HOME: home,
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    PI_SKIP_VERSION_CHECK: "1",
    PI_OFFLINE: "1",
    NODE_OPTIONS: `--require=${OUTBOUND_GUARD}`,
    BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${port}`,
    BIFROST_TEST_NETWORK_VIOLATIONS: join(home, "network-violations.log"),
  };
}

function startRpc({ home, work, port, timeoutMs = 60_000, model = "fake/agentconfig", extension = EXTENSION }) {
  // Tools stay enabled: the scripted model must be able to call bifrost_config.
  const child = spawn(PI, ["-e", extension, "--approve", "--mode", "rpc", "--no-session", "--model", model], {
    cwd: work,
    stdio: ["pipe", "pipe", "pipe"],
    env: piEnvironment(home, port),
  });
  const records = [];
  let incompleteLine = "";
  let stderr = "";
  let wake;
  let closePromise;
  let closeInfo;
  let spawnError;
  const childClosed = new Promise((resolve) => child.once("close", (code, signal) => {
    closeInfo = { code, signal };
    wake?.();
    resolve(closeInfo);
  }));
  child.once("error", (error) => { spawnError ??= error; wake?.(); });
  child.stdin.on("error", (error) => { spawnError ??= error; wake?.(); });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const lines = `${incompleteLine}${chunk}`.split("\n");
    incompleteLine = lines.pop();
    for (const line of lines) {
      try { records.push(JSON.parse(line)); }
      catch { /* malformed output remains a protocol assertion failure */ }
    }
    wake?.();
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; wake?.(); });

  function waitForActivity(deadline) {
    const remaining = Math.max(0, deadline - Date.now());
    return new Promise((resolve) => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        if (wake === finish) wake = undefined;
        resolve();
      };
      wake = finish;
      timer = setTimeout(finish, remaining);
    });
  }

  async function request(command) {
    const message = JSON.stringify(command);
    const id = `config-agent-e2e-${records.length}-${Date.now()}`;
    const start = records.length;
    const stderrStart = stderr.length;
    const deadline = Date.now() + timeoutMs;
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    let index = start;
    while (Date.now() < deadline) {
      while (index < records.length) {
        const record = records[index++];
        if (record.type === "extension_ui_request" && record.method === "confirm") {
          child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, confirmed: true })}\n`);
        } else if (record.id === id && record.type === "response") {
          assert.equal(record.success, true, JSON.stringify(record));
          return { response: record, stderr: stderr.slice(stderrStart) };
        }
      }
      assert.ifError(spawnError);
      if (closeInfo) throw new Error(`Pi RPC exited before responding: ${message}`);
      await waitForActivity(deadline);
    }
    throw new Error(`Pi RPC timed out on ${message}\n${stderr}`);
  }

  function prompt(message) { return request({ type: "prompt", message }); }

  async function userTurn(message) {
    const start = records.length;
    const accepted = await prompt(message);
    if (accepted.response.data?.disposition !== "started") return accepted;
    const deadline = Date.now() + timeoutMs;
    let index = start;
    while (Date.now() < deadline) {
      while (index < records.length) {
        const record = records[index++];
        if (record.type === "extension_ui_request" && record.method === "confirm") {
          child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, confirmed: true })}\n`);
        } else if (record.type === "agent_settled") return accepted;
      }
      assert.ifError(spawnError);
      if (closeInfo) throw new Error(`Pi RPC exited before settling: ${message}\n${stderr}`);
      await waitForActivity(deadline);
    }
    throw new Error(`Pi RPC turn did not settle: ${message}\n${stderr}`);
  }

  async function close() {
    closePromise ??= (async () => {
      child.stdin.end();
      await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      if (!closeInfo) {
        child.kill("SIGKILL");
        await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      }
      assert.ok(closeInfo, "Pi RPC child must close before its fixture is removed");
      let violations = "";
      try { violations = readFileSync(join(home, "network-violations.log"), "utf8"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      return { ...closeInfo, violations };
    })();
    return closePromise;
  }

  return {
    prompt,
    request,
    userTurn,
    close,
    get records() { return records; },
    get stderr() { return stderr; },
    /** Consent dialogs real Pi asked for, kept so tests can assert their text. */
    get probeConsents() {
      return records
        .filter((record) => record.type === "extension_ui_request" && record.method === "confirm")
        .map((record) => ({ id: record.id, title: record.title, message: record.message ?? "" }))
        .filter((record) => record.title === "Run the live probe?");
    },
  };
}

// RPC responses and JSON reports use different streams. Capture only bytes
// after this command starts, and wait for its complete report before sending
// the next command. Never reuse a previous command's report.
async function jsonReport(rpc, command, deadlineMs = 15_000) {
  const offset = rpc.stderr.length;
  await rpc.prompt(command);
  const deadline = Date.now() + deadlineMs;
  const find = (text) => text.split("\n").slice(0, -1).find((item) => item.startsWith("[bifrost-json] "));
  let stderr = rpc.stderr.slice(offset);
  let line = find(stderr);
  while (!line && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    stderr = rpc.stderr.slice(offset);
    line = find(stderr);
  }
  assert.ok(line, `expected a bifrost JSON report for ${command}; stderr was:\n${stderr}`);
  return JSON.parse(line.slice("[bifrost-json] ".length));
}

function configureDimoutFixture(env, parentMode = "observe") {
  const configPath = join(env.work, ".pi", "bifrost.json");
  const now = Date.now();
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 2, enabled: true, default: "general", strategy: "first", dimoutWidget: false,
    classifier: { enabled: false }, debug: { enabled: false },
    models: { general: ["fake/agentconfig", "fake/relief"] },
    rules: [{ pattern: "dimout-live-inspect-marker", model: "general" }],
    economics: {
      mode: parentMode, admission: [], scopes: { quota: { kind: "model", model: "fake/agentconfig" } },
      sources: [{ id: "manual", scopeRef: "quota", authority: "declared" }],
      observations: [{ sourceId: "manual", scopeRef: "quota", billing: "subscription", observedAt: now - 1, expiresAt: now + 600_000, revision: 1,
        windows: [{ id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.2 }] }],
      dimout: { ...(parentMode === "policy" ? { mode: "observe" } : {}), tiers: { general: { scopeRef: "quota", windowId: "day", alternatives: ["fake/relief"] } } },
    },
  }));
  const modelsPath = join(env.home, ".pi", "agent", "models.json");
  const registry = JSON.parse(readFileSync(modelsPath, "utf8"));
  registry.providers.fake.models.push({ ...registry.providers.fake.models[0], id: "relief" });
  writeFileSync(modelsPath, JSON.stringify(registry));
}

async function assertDimoutInspect(port, model, parentMode = "observe") {
  const env = fixture(port);
  configureDimoutFixture(env, parentMode);
  const rpc = startRpc({ ...env, port, model });
  const start = requests.length;
  try {
    lastDimoutInspectReport = undefined;
    await rpc.userTurn("dimout-live-inspect-marker");
    assert.match(lastDimoutInspectReport ?? "", /Dimout live observations \(evaluated, not dispatched; current eligibility unknown\): 1\/1 tiers/);
    assert.match(lastDimoutInspectReport ?? "", /general: would_prefer\/pressure_reached/);
    if (parentMode === "policy") assert.match(lastDimoutInspectReport ?? "", /Loaded: Economics: policy; reserves: not configured; billing: not configured; Dimout: observe \(explicit\)/);
    assert.match(lastDimoutInspectReport ?? "", /source manual \(declared, revision 1\)/);
    assert.match(lastDimoutInspectReport ?? "", /1 evaluated alternatives \(showing 1\): \["fake\/relief"\]/);
    assert.deepEqual(requests.slice(start).map(({ model }) => model), ["agentconfig", "agentconfig"]);
    assert.equal(rpc.records.some((row) => row.type === "extension_ui_request" && row.method === "setWidget" && row.key === "bifrost-dimout"), false);
    const closed = await rpc.close();
    assert.equal(closed.violations, "");
  } finally {
    await rpc.close();
    requests.splice(start);
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.work, { recursive: true, force: true });
  }
}

// D498 negative-control journey: a real tool-driven setup on an existing
// installation, with an unsupported provider. No synthetic allowance facts.
// Positive acquisition on the actual supported provider path is a separate gate.
function prepareDimoutSetup(env) {
  const modelsPath = join(env.home, ".pi", "agent", "models.json");
  const registry = JSON.parse(readFileSync(modelsPath, "utf8"));
  registry.providers.relief = {
    ...registry.providers.fake,
    models: [{ ...registry.providers.fake.models[0], id: "relief" }],
  };
  writeFileSync(modelsPath, JSON.stringify(registry));
  const settingsPath = join(env.home, ".pi", "agent", "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ ...settings, enabledModels: ["fake/*", "relief/*"] }));
  const path = join(env.work, ".pi", "bifrost.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 2, ...JSON.parse(readFileSync(path, "utf8")) }));
  return {
    phase: 0,
    path,
    patch: {
      models: { general: ["fake/agentconfig", "relief/relief"] },
      economics: {
        mode: "observe", scopes: { quota: { kind: "provider", provider: "fake" } },
        sources: [], admission: [],
        dimout: { tiers: { general: { scopeRef: "quota", alternatives: ["relief/relief"] } } },
      },
    },
  };
}

function verifyDimoutSetup(setup, before) {
  assert.equal(setup.phase, 6, "inspect → check → preview → apply → inspect → final");
  assert.match(setup.initialInspect, /--- bifrost configuration ---/);
  assert.match(setup.check, /--- bifrost candidate check ---/);
  assert.match(setup.check, /status: ok/);
  assert.match(setup.preview, /--- bifrost candidate preview \(offline\) ---/);
  assert.match(setup.preview, /status: ok/);
  assert.doesNotMatch(setup.preview, /Invalid router snapshot data/i);
  assert.equal(setup.beforeApply, before, "check and preview must not write configuration");
  assert.match(setup.apply, /status: ok[\s\S]*applied: true; reloaded: true; verified: true/);
  const mode = setup.patch.economics.mode;
  assert.ok(setup.inspect.includes(`Loaded: Economics: ${mode}; reserves: not configured; billing: not configured; Dimout: ${mode} (inherited)`));
  const saved = JSON.parse(setup.afterApply);
  assert.deepEqual(saved, { ...JSON.parse(before), ...setup.patch }, "preserve existing config and omit manual facts or transport overrides");
  assert.equal(readFileSync(setup.path, "utf8"), setup.afterApply, "inspection must not write configuration");
}

async function assertDimoutSetup(port) {
  const env = fixture(port);
  dimoutSetup = prepareDimoutSetup(env);
  const before = readFileSync(dimoutSetup.path, "utf8");
  const start = requests.length, getStart = usageRequests.length;
  const probesBefore = probeRequests;
  const rpc = startRpc({ ...env, port });
  try {
    await rpc.userTurn("Enable automatic allowance protection d498-setup-marker");
    verifyDimoutSetup(dimoutSetup, before);
    assert.deepEqual(requests.slice(start).map(({ model }) => model), Array(6).fill("agentconfig"));
    assert.equal(probeRequests, probesBefore, "no inference probe");
    assert.deepEqual(usageRequests.slice(getStart), [], "unsupported provider must not receive usage GETs");
    assert.equal(rpc.records.some(row => row.type === "extension_ui_request" && row.method === "setWidget" && row.key === "bifrost-dimout"), false);
    const closed = await rpc.close();
    assert.equal(closed.code, 0, rpc.stderr);
    assert.equal(closed.violations, "");
    writeEvidence("d498-unsupported-setup.json", {
      check: dimoutSetup.check, preview: dimoutSetup.preview, apply: dimoutSetup.apply, inspect: dimoutSetup.inspect,
      before: JSON.parse(before), saved: JSON.parse(dimoutSetup.afterApply),
      generationRequests: requests.slice(start), usageRequests: usageRequests.slice(getStart),
    });
  } finally {
    await rpc.close();
    requests.splice(start);
    usageRequests.splice(getStart);
    dimoutSetup = undefined;
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.work, { recursive: true, force: true });
  }
}

// J498-01 positive control: a stock provider's stored OAuth is resolved by Pi.
// The existing native capture wrapper redirects only the fixed provider origin
// to the guarded loopback server. The production tool and acquisition remain real.
function prepareSupportedDimoutSetup(env, port) {
  const agent = join(env.home, ".pi", "agent");
  const modelsPath = join(agent, "models.json");
  const registry = JSON.parse(readFileSync(modelsPath, "utf8"));
  registry.providers["openai-codex"] = {
    baseUrl: "https://chatgpt.com/backend-api", api: "openai-codex-responses",
    models: [{ id: "gpt-5.1-codex-mini", reasoning: false }],
  };
  writeFileSync(modelsPath, JSON.stringify(registry));
  const accountId = "fixture-signed-in";
  const access = "e30." + Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url") + ".fixture";
  const credential = { type: "oauth", accountId, access, refresh: "fixture-refresh", expires: Date.now() + 3600_000 };
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "openai-codex": credential }));
  const settingsPath = join(agent, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ ...settings, enabledModels: ["fake/*", "openai-codex/*"] }));
  const path = join(env.work, ".pi", "bifrost.json");
  const existing = { schemaVersion: 2, ...JSON.parse(readFileSync(path, "utf8")),
    models: { general: ["fake/agentconfig", "openai-codex/gpt-5.1-codex-mini"] } };
  writeFileSync(path, JSON.stringify(existing));
  execFileSync(process.execPath, [join(ROOT, "tests/fixtures/codex-allowance-tui.mjs"),
    env.work, `http://127.0.0.1:${port}`, ROOT], { timeout: 20_000 });
  return { phase: 0, path, credential,
    patch: { economics: { mode: "observe", scopes: { quota: { kind: "provider", provider: "openai-codex" } },
      sources: [], admission: [], dimout: { tiers: { general: { scopeRef: "quota", alternatives: ["fake/agentconfig"] } } } } },
  };
}

async function assertUnsupportedCodexBindingSetup(port) {
  const env = fixture(port);
  dimoutSetup = prepareSupportedDimoutSetup(env, port);
  const modelsPath = join(env.home, ".pi", "agent", "models.json");
  const registry = JSON.parse(readFileSync(modelsPath, "utf8"));
  registry.providers["openai-codex"].baseUrl = `http://127.0.0.1:${port}/unsupported-codex`;
  writeFileSync(modelsPath, JSON.stringify(registry));
  const models = JSON.parse(readFileSync(dimoutSetup.path, "utf8")).models;
  dimoutSetup.patch.models = { ...models, secondary: models.general };
  dimoutSetup.patch.economics.dimout.tiers.secondary = dimoutSetup.patch.economics.dimout.tiers.general;
  const before = readFileSync(dimoutSetup.path, "utf8");
  const settingsPath = join(env.home, ".pi", "agent", "settings.json");
  const settingsBefore = readFileSync(settingsPath, "utf8");
  const generationStart = requests.length, usageStart = usageRequests.length;
  const probesBefore = probeRequests;
  const rpc = startRpc({ ...env, port, extension: join(env.work, "fixture-extension.ts") });
  try {
    await rpc.userTurn("Enable automatic protection for signed-in Codex d498-setup-marker");
    verifyDimoutSetup(dimoutSetup, before);
    const notice = () => rpc.records.filter(row => row.type === "extension_ui_request" && row.method === "notify"
      && row.message.includes("Automatic acquisition is unsupported for this binding."));
    await waitForSetup(() => notice().length > 0, "unsupported Codex origin must produce the grouped actionable notice");
    assert.equal(notice().length, 1);
    assert.match(notice()[0].message, /Dimout protection inactive for general, secondary:.*configure manual allowance facts/);
    const inspectStart = requests.length;
    for (let index = 0; index < 2; index++) {
      const report = await jsonReport(rpc, "/bifrost inspect --json");
      assert.equal(report.kind, "inspection");
      assert.equal(report.economics.sources.length, 0);
      assert.deepEqual(report.economics.dimout.rules.map(rule => rule.acquisitionReason),
        ["allowance.unsupported_binding", "allowance.unsupported_binding"]);
      const preview = await jsonReport(rpc, "/bifrost preview --json ordinary work");
      assert.notEqual(preview.kind, "inspection", "preview must not reuse the inspect report");
    }
    assert.equal(requests.length, inspectStart, "inspection and preview cannot generate inference");
    assert.equal(notice().length, 1, "repeated read-only commands cannot repeat the grouped notice");
    assert.equal(readFileSync(dimoutSetup.path, "utf8"), dimoutSetup.afterApply, "inspection and preview must preserve saved bytes");
    const fallback = manualFallbackPatch(dimoutSetup.patch);
    await applySetupChange(rpc, fallback, 200, "Configure valid manual fallback for unsupported Codex binding");
    const report = await inspectAcquiredSetup(rpc, economics => economics.sources.length === 1 && economics.sources[0].source === "manual");
    assert.equal(report.economics.sources[0].freshness, "current");
    assert.deepEqual(usageRequests.slice(usageStart), [], "unsupported Codex origin must send zero usage GETs, including manual fallback");
    assert.equal(probeRequests, probesBefore);
    assert.deepEqual(requests.slice(generationStart).map(item => item.model), Array(12).fill("agentconfig"));
    assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "unsupported binding and fallback must preserve Pi transport settings");
    assert.equal(JSON.stringify(rpc.records).includes(dimoutSetup.credential.access), false, "native tools must not disclose credentials");
    writeEvidence("ax504-02-unsupported-codex.json", { report, notices: notice(), usageRequests: usageRequests.slice(usageStart), saved: JSON.parse(dimoutSetup.afterApply) });
    const closed = await rpc.close();
    assert.equal(closed.code, 0, rpc.stderr);
    assert.equal(closed.violations, "");
  } finally {
    await rpc.close();
    requests.splice(generationStart);
    usageRequests.splice(usageStart);
    dimoutSetup = undefined;
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.work, { recursive: true, force: true });
  }
}

async function inspectAcquiredSetup(rpc, accepted = () => true) {
  const deadline = Date.now() + 5000;
  let report;
  do {
    report = await jsonReport(rpc, "/bifrost inspect --json");
    assert.equal(report.kind, "inspection");
    if (report.economics?.dimout?.rules?.some(rule => rule.scopeRef === "quota" && rule.state === "pressure") && accepted(report.economics)) return report;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.fail("actual acquisition did not establish pressure: " + JSON.stringify(report?.economics));
}

// Exercise the existing configuration workflow, not a manual edit or injected
// runtime observation. The server's denial and recovery are real HTTP results.
function manualFallbackPatch(automatic) {
  const now = Date.now();
  return {
    economics: { ...automatic.economics,
      sources: [{ id: "manual", scopeRef: "quota", authority: "declared" }],
      observations: [{ sourceId: "manual", scopeRef: "quota", billing: "subscription",
        observedAt: now - 1, expiresAt: now + 600_000, revision: 1,
        windows: [
          { id: "5h", period: { id: "manual-5h", sequence: 1 }, unit: "ratio", remaining: 0.2 },
          { id: "weekly", period: { id: "manual-week", sequence: 1 }, unit: "ratio", remaining: 0.8 },
        ] }],
    },
  };
}

async function applySetupChange(rpc, patch, status, prompt) {
  const before = readFileSync(dimoutSetup.path, "utf8");
  const generationStart = requests.length, usageStart = usageRequests.length;
  Object.assign(dimoutSetup, { phase: 0, patch, usageStatus: status, authVerified: false });
  await rpc.userTurn(prompt + " d498-setup-marker");
  verifyDimoutSetup(dimoutSetup, before);
  assert.equal(dimoutSetup.usageBeforeApply, usageStart, "check and preview cannot initiate acquisition");
  assert.deepEqual(requests.slice(generationStart).map(({ model }) => model), Array(6).fill("agentconfig"));
  return usageStart;
}

async function verifyManualFallbackAndRestore(rpc) {
  const automatic = dimoutSetup.patch;
  const manual = manualFallbackPatch(automatic);
  const fallbackStart = await applySetupChange(rpc, manual, 401, "Configure declared allowance facts after authentication denial");
  const fallback = await inspectAcquiredSetup(rpc, economics =>
    economics.sources.length === 1 && economics.sources[0].source === "manual"
      && economics.sources[0].freshness === "current"
      && economics.dimout.rules.some(rule => rule.acquisitionReason === "allowance.authentication_denied"));
  assert.deepEqual(usageRequests.slice(fallbackStart), ["/backend-api/wham/usage"], "denial must not retry during inspection");
  const fallbackSaved = JSON.parse(dimoutSetup.afterApply);
  const restoredPatch = { economics: { ...automatic.economics, observations: [] } };
  await rpc.prompt("/fixture-expire-on-apply");
  const restoreStart = await applySetupChange(rpc, restoredPatch, 200, "Restore automatic allowance protection");
  const restored = await inspectAcquiredSetup(rpc, economics =>
    economics.sources.length === 1 && economics.sources[0].source !== "manual"
      && economics.sources[0].scope === "quota" && economics.sources[0].freshness === "current");
  assert.deepEqual(usageRequests.slice(restoreStart), ["/backend-api/wham/usage"]);
  assert.equal(dimoutSetup.authVerified, true);
  assert.deepEqual(JSON.parse(dimoutSetup.afterApply).economics.observations, []);
  return { fallback: fallback.economics, fallbackSaved, restored: restored.economics,
    restoredSaved: JSON.parse(dimoutSetup.afterApply) };
}


async function verifyPolicySetup(rpc) {
  const automatic = dimoutSetup.patch;
  const policy = { economics: { ...automatic.economics, mode: "policy" } };
  const start = await applySetupChange(rpc, policy, 200, "Enable automatic policy mode");
  const report = await inspectAcquiredSetup(rpc);
  assert.deepEqual(usageRequests.slice(start), ["/backend-api/wham/usage"]);
  assert.equal(JSON.parse(dimoutSetup.afterApply).economics.mode, "policy");
  return report.economics;
}

async function waitForSetup(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(predicate(), message);
}

async function verifySessionReplacement(rpc) {
  const start = usageRequests.length;
  Object.assign(dimoutSetup, { holdUsage: true, heldClosed: 0 });
  const replacement = await rpc.request({ type: "new_session" });
  assert.equal(replacement.response.data?.cancelled, false, "Pi must actually replace the session");
  await waitForSetup(() => usageRequests.length > start, "new session starts a held usage read; " + rpc.stderr);
  assert.equal(usageRequests.length, start + 1, "one held read before replacement");
  dimoutSetup.holdUsage = false;
  const next = await rpc.request({ type: "new_session" });
  assert.equal(next.response.data?.cancelled, false);
  await waitForSetup(() => dimoutSetup.heldClosed === 1, "session replacement closes old usage read");
  const report = await inspectAcquiredSetup(rpc);
  assert.deepEqual(usageRequests.slice(start), Array(2).fill("/backend-api/wham/usage"));
  assert.equal(report.economics.sources.length, 1);
  return report.economics;
}

async function verifyCloseWithPendingRead(rpc) {
  const start = usageRequests.length;
  Object.assign(dimoutSetup, { holdUsage: true, heldClosed: 0 });
  await rpc.request({ type: "new_session" });
  await waitForSetup(() => usageRequests.length === start + 1, "pending usage request started before host close");
  const closed = await rpc.close();
  await waitForSetup(() => dimoutSetup.heldClosed === 1, "host close closes pending connection");
  assert.equal(closed.code, 0, rpc.stderr);
  assert.equal(closed.violations, "");
  assert.equal(usageRequests.length, start + 1, "closed host cannot initiate another request");
  dimoutSetup.holdUsage = false;
}

async function verifySetupRestart(env, port) {
  const start = usageRequests.length, generationStart = requests.length;
  const saved = readFileSync(dimoutSetup.path, "utf8");
  const authPath = join(env.home, ".pi", "agent", "auth.json");
  const expired = { ...dimoutSetup.credential, expires: Date.now() - 1000 };
  Object.assign(dimoutSetup, { credential: expired, refreshExpected: true, refreshRequests: 0 });
  writeFileSync(authPath, JSON.stringify({ "openai-codex": expired }));
  const rpc = startRpc({ ...env, port, extension: join(env.work, "fixture-extension.ts") });
  try {
    const report = await inspectAcquiredSetup(rpc);
    assert.equal(report.economics.sources.length, 1);
    assert.deepEqual(usageRequests.slice(start), ["/backend-api/wham/usage"], "restart must acquire fresh evidence, not persist runtime facts");
    assert.equal(dimoutSetup.refreshRequests, 1, "Pi must refresh the expired OAuth credential exactly once");
    const stored = JSON.parse(readFileSync(authPath, "utf8"))["openai-codex"];
    assert.equal(stored.access === dimoutSetup.credential.access, true);
    assert.equal(stored.refresh === dimoutSetup.credential.refresh, true);
    assert.ok(stored.expires > Date.now(), "Pi owns the persisted refresh");
    assert.equal(dimoutSetup.authVerified, true, "usage request must use the refreshed native credential");
    dimoutSetup.refreshExpected = false;
    const replacement = await verifySessionReplacement(rpc);
    await verifyCloseWithPendingRead(rpc);
    assert.equal(requests.length, generationStart, "restart, replacement and inspection must not probe inference");
    assert.equal(readFileSync(dimoutSetup.path, "utf8"), saved);
    return { restart: report.economics, replacement, nativeRefreshes: dimoutSetup.refreshRequests };
  } finally { await rpc.close(); }
}

async function assertSupportedDimoutSetup(port) {
  const env = fixture(port);
  dimoutSetup = prepareSupportedDimoutSetup(env, port);
  const before = readFileSync(dimoutSetup.path, "utf8");
  const settingsPath = join(env.home, ".pi", "agent", "settings.json");
  const settingsBefore = readFileSync(settingsPath, "utf8");
  const start = requests.length, getStart = usageRequests.length;
  const probesBefore = probeRequests;
  const rpc = startRpc({ ...env, port, extension: join(env.work, "fixture-extension.ts") });
  try {
    await rpc.userTurn("Enable automatic allowance protection d498-setup-marker");
    verifyDimoutSetup(dimoutSetup, before);
    assert.equal(dimoutSetup.usageBeforeApply, getStart, "unconfigured startup, check and preview must not acquire");
    const report = await inspectAcquiredSetup(rpc);
    assert.equal(dimoutSetup.authVerified, true, "Pi stored OAuth must authorize the usage request");
    assert.deepEqual(usageRequests.slice(getStart), ["/backend-api/wham/usage"]);
    assert.deepEqual(requests.slice(start).map(({ model }) => model), Array(6).fill("agentconfig"));
    assert.equal(probeRequests, probesBefore);
    assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "setup cannot alter transport or Pi settings");
    assert.equal(readFileSync(dimoutSetup.path, "utf8"), dimoutSetup.afterApply);
    const source = report.economics.sources.find(item => item.scope === "quota");
    assert.equal(source?.freshness, "current");
    assert.deepEqual(source.periods.map(period => period.window).sort(), ["5h", "weekly"]);
    const initial = { check: dimoutSetup.check, preview: dimoutSetup.preview,
      apply: dimoutSetup.apply, inspect: dimoutSetup.inspect,
      before: JSON.parse(before), saved: JSON.parse(dimoutSetup.afterApply), economics: report.economics };
    const recovery = await verifyManualFallbackAndRestore(rpc);
    const policy = await verifyPolicySetup(rpc);
    assert.equal(probeRequests, probesBefore);
    assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
    assert.equal(readFileSync(dimoutSetup.path, "utf8"), dimoutSetup.afterApply);
    const closed = await rpc.close();
    assert.equal(closed.code, 0, rpc.stderr);
    assert.equal(closed.violations, "");
    const restart = await verifySetupRestart(env, port);
    writeEvidence("d498-supported-setup.json", {
      ...initial, recovery, policy, restart,
      usageRequests: usageRequests.slice(getStart), generationRequests: requests.slice(start),
    });
  } finally {
    await rpc.close();
    requests.splice(start);
    usageRequests.splice(getStart);
    dimoutSetup = undefined;
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.work, { recursive: true, force: true });
  }
}

describe("config agent tool Pi acceptance", { concurrency: 1, timeout: 180_000 }, () => {
  let port;
  before(async () => { port = await startFakeProvider(); });
  after(async () => { await new Promise((resolve) => server?.close(resolve)); });

  it("exposes bounded current diagnostics through the registered Pi tool", async () => {
    const env = fixture(port);
    configureDimoutFixture(env);
    const witness = createDiagnosticWitness(env.work, pathToFileURL(EXTENSION).href);
    const rpc = startRpc({ ...env, port, extension: witness.extension });
    const start = requests.length;
    const configPath = join(env.work, ".pi", "bifrost.json");
    const before = readFileSync(configPath, "utf8");
    try {
      diagnosticReports = [];
      diagnosticSchema = undefined;
      configReportText = undefined;
      configParityCall = true;
      await rpc.userTurn("inspect current state e2e-diagnostics-marker");
      const trace = witness.read();
      assert.equal(trace.length, 7, "each registered diagnostic invocation must be witnessed");
      assert.ok(trace.every(entry => entry.guarded.length === 5 && entry.forbidden.length === 0), "diagnostic invocation must not enumerate registry, resolve auth or materialize history");
      assert.equal(trace[0].storeReads, 0, "summary must not read reliability sidecars");
      assert.ok(diagnosticSchema?.parameters);
      assert.equal(diagnosticReports.length, 7);
      assert.deepEqual(diagnosticReports.map(report => report.subject), ["summary", "reliability", "classifier", "affinity", "inventory", "history", "economics"]);
      assert.equal(diagnosticReports[0].evidence[0].facts.model, "fake/agentconfig");
      assert.equal(diagnosticReports[1].provider, "fake");
      assert.equal(diagnosticReports[1].evidence.find(entry => entry.source === "cached_sign_in")?.status, "unknown");
      assert.equal(diagnosticReports[4].evidence[0].status, "unavailable");
      assert.equal(diagnosticReports[5].evidence[0].status, "unknown");
      assert.equal(diagnosticReports[6].tier, "general");
      assert.equal(diagnosticReports[6].evidence[0].facts?.state, "pressure");
      assert.equal(diagnosticReports[6].evidence[0].reason, "pressure_reached");
      assert.ok(Number.isSafeInteger(diagnosticReports[6].generation));
      assert.ok(diagnosticReports.every(report => Buffer.byteLength(JSON.stringify(report)) <= 16384));
      const inspected = await jsonReport(rpc, "/bifrost inspect --json");
      assert.equal(inspected.kind, "inspection");
      const rule = inspected.economics.dimout.rules.find(rule => rule.tier === "general");
      assert.ok(rule, "human inspection must retain the exact-tier Dimout assessment");
      assert.equal(rule.state, diagnosticReports[6].evidence[0].facts.state);
      assert.equal(rule.reason, diagnosticReports[6].evidence[0].reason);
      assert.equal(inspected.classifier.configuredEnabled, diagnosticReports[2].evidence[0].facts.configured);
      assert.equal(inspected.affinity.mode, diagnosticReports[3].evidence[0].facts.mode);
      assert.equal(inspected.affinity.source, diagnosticReports[3].evidence[0].facts.modeSource);
      assert.match(configReportText ?? "", /Dimout: observe \(inherited\)/, "config consumer must report the loaded Dimout mode");
      assert.match(configReportText ?? "", new RegExp(`classifier runtime \\(loaded generation ${diagnosticReports[6].generation}\\)`));
      assert.match(configReportText ?? "", new RegExp(`affinity: ${diagnosticReports[3].evidence[0].facts.mode}`));
      assert.equal(requests.length - start, 9);
      assert.equal(readFileSync(configPath, "utf8"), before);
      assert.equal((await rpc.close()).violations, "");
      writeEvidence("diagnostics.json", { reports: diagnosticReports, inspected, configReportText, trace, schemaBytes: Buffer.byteLength(JSON.stringify(diagnosticSchema)), requests: requests.length - start });
    } finally {
      configParityCall = false;
      configReportText = undefined;
      diagnosticToolName = undefined;
      await rpc.close();
      requests.splice(start);
      rmSync(env.home, { recursive: true, force: true });
      rmSync(env.work, { recursive: true, force: true });
    }
  });

  it("reports authority modes and bounded subject limitations through the registered tool", { timeout: 180_000 }, async () => {
    const cases = [
      { name: "physical", model: "fake/agentconfig", expected: "physical" },
      { name: "auto", model: "bifrost/auto", expected: "auto" },
      { name: "off", model: "fake/agentconfig", control: "/bifrost off", expected: "off" },
      { name: "pinned", model: "fake/agentconfig", control: "/bifrost pin", expected: "pinned" },
    ];
    const results = [];
    for (const testCase of cases) {
      const env = fixture(port);
      const rpc = startRpc({ ...env, port, model: testCase.model });
      const start = requests.length;
      try {
        if (testCase.control) await rpc.prompt(testCase.control);
        diagnosticReports = [];
        diagnosticCalls = [{ subject: "summary" }, { subject: "inventory" }, { subject: "history" }, { subject: "affinity" }];
        await rpc.userTurn("e03 authority matrix e2e-diagnostics-marker");
        assert.deepEqual(diagnosticReports.map(report => report.subject), ["summary", "inventory", "history", "affinity"]);
        assert.equal(diagnosticReports[0].evidence[0].facts.mode, testCase.expected, `${testCase.name} authority mode`);
        assert.equal(diagnosticReports[1].evidence[0].status, "unavailable", "inventory stays explicitly unavailable");
        assert.equal(diagnosticReports[2].evidence[0].status, "unknown", "history stays explicitly unknown");
        assert.equal(diagnosticReports[3].evidence[0].facts.modeSource, testCase.expected === "auto" ? "auto_default" : "physical_default");
        results.push({ name: testCase.name, mode: diagnosticReports[0].evidence[0].facts.mode, requests: requests.length - start });
      } finally {
        diagnosticCalls = undefined;
        await rpc.close();
        requests.splice(start);
        rmSync(env.home, { recursive: true, force: true });
        rmSync(env.work, { recursive: true, force: true });
      }
    }
    assert.deepEqual(results.map(result => result.mode), ["physical", "auto", "off", "pinned"]);
    writeEvidence("diagnostics-authority-matrix.json", { results });
  });

  it("reads valid and failed reliability V2 sources independently through native diagnostics", { timeout: 180_000 }, async () => {
    const env = fixture(port);
    const configPath = join(env.work, ".pi", "bifrost.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    writeFileSync(configPath, JSON.stringify({ ...config, schemaVersion: 2, reliability: { enabled: true, stateVersion: 2 } }));
    const cases = writeV2WitnessCases(env.work);
    const witness = createDiagnosticWitness(env.work, pathToFileURL(EXTENSION).href, cases);
    const rpc = startRpc({ ...env, port, extension: witness.extension, timeoutMs: 120_000, model: "bifrost/auto" });
    const start = requests.length;
    try {
      diagnosticReports = [];
      diagnosticCalls = ["near-limit", "missing", "corrupt", "oversize", "cancel-before", "cancel-between"].map(model => ({ subject: "reliability", provider: "fake", model }));
      diagnosticCalls.push({ subject: "reliability" }, { subject: "summary" });
      await rpc.userTurn("inspect reliability e2e-diagnostics-marker");
      assert.equal(diagnosticReports.length, 8);
      const good = diagnosticReports[0].evidence.find(entry => entry.source === "model_v2");
      assert.equal(good.status, "available");
      assert.equal(good.facts.paused, true, "a paused valid V2 model must not become healthy");
      assert.equal(good.facts.revision, 7);
      for (const report of diagnosticReports.slice(1, 4)) {
        const model = report.evidence.find(entry => entry.source === "model_v2");
        const provider = report.evidence.find(entry => entry.source === "provider_cooldown");
        assert.equal(model?.status, "unavailable");
        assert.equal(model.facts, undefined);
        assert.equal(provider?.status, "available", "independent provider evidence must survive V2 source failure");
        assert.equal(provider.facts.revision, 11);
        assert.ok(!report.evidence.some(entry => entry.source === "model_v1"));
      }
      for (const report of diagnosticReports.slice(4, 6)) {
        assert.deepEqual(report.evidence, [{ source: "request", status: "unavailable", reason: "cancelled" }]);
      }
      assert.match(diagnosticReports[6].error, /Invalid diagnostic subject or selectors/);
      assert.equal(diagnosticReports[7].subject, "summary");
      assert.equal(requests.length - start, 9);
      const trace = witness.read();
      assert.equal(trace.length, 8);
      assert.ok(trace.every(entry => entry.forbidden.length === 0 && entry.unchanged));
      assert.deepEqual(trace.map(entry => entry.storeReads), [2, 2, 2, 2, 0, 1, 0, 0]);
      assert.ok(trace[0].sourceBytes > 31 * 1024 * 1024 && trace[0].sourceBytes <= 32 * 1024 * 1024);
      assert.ok(trace[0].elapsedMs >= 0 && trace[0].maxRssAfterKiB >= trace[0].maxRssBeforeKiB);
      assert.equal((await rpc.close()).violations, "");
      writeEvidence("diagnostics-v2-resources.json", { reports: diagnosticReports, trace, requests: requests.length - start });
    } finally {
      diagnosticCalls = undefined;
      await rpc.close();
      requests.splice(start);
      rmSync(env.home, { recursive: true, force: true });
      rmSync(env.work, { recursive: true, force: true });
    }
  });

  it("D498 config-agent enables automatic Dimout and remains neutral on unsupported binding", async () => {
    await assertDimoutSetup(port);
  });

  it("AX504-02 signed-in Codex unsupported origin groups notice and supports manual fallback", async () => {
    await assertUnsupportedCodexBindingSetup(port);
  });

  it("D498 signed-in setup, declared fallback and automatic restoration through the real agent tool", async () => {
    await assertSupportedDimoutSetup(port);
  });

  it("exposes the actual hidden Dimout observation to the agent without extra model selection", async () => {
    await assertDimoutInspect(port, "fake/agentconfig");
    await assertDimoutInspect(port, "fake/agentconfig", "policy");
  });

  it("exposes actual Auto Dimout observation without changing dispatch", async () => {
    await assertDimoutInspect(port, "bifrost/auto");
    await assertDimoutInspect(port, "bifrost/auto", "policy");
  });

  it("reports stale RPC apply and applies after a fresh check", async () => {
    const env = fixture(port);
    const rpc = startRpc({ ...env, port });
    const requestStart = requests.length;
    try {
      recoveryPhase = 0;
      recoveryReports = [];
      recoverySourcePath = join(env.work, ".pi", "bifrost.json");
      const before = readFileSync(recoverySourcePath, "utf8");
      await rpc.userTurn("please update routing e2e-config-recover-marker");
      assert.equal(recoveryPhase, 5);
      assert.match(recoveryReports[0] ?? "", /status: stale/);
      assert.match(recoveryReports[0] ?? "", /applied: false; reloaded: false; verified: false/);
      assert.equal(sourceAtStale, before);
      assert.match(recoveryReports[1] ?? "", /status: ok/);
      assert.match(recoveryReports[1] ?? "", /applied: true; reloaded: true; verified: true/);
      assert.equal(JSON.parse(readFileSync(recoverySourcePath, "utf8")).default, "agentrole");
      writeEvidence("stale-and-recovery.json", { reports: recoveryReports, sourceAtStale, saved: JSON.parse(readFileSync(recoverySourcePath, "utf8")) });
      assert.equal(rpc.records.some((row) => row.type === "extension_ui_request" && ["confirm", "select", "custom"].includes(row.method)), false);
      const closed = await rpc.close();
      assert.equal(closed.code, 0, rpc.stderr);
      assert.equal(closed.violations, "");
    } finally {
      rpc.close().catch(() => {});
      requests.splice(requestStart);
      rmSync(env.home, { recursive: true, force: true });
      rmSync(env.work, { recursive: true, force: true });
    }
  });

  it("AX527 candidate rules use verified preview and real probe targets", async (t) => {
    const env = fixture(port);
    const modelPath = join(env.home, ".pi", "agent", "models.json");
    const registry = JSON.parse(readFileSync(modelPath, "utf8"));
    const models = registry.providers.fake.models;
    models.push({ ...models[0], id: "safe" }, { ...models[0], id: "rejected" });
    writeFileSync(modelPath, JSON.stringify(registry));
    const rulePath = join(env.work, ".pi", "bifrost-routes.json");
    writeFileSync(rulePath, JSON.stringify([
      { pattern: "^(a+)+$", model: "fake/rejected" },
      { pattern: "aaaa", model: "fake/safe" },
    ]));
    const start = requests.length;
    const beforeProbes = probeRequests;
    const previousReports = [lastCheckReport, lastPreviewReport];
    lastCheckReport = undefined;
    lastPreviewReport = undefined;
    const rpc = startRpc({ ...env, port });
    try {
      await rpc.userTurn("check routing ax527-rule-marker");
      const modelsCalled = requests.slice(start).map(item => item.model);
      assert.equal(modelsCalled.includes("rejected"), false, "AX527 rejected target must receive zero real probes");
      assert.equal(modelsCalled.filter(model => model === "safe").length, 1, "AX527 later safe direct target must receive one real probe");
      assert.equal(probeRequests - beforeProbes, 2, "AX527 only the tier and safe direct model may be probed");
      assert.match(lastCheckReport ?? "", /live probe \(one primary probe per model\): 2\/2 answered/);
      assert.match(lastPreviewReport ?? "", /"aaaa" -> .*=> fake\/safe/, "AX527 candidate preview must select the verified later rule");
      assert.equal(modelsCalled.length, 5, "three scripted generations and two probes; preview must stay offline");
      const closed = await rpc.close();
      assert.equal(closed.code, 0, rpc.stderr);
      assert.equal(closed.violations, "");
      t.diagnostic(JSON.stringify({ modelsCalled, probes: probeRequests - beforeProbes, preview: lastPreviewReport, outboundViolations: closed.violations }));
    } finally {
      await rpc.close();
      requests.splice(start);
      probeRequests = beforeProbes;
      [lastCheckReport, lastPreviewReport] = previousReports;
      rmSync(env.home, { recursive: true, force: true });
      rmSync(env.work, { recursive: true, force: true });
    }
  });

  it("checks and applies in RPC without a confirmation dialog", async () => {
    const env = fixture(port);
    const rpc = startRpc({ ...env, port });
    try {
      const savedPath = join(env.work, ".pi", "bifrost.json");
      const statePath = join(env.work, ".pi", "bifrost-state.json");
      const before = readFileSync(savedPath, "utf8");
      const stateBefore = readFileSync(statePath, "utf8");
      await rpc.userTurn("please configure my routing e2e-config-agent-marker");

      // The scripted sequence ran: check, preview, apply with copied digests, final.
      assert.deepEqual(
        [...new Set(scripted)].sort(),
        ["apply", "check", "final", "preview_requested", "preview_seen"].sort(),
        `scripted turns: ${JSON.stringify(scripted)}`,
      );

      const dialogs = rpc.records.filter((record) => record.type === "extension_ui_request" && ["confirm", "select", "editor", "custom"].includes(record.method));
      assert.deepEqual(dialogs, [], "RPC apply must not request a weaker approval");
      assert.match(lastCheckReport ?? "", /--- bifrost candidate check ---/);

      // RPC has no approval dialog, so the probe must run under delegated consent
      // and say so rather than implying a user approved it. The consent text a TUI
      // would show is covered by the unit suite against Pi's real dialog component.
      assert.deepEqual(rpc.probeConsents, [], "RPC must not fabricate a consent dialog");
      assert.match(lastCheckReport ?? "", /delegated consent: this host has no approval dialog/);
      assert.match(lastCheckReport ?? "", /classifier runtime now: disabled \(legacy-conflict\).*configured=off; backend=prompt/i);
      assert.match(lastCheckReport ?? "", /configured false overrides legacy classifierEnabled=true/);
      // The opt-in probe ran on real Pi against the local fixture: one request
      // for the one routed model, reported as answered, and kept out of the
      // init cache that `/bifrost init` reuses for an hour.
      assert.match(lastCheckReport ?? "", /live probe \(one primary probe per model\): 1\/1 answered/);
      assert.equal(probeRequests, 1, "the check must send exactly one probe request");
      assert.equal(existsSync(join(env.work, ".pi", "bifrost-probe.json")), false,
        "a candidate probe must not replace the init cache");

      // The model-issued preview tool result is visible to the calling agent as a
      // text report. It must diagnose omission/truncation without echoing coverage
      // prompt text or making any provider request beyond the scripted check probe.
      assert.match(lastPreviewReport ?? "", /--- bifrost candidate preview \(offline\) ---/);
      assert.match(lastPreviewReport ?? "", /note: preview considered the first 8 of 10 supplied prompts; 2 were blank or not text \(1 was blank in the first 2,000 characters inspected\), so 6 were evaluated\./);
      assert.match(lastPreviewReport ?? "", /note: prompts 4, 5, 6, 7, 8 exceeded 2,000 characters; each route was computed from the first 2,000 characters\./);
      assert.doesNotMatch(lastPreviewReport ?? "", /SENSITIVE-TAIL/);

      assert.match(lastApplyReport ?? "", /status: ok[\s\S]*applied: true; reloaded: true; verified: true/);
      assert.notEqual(readFileSync(savedPath, "utf8"), before);
      assert.equal(JSON.parse(readFileSync(savedPath, "utf8")).default, "agentrole");
      writeEvidence("success.json", { report: lastApplyReport, saved: JSON.parse(readFileSync(savedPath, "utf8")) });
      assert.equal(readFileSync(statePath, "utf8"), stateBefore, "config inspection and apply must preserve legacy runtime bytes");

      // Offline inspection confirms the saved policy is active.
      const report = await jsonReport(rpc, "/bifrost preview --json route this prompt e2e");
      assert.equal(report.tier, "agentrole", JSON.stringify(report));
      assert.equal(report.source, "fallback", JSON.stringify(report));

      const closed = await rpc.close();
      assert.equal(closed.code, 0, rpc.stderr);
      assert.equal(closed.violations, "", "Pi attempted a non-fixture network connection");
      // Scripted turns + one explicit check probe only; the preview tool call made no provider request.
      assert.equal(requests.length, 5, `expected scripted turns + one probe, saw ${requests.length}: ${JSON.stringify(requests)}`);
      assert.ok(requests.every((entry) => entry.model === "agentconfig"), JSON.stringify(requests));
    } finally {
      rpc.close().catch(() => {});
      rmSync(env.home, { recursive: true, force: true });
      rmSync(env.work, { recursive: true, force: true });
    }
  });
});
describe("config agent sign-in evidence", { concurrency: 1, timeout: 180_000 }, () => {
  it("fault control: dropping the sign-in warning turns the named assertion RED", async () => {
    const testName = "reports a stored sign-in that cannot be resolved and warns without blocking the write";
    const proof = await runControlledFault({
      root: ROOT,
      testFile: "tests/config-agent.test.ts",
      targetFile: "config-agent.ts",
      testName,
      expectedRed: testName,
      mutation(source) {
        const needle = "  const problem = new Map(providerAuth";
        assert.ok(source.includes(needle), "the sign-in problem map anchor must exist");
        return source.replace(needle, "  return [];\n  const problem = new Map(providerAuth");
      },
    });
    assert.equal(proof.baseline.code, 0);
    assert.notEqual(proof.red.code, 0);
    assert.equal(proof.restored.code, 0);
  });
});

it("D498 fault control: duplicate native activation cancels startup acquisition", { timeout: 180_000 }, async () => {
  const testName = "D498 signed-in setup, declared fallback and automatic restoration through the real agent tool";
  const proof = await runControlledFault({
    root: ROOT,
    testFile: "tests/integration/config-agent-acceptance.test.mjs",
    targetFile: "index.ts",
    testName,
    expectedRed: "new session starts a held usage read",
    mutation(source) {
      const needle = "const activateAllowance = allowanceSession !== ctx.sessionManager;";
      assert.equal(source.split(needle).length, 2);
      return source.replace(needle, "const activateAllowance = true;");
    },
  });
  assert.equal(proof.baseline.code, 0);
  assert.notEqual(proof.red.code, 0);
  assert.equal(proof.restored.code, 0);
});

it("D498 fault control: signal-only retirement leaves invalid ordering state", { timeout: 180_000 }, async () => {
  const testName = "D498 all-binding retirement clears ordering-only aliases before source revocation";
  const proof = await runControlledFault({
    root: ROOT,
    testFile: "tests/runtime-allowance-composition.test.ts",
    targetFile: "runtime-allowance-composition.ts",
    testName,
    expectedRed: testName,
    mutation(source) {
      const needle = "  return sources.reduce((next, source) => retireRuntimeEconomicEvidence(next, source), prior);";
      assert.equal(source.split(needle).length, 2);
      return source.replace(needle, "  return prior;");
    },
  });
  assert.equal(proof.baseline.code, 0);
  assert.notEqual(proof.red.code, 0);
  assert.equal(proof.restored.code, 0);
});

it("fault control: ambiguous Dimout report turns the named assertion RED", { timeout: 180_000 }, async () => {
  const testName = "keeps Dimout alternative arrays distinguishable in agent text";
  const proof = await runControlledFault({
    root: ROOT,
    testFile: "tests/config-agent.test.ts",
    targetFile: "config-agent-report.ts",
    testName,
    expectedRed: testName,
    mutation(source) {
      const needle = "JSON.stringify(record.alternativeIds)";
      assert.ok(source.includes(needle));
      return source.replace(needle, 'record.alternativeIds.join(", ")');
    },
  });
  assert.equal(proof.baseline.code, 0);
  assert.notEqual(proof.red.code, 0);
  assert.equal(proof.restored.code, 0);
});

it("fault control: old host observation gate suppresses explicit child observe", { timeout: 240_000 }, async () => {
  const testName = "exposes the actual hidden Dimout observation to the agent without extra model selection";
  const proof = await runControlledFault({
    root: ROOT,
    testFile: "tests/integration/config-agent-acceptance.test.mjs",
    targetFile: "index.ts",
    testName,
    expectedRed: testName,
    mutation(source) {
      const needle = 'state.dimoutPolicy?.mode === "observe" && !routingPolicyInvalid(state)';
      assert.ok(source.includes(needle));
      return source.replaceAll(needle, 'state.economicPolicy?.mode === "observe" && !routingPolicyInvalid(state)');
    },
  });
  assert.equal(proof.baseline.code, 0);
  assert.notEqual(proof.red.code, 0);
  assert.equal(proof.restored.code, 0);
});


it("fault control: native diagnostics detects a forbidden branch read", { timeout: 240_000 }, async () => {
  const testName = "exposes bounded current diagnostics through the registered Pi tool";
  const proof = await runControlledFault({
    root: ROOT,
    testFile: "tests/integration/config-agent-acceptance.test.mjs",
    targetFile: "index.ts",
    testName,
    expectedRed: "diagnostic invocation must not enumerate registry, resolve auth or materialize history",
    mutation(source) {
      const needle = "classifierSession: ctx => classifierSessions.get(ctx.sessionManager),";
      assert.equal(source.split(needle).length, 2);
      return source.replace(needle, "classifierSession: ctx => { ctx.sessionManager.getBranch(); return classifierSessions.get(ctx.sessionManager); },");
    },
  });
  assert.equal(proof.baseline.code, 0);
  assert.notEqual(proof.red.code, 0);
  assert.equal(proof.restored.code, 0);
});

it("AX527-01 fault control: candidate probe must verify effective rules", { timeout: 180_000 }, async (t) => {
  const proof = await runControlledFault({
    root: ROOT,
    testFile: "tests/config-agent.test.ts",
    targetFile: "config-agent.ts",
    testName: "keeps candidate preview and probe on the admitted suffix after an unverifiable pattern",
    expectedRed: "AX527 unverifiable target must not enter candidate probe plan",
    mutation(source) {
      const anchor = "for (const rule of compileRules(loadRules(cwd, afterConfig)))";
      assert.ok(source.includes(anchor));
      return source.replace(anchor, "for (const rule of loadRules(cwd, afterConfig))");
    },
  });
  t.diagnostic(JSON.stringify({ fault: "candidate-probe", exits: [proof.baseline.code, proof.red.code, proof.restored.code], red: proof.red.stdout, restored: proof.restored.stdout }));
});

it("AX527-01 fault control: candidate preview must verify effective rules", { timeout: 180_000 }, async (t) => {
  const proof = await runControlledFault({
    root: ROOT,
    testFile: "tests/config-agent.test.ts",
    targetFile: "config-agent.ts",
    testName: "keeps candidate preview and probe on the admitted suffix after an unverifiable pattern",
    expectedRed: "AX527 candidate preview must reject the unverifiable first rule",
    mutation(source) {
      const anchor = "}, {}, compileRules);";
      assert.ok(source.includes(anchor));
      return 'import { compileRule } from "./modules/rules/compiled.ts";\n'
        + source.replace(anchor, "}, {}, (rules) => rules.map(compileRule));");
    },
  });
  t.diagnostic(JSON.stringify({ fault: "candidate-preview", exits: [proof.baseline.code, proof.red.code, proof.restored.code], red: proof.red.stdout, restored: proof.restored.stdout }));
});
