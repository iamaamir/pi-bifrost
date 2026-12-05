import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { reliabilitySourceFencePath } from "../../reliability-v1-fence.ts";
import { providerScopeModelKey } from "../../provider-cooldowns.ts";
import { modelScopeKey } from "../../reliability-v2.ts";
import { FAULT_PROOFS, NAMED_REPLAY_ASSERTIONS, runReplayGuardFaultProof } from "../fixtures/replay-fault-control.mjs";
import { writeOutcomeObserver } from "../fixtures/allowance-outcome-observer.mjs";
import { startRpc } from "../fixtures/http-pi-harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");
const PI = join(ROOT, "node_modules", ".bin", "pi");
const EXTENSION = join(ROOT, "index.ts");
// The candidate's own bytes, recomputed at use. The proof baseline is captured
// from the candidate, not an approved historical value, so an unrelated
// index.ts edit needs no hash update.
const candidateIndexSha256 = () => createHash("sha256").update(readFileSync(EXTENSION, "utf8")).digest("hex");
const FAKE_SERVER = join(ROOT, "scripts", "fake-provider-server.mjs");
const OUTBOUND_GUARD = join(ROOT, "scripts", "test-outbound-guard.cjs");
const MAX_CAPTURE_CHARS = 64 * 1024;
let fakePort;

function appendBounded(current, chunk) {
  return current.length >= MAX_CAPTURE_CHARS ? current : current + chunk.slice(0, MAX_CAPTURE_CHARS - current.length);
}

function waitForClose(child, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Pi RPC did not close within ${timeoutMs}ms`)), timeoutMs);
    child.once("close", (...args) => { clearTimeout(timer); resolve(args); });
  });
}

function stopChild(child, graceMs = 1_000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const kill = setTimeout(() => child.kill("SIGKILL"), graceMs);
    child.once("close", () => { clearTimeout(kill); resolve(); });
    child.kill("SIGTERM");
  });
}

function startFakeServer() {
  const child = spawn("node", [FAKE_SERVER], { stdio: ["ignore", "pipe", "ignore"] });
  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const fail = async (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      await stopChild(child);
      reject(new Error(message));
    };
    const timer = setTimeout(() => { void fail("fake provider startup timed out"); }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output = appendBounded(output, chunk);
      try {
        const ready = JSON.parse(output);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ child, port: ready.port });
      } catch { /* wait for the startup record */ }
    });
    child.on("error", () => { void fail("fake provider failed before startup"); });
    child.on("close", () => { if (!settled) void fail("fake provider exited before startup"); });
  });
}

function writeFixture({ home, work, port, models, bifrost, retry = { enabled: false } }) {
  const agent = join(home, ".pi", "agent");
  // Most pre-existing integration cases assert the original per-model policy.
  // New provider-scope cases opt in explicitly below.
  const configuredBifrost = {
    ...bifrost,
    reliability: {
      ...bifrost.reliability,
      allowanceCooldownScope: bifrost.reliability?.allowanceCooldownScope ?? "model",
      // These recovery-focused cases explicitly opt in; production defaults off.
      retryOnAllowanceExhausted: bifrost.reliability?.retryOnAllowanceExhausted ?? true,
    },
  };
  mkdirSync(agent, { recursive: true });
  mkdirSync(join(work, ".pi"), { recursive: true });
  const modelsByProvider = new Map();
  for (const { provider = "fake", ...model } of models) {
    const providerModels = modelsByProvider.get(provider) ?? [];
    providerModels.push(model);
    modelsByProvider.set(provider, providerModels);
  }
  const providers = Object.fromEntries([...modelsByProvider].map(([provider, providerModels]) => [provider, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    api: "openai-completions",
    apiKey: provider === "fake" ? "fixture-only" : `fixture-${provider}`,
    models: providerModels,
  }]));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ retry }));
  writeFileSync(join(work, ".pi", "bifrost.json"), JSON.stringify(configuredBifrost));
}

function startAllowanceBarrierRpc({ home, work, observer, userPrompt = "allowance boundary request" }) {
  const barrier = join(work, "allowance-settle-barrier");
  const release = join(work, "allowance-settle-release");
  const fixture = join(work, "allowance-settle-barrier.mjs");
  writeFileSync(fixture, `import { existsSync, writeFileSync } from "node:fs";\nimport { setTimeout as delay } from "node:timers/promises";\nexport default function(pi) { pi.on("agent_before_settle", async (_event, ctx) => { const failed = ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.model === "usage-exhausted" && entry.message.stopReason === "error"); if (!failed) return; writeFileSync(${JSON.stringify(barrier)}, "ready"); while (!existsSync(${JSON.stringify(release)})) await delay(5); }); }`);
  const env = {
    ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1",
    NODE_OPTIONS: `--require=${OUTBOUND_GUARD}`,
    BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${fakePort}`,
    BIFROST_TEST_NETWORK_VIOLATIONS: join(home, "test-network-violations.log"),
  };
  const child = spawn(PI, ["-e", fixture, "-e", EXTENSION, "-e", observer.extension, "--approve", "--mode", "rpc", "--no-session", "--no-tools", "--model", "bifrost/auto"], {
    cwd: work, env, stdio: ["pipe", "pipe", "pipe"],
  });
  const records = [];
  let output = "";
  let partial = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output = appendBounded(output, chunk);
    const lines = `${partial}${chunk}`.split("\n");
    partial = lines.pop();
    for (const line of lines) { try { records.push(JSON.parse(line)); } catch { /* bounded RPC event stream */ } }
  });
  child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
  const wait = async (description, predicate, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`timed out waiting for ${description}: ${stderr}`);
  };
  const write = (command) => new Promise((resolve, reject) => child.stdin.write(
    `${JSON.stringify(command)}\n`, (error) => error ? reject(error) : resolve(),
  ));
  const waitForResponse = async (id) => {
    await wait(`RPC response ${id}`, () => records.some((record) => record.type === "response" && record.id === id), 10_000);
    return records.find((record) => record.type === "response" && record.id === id);
  };
  const waitForBarrier = () => wait("failed allowance settlement barrier", () => existsSync(barrier));
  const releaseBarrier = () => writeFileSync(release, "continue");
  const waitForSettled = () => wait("agent_settled", () => records.some((record) => record.type === "agent_settled"));
  const close = async () => { child.stdin.end(); await waitForClose(child); };
  const promptWrite = write({ id: "allowance-prompt", type: "prompt", message: userPrompt });
  return {
    child, records, promptWrite, waitForBarrier, write, waitForResponse, releaseBarrier, waitForSettled, close,
    get output() { return output; }, get stderr() { return stderr; },
  };
}

function assertAllowanceBoundaryStopped({ before, after, outcomePath, prompt }) {
  const requests = after.stats.slice(before.stats.length).filter((entry) => entry.kind === "generation");
  const promptDigest = createHash("sha256").update(prompt).digest("hex");
  const failed = requests.filter((entry) => entry.model === "usage-exhausted");
  assert.equal(failed.length, 1, "the allowance-failed model receives exactly one generation");
  assert.equal(requests.filter((entry) => entry.model === "healthy" && entry.userMessageDigest === promptDigest).length, 0,
    "the failed user boundary receives no alternate generation");
  const outcome = JSON.parse(readFileSync(outcomePath, "utf8"));
  const originalUsers = outcome.users.filter((entry) => entry.digest === promptDigest);
  assert.equal(originalUsers.length, 1, "the original user request is not re-enqueued");
  const originalFailure = outcome.assistants.filter((entry) => entry.model === "usage-exhausted");
  assert.equal(originalFailure.length, 1);
  assert.equal(originalFailure[0].parentId, originalUsers[0].id);
  assert.equal(originalFailure[0].stopReason, "error");
  assert.equal(originalFailure[0].contentLength, 0);
}

function assertNoBlockedNetwork(home) {
  try { assert.equal(readFileSync(join(home, "test-network-violations.log"), "utf8"), ""); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

function runPi({ home, work, model = "bifrost/auto", messages, extraExtensions = [] }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.TYPESAFE_API_KEY;
    const extensionArgs = extraExtensions.flatMap((extension) => ["-e", extension]);
    const child = spawn(PI, ["-e", EXTENSION, ...extensionArgs, "--approve", "--no-session", "--no-tools", "--model", model, "-p", ...messages], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: work,
      env: {
        ...env,
        HOME: home,
        PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
        PI_SKIP_VERSION_CHECK: "1",
        PI_OFFLINE: "1",
        NODE_OPTIONS: `--require=${OUTBOUND_GUARD}`,
        BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${fakePort}`,
        BIFROST_TEST_NETWORK_VIOLATIONS: join(home, "test-network-violations.log"),
      },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let forceKill;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => child.kill("SIGKILL"), 1_000);
    }, 90_000);
    child.on("error", async (error) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      await stopChild(child);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      try {
        const violations = readFileSync(join(home, "test-network-violations.log"), "utf8");
        assert.equal(violations, "", "test network guard recorded a blocked external request");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

async function fakeStats(port) {
  const response = await fetch(`http://127.0.0.1:${port}/_stats`);
  assert.equal(response.ok, true);
  return response.json();
}

function v2Config({ classifier = { enabled: false } } = {}) {
  return {
    schemaVersion: 2,
    enabled: true,
    default: "quick",
    strategy: "first",
    classifier,
    models: { quick: ["fake/healthy"] },
    reliability: { stateVersion: 2, failureThreshold: 1, windowMinutes: 10, cooldownMinutes: 1 },
  };
}

function seedExpiredV1Circuit(work, model = "fake/healthy") {
  const now = Date.now();
  writeFileSync(join(work, ".pi", "bifrost-reliability.json"), JSON.stringify({
    version: 1,
    models: { [model]: { failures: [now - 60_000], openUntil: now - 1_000, trialActive: false } },
  }));
}

async function prepareV2AndRun({ home, work, port, models, config = v2Config(), messages, retry }) {
  writeFixture({ home, work, port, models, bifrost: config, retry });
  seedExpiredV1Circuit(work, config.models.quick[0]);
  return runPi({ home, work, messages: ["/bifrost reliability migrate", ...messages] });
}

// Exercise actual Pi retry execution with an external store write failure,
// not a mocked adapter return. The later extension fences persistence after A.
function registerNativeSettlementFailureCases(getPort) {
  for (const mode of ["v1", "v2"]) {
    it(`registered ${mode} native failover stops after A settlement persistence fails`, async () => {
      const home = mkdtempSync(join(tmpdir(), "bifrost-native-save-fail-home-"));
      const work = mkdtempSync(join(tmpdir(), "bifrost-native-save-fail-work-"));
      try {
        const v2 = mode === "v2";
        const config = {
          ...(v2 ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/tpm-request-too-large", "fake-backup/healthy"] },
          reliability: { enabled: true, failureThreshold: 3, failover: true, retryOnAllowanceExhausted: false, ...(v2 ? { stateVersion: 2 } : {}) },
        };
        const models = [{ id: "tpm-request-too-large", reasoning: false }, { provider: "fake-backup", id: "healthy", reasoning: false }];
        writeFixture({ home, work, port: getPort(), bifrost: config, models,
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } } });
        const source = join(work, ".pi", "bifrost-reliability.json");
        const lock = v2 ? join(work, ".pi", "bifrost-reliability-v2.json.lock") : reliabilitySourceFencePath(source);
        const fault = join(work, "native-settlement-fault.mjs");
        writeFileSync(fault, `import { writeFileSync } from "node:fs";
export default function(pi) {
  pi.on("turn_end", async (event) => {
    if (event.message.role === "assistant" && event.message.model === "tpm-request-too-large" && event.message.stopReason === "error") {
      writeFileSync(${JSON.stringify(lock)}, "held by native settlement fixture");
    }
  });
}`);
        const before = await fakeStats(getPort());
        const result = await runPi({ home, work, extraExtensions: [fault],
          messages: [...(v2 ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
        const after = await fakeStats(getPort());
        assert.equal(result.timedOut, false, result.stderr);
        assert.equal(readFileSync(lock, "utf8"), "held by native settlement fixture");
        assert.deepEqual(after.stats.slice(before.stats.length).filter(e => e.kind === "generation").map(e => [e.provider, e.model]),
          [["fake", "tpm-request-too-large"]], "native settlement failure must prevent alternate generation");
        assert.notEqual(result.code, 0);
        assert.match(result.stderr, /failed dispatch settlement or routing authority could not be confirmed/);
        assertNoBlockedNetwork(home);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });
  }
}

// Native host policy cases share the same isolated Pi process and observer.
const nativeA = "fake/tpm-request-too-large";
const nativeB = "fake-backup/healthy";
const nativeC = "fake-middle/fail";
const nativePolicyCases = [
  { name: "qualified inferred rate pause excludes same-provider sibling", models: { quick: ["fake/rate-limit-429", "fake/healthy", nativeB] },
    expected: ["fake/rate-limit-429", nativeB], success: true, ratePaused: true },
  { name: "unqualified failure does not pause provider", models: { quick: ["fake/fail", "fake/healthy", nativeB] },
    expected: ["fake/fail", "fake/healthy"], success: true, ratePaused: false },
  { name: "provider retry recovers without changed-model admission", models: { quick: ["fake/native-provider-v1", nativeB] },
    providerRetries: 1, expected: ["fake/native-provider-v1", "fake/native-provider-v1"], success: true, singleReceipt: true },
  { name: "provider retry exhaustion precedes native switch", models: { quick: ["fake/fail", nativeB] },
    providerRetries: 1, expected: ["fake/fail", "fake/fail", nativeB], success: true },
  { name: "disabled host retry", models: { quick: [nativeA, nativeB] }, retryEnabled: false,
    expected: [nativeA], success: false },
  { name: "host budget exhausted with eligible candidate", models: { quick: [nativeA, nativeC, nativeB] },
    expected: [nativeA, nativeC], success: false },
  { name: "native enabled with terminal allowance retry off", models: { quick: ["fake/usage-exhausted", nativeB] },
    retryEnabled: false, expected: ["fake/usage-exhausted"], success: false, notice: "Terminal allowance retry is off. No terminal allowance retry was sent." },
  { name: "native allowance retry with terminal recovery off", models: { quick: ["fake/usage-exhausted", nativeB] },
    expected: ["fake/usage-exhausted", nativeB], success: true, intermediateAllowance: true },
  { name: "native failover cannot stack terminal allowance retry", models: { quick: [nativeA, "fake-limited/usage-exhausted", nativeB] },
    retryOnAllowanceExhausted: true, expected: [nativeA, "fake-limited/usage-exhausted"], success: false },
  { name: "partial output never changes model", models: { quick: ["fake/partial-allowance", nativeB] },
    retryOnAllowanceExhausted: true, partialOutput: true, success: false },
  { name: "explicit model stays exact", models: { quick: [nativeA, nativeB] },
    rules: [{ pattern: "native-policy", model: nativeA }], expected: [nativeA, nativeA], expectedV2: [nativeA], success: false },
  { name: "explicit model baseline with failover off", models: { quick: [nativeA, nativeB] },
    failover: false, rules: [{ pattern: "native-policy", model: nativeA }], expected: [nativeA, nativeA], expectedV2: [nativeA], success: false },
  { name: "explicit tier cannot cross configured fallback", models: { quick: [nativeB], frontier: [nativeA] },
    tierPolicies: { frontier: { fallbackTiers: ["quick"] } }, prompts: ["frontier native-policy request"],
    expected: [nativeA], success: false },
  { name: "explicit tier permits same-tier alternate", models: { quick: [nativeA, nativeB] },
    prompts: ["quick native-policy request"], expected: [nativeA, nativeB], success: true },
  { name: "automatic strict fallback cannot widen", models: { quick: [nativeA], general: [nativeB] },
    tierPolicies: { quick: { fallbackTiers: [] } }, expected: [nativeA], success: false },
  // Use a retryable failure without a provider pause so affinity and the next
  // turn's host budget, rather than cooldown eligibility, determine the route.
  { name: "successful alternate becomes next-turn affinity anchor", models: { quick: ["fake/fail", nativeB] },
    affinity: { mode: "retain-within-tier" }, prompts: ["native-policy first", "native-policy second"],
    expected: ["fake/fail", nativeB, nativeB], success: true, ratePaused: false },
  { name: "new turn receives fresh host retry budget without affinity", models: { quick: ["fake/fail", nativeB] },
    affinity: { mode: "off" }, prompts: ["native-policy first", "native-policy second"],
    expected: ["fake/fail", nativeB, "fake/fail", nativeB], success: true, ratePaused: false },
  { name: "failed alternate does not establish automatic affinity", models: { quick: ["fake/fail", nativeC] },
    affinity: { mode: "retain-within-tier" }, prompts: ["native-policy first", "native-policy second"],
    expected: ["fake/fail", nativeC, "fake/fail", nativeC], success: false, ratePaused: false },
  { name: "explicit tier alternate does not establish automatic affinity", models: { quick: ["fake/fail", nativeB] },
    affinity: { mode: "retain-within-tier" }, prompts: ["quick native-policy first", "native-policy second"],
    expected: ["fake/fail", nativeB, "fake/fail", nativeB], success: true, ratePaused: false },
];

function writeNativePolicyFixture(home, work, port, mode, scenario) {
  const v2 = mode === "v2";
  const models = [...new Set(Object.values(scenario.models).flat())].map(key => {
    const [provider, id] = key.split("/");
    return { provider, id, reasoning: false };
  });
  const { models: tiers, rules, tierPolicies, affinity } = scenario;
  const bifrost = {
    schemaVersion: 2,
    enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
    models: tiers, rules, tierPolicies, affinity,
    reliability: { enabled: true, failureThreshold: 3, failover: scenario.failover, retryOnAllowanceExhausted: scenario.retryOnAllowanceExhausted ?? false,
      stateVersion: v2 ? 2 : 1 },
  };
  writeFixture({ home, work, port, models, bifrost,
    retry: { enabled: scenario.retryEnabled ?? true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: scenario.providerRetries ?? 0, maxRetryDelayMs: 1000 } } });
}

function assertNativePolicyOutcome(work, mode, scenario, result, generations, outcome, prompts) {
  assert.equal(result.timedOut, false, result.stderr);
  const expected = mode === "v2" ? scenario.expectedV2 ?? scenario.expected : scenario.expected;
  const sequence = generations.map(e => `${e.provider}/${e.model}`);
  if (scenario.partialOutput) {
    assert.ok(sequence.length >= 1 && sequence.length <= 2 && sequence.every(key => key === "fake/partial-allowance"),
      `partial output must never reach an alternate or extend the host retry budget: ${JSON.stringify(sequence)}`);
    assert.ok(outcome.assistants.some(e => e.model === "partial-allowance" && e.stopReason === "error" && e.contentLength > 0),
      "Pi must persist an actual failed response containing output");
  } else {
    assert.deepEqual(sequence, expected, `native policy must preserve exact generation sequence: ${scenario.name}\n${result.stderr}`);
  }
  assert.equal(result.code === 0, scenario.success, result.stderr);
  assertNativeRatePause(work, scenario);
  if (scenario.notice) assert.ok(result.stderr.includes(scenario.notice), result.stderr);
  if (scenario.intermediateAllowance) {
    assert.match(result.stderr, /Pi retry selected fake-backup\/healthy after fake\/usage-exhausted failed/);
    assert.doesNotMatch(result.stderr, /No terminal allowance retry was sent|No terminal allowance retry was available/);
    if (mode === "v2") assert.match(result.stderr, /fake\/usage-exhausted returned a billing or usage limit\.\s+fake\/usage-exhausted paused until/);
  }
  if (scenario.name === "qualified inferred rate pause excludes same-provider sibling") {
    assert.match(result.stderr, /Pi retry selected fake-backup\/healthy after fake\/rate-limit-429 failed/);
  }
  assert.equal(outcome.userCount, prompts.length, "native retry must never enqueue another user message");
  if (scenario.singleReceipt) assert.equal(outcome.assistants.length, 1, "provider-level retry must not create a failed assistant attempt");
  if (mode === "v2") {
    const state = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
    const receipts = Object.values(state.dispatches);
    if (scenario.singleReceipt) {
      assert.equal(receipts.length, 1, "provider-level retry must share the original receipt");
      assert.equal(receipts[0].settledKind, "success");
    }
    if (scenario.intermediateAllowance) {
      assert.deepEqual(receipts.map(r => [r.scopes[0]?.modelKey, r.settledKind]).sort(),
        [[nativeB, "success"], ["fake/usage-exhausted", "failure"]].sort(), "both native allowance receipts must be durably settled");
    }
    assert.ok(receipts.every(r => r.settledKind !== undefined), "all owned receipts must settle");
    assert.ok(Object.values(state.scopes).every(scope => scope.lease === undefined), "no model lease may survive settlement");
  }
}

function assertNativeRatePause(work, scenario) {
  if (scenario.ratePaused === undefined) return;
  const path = join(work, ".pi", "bifrost-provider-reliability.json");
  const state = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { scopes: {} };
  const scope = state.scopes[modelScopeKey(providerScopeModelKey("rate", "fake"))];
  assert.equal(typeof scope?.openUntil === "number", scenario.ratePaused, "only qualified rate evidence persists a provider pause");
}

function nativePolicyScenario(configured, mode) {
  if (!configured.singleReceipt || mode === "v1") return configured;
  const key = "fake/native-provider-v2";
  return { ...configured, models: { quick: [key, nativeB] }, expected: [key, key] };
}

function registerNativePolicyCases(getPort) {
  for (const mode of ["v1", "v2"]) {
    for (const configured of nativePolicyCases) {
      const scenario = nativePolicyScenario(configured, mode);
      it(`registered ${mode} native policy: ${scenario.name}`, async () => {
        const home = mkdtempSync(join(tmpdir(), "bifrost-native-policy-home-"));
        const work = mkdtempSync(join(tmpdir(), "bifrost-native-policy-work-"));
        try {
          writeNativePolicyFixture(home, work, getPort(), mode, scenario);
          const prompts = scenario.prompts ?? ["native-policy request"];
          const observer = writeOutcomeObserver(work);
          const before = await fakeStats(getPort());
          const result = await runPi({ home, work, extraExtensions: [observer.extension],
            messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), ...prompts] });
          const after = await fakeStats(getPort());
          const generations = after.stats.slice(before.stats.length).filter(e => e.kind === "generation");
          const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
          assertNativePolicyOutcome(work, mode, scenario, result, generations, outcome, prompts);
          assertNoBlockedNetwork(home);
        } finally {
          rmSync(home, { recursive: true, force: true });
          rmSync(work, { recursive: true, force: true });
        }
      });
    }
  }
}

function writeNativeCompactionObserver(work) {
  const extension = join(work, "native-compaction.mjs");
  const trace = join(work, "native-compaction.json");
  writeFileSync(extension, `import { writeFileSync } from "node:fs";
export default function(pi) {
  pi.on("session_before_compact", (event) => {
    if (event.reason !== "overflow") return;
    writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ reason: event.reason, willRetry: event.willRetry }));
    return { compaction: { summary: "synthetic overflow summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
  });
}`);
  return { extension, trace };
}

function assertNativeCompactionOutcome(work, mode, result, outcome, sequence) {
  const diagnostic = `code=${result.code}; stderr=${result.stderr}; outcome=${JSON.stringify(outcome)}; generations=${JSON.stringify(sequence)}`;
  assert.equal(outcome.userCount, 2, "compaction must not enqueue another user message");
  if (mode === "v1") {
    assert.deepEqual(sequence, Array.from({ length: 3 }, () => ["fake", "native-overflow"]), diagnostic);
    assert.equal(result.code, 0, diagnostic);
    return;
  }
  // The pre-existing V2 user-boundary guard requires the exact projected
  // user object. If compaction removes that proof, recovery must fail closed
  // identically with native model switching enabled and disabled.
  assert.deepEqual(sequence, Array.from({ length: 2 }, () => ["fake", "native-overflow"]), diagnostic);
  assert.notEqual(result.code, 0, diagnostic);
  assert.match(result.stderr, /Bifrost reliability v2 could not prove this Auto request belongs to one persisted user turn|Bifrost reliability v2 has no owned receipt for this continuation or retry/, diagnostic);
  const state = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
  const receipts = Object.values(state.dispatches);
  assert.equal(receipts.length, 2, "warmup and overflow user turns own exactly two receipts");
  assert.ok(receipts.every(r => r.scopes[0].modelKey === "fake/native-overflow" && r.settledKind !== undefined), "no alternate or unsettled receipt");
  assert.ok(Object.values(state.scopes).every(scope => scope.lease === undefined), "no leaked model lease");
}

function registerNativeCompactionCases(getPort) {
  for (const { mode, failover } of [
    { mode: "v1", failover: true },
    { mode: "v2", failover: false },
    { mode: "v2", failover: true },
  ]) {
    it(`registered ${mode} native overflow compaction stays on original model (failover ${failover ? "on" : "off"})`, async () => {
      const home = mkdtempSync(join(tmpdir(), "bifrost-native-compact-home-"));
      const work = mkdtempSync(join(tmpdir(), "bifrost-native-compact-work-"));
      try {
        const scenario = { models: { quick: ["fake/native-overflow", nativeB] }, failover };
        writeNativePolicyFixture(home, work, getPort(), mode, scenario);
        const settingsPath = join(home, ".pi", "agent", "settings.json");
        const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
        writeFileSync(settingsPath, JSON.stringify({ ...settings, compaction: { enabled: true, keepRecentTokens: 128, reserveTokens: 1024 } }));
        const compaction = writeNativeCompactionObserver(work);
        const observer = writeOutcomeObserver(work);
        const before = await fakeStats(getPort());
        const result = await runPi({ home, work, extraExtensions: [observer.extension, compaction.extension],
          messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []),
            "warmup " + "synthetic history ".repeat(512), "native overflow trigger " + "synthetic recent context ".repeat(128)] });
        const after = await fakeStats(getPort());
        const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
        assert.equal(result.timedOut, false, result.stderr);
        assert.ok(existsSync(compaction.trace), `Pi did not enter overflow recovery: code=${result.code}; stderr=${result.stderr}; outcome=${JSON.stringify(outcome)}; generations=${JSON.stringify(after.stats.slice(before.stats.length).filter(e => e.kind === "generation").map(e => [e.provider, e.model]))}`);
        assert.deepEqual(JSON.parse(readFileSync(compaction.trace, "utf8")), { reason: "overflow", willRetry: true });
        assert.ok(outcome.entries.some(e => e.type === "compaction"), "Pi must persist a real recovery compaction");
        const sequence = after.stats.slice(before.stats.length).filter(e => e.kind === "generation").map(e => [e.provider, e.model]);
        assertNativeCompactionOutcome(work, mode, result, outcome, sequence);
        assertNoBlockedNetwork(home);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });
  }
}

// Register native retry cases separately from the allowance-authority matrix.
function registerNativeFailoverCases(getPort) {
  for (const mode of ["v1", "v2"]) {
    for (const nativeRetry of [false, true]) it(`characterizes registered ${mode} Auto TPM failure with native retry ${nativeRetry ? "enabled" : "disabled"}`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-tpm-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-tpm-${mode}-work-`));
      try {
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/tpm-request-too-large", "fake-backup/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            allowanceCooldownScope: "provider", retryOnAllowanceExhausted: true, failover: false,
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
        };
        writeFixture({
          home, work, port: getPort(),
          models: [
            { id: "tpm-request-too-large", reasoning: false },
            { provider: "fake-backup", id: "healthy", reasoning: false },
          ],
          bifrost, retry: { enabled: nativeRetry, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } },
        });
        const before = await fakeStats(getPort());
        const observer = writeOutcomeObserver(work);
        const result = await runPi({
          home, work, extraExtensions: [observer.extension],
          messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"],
        });
        const after = await fakeStats(getPort());
        assert.equal(result.timedOut, false, result.stderr);
        assert.notEqual(result.code, 0, "the current registered extension cannot recover this rejection");
        const expectedAttempts = nativeRetry ? 2 : 1;
        assert.deepEqual(
          after.stats.slice(before.stats.length).filter((entry) => entry.kind === "generation")
            .map(({ provider, model }) => ({ provider, model })),
          Array.from({ length: expectedAttempts }, () => ({ provider: "fake", model: "tpm-request-too-large" })),
          "native retry remains sticky on A; no alternate request under the existing allowance-only policy",
        );
        assert.match(result.stderr, /Request too large.*TPM.*Limit 60000, Requested 74499/i);
        const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
        assert.equal(outcome.userCount, 1, "the original user request is not re-enqueued");
        assert.deepEqual(
          outcome.assistants.map(({ provider, model, stopReason, contentLength }) => ({ provider, model, stopReason, contentLength })),
          Array.from({ length: expectedAttempts }, () => ({ provider: "fake", model: "tpm-request-too-large", stopReason: "error", contentLength: 0 })),
        );
        if (nativeRetry) assert.ok(outcome.contextEdits.some(edit => edit.targetId === outcome.assistants[0].id && edit.isNull), "Pi omits the exact first failed assistant before native retry");
        if (mode === "v2") {
          const durable = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
          const receipts = Object.values(durable.dispatches);
          assert.equal(receipts.length, 1, "same-model host retries share one receipt");
          assert.equal(receipts[0].settledKind, "failure");
          assert.deepEqual(receipts[0].scopes.map(scope => scope.modelKey), ["fake/tpm-request-too-large"]);
          assert.ok(Object.values(durable.scopes).every(scope => scope.lease === undefined), "no trial remains owned");
        }
        assertNoBlockedNetwork(home);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    for (const pool of ["alternate", "exhausted", "three"]) it(`registered ${mode} native failover: ${pool}`, async () => {
      const home = mkdtempSync(join(tmpdir(), "bifrost-native-failover-home-"));
      const work = mkdtempSync(join(tmpdir(), "bifrost-native-failover-work-"));
      try {
        const models = [{ id: "tpm-request-too-large", reasoning: false }];
        if (pool === "three") models.push({ provider: "fake-middle", id: "fail", reasoning: false });
        if (pool !== "exhausted") models.push({ provider: "fake-backup", id: "healthy", reasoning: false });
        const config = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: models.map(m => `${m.provider ?? "fake"}/${m.id}`) },
          reliability: { enabled: true, failureThreshold: 3, failover: true, ...(mode === "v2" ? { stateVersion: 2 } : {}) },
        };
        writeFixture({ home, work, port: getPort(), bifrost: config, models,
          retry: { enabled: true, maxRetries: pool === "three" ? 2 : 1, baseDelayMs: 1, provider: { maxRetries: 0 } } });
        const before = await fakeStats(getPort());
        const observer = writeOutcomeObserver(work);
        const result = await runPi({ home, work, extraExtensions: [observer.extension],
          messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
        const after = await fakeStats(getPort());
        assert.equal(result.timedOut, false, result.stderr);
        assert.equal(result.code === 0, pool !== "exhausted", result.stderr);
        const expected = models.map(m => [m.provider ?? "fake", m.id]);
        assert.deepEqual(after.stats.slice(before.stats.length).filter(e => e.kind === "generation").map(e => [e.provider, e.model]), expected);
        const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
        assert.equal(outcome.userCount, 1);
        const physical = outcome.assistants.filter(e => expected.some(([provider, model]) => e.provider === provider && e.model === model));
        assert.deepEqual(physical.map(e => [e.provider, e.model, e.stopReason]), expected.map(([provider, model]) => [provider, model, model === "healthy" ? "stop" : "error"]));
        assert.equal(outcome.assistants[0].contentLength, 0);
        for (const attempt of physical.slice(0, -1)) {
          assert.equal(outcome.contextEdits.filter(e => e.targetId === attempt.id && e.isNull).length, 1,
            "each retried physical failure must have exactly one matching null omission");
        }
        if (pool === "exhausted") assert.ok(outcome.contextEdits.some(e => e.targetId === physical[0].id && e.isNull));
        if (mode === "v2") {
          const durable = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
          const receipts = Object.values(durable.dispatches);
          assert.deepEqual(receipts.map(r => [r.scopes[0].modelKey, r.settledKind]),
            expected.map(([provider, model]) => [`${provider}/${model}`, model === "healthy" ? "success" : "failure"]));
          assert.equal(new Set(receipts.map(r => r.outcomeId)).size, expected.length);
          assert.ok(Object.values(durable.scopes).every(s => s.lease === undefined));
        } else {
          const durable = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability.json"), "utf8"));
          assert.equal(durable.models["fake/tpm-request-too-large"].failures.length, 1);
          assert.equal(durable.models["fake/tpm-request-too-large"].openUntil, undefined);
        }
        assertNoBlockedNetwork(home);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

  }
}

function pressureRetryFixture(mode, kind) {
  const native = kind === "native";
  const baseline = "fake-backup/healthy";
  const failure = { native: "tpm-request-too-large", allowance: "usage-exhausted", failed: "fail" }[kind];
  const relief = `fake/${failure}`;
  const unused = "fake-middle/healthy";
  const now = Date.now();
  const prompt = "exercise pressure retry";
  return {
    prompt, baseline, failure, relief,
    models: [{ provider: "fake-backup", id: "healthy", reasoning: false }, { id: failure, reasoning: false },
      { provider: "fake-middle", id: "healthy", reasoning: false }],
    retry: { enabled: native, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } },
    bifrost: {
      schemaVersion: 2, enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
      models: { quick: [baseline, relief, unused] }, rules: [{ pattern: `^${prompt}$`, model: "quick" }],
      reliability: { enabled: true, failureThreshold: 3, failover: native, retryOnAllowanceExhausted: !native,
        ...(mode === "v2" ? { stateVersion: 2 } : {}) },
      economics: {
        mode: "policy", scopes: { premium: { kind: "model", model: baseline } }, admission: [],
        sources: [{ id: "declared", scopeRef: "premium", authority: "declared" }],
        dimout: { tiers: { quick: { scopeRef: "premium", windowId: "week", alternatives: [relief, unused] } } },
        observations: [{ sourceId: "declared", scopeRef: "premium", billing: "subscription", observedAt: now - 1, expiresAt: now + 60_000,
          revision: 1, windows: [{ id: "week", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.2 }] }],
      },
    },
  };
}

function assertPressureRetrySettlement(work, config, mode) {
  if (mode === "v1") {
    const durable = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability.json"), "utf8"));
    assert.equal(durable.models[config.relief].failures.length, 1);
    assert.ok(Object.values(durable.models).every((record) => !record.trialActive));
    return;
  }
  const durable = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
  const receipts = Object.values(durable.dispatches);
  assert.deepEqual(receipts.map((r) => [r.scopes[0].modelKey, r.settledKind]), [[config.relief, "failure"], [config.baseline, "success"]]);
  assert.equal(new Set(receipts.map((r) => r.outcomeId)).size, 2);
  assert.ok(Object.values(durable.scopes).every((scope) => scope.lease === undefined));
}

async function assertPressureRetryBypass(server, mode, kind) {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-pressure-retry-"));
  const home = join(scratch, "home"), work = join(scratch, "work");
  const config = pressureRetryFixture(mode, kind);
  try {
    writeFixture({ ...config, home, work, port: server.port });
    const before = await fakeStats(server.port);
    const observer = writeOutcomeObserver(work);
    const result = await runPi({ home, work, extraExtensions: [observer.extension],
      messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), config.prompt] });
    assert.equal(result.timedOut, false, result.stderr);
    assert.equal(result.code, 0, result.stderr);
    const after = await fakeStats(server.port);
    assert.deepEqual(after.stats.slice(before.stats.length).filter((entry) => entry.kind === "generation")
      .map(({ provider, model }) => `${provider}/${model}`), [config.relief, config.baseline],
    `${kind} retry must select the baseline alternate, not the remaining pressure-only relief`);
    const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
    assert.equal(outcome.userCount, 1, "no replay of the original user request");
    const [failed] = outcome.assistants;
    assert.equal(failed.contentLength, 0);
    assert.ok(outcome.contextEdits.some((entry) => entry.targetId === failed.id && entry.isNull));
    assertPressureRetrySettlement(work, config, mode);
    assertNoBlockedNetwork(home);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const DIMOUT_FOLLOWUP = "follow up without pressure";

async function assertFailedDimoutDoesNotAnchor(server, mode) {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-pressure-failed-affinity-"));
  const home = join(scratch, "home"), work = join(scratch, "work");
  const config = pressureRetryFixture(mode, "failed");
  config.bifrost.reliability.retryOnAllowanceExhausted = false;
  config.retry.enabled = false;
  config.bifrost.reliability.failover = false;
  config.bifrost.models.unpressured = [config.baseline, config.relief];
  config.bifrost.rules.push({ pattern: `^${DIMOUT_FOLLOWUP}$`, model: "unpressured" });
  let rpc;
  try {
    writeFixture({ ...config, home, work, port: server.port });
    const before = await fakeStats(server.port);
    rpc = startRpc({ fixture: { home, work }, server, model: "bifrost/auto", approve: true });
    if (mode === "v2") assert.equal((await rpc.prompt("/bifrost reliability migrate --fresh")).response.data.disposition, "handled");
    await rpc.userTurn(config.prompt);
    const afterFailure = await fakeStats(server.port);
    assert.deepEqual(afterFailure.stats.slice(before.stats.length).map(({ provider, model }) => `${provider}/${model}`), [config.relief]);
    const preview = await rpc.prompt(`/bifrost preview --offline --trace --json ${DIMOUT_FOLLOWUP}`, { expectedStderr: "[bifrost-json] " });
    assert.match(preview.stderr, /"model":"fake\/fail","status":"eligible"/, "the failed relief must still be eligible or no-promotion would be vacuous");
    await assertDimoutAffinityAfterSuccess({ rpc, server, model: "bifrost/auto", expectedModel: config.baseline,
      previousAttempts: afterFailure.stats.length });
    assertPressureRetrySettlement(work, config, mode);
  } finally {
    const stopped = await rpc?.close();
    rmSync(scratch, { recursive: true, force: true });
    assertFixtureRpcClosed(stopped, rpc);
  }
}

function assertFixtureRpcClosed(stopped, rpc) {
  if (!stopped) return;
  assert.equal(stopped.groupGone, true);
  assert.equal(stopped.code, 0, rpc.stderr);
  assert.equal(stopped.violations, "", "Pi attempted a non-fixture connection");
}

async function assertDimoutAffinityAfterSuccess({ rpc, server, model, expectedModel, previousAttempts }) {
  if (model !== "bifrost/auto") return;
  const turn = await rpc.userTurn(DIMOUT_FOLLOWUP);
  assert.equal(turn.response.data.disposition, "started", turn.stderr);
  const { stats } = await fakeStats(server.port);
  assert.deepEqual(stats.slice(previousAttempts).map(({ provider, model: id, completed }) => [`${provider}/${id}`, completed]),
    [[expectedModel, true]], "only successful Auto dispatch can establish the relief anchor for an unpressured turn");
}

async function assertDimoutProviderDispatch({ server, model, stateVersion, enabled, mode = "policy", bypass = false }) {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-dimout-dispatch-"));
  const home = join(scratch, "home");
  const work = join(scratch, "work");
  let rpc;
  try {
    const now = Date.now();
    const prompt = "exercise the dimout dispatch fixture";
    const baseline = "fake/dimout-premium";
    const relief = "fake-backup/dimout-standard";
    writeFixture({
      home, work, port: server.port,
      models: [
        { id: "dimout-fallback", reasoning: false },
        { id: "dimout-premium", reasoning: false },
        { provider: "fake-backup", id: "dimout-unlisted", reasoning: false },
        { provider: "fake-backup", id: "dimout-standard", reasoning: false },
      ],
      bifrost: {
        schemaVersion: 2, enabled: true, default: "general", strategy: "first", classifier: { enabled: false },
        // A missed rule or an unlisted outside-scope choice must produce a different dispatch.
        models: { general: ["fake/dimout-fallback"], routine: [baseline, "fake-backup/dimout-unlisted", relief], unpressured: [baseline, relief] },
        rules: [{ pattern: `^${prompt}$`, model: "routine" }, { pattern: `^${DIMOUT_FOLLOWUP}$`, model: "unpressured" }],
        reliability: { enabled: true, stateVersion, retryOnAllowanceExhausted: false },
        economics: {
          mode,
          scopes: { premium: { kind: "model", model: baseline } },
          sources: [{ id: "declared", scopeRef: "premium", authority: "declared" }],
          admission: [],
          dimout: { enabled, tiers: { routine: { scopeRef: "premium", windowId: "weekly", alternatives: [relief] } } },
          observations: [{
            sourceId: "declared", scopeRef: "premium", billing: "subscription", observedAt: now - 1,
            expiresAt: now + 300_000, revision: 1,
            windows: [{ id: "weekly", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.2 }],
          }],
        },
      },
    });
    const before = await fakeStats(server.port);
    rpc = startRpc({ fixture: { home, work }, server, model, approve: true });
    if (stateVersion === 2) {
      const migration = await rpc.prompt("/bifrost reliability migrate --fresh");
      assert.equal(migration.response.data.disposition, "handled");
    }
    const turn = await rpc.userTurn(bypass ? `routine ${prompt}` : prompt);
    assert.equal(turn.response.data.disposition, "started", turn.stderr);
    const after = await fakeStats(server.port);
    const applied = enabled && mode === "policy" && !bypass;
    const expectedModel = applied ? relief : baseline;
    const promptDigest = createHash("sha256").update(prompt).digest("hex");
    const attempts = after.stats.slice(before.stats.length).map(({ kind, provider, model, userMessageDigest, completed }) =>
      [kind, `${provider}/${model}`, userMessageDigest, completed]);
    assert.deepEqual(attempts, [["generation", expectedModel, promptDigest, true]],
      "exactly one completed provider attempt for the classified prompt");
    const notices = turn.records
      .filter((record) => record.type === "extension_ui_request" && record.method === "notify")
      .map((record) => String(record.message ?? ""))
      .join("\n");
    if (applied) {
      assert.match(notices, /Dimout: selection pool limited to 1 eligible alternative/);
    } else {
      assert.doesNotMatch(notices, /Dimout:/);
    }
    if (stateVersion === 2) {
      const durable = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
      assert.deepEqual(Object.values(durable.dispatches).map((receipt) => [receipt.scopes[0].modelKey, receipt.settledKind]),
        [[expectedModel, "success"]]);
    }
    await assertDimoutAffinityAfterSuccess({ rpc, server, model, expectedModel, previousAttempts: after.stats.length });
  } finally {
    const stopped = await rpc?.close();
    if (stopped) assert.equal(stopped.groupGone, true, "Pi RPC process group must be gone before fixture cleanup");
    rmSync(scratch, { recursive: true, force: true });
    if (stopped) {
      assert.equal(stopped.code, 0, rpc.stderr);
      assert.equal(stopped.violations, "", "Pi attempted a non-fixture connection");
    }
  }
}

const DIMOUT_DISPATCH_ROUTES = [
  { route: "V1 physical", model: "fake/dimout-fallback", stateVersion: 1 },
  { route: "V1 Auto", model: "bifrost/auto", stateVersion: 1 },
  { route: "V2 Auto", model: "bifrost/auto", stateVersion: 2 },
];

function registerDimoutDispatchTests(getServer) {
  for (const { route, model, stateVersion } of DIMOUT_DISPATCH_ROUTES) {
    for (const enabled of [true, false]) {
      it(`Dimout dispatch in ${route} uses ${enabled ? "listed relief" : "baseline when disabled"} for a classified tier`, async () => {
        await assertDimoutProviderDispatch({ server: getServer(), model, stateVersion, enabled });
      });
    }
    it(`Dimout dispatch in ${route} keeps observe quiet`, async () => {
      await assertDimoutProviderDispatch({ server: getServer(), model, stateVersion, enabled: true, mode: "observe" });
    });
    it(`Dimout dispatch in ${route} keeps a forced-tier bypass quiet`, async () => {
      await assertDimoutProviderDispatch({ server: getServer(), model, stateVersion, enabled: true, bypass: true });
    });
  }
}

function registerDimoutLifecycleTests(getServer) {
  for (const mode of ["v1", "v2"]) {
    it(`Dimout failed relief does not anchor in ${mode}`, () => assertFailedDimoutDoesNotAnchor(getServer(), mode));
    for (const kind of ["native", "allowance"]) {
      it(`Dimout ${kind} retry bypass in ${mode}`, () => assertPressureRetryBypass(getServer(), mode, kind));
    }
  }
}

describe("pinned Pi reliability v2 Auto path", { timeout: 360_000, concurrency: 1 }, () => {
  let server;
  before(async () => { server = await startFakeServer(); fakePort = server.port; });
  after(async () => { if (server?.child) await stopChild(server.child); });

  registerDimoutDispatchTests(() => server);
  registerDimoutLifecycleTests(() => server);

  it("does not dispatch allowance alternate after abort at deterministic pre-settlement barrier", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-abort-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-abort-work-"));
    let child;
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted"], general: ["fake/healthy"] },
          reliability: { enabled: true, failureThreshold: 3, cooldownMinutes: 60 },
        },
      });
      const barrier = join(work, "allowance-settle-barrier");
      const release = join(work, "allowance-settle-release");
      const fixture = join(work, "allowance-settle-barrier.mjs");
      writeFileSync(fixture, `import { existsSync, writeFileSync } from "node:fs";\nimport { setTimeout as delay } from "node:timers/promises";\nexport default function(pi) { pi.on("agent_before_settle", async (_event, ctx) => { const failed = ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.model === "usage-exhausted" && entry.message.stopReason === "error"); if (!failed) return; writeFileSync(${JSON.stringify(barrier)}, "ready"); while (!existsSync(${JSON.stringify(release)})) await delay(5); }); }`);
      const env = {
        ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1",
        NODE_OPTIONS: `--require=${OUTBOUND_GUARD}`,
        BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${fakePort}`,
        BIFROST_TEST_NETWORK_VIOLATIONS: join(home, "test-network-violations.log"),
      };
      const observer = writeOutcomeObserver(work);
      const before = await fakeStats(server.port);
      child = spawn(PI, ["-e", fixture, "-e", EXTENSION, "-e", observer.extension, "--approve", "--mode", "rpc", "--no-session", "--no-tools", "--model", "bifrost/auto"], {
        cwd: work, env, stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.stdin.write(`${JSON.stringify({ id: "allowance-prompt", type: "prompt", message: "one request" })}\n`);
      const deadline = Date.now() + 30_000;
      while (!existsSync(barrier) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(existsSync(barrier), `pre-settlement barrier not reached: ${stderr}\n${JSON.stringify((await fakeStats(server.port)).stats.slice(before.stats.length))}\n${output}`);
      const fixtureFault = process.env.BIFROST_TEST_FAULT_RELEASE_BEFORE_ABORT === "1";
      if (fixtureFault) writeFileSync(release, "continue");
      else {
        await new Promise((resolve, reject) => child.stdin.write(
          `${JSON.stringify({ id: "allowance-abort", type: "abort" })}\n`,
          (error) => error ? reject(error) : resolve(),
        ));
        // The abort command is queued and flushed; release the barrier so Pi can handle it and finish its idle wait.
        writeFileSync(release, "continue");
        const abortDeadline = Date.now() + 10_000;
        const hasAbortAck = () => output.split("\n").some((line) => { try { const record = JSON.parse(line); return record.id === "allowance-abort" && record.type === "response"; } catch { return false; } });
        while (!hasAbortAck() && Date.now() < abortDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(hasAbortAck(), `Pi RPC did not acknowledge abort: ${stderr}`);
      }
      const settleDeadline = Date.now() + 30_000;
      const hasSettled = () => output.split("\n").some((line) => { try { return JSON.parse(line).type === "agent_settled"; } catch { return false; } });
      while (!hasSettled() && Date.now() < settleDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(hasSettled(), `Pi RPC did not settle: ${stderr}`);
      child.stdin.end();
      await waitForClose(child);
      const after = await fakeStats(server.port);
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1, `${stderr}\n${JSON.stringify(after.stats.slice(before.stats.length))}\n${output}`);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0, "abort at the settlement barrier must suppress alternate dispatch");
      assert.equal(output.split("\n").filter(Boolean).filter((line) => { try { return JSON.parse(line).type === "agent_settled"; } catch { return false; } }).length, 1,
        "the failed request settles once without user re-enqueue");
      const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
      assert.equal(outcome.userCount, 1, "aborting recovery must not enqueue the user request again");
      const failed = outcome.assistants.filter((entry) => entry.model === "usage-exhausted");
      assert.equal(failed.length, 1, "the allowance-failed model has exactly one assistant request");
      assert.equal(failed[0].stopReason, "error", "the single original request reaches allowance failure");
      assert.equal(failed[0].contentLength, 0, "the allowance failure is empty before abort");
      try { assert.equal(readFileSync(join(home, "test-network-violations.log"), "utf8"), ""); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    } finally {
      if (child && child.exitCode === null) await stopChild(child);
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("does not dispatch allowance alternate after manual model selection changes ownership generation", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-ownership-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-ownership-work-"));
    const prompt = "ownership boundary allowance request";
    let rpc;
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted"], general: ["fake/healthy"] },
          reliability: { enabled: true, failureThreshold: 3, cooldownMinutes: 60 },
        },
      });
      const observer = writeOutcomeObserver(work);
      const before = await fakeStats(server.port);
      rpc = startAllowanceBarrierRpc({ home, work, observer, userPrompt: prompt });
      await rpc.promptWrite;
      await rpc.waitForBarrier();
      if (process.env.BIFROST_TEST_FAULT_SKIP_OWNERSHIP_CHANGE !== "1") {
        await rpc.write({ id: "ownership-change", type: "set_model", provider: "fake", modelId: "healthy" });
        const selected = await rpc.waitForResponse("ownership-change");
        assert.equal(selected.success, true, JSON.stringify(selected));
      }
      rpc.releaseBarrier();
      await rpc.waitForSettled();
      await rpc.close();
      const after = await fakeStats(server.port);
      assertAllowanceBoundaryStopped({ before, after, outcomePath: observer.output, prompt });
      assertNoBlockedNetwork(home);
    } finally {
      if (rpc?.child.exitCode === null) await stopChild(rpc.child);
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("does not dispatch allowance alternate after intervening queued follow-up", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-queue-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-queue-work-"));
    const prompt = "queued boundary allowance request";
    const queuedPrompt = "general independent queued follow-up request";
    let rpc;
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted"], general: ["fake/healthy"] },
          reliability: { enabled: true, failureThreshold: 1, cooldownMinutes: 60 },
        },
      });
      const observer = writeOutcomeObserver(work);
      const before = await fakeStats(server.port);
      rpc = startAllowanceBarrierRpc({ home, work, observer, userPrompt: prompt });
      await rpc.promptWrite;
      await rpc.waitForBarrier();
      if (process.env.BIFROST_TEST_FAULT_SKIP_QUEUED_ACTIVITY !== "1") {
        await rpc.write({ id: "queued-follow-up", type: "follow_up", message: queuedPrompt });
        const queued = await rpc.waitForResponse("queued-follow-up");
        assert.equal(queued.success, true, JSON.stringify(queued));
        assert.equal(queued.data?.disposition, "queued", JSON.stringify(queued));
      }
      rpc.releaseBarrier();
      await rpc.waitForSettled();
      await rpc.close();
      const after = await fakeStats(server.port);
      assertAllowanceBoundaryStopped({ before, after, outcomePath: observer.output, prompt });
      assertNoBlockedNetwork(home);
    } finally {
      if (rpc?.child.exitCode === null) await stopChild(rpc.child);
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  for (const mode of ["v1", "v2"]) {
    for (const { name, quickModels, shouldRecover } of [
      {
        name: "eligible same-tier alternate",
        quickModels: ["fake-a/subscription-required", "fake-a/sibling", "fake-b/quick"],
        shouldRecover: true,
      },
      {
        name: "exhausted quick pool despite a general model",
        quickModels: ["fake-a/subscription-required", "fake-a/sibling"],
        shouldRecover: false,
      },
    ]) {
      it(`recovers a quick-prefixed subscription 403 once in ${mode} Auto only with ${name}`, async () => {
        const home = mkdtempSync(join(tmpdir(), `bifrost-subscription-prefix-${mode}-home-`));
        const work = mkdtempSync(join(tmpdir(), `bifrost-subscription-prefix-${mode}-work-`));
        try {
          const models = [
            { provider: "fake-a", id: "subscription-required", reasoning: false },
            { provider: "fake-a", id: "sibling", reasoning: false },
            { provider: "fake-b", id: "quick", reasoning: false },
            { provider: "fake-c", id: "general", reasoning: false },
          ];
          writeFixture({
            home,
            work,
            port: server.port,
            models,
            bifrost: {
              ...(mode === "v2" ? { schemaVersion: 2 } : {}),
              enabled: true,
              default: "quick",
              strategy: "first",
              categoryStrategies: { quick: "first", general: "first" },
              classifier: { enabled: false },
              models: { quick: quickModels, general: ["fake-c/general"] },
              reliability: {
                enabled: true,
                failureThreshold: 3,
                windowMinutes: 5,
                cooldownMinutes: 60,
                allowanceCooldownScope: "provider",
                ...(mode === "v2" ? { stateVersion: 2 } : {}),
              },
              debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
            },
          });
          const observer = writeOutcomeObserver(work);
          const before = await fakeStats(server.port);
          const result = await runPi({
            home,
            work,
            extraExtensions: [observer.extension],
            messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "quick summary"],
          });
          const after = await fakeStats(server.port);
          const delta = (model) => (after.attempts[model] ?? 0) - (before.attempts[model] ?? 0);

          assert.equal(result.timedOut, false, result.stderr);
          assert.equal(delta("subscription-required"), 1, result.stderr);
          assert.equal(delta("sibling"), 0, `${result.stderr}\nthe failed provider sibling is never retried`);
          assert.equal(delta("general"), 0, "the explicit quick prefix never widens to general");
          if (shouldRecover) {
            assert.equal(result.code, 0, result.stderr);
            assert.equal(delta("quick"), 1, "one eligible other-provider quick model is dispatched");
            assert.match(result.stderr, /Bifrost: billing was denied for fake-a\/subscription-required; retrying once with fake-b\/quick \(quick\)/);
            const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
            assert.equal(outcome.userCount, 1, "the failed request is not re-enqueued");
            assert.equal(outcome.assistants.length, 2, "there is one failed generation and one bounded alternate");
            const failed = outcome.assistants.find((entry) => entry.provider === "fake-a" && entry.model === "subscription-required");
            const succeeded = outcome.assistants.find((entry) => entry.provider === "fake-b" && entry.model === "quick" && entry.stopReason === "stop");
            assert.ok(failed, "the original provider denial remains in the transcript");
            assert.ok(succeeded, "the alternate succeeds on the same turn");
            assert.equal(failed.contentLength, 0, "recovery requires an empty failed response");
            assert.equal(outcome.users[0].id, failed.parentId, `the failed generation belongs to the original user boundary: ${JSON.stringify(outcome)}`);
            const ancestors = new Set();
            let currentId = succeeded.id;
            while (currentId && !ancestors.has(currentId)) {
              ancestors.add(currentId);
              currentId = outcome.entries.find((entry) => entry.id === currentId)?.parentId;
            }
            assert.ok(ancestors.has(outcome.users[0].id), `the alternate remains under the original user boundary: ${JSON.stringify(outcome)}`);
            assert.ok(outcome.contextEdits.some((entry) => entry.targetId === failed.id && entry.isNull),
              "Pi records a null projection edit for the empty failed response");
          } else {
            assert.notEqual(result.code, 0, result.stderr);
            assert.equal(delta("quick"), 0, "provider pause exhausts quick and recovery stops");
            assert.match(result.stderr, /billing was denied for fake-a\/subscription-required\. No eligible configured alternative is available for quick; no retry was sent/);
          }
        } finally {
          rmSync(home, { recursive: true, force: true });
          rmSync(work, { recursive: true, force: true });
        }
      });
    }
  }

  it("retains the successful Auto model across native turns while prefixes use the random strategy", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-affinity-auto-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-affinity-auto-work-"));
    const baselineHome = mkdtempSync(join(tmpdir(), "bifrost-affinity-baseline-home-"));
    const baselineWork = mkdtempSync(join(tmpdir(), "bifrost-affinity-baseline-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "allowed", reasoning: false }, { id: "alternate", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "random", classifier: { enabled: false },
          models: { quick: ["fake/allowed", "fake/alternate"] },
          reliability: { stateVersion: 1 },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        },
      });
      const rngExtension = join(work, "affinity-rng-extension.mjs");
      writeFileSync(rngExtension, `
        import { writeFileSync } from "node:fs";
        let inputIndex = 0;
        let active = false;
        let draws = 0;
        const records = [];
        const values = [0.05, 0.95, 0.95];
        Math.random = () => {
          if (active) draws += 1;
          return values[Math.min(inputIndex - 1, values.length - 1)] ?? 0.5;
        };
        export default function(pi) {
          pi.on("before_agent_start", () => {
            inputIndex += 1;
            draws = 0;
            active = true;
          });
          pi.on("turn_end", () => {
            if (active) {
              records.push({ input: inputIndex, draws });
              active = false;
            }
          });
          pi.on("session_shutdown", () => {
            if (active) records.push({ input: inputIndex, draws });
            writeFileSync("affinity-rng-records.json", JSON.stringify(records));
          });
        }
      `);

      const before = await fakeStats(server.port);
      const result = await runPi({
        home,
        work,
        extraExtensions: [rngExtension],
        messages: ["first same-tier turn", "second same-tier turn", "quick explicit tier turn"],
      });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false, "pinned Pi must finish within the bounded test window");
      assert.equal(result.code, 0, result.stderr);

      const attempts = Object.fromEntries(Object.entries(after.attempts)
        .map(([model, count]) => [model, count - (before.attempts[model] ?? 0)])
        .filter(([, count]) => count !== 0));
      assert.deepEqual(attempts, { allowed: 2, alternate: 1 }, "three user turns generate exactly three fake-provider requests, with no classifier calls");
      assert.match(result.stderr, /Bifrost auto: quick → fake\/allowed/);
      assert.match(result.stderr, /Bifrost auto: quick → fake\/alternate/);

      const debug = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8")
        .split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const decisions = debug.filter((entry) => entry.event === "route_decision").map((entry) => entry.decision);
      assert.equal(decisions.length, 3, "one route decision per native user turn");
      assert.deepEqual(decisions.slice(0, 2).map((decision) => decision.affinity.strategyWinner), ["fake/allowed", "fake/alternate"],
        "the controlled random strategy alternates its base winner across the automatic turns");
      assert.deepEqual(decisions.map((decision) => decision.selected), ["fake/allowed", "fake/allowed", "fake/alternate"],
        "the second automatic turn retains its proven anchor; the explicit prefix uses the strategy winner");
      assert.equal(decisions[1].affinity.selection, "retained_anchor");
      assert.equal(decisions[2].selectedStrategy, "random");
      assert.equal(decisions[2].affinity.selection, "not_applicable", "an explicit prefix bypasses retention policy");

      const rngRecords = JSON.parse(readFileSync(join(work, "affinity-rng-records.json"), "utf8"));
      assert.equal(rngRecords.length, 3);

      writeFixture({
        home: baselineHome, work: baselineWork, port: server.port,
        models: [{ id: "allowed", reasoning: false }, { id: "alternate", reasoning: false }],
        bifrost: {
          schemaVersion: 2,
          enabled: true, default: "quick", strategy: "random", classifier: { enabled: false },
          models: { quick: ["fake/allowed", "fake/alternate"] },
          affinity: { mode: "off" },
          reliability: { stateVersion: 1 },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        },
      });
      const baselineRngExtension = join(baselineWork, "affinity-rng-extension.mjs");
      writeFileSync(baselineRngExtension, readFileSync(rngExtension, "utf8"));
      const baselineBefore = await fakeStats(server.port);
      const baseline = await runPi({
        home: baselineHome,
        work: baselineWork,
        extraExtensions: [baselineRngExtension],
        messages: ["first same-tier turn", "second same-tier turn", "quick explicit tier turn"],
      });
      const baselineAfter = await fakeStats(server.port);
      assert.equal(baseline.timedOut, false, "baseline Pi must finish within the bounded test window");
      assert.equal(baseline.code, 0, baseline.stderr);
      assert.deepEqual(
        Object.fromEntries(Object.entries(baselineAfter.attempts)
          .map(([model, count]) => [model, count - (baselineBefore.attempts[model] ?? 0)])
          .filter(([, count]) => count !== 0)),
        { allowed: 1, alternate: 2 },
        "the explicit-off baseline also makes exactly one provider request per turn",
      );
      const baselineDebug = readFileSync(join(baselineWork, ".pi", "bifrost-debug.jsonl"), "utf8")
        .split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const baselineDecisions = baselineDebug.filter((entry) => entry.event === "route_decision").map((entry) => entry.decision);
      assert.deepEqual(baselineDecisions.map((decision) => decision.selected), ["fake/allowed", "fake/alternate", "fake/alternate"]);
      const baselineRngRecords = JSON.parse(readFileSync(join(baselineWork, "affinity-rng-records.json"), "utf8"));
      assert.deepEqual(rngRecords.map((record) => record.draws), baselineRngRecords.map((record) => record.draws),
        "Auto retention performs zero extra random draws compared with the configured off baseline");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      rmSync(baselineHome, { recursive: true, force: true });
      rmSync(baselineWork, { recursive: true, force: true });
    }
  });

  registerNativeFailoverCases(() => server.port);
  registerNativePolicyCases(() => server.port);
  registerNativeCompactionCases(() => server.port);
  registerNativeSettlementFailureCases(() => server.port);

  // The threshold is deliberately greater than one: an immediate pause or
  // replay cannot be explained away as ordinary circuit accounting.
  for (const mode of ["v1", "v2"]) {
    for (const model of ["authority-500-quota", "authority-503-quota", "authority-500-rate-code", "authority-503-rate-code", "authority-500-ambiguous"]) {
      for (const scope of ["model", "provider"]) {
        it(`keeps ${model} an ordinary failure in ${mode} Auto (${scope} scope)`, async () => {
          const home = mkdtempSync(join(tmpdir(), "bifrost-authority-home-"));
          const work = mkdtempSync(join(tmpdir(), "bifrost-authority-work-"));
          try {
            const failedKey = `fake/${model}`;
            writeFixture({
              home, work, port: server.port,
              models: [{ id: model, reasoning: false }, { provider: "fake-backup", id: "healthy", reasoning: false }],
              bifrost: {
                ...(mode === "v2" ? { schemaVersion: 2 } : {}),
                enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
                models: { quick: [failedKey, "fake-backup/healthy"] },
                reliability: {
                  enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 1,
                  cooldownOnAllowanceExhausted: true, allowanceCooldownScope: scope, retryOnAllowanceExhausted: true,
                  ...(mode === "v2" ? { stateVersion: 2, observations: { enabled: true } } : {}),
                },
              },
              retry: { enabled: false, provider: { maxRetries: 0 } },
            });
            const observer = writeOutcomeObserver(work);
            const before = await fakeStats(server.port);
            const result = await runPi({ home, work, extraExtensions: [observer.extension],
              messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
            const after = await fakeStats(server.port);
            assert.equal(result.timedOut, false, result.stderr);
            const generation = after.stats.slice(before.stats.length).filter(entry => entry.kind === "generation");
            const stateFile = mode === "v2" ? "bifrost-reliability-v2.json" : "bifrost-reliability.json";
            const state = JSON.parse(readFileSync(join(work, ".pi", stateFile), "utf8"));
            const record = mode === "v2" ? state.scopes[`model:${failedKey.length}:${failedKey}`] : state.models[failedKey];
            const providerFile = join(work, ".pi", "bifrost-provider-reliability.json");
            const providerState = existsSync(providerFile) ? JSON.parse(readFileSync(providerFile, "utf8")) : { scopes: {} };
            const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
            assertNoBlockedNetwork(home);
            // Recovery-authorization evidence is checked first: a fault must
            // fail on an unauthorized alternate or context edit, not only on
            // an earlier circuit state change.
            assert.deepEqual(generation.map(entry => [entry.provider, entry.model]), [["fake", model]],
              "neither allowance opt-in nor diagnostic quota prose authorizes another generation");
            assert.equal(outcome.userCount, 1, "the original user message is not re-enqueued");
            assert.equal(outcome.assistants.length, 1, "no allowance continuation or alternate response");
            assert.equal(outcome.assistants[0].contentLength, 0);
            assert.equal(outcome.contextEdits.length, 0);
            assert.doesNotMatch(result.stderr, /paused until|retrying once with/);
            assert.equal(record?.failures.length, 1, "one ordinary model failure must be accounted");
            assert.equal(record.openUntil, undefined, "diagnostic prose cannot open the model circuit below threshold");
            assert.ok(Object.values(providerState.scopes).every(entry => entry.openUntil === undefined),
              "a server error must not immediately pause a provider");
            assert.notEqual(result.code, 0, "the initial server rejection remains terminal");
          } finally {
            rmSync(home, { recursive: true, force: true });
            rmSync(work, { recursive: true, force: true });
          }
        });
      }
    }
  }

  // The same server-error fixtures must still count as ordinary failures and
  // open the circuit at the configured threshold; only allowance intent acts earlier.
  for (const mode of ["v1", "v2"]) {
    for (const model of ["authority-500-quota", "authority-503-quota", "authority-500-rate-code", "authority-503-rate-code", "authority-500-ambiguous"]) {
      it(`opens an ordinary ${model} circuit at threshold 3 in ${mode} Auto`, async () => {
        const home = mkdtempSync(join(tmpdir(), "bifrost-authority-threshold-home-"));
        const work = mkdtempSync(join(tmpdir(), "bifrost-authority-threshold-work-"));
        try {
          const failedKey = `fake/${model}`;
          writeFixture({
            home, work, port: server.port,
            models: [{ id: model, reasoning: false }, { provider: "fake-backup", id: "healthy", reasoning: false }],
            bifrost: {
              ...(mode === "v2" ? { schemaVersion: 2 } : {}),
              enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
              models: { quick: [failedKey, "fake-backup/healthy"] },
              reliability: {
                enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 1,
                cooldownOnAllowanceExhausted: true, allowanceCooldownScope: "model", retryOnAllowanceExhausted: true,
                ...(mode === "v2" ? { stateVersion: 2, observations: { enabled: true } } : {}),
              },
            },
            retry: { enabled: false, provider: { maxRetries: 0 } },
          });
          const observer = writeOutcomeObserver(work);
          const before = await fakeStats(server.port);
          const result = await runPi({ home, work, extraExtensions: [observer.extension],
            messages: [
              ...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []),
              "first ordinary failure", "second ordinary failure", "third ordinary failure",
            ] });
          const after = await fakeStats(server.port);
          assert.equal(result.timedOut, false, result.stderr);
          const generation = after.stats.slice(before.stats.length).filter(entry => entry.kind === "generation");
          assert.deepEqual(generation.map(entry => [entry.provider, entry.model]),
            Array.from({ length: 3 }, () => ["fake", model]),
            "each failure is one ordinary generation, never an allowance replay");
          const stateFile = mode === "v2" ? "bifrost-reliability-v2.json" : "bifrost-reliability.json";
          const state = JSON.parse(readFileSync(join(work, ".pi", stateFile), "utf8"));
          const record = mode === "v2" ? state.scopes[`model:${failedKey.length}:${failedKey}`] : state.models[failedKey];
          assert.equal(record?.failures.length, 3, "all three failures are accounted in the ordinary circuit");
          assert.ok(record.openUntil > Date.now(), "the third failure opens the circuit at threshold 3");
          const providerFile = join(work, ".pi", "bifrost-provider-reliability.json");
          const providerState = existsSync(providerFile) ? JSON.parse(readFileSync(providerFile, "utf8")) : { scopes: {} };
          assert.ok(Object.values(providerState.scopes).every(entry => entry.openUntil === undefined),
            "no provider allowance pause at any point");
          const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
          assert.equal(outcome.userCount, 3, "each user message is sent once and never re-enqueued");
          assert.equal(outcome.assistants.length, 3);
          assert.ok(outcome.assistants.every(entry => entry.contentLength === 0));
          assert.equal(outcome.contextEdits.length, 0, "no allowance replay context edit");
          assert.doesNotMatch(result.stderr, /paused until|retrying once with/);
        } finally {
          rmSync(home, { recursive: true, force: true });
          rmSync(work, { recursive: true, force: true });
        }
      });
    }
  }

  for (const mode of ["v1", "v2"]) {
    it(`retries one zero-effect allowance failure with a configured alternate in ${mode} Auto`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-allowance-retry-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-allowance-retry-${mode}-work-`));
      try {
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" }, classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        };
        writeFixture({
          home, work, port: server.port,
          models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
          bifrost,
        });
        const before = await fakeStats(server.port);
        const userPrompt = "respond with one word";
        const observer = writeOutcomeObserver(work);
        const result = await runPi({ home, work, extraExtensions: [observer.extension], messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), userPrompt] });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false, result.stderr);
        assert.equal(result.code, 0, result.stderr);
        assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1, result.stderr);
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
          `${result.stderr}\n${readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8")}`);
        assert.match(result.stderr, /usage limit reached for fake\/usage-exhausted; retrying once with fake\/healthy/);
        assert.match(result.stderr, /Bifrost auto: quick → fake\/healthy \(allowance recovery/);
        const trace = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8");
        assert.match(trace, /"event":"allowance_retry_prepared"/);
        assert.match(trace, /"event":"allowance_retry_consumed"/);
        assert.equal(trace.includes("respond with one word"), false, "debug trace must not retain prompt text");
        const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
        assert.equal(outcome.userCount, 1, "the failed user request is never re-enqueued");
        const failed = outcome.assistants.filter((entry) => entry.provider === "fake" && entry.model === "usage-exhausted");
        const succeeded = outcome.assistants.filter((entry) => entry.provider === "fake" && entry.model === "healthy" && entry.stopReason === "stop");
        assert.equal(failed.length, 1, "the empty failed assistant remains in the raw transcript");
        assert.equal(failed[0].contentLength, 0);
        assert.equal(succeeded.length, 1, "the alternate result is attached to the same user turn");
        assert.ok(outcome.contextEdits.some((entry) => entry.targetId === failed[0].id && entry.isNull),
          "Pi records the exact null omission for the failed response projection");
        if (mode === "v2") {
          const state = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
          const receipts = Object.values(state.dispatches);
          assert.equal(receipts.length, 2, "failed and alternate generations own distinct receipts");
          assert.equal(new Set(receipts.map((receipt) => receipt.dispatchId)).size, 2);
          assert.deepEqual(receipts.map((receipt) => receipt.settledKind).sort(), ["failure", "success"]);
          assert.ok(receipts.every((receipt) => receipt.settledAt && receipt.scopes.every((scope) => !scope.leaseId)),
            "both receipts settle and release all owned leases");
          assert.ok(state.scopes["model:20:fake/usage-exhausted"]?.openUntil, "the failed model remains cooled");
          assert.equal(state.scopes["model:12:fake/healthy"]?.failures.length, 0,
            "the successful alternate has no failure evidence");
          assert.ok(Object.values(state.scopes).every((scope) => scope.lease === undefined), "no circuit lease remains wedged");
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    if (mode === "v2") {
      it("keeps the failed response's exact null context-edit lineage before Auto recovery", async () => {
        const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-lineage-home-"));
        const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-lineage-work-"));
        try {
          writeFixture({
            home, work, port: server.port,
            models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
            bifrost: {
              schemaVersion: 2, enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" },
              classifier: { enabled: false }, models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
              reliability: { enabled: true, stateVersion: 2, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60 },
            },
          });
          const observer = writeOutcomeObserver(work);
          const before = await fakeStats(server.port);
          const result = await runPi({
            home, work, extraExtensions: [observer.extension],
            messages: ["/bifrost reliability migrate --fresh", "lineage fixture"],
          });
          const after = await fakeStats(server.port);
          assert.equal(result.code, 0, result.stderr);
          assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1, result.stderr);
          assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
            "the proven empty failure dispatches exactly one alternate");
          const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
          assert.equal(outcome.userCount, 1, "recovery must retain one original user boundary");
          const failed = outcome.assistants.filter((entry) => entry.provider === "fake" && entry.model === "usage-exhausted");
          assert.equal(failed.length, 1, "the failed response must be unique");
          assert.equal(failed[0].stopReason, "error", "the unique failed response must remain an error");
          assert.equal(failed[0].contentLength, 0, "recovery requires an empty failed response");
          const recovered = outcome.assistants.filter((entry) => entry.provider === "fake" && entry.model === "healthy");
          assert.equal(recovered.length, 1, "the recovered response must be unique");
          assert.equal(recovered[0].stopReason, "stop", "the unique recovered response must succeed");
          const [failedEntry] = failed;
          const [succeeded] = recovered;
          assert.equal(failedEntry.parentId, outcome.users[0]?.id, "the failed entry stays on the sole user boundary");
          const failedIndex = outcome.entries.findIndex((entry) => entry.id === failedEntry.id);
          const succeededIndex = outcome.entries.findIndex((entry) => entry.id === succeeded.id);
          assert.ok(failedIndex >= 0 && succeededIndex > failedIndex, JSON.stringify(outcome));
          assert.deepEqual(outcome.entries.slice(failedIndex + 1, succeededIndex).map((entry) => ({
            type: entry.type, targetId: entry.targetId,
          })), [{ type: "context_edit", targetId: failedEntry.id }],
          "Pi must place exactly the failed response's null projection edit before the recovered result");
          assert.deepEqual(outcome.contextEdits.filter((entry) => entry.targetId === failedEntry.id), [{
            targetId: failedEntry.id, isNull: true,
          }], "the recovery lineage contains one exact null edit for the failed response");
        } finally {
          rmSync(home, { recursive: true, force: true });
          rmSync(work, { recursive: true, force: true });
        }
      });
    }

    it(`does not retry an allowance failure when ${mode} Auto recovery is disabled`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-allowance-off-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-allowance-off-${mode}-work-`));
      try {
      const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" }, classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            retryOnAllowanceExhausted: false,
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
        };
        writeFixture({ home, work, port: server.port,
          models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }], bifrost });
        const before = await fakeStats(server.port);
        const observer = writeOutcomeObserver(work);
        const result = await runPi({ home, work, extraExtensions: [observer.extension], messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
        const after = await fakeStats(server.port);
        assert.notEqual(result.code, 0, "the usage-limited provider ends the turn when automatic recovery is disabled");
        assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1);
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0);
        assert.match(result.stderr, /Terminal allowance retry is off\. No terminal allowance retry was sent\./);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    it(`explains when ${mode} Auto has no configured allowance alternative`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-allowance-noalt-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-allowance-noalt-${mode}-work-`));
      try {
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" }, classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
        };
        writeFixture({ home, work, port: server.port,
          models: [{ id: "usage-exhausted", reasoning: false }], bifrost });
        const before = await fakeStats(server.port);
        const result = await runPi({ home, work, messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
        const after = await fakeStats(server.port);
        assert.notEqual(result.code, 0, "the usage-limited provider ends the turn when no alternative is configured");
        assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1);
        assert.equal((result.stderr.match(/No eligible configured alternative/g) ?? []).length, 1);
        assert.match(result.stderr, /Run \/bifrost inspect before resubmitting/);
        assert.match(result.stderr, /no retry was sent/);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    it(`stops after the single alternate allowance attempt in ${mode} Auto`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-allowance-once-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-allowance-once-${mode}-work-`));
      try {
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" }, classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted", "fake/usage-exhausted-alternate", "fake/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
        };
        writeFixture({ home, work, port: server.port,
          models: ["usage-exhausted", "usage-exhausted-alternate", "healthy"].map((id) => ({ id, reasoning: false })), bifrost });
        const before = await fakeStats(server.port);
        const result = await runPi({ home, work, messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false);
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0,
          "Bifrost must stop after one alternate, without trying a third model");
        assert.notEqual(result.code, 0, "the alternate also returns an explicit usage limit");
        assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1);
        assert.equal((after.attempts["usage-exhausted-alternate"] ?? 0) - (before.attempts["usage-exhausted-alternate"] ?? 0), 1,
          "the single configured alternate must receive exactly one generation");
        assert.match(result.stderr, /retrying once with fake\/usage-exhausted-alternate/);
        assert.doesNotMatch(result.stderr, /retrying once with fake\/healthy/);
        assert.match(result.stderr, /The alternate also returned a usage limit\. Automatic retry limit reached\./);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    it(`allows one Bifrost alternate after Pi's empty native retry in ${mode} Auto`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-allowance-host-retry-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-allowance-host-retry-${mode}-work-`));
      try {
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" }, classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60, failover: false,
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
        };
        writeFixture({ home, work, port: server.port,
          models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }], bifrost,
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } } });
        const before = await fakeStats(server.port);
        const observer = writeOutcomeObserver(work);
        const result = await runPi({ home, work, extraExtensions: [observer.extension], messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false);
        assert.equal(result.code, 0, result.stderr);
        assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 2,
          "Pi makes its one host-owned retry before Bifrost considers the boundary");
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
          "Bifrost may make one alternate attempt after two proven empty errors from the same model");
        assert.match(result.stderr, /retrying once with fake\/healthy/);
        const outcome = JSON.parse(readFileSync(observer.output, "utf8"));
        assert.equal(outcome.userCount, 1, "Pi's two native retries and Bifrost recovery stay inside one original user boundary");
        const failed = outcome.assistants.filter((entry) => entry.provider === "fake" && entry.model === "usage-exhausted");
        assert.equal(failed.length, 2);
        assert.ok(failed.every((entry) => entry.contentLength === 0 && entry.stopReason === "error"));
        assert.ok(failed.every((entry) => outcome.contextEdits.some((edit) => edit.targetId === entry.id && edit.isNull)),
          "Pi's exact null context edits omit both empty native failures");
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    it(`cools only an explicitly exhausted model before the next fresh ${mode} Auto turn`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-allowance-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-allowance-${mode}-work-`));
      try {
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          categoryStrategies: { quick: "first" },
          models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            retryOnAllowanceExhausted: false,
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        };
        writeFixture({
          home, work, port: server.port,
          models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
          bifrost,
        });
        const before = await fakeStats(server.port);
        const messages = ["first request gets an explicit usage limit", "fresh follow-up request"];
        const result = await runPi({ home, work, messages: mode === "v2" ? ["/bifrost reliability migrate --fresh", ...messages] : messages });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false, "pinned Pi must finish within the bounded test window");
        assert.equal(result.code, 0, result.stderr);
        assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1,
          "the failed prompt is sent once and never replayed");
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
          "the next fresh user turn selects the other configured eligible model");
        assert.match(result.stderr, /Bifrost auto: quick → fake\/usage-exhausted/);
        assert.match(result.stderr, /returned a billing or usage limit\.\s+fake\/usage-exhausted paused until/);
        assert.match(result.stderr, /Terminal allowance retry is off\. No terminal allowance retry was sent\./);
        assert.match(result.stderr, /Bifrost auto: quick → fake\/healthy/);

        const statePath = mode === "v2" ? ".pi/bifrost-reliability-v2.json" : ".pi/bifrost-reliability.json";
        const state = JSON.parse(readFileSync(join(work, statePath), "utf8"));
        const record = mode === "v2" ? state.scopes["model:20:fake/usage-exhausted"] : state.models["fake/usage-exhausted"];
        assert.ok(record.openUntil > Date.now() + 59 * 60_000, "default cooldown remains active for the next turn");
        assert.ok(result.stderr.includes(`paused until ${new Date(record.openUntil).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true })}`) || result.stderr.includes(`, ${new Date(record.openUntil).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true })}`),
          "the applied notice must report the persisted effective expiry");
        if (mode === "v1") {
          assert.equal(record.lastFailureReason, "allowance_exhausted:text_heuristic:model-only");
        } else {
          assert.equal(Object.values(state.settledOutcomes).some((outcome) => outcome.observation !== undefined), false,
            "v2 enforces the typed evidence without enabling optional observation persistence");
        }
        const events = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
        assert.ok(events.some((event) => mode === "v1"
          ? event.event === "legacy_outcome_observed" && event.category === "allowance_exhausted"
          : event.event === "receipt_settled" && event.category === "allowance_exhausted"));
        assert.equal(JSON.stringify(events).includes("The usage limit has been reached"), false,
          "the content-free trace does not retain the provider error text");
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    it(`does not retry or select a same-provider sibling after a ${mode} Auto credit pause`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-provider-pause-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-provider-pause-${mode}-work-`));
      try {
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          categoryStrategies: { quick: "first" },
          models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            allowanceCooldownScope: "provider",
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
        };
        writeFixture({
          home, work, port: server.port,
          models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
          bifrost,
        });
        const before = await fakeStats(server.port);
        const result = await runPi({ home, work,
          messages: [...(mode === "v2" ? ["/bifrost reliability migrate --fresh"] : []), "respond with one word"] });
        const after = await fakeStats(server.port);
        assert.notEqual(result.code, 0, result.stderr);
        assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1,
          "the original empty failure is attempted once");
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0,
          "the shared provider pause excludes its sibling before bounded retry selection");
        assert.match(result.stderr, /provider fake is paused|No eligible configured alternative/);
        assert.match(result.stderr, /no retry was sent|no automatic retry was sent/);
        assert.equal(readFileSync(join(work, ".pi", "bifrost-provider-reliability.json"), "utf8").includes("fake"), true,
          "the provider pause is persisted in the shared sidecar");
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    it("keeps a V2 diagnostic-only model circuit model-scoped and preserves authoritative provider pauses", async () => {
      const home = mkdtempSync(join(tmpdir(), "bifrost-v2-diagnostic-import-home-"));
      const work = mkdtempSync(join(tmpdir(), "bifrost-v2-diagnostic-import-work-"));
      try {
        const now = Date.now();
        const openUntil = now + 60 * 60 * 1000;
        const modelKey = "fake/model";
        const scopeKey = `model:${modelKey.length}:${modelKey}`;
        writeFixture({
          home, work, port: server.port,
          models: [{ id: "model", reasoning: false }, { provider: "fake-other", id: "other", reasoning: false },
            { id: "healthy", reasoning: false }, { provider: "fake-backup", id: "fallback", reasoning: false }],
          bifrost: {
            schemaVersion: 2,
            enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
            models: { quick: [modelKey, "fake-other/other", "fake/healthy", "fake-backup/fallback"] },
            reliability: {
              enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
              allowanceCooldownScope: "provider", stateVersion: 2,
            },
            debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
          },
          retry: { enabled: false },
        });
        writeFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), JSON.stringify({
          version: 2, revision: 0,
          scopes: { [scopeKey]: { generation: 2, failures: [now - 3_000, now - 2_000, now - 1_000], openUntil } },
          dispatches: {},
          settledOutcomes: {
            "diagnostic-outcome": {
              expiresAt: openUntil,
              observation: {
                modelKey, category: "allowance_exhausted", categoryEvidence: "text_heuristic",
                observedAt: now - 1_000, source: "runtime",
              },
            },
          },
        }));
        const authoritativeKey = modelScopeKey(providerScopeModelKey("usage", "fake-other"));
        writeFileSync(join(work, ".pi", "bifrost-provider-reliability.json"), JSON.stringify({
          version: 2, revision: 0,
          scopes: { [authoritativeKey]: { generation: 1, failures: [], openUntil: now + 2 * 60 * 60 * 1000 } },
          dispatches: {}, settledOutcomes: {},
        }));
        const before = await fakeStats(server.port);
        const result = await runPi({ home, work, messages: ["respond with one word"] });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false, result.stderr);
        assert.equal(result.code, 0, result.stderr);
        const generation = after.stats.slice(before.stats.length).filter((entry) => entry.kind === "generation");
        assert.deepEqual(generation.map((entry) => [entry.provider, entry.model]), [["fake", "healthy"]],
          `the blocked model and paused provider stay blocked while the same-provider sibling remains eligible; stderr=${result.stderr}; trace=${readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8").slice(-3000)}`);
        const v2 = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
        assert.equal(v2.scopes[scopeKey]?.openUntil, openUntil, "the historical model circuit and expiry are preserved");
        const providerState = JSON.parse(readFileSync(join(work, ".pi", "bifrost-provider-reliability.json"), "utf8"));
        assert.equal(providerState.scopes[authoritativeKey]?.openUntil, now + 2 * 60 * 60 * 1000,
          "an existing authoritative provider pause remains effective");
        assert.ok(!Object.keys(providerState.scopes).some((key) => key.endsWith(":bifrost-provider-usage/fake")),
          "an ambiguous diagnostic must not create a new provider-wide pause");
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });

    it(`preserves an active legacy model-only allowance pause without provider promotion in ${mode}`, async () => {
      const home = mkdtempSync(join(tmpdir(), `bifrost-provider-upgrade-${mode}-home-`));
      const work = mkdtempSync(join(tmpdir(), `bifrost-provider-upgrade-${mode}-work-`));
      try {
        const openUntil = Date.now() + 60 * 60 * 1000;
        const bifrost = {
          ...(mode === "v2" ? { schemaVersion: 2 } : {}),
          enabled: true, default: "quick", strategy: "first", classifier: { enabled: false },
          categoryStrategies: { quick: "first" },
          models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
          reliability: {
            enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60,
            allowanceCooldownScope: "provider",
            ...(mode === "v2" ? { stateVersion: 2 } : {}),
          },
        };
        writeFixture({
          home, work, port: server.port,
          models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
          bifrost,
        });
        writeFileSync(join(work, ".pi", "bifrost-reliability.json"), JSON.stringify({
          version: 1,
          models: {
            "fake/usage-exhausted": {
              failures: [Date.now() - 1], openUntil,
              lastFailureAt: Date.now() - 1,
              lastFailureReason: "allowance_exhausted:structured:model-only",
            },
          },
        }));
        const before = await fakeStats(server.port);
        const result = await runPi({ home, work,
          messages: [...(mode === "v2" ? ["/bifrost reliability migrate"] : []), "respond with one word"] });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false, result.stderr);
        const generation = after.stats.slice(before.stats.length).filter(entry => entry.kind === "generation");
        assert.deepEqual(generation.map(entry => [entry.provider, entry.model]), [["fake", "healthy"]],
          "historical model-only allowance cannot block the same-provider sibling");
        assert.equal(result.code, 0, result.stderr);
        const modelKey = "fake/usage-exhausted";
        const modelFile = join(work, ".pi", mode === "v2" ? "bifrost-reliability-v2.json" : "bifrost-reliability.json");
        const modelState = JSON.parse(readFileSync(modelFile, "utf8"));
        const record = mode === "v2" ? modelState.scopes[modelScopeKey(modelKey)] : modelState.models[modelKey];
        assert.equal(record.openUntil, openUntil, "the historical model circuit keeps its original expiry");
        const providerFile = join(work, ".pi", "bifrost-provider-reliability.json");
        const providerState = existsSync(providerFile) ? JSON.parse(readFileSync(providerFile, "utf8")) : { scopes: {} };
        const usageKey = modelScopeKey(providerScopeModelKey("usage", "fake"));
        assert.equal(providerState.scopes[usageKey], undefined, "no new provider pause may be imported from a model-only marker");
        assert.ok(Object.keys(providerState.scopes).every(key => !key.includes("bifrost-provider-import/")));
        if (mode === "v1") {
          writeFileSync(providerFile, JSON.stringify({
            version: 2, revision: 0,
            scopes: { [usageKey]: { generation: 1, failures: [], openUntil } },
            dispatches: {}, settledOutcomes: {},
          }));
          const resetBefore = await fakeStats(server.port);
          const resetResult = await runPi({ home, work, messages: ["/bifrost reliability reset --provider fake", "respond with one word"] });
          const resetAfter = await fakeStats(server.port);
          assert.equal(resetResult.code, 0, resetResult.stderr);
          const resetGeneration = resetAfter.stats.slice(resetBefore.stats.length).filter(entry => entry.kind === "generation");
          assert.deepEqual(resetGeneration.map(entry => [entry.provider, entry.model]), [["fake", "healthy"]],
            "provider reset must not clear the independent model circuit or reimport its marker");
          assert.equal(JSON.parse(readFileSync(modelFile, "utf8")).models[modelKey].openUntil, openUntil);
          assert.equal(JSON.parse(readFileSync(providerFile, "utf8")).scopes[usageKey]?.openUntil, undefined);
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });
  }

  it("does not dispatch the alternate when a v1 reliability source lock blocks cooldown persistence", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-save-fail-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-save-fail-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" }, classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted", "fake/healthy"] },
          reliability: { enabled: true, failureThreshold: 3, cooldownMinutes: 60 },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        },
      });
      const lockPath = reliabilitySourceFencePath(join(work, ".pi", "bifrost-reliability.json"));
      writeFileSync(lockPath, "held by deterministic test");
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, messages: ["respond with one word"] });
      const after = await fakeStats(server.port);
      assert.notEqual(result.code, 0);
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0);
      assert.match(result.stderr, /cooldown could not be confirmed as saved, so no retry was sent/);
      assert.doesNotMatch(result.stderr, /paused until|is paused/, "a failed write must not claim an applied pause");
      assert.equal(existsSync(join(work, ".pi", "bifrost-reliability.json")), false,
        "a failed write must not persist state that would support a pause claim");
      const failedWriteTrace = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8")
        .trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(failedWriteTrace.some((event) => event.event === "allowance_retry_unavailable"
        && event.reason === "cooldown_persistence_unconfirmed"), "the rejected write must be logged distinctly from an applied write");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("honors an exhausted explicit v2 fallback boundary during allowance recovery", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-strict-fallback-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-strict-fallback-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
        bifrost: {
          schemaVersion: 2, enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" }, classifier: { enabled: false },
          models: { quick: ["fake/usage-exhausted"], general: ["fake/healthy"] }, tierPolicies: { quick: { fallbackTiers: [] } },
          reliability: { enabled: true, stateVersion: 2, failureThreshold: 3, cooldownMinutes: 60 },
        },
      });
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, messages: ["/bifrost reliability migrate --fresh", "respond with one word"] });
      const after = await fakeStats(server.port);
      assert.notEqual(result.code, 0);
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0,
        "an explicit empty fallback list prevents searching another configured tier");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("uses the default configured tier after a legacy general-tier allowance failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-legacy-tier-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-legacy-tier-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }, { id: "classifier", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first", general: "first" },
          classifier: { enabled: true, backend: "prompt", model: "fake/classifier" },
          models: { quick: ["fake/healthy"], general: ["fake/usage-exhausted"] },
          reliability: { enabled: true, failureThreshold: 3, cooldownMinutes: 60 },
        },
      });
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, messages: ["implement a normal feature"] });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false, result.stderr);
      assert.equal(result.code, 0, result.stderr);
      assert.equal((after.attempts.classifier ?? 0) - (before.attempts.classifier ?? 0), 1,
        "classification selects general once for the original user boundary");
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
        "without explicit fallback policy, recovery searches the configured default tier");
      assert.match(result.stderr, /allowance recovery/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("does not degrade a fresh v1 Auto turn to a singleton model on allowance cooldown", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-single-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-single-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" },
          classifier: { enabled: false }, models: { quick: ["fake/usage-exhausted"] },
          reliability: { enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60 },
        },
      });
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, messages: ["trigger explicit usage exhaustion", "fresh request must not reuse blocked model"] });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false);
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1,
        "the first error is not replayed and the second fresh turn does not hit the blocked singleton");
      assert.match(result.stderr, /Bifrost: the last dispatched model is on an active model-only allowance cooldown/);
      assert.doesNotMatch(result.stderr, /Bifrost: keeping fake\/usage-exhausted/,
        "the legacy last-dispatched-model degrade path must not override a typed allowance cooldown");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("does not generate on an allowance-cooled physical model when no alternative resolves", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-physical-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-physical-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" },
          classifier: { enabled: false }, models: { quick: ["fake/usage-exhausted"] },
          reliability: { enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60 },
        },
      });
      const before = await fakeStats(server.port);
      const result = await runPi({
        home, work, model: "fake/usage-exhausted",
        messages: ["trigger explicit usage exhaustion", "fresh physical request must not reach the cooled model"],
      });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false);
      assert.equal(result.code, 1, "the first provider error remains the command failure; the second turn is handled locally");
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1,
        "the follow-up physical input is handled before generation on the active cooled model");
      assert.match(result.stderr, /active physical model is on an active model-only allowance cooldown/);
      assert.match(result.stderr, /the turn was not sent/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("guards the last dispatched allowance-blocked model in a mixed hard/ordinary open pool", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-mixed-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-mixed-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "ordinary-open", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" },
          classifier: { enabled: false }, models: { quick: ["fake/usage-exhausted", "fake/ordinary-open"] },
          reliability: { enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60 },
        },
      });
      const now = Date.now();
      writeFileSync(join(work, ".pi", "bifrost-reliability.json"), JSON.stringify({
        version: 1,
        models: { "fake/ordinary-open": { failures: [now], openUntil: now + 60 * 60_000, lastFailureReason: "provider request failed" } },
      }));
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, messages: ["trigger explicit usage exhaustion", "fresh request must not reuse blocked model"] });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false);
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 1);
      assert.equal((after.attempts["ordinary-open"] ?? 0) - (before.attempts["ordinary-open"] ?? 0), 0);
      assert.match(result.stderr, /last dispatched model is on an active model-only allowance cooldown/);
      assert.doesNotMatch(result.stderr, /Bifrost: keeping fake\/usage-exhausted/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("skips a prompt-classifier model with a proven active v1 allowance cooldown", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-allowance-classifier-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-allowance-classifier-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
        bifrost: {
          enabled: true, default: "quick", strategy: "first", categoryStrategies: { quick: "first" },
          classifier: { enabled: true, backend: "prompt", model: "fake/usage-exhausted" },
          models: { quick: ["fake/healthy"] },
          reliability: { enabled: true, failureThreshold: 3, windowMinutes: 5, cooldownMinutes: 60 },
          debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
        },
      });
      const now = Date.now();
      writeFileSync(join(work, ".pi", "bifrost-reliability.json"), JSON.stringify({
        version: 1,
        models: { "fake/usage-exhausted": {
          failures: [now], openUntil: now + 60 * 60_000,
          lastFailureReason: "allowance_exhausted:text_heuristic:model-only",
        } },
      }));
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, messages: ["classify then route without the blocked classifier"] });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false);
      assert.equal(result.code, 0, result.stderr);
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 0,
        "the known active model is skipped before classifier transport or generation");
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
        "default-tier routing continues without a provider-backed classifier call");
      const events = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(events.some((event) => event.module === "classifier" && event.event === "allowance_cooldown_skip"
        && event.model === "fake/usage-exhausted" && event.scope === "model-only"));
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("does not invoke a registered v2 prompt classifier while its generation circuit is open", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-v2-classifier-circuit-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-v2-classifier-circuit-work-"));
    try {
      const config = v2Config({ classifier: { enabled: true, backend: "prompt", model: "fake/usage-exhausted" } });
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "usage-exhausted", reasoning: false }, { id: "healthy", reasoning: false }],
        bifrost: { ...config, models: { quick: ["fake/healthy"] }, debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" } },
      });
      const now = Date.now();
      writeFileSync(join(work, ".pi", "bifrost-reliability.json"), JSON.stringify({
        version: 1,
        models: { "fake/usage-exhausted": { failures: [now], openUntil: now + 60 * 60_000, trialActive: false } },
      }));
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, messages: ["/bifrost reliability migrate", "classify locally because classifier model is circuit-open"] });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false);
      assert.equal(result.code, 0, result.stderr);
      assert.equal((after.attempts["usage-exhausted"] ?? 0) - (before.attempts["usage-exhausted"] ?? 0), 0,
        "the same registered model is not called as a classifier while its v2 generation circuit is open");
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
        "classification falls through to the configured default route");
      assert.match(result.stderr, /Bifrost auto: quick → fake\/healthy/);
      const events = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(events.some((event) => event.module === "classifier" && event.event === "generation_circuit_unavailable_skip"
        && event.model === "fake/usage-exhausted" && event.scope === "model-only"));
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("closes the exact initialized v2 half-open lease after a successful pinned-Pi turn", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-v2-e2e-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-v2-e2e-work-"));
    try {
      const before = await fakeStats(server.port);
      const result = await prepareV2AndRun({
        home, work, port: server.port,
        models: [{ id: "healthy", reasoning: false }],
        messages: ["hello half-open"],
      });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false, "pinned Pi must finish within the bounded test window");
      assert.equal(result.code, 0, result.stderr);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 1,
        "the successful half-open user turn produces exactly one provider generation request");
      assert.match(result.stderr, /Reliability v2 sidecar initialized/);

      const state = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
      const dispatches = Object.values(state.dispatches);
      assert.equal(dispatches.length, 1, "one fresh Auto user turn owns one persisted dispatch receipt");
      const [receipt] = dispatches;
      assert.equal(receipt.settledKind, "success");
      assert.equal(receipt.scopes.length, 1);
      assert.equal(receipt.scopes[0].modelKey, "fake/healthy");
      assert.equal(typeof receipt.scopes[0].leaseId, "string", "the persisted receipt must identify the exact half-open lease it closed");
      const scope = state.scopes[receipt.scopes[0].scopeKey];
      assert.equal(scope.lease, undefined, "the exact half-open lease must be closed");
      assert.equal(scope.openUntil, undefined);
      assert.deepEqual(scope.failures, []);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("reuses one v2 receipt and model across a Pi-owned error retry, without Bifrost replay", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-v2-retry-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-v2-retry-work-"));
    try {
      const before = await fakeStats(server.port);
      const result = await prepareV2AndRun({
        home, work, port: server.port,
        models: [{ id: "fail-then-ok", reasoning: false }],
        config: { ...v2Config({ classifier: { enabled: false } }), reliability: { ...v2Config().reliability, failover: false }, models: { quick: ["fake/fail-then-ok"] }, debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" } },
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } },
        messages: ["secret-lifecycle-prompt-sentinel"],
      });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false, "the deterministic Pi retry must complete within the bounded test window");
      assert.equal(result.code, 0, result.stderr);
      assert.equal((after.attempts["fail-then-ok"] ?? 0) - (before.attempts["fail-then-ok"] ?? 0), 2,
        "one provider error followed by one host-owned retry must account for exactly two attempts");

      const state = JSON.parse(readFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "utf8"));
      const dispatches = Object.values(state.dispatches);
      assert.equal(dispatches.length, 1, "retry remains part of its original logical dispatch, not a Bifrost replay");
      const [receipt] = dispatches;
      assert.equal(receipt.settledKind, "success", "the host retry's successful final result settles the original receipt");
      assert.equal(receipt.scopes.length, 1);
      assert.equal(receipt.scopes[0].modelKey, "fake/fail-then-ok", "retry must retain the originally admitted model");
      assert.equal(typeof receipt.scopes[0].leaseId, "string", "host retry must reuse the original half-open lease");
      const scope = state.scopes[receipt.scopes[0].scopeKey];
      assert.equal(scope.lease, undefined);
      assert.deepEqual(scope.failures, [], "the transient failed attempt is not settled as a separate Bifrost outcome");

      const traceText = readFileSync(join(work, ".pi", "bifrost-debug.jsonl"), "utf8");
      const trace = traceText.trim().split("\n").map((line) => JSON.parse(line));
      const userRequest = trace.find((row) => row.module === "virtual" && row.event === "request" && row.reason === "user");
      const retryRequest = trace.find((row) => row.module === "virtual" && row.event === "request" && row.reason === "retry");
      assert.ok(userRequest?.turn_correlation_id && retryRequest?.turn_correlation_id,
        "normal Pi shutdown must flush correlated Auto request records");
      assert.equal(userRequest.turn_correlation_id, retryRequest.turn_correlation_id,
        "Pi's retry belongs to the same proven user turn");
      assert.notEqual(userRequest.request_correlation_id, retryRequest.request_correlation_id,
        "the initial request and host retry have distinct log-only request IDs");
      assert.equal(userRequest.session_correlation_id, retryRequest.session_correlation_id);
      const retryTurn = userRequest.turn_correlation_id;
      assert.ok(trace.some((row) => row.event === "selected" && row.turn_correlation_id === retryTurn && row.model === "fake/fail-then-ok"));
      assert.ok(trace.some((row) => row.event === "admitted" && row.turn_correlation_id === retryTurn && row.status === "admitted"));
      assert.ok(trace.some((row) => row.event === "outcome_observed" && row.turn_correlation_id === retryTurn && row.outcome === "failure"));
      assert.ok(trace.some((row) => row.event === "outcome_observed" && row.turn_correlation_id === retryTurn && row.outcome === "success"));
      assert.ok(trace.some((row) => row.event === "receipt_settled" && row.turn_correlation_id === retryTurn && row.status === "confirmed"));
      assert.equal(traceText.includes("secret-lifecycle-prompt-sentinel"), false);
      assert.equal(traceText.includes("ownerToken"), false);
      assert.equal(traceText.includes(Object.keys(state.dispatches)[0]), false, "internal receipt IDs stay out of the log");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  for (const corrupt of [false, true]) {
    it(`blocks Auto before classifier or generation requests when the v2 sidecar is ${corrupt ? "corrupt" : "missing"}`, async () => {
      const home = mkdtempSync(join(tmpdir(), "bifrost-v2-unready-home-"));
      const work = mkdtempSync(join(tmpdir(), "bifrost-v2-unready-work-"));
      try {
        const config = v2Config({ classifier: { enabled: true, backend: "prompt", model: "fake/classifier" } });
        writeFixture({
          home, work, port: server.port,
          models: [{ id: "healthy", reasoning: false }, { id: "classifier", reasoning: false }],
          bifrost: config,
        });
        if (corrupt) writeFileSync(join(work, ".pi", "bifrost-reliability-v2.json"), "{ not-json");
        const before = await fakeStats(server.port);
        const result = await runPi({ home, work, messages: ["hello must not send"] });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false);
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0,
          "uninitialized v2 must stop before final generation");
        assert.equal((after.attempts.classifier ?? 0) - (before.attempts.classifier ?? 0), 0,
          "uninitialized v2 must stop before the external prompt classifier too");
        assert.match(result.stderr, /reliability v2 state is missing or unavailable/i);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });
  }

  it("blocks physical generation under v2 while leaving the explicitly selected physical model untouched", async () => {
    const home = mkdtempSync(join(tmpdir(), "bifrost-v2-physical-home-"));
    const work = mkdtempSync(join(tmpdir(), "bifrost-v2-physical-work-"));
    try {
      writeFixture({
        home, work, port: server.port,
        models: [{ id: "healthy", reasoning: false }],
        bifrost: v2Config(),
      });
      const before = await fakeStats(server.port);
      const result = await runPi({ home, work, model: "fake/healthy", messages: ["hello physical unsupported"] });
      const after = await fakeStats(server.port);
      assert.equal(result.timedOut, false);
      assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0,
        "physical routing cannot bypass the v2 receipt-owned Auto boundary");
      assert.match(`${result.stdout}\n${result.stderr}`, /supports Auto turns only; select bifrost\/auto or use reliability stateVersion 1/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  for (const command of ["off", "pin"]) {
    it(`keeps explicit /bifrost ${command} usable when the v2 sidecar is missing`, async () => {
      const home = mkdtempSync(join(tmpdir(), "bifrost-v2-manual-home-"));
      const work = mkdtempSync(join(tmpdir(), "bifrost-v2-manual-work-"));
      try {
        writeFixture({
          home, work, port: server.port,
          models: [{ id: "healthy", reasoning: false }],
          bifrost: v2Config(),
        });
        const before = await fakeStats(server.port);
        const result = await runPi({ home, work, messages: [`/bifrost ${command}`] });
        const after = await fakeStats(server.port);
        assert.equal(result.timedOut, false);
        assert.equal((after.attempts.healthy ?? 0) - (before.attempts.healthy ?? 0), 0,
          "manual exit selects a physical model but must not start generation");
        assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(`Bifrost ${command === "off" ? "disabled" : "pinned"}`, "i"));
        assert.doesNotMatch(result.stderr, /reliability v2 state is missing or unavailable/i,
          "manual controls do not require the receipt sidecar to change the selected mode");
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    });
  }
});

// This executable fault proof lives beside the assertion it must turn RED. See
// tests/fixtures/replay-fault-control.mjs for the guard inventory and the
// still-outstanding guard/assertion follow-ups.
describe("G03 replay guard integrity anchor", () => {
  it("proves allowanceRetryBoundaryStillSafe faults the v2 Auto allowance-retry assertion", async () => {
    const proof = FAULT_PROOFS.allowanceRetryBoundaryV2;
    const sourceHash = createHash("sha256").update(readFileSync(EXTENSION, "utf8")).digest("hex");
    assert.equal(sourceHash, candidateIndexSha256(), "the proof must capture the candidate's current source");

    const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\n`) });
    assert.equal(receipt.guard, proof.guard);
    assert.equal(receipt.testName, proof.testName);
    assert.equal(receipt.baselineSha256, candidateIndexSha256());
    assert.notEqual(receipt.mutantSha256, receipt.baselineSha256, "the boundary fault must change the source hash");
    assert.equal(receipt.restoredSha256, candidateIndexSha256(), "the proof must restore the baseline source");
    assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
    assert.equal(receipt.phases.green, 0);
    assert.equal(receipt.phases.red, 1);
    assert.equal(receipt.phases.restoredGreen, 0);
  });

  it("proves abort at the allowance-settlement barrier blocks alternate dispatch", async () => {
    const proof = FAULT_PROOFS.allowanceAbortBoundary;
    const sourceHash = createHash("sha256").update(readFileSync(EXTENSION, "utf8")).digest("hex");
    assert.equal(sourceHash, candidateIndexSha256(), "the proof must capture the candidate's current source");

    const receipt = await runReplayGuardFaultProof({
      root: ROOT,
      proof,
      log: (message) => process.stderr.write(`${message}\n`),
    });
    assert.equal(receipt.guard, proof.guard);
    assert.equal(receipt.testName, proof.testName);
    assert.equal(receipt.baselineSha256, candidateIndexSha256());
    assert.equal(receipt.faultInjection, "fixture-env", "the accepted temporary-fixture fault injects no RPC abort in RED phase");
    assert.equal(receipt.restoredSha256, candidateIndexSha256(), "the scratch source remains pristine for this fixture-level fault");
    assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
    assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
  });

  it("proves ownership-generation boundary assertion catches an omitted manual selection", async () => {
    const proof = FAULT_PROOFS.ownershipGenerationBoundary;
    const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\\n`) });
    assert.equal(receipt.faultInjection, "fixture-env");
    assert.equal(receipt.baselineSha256, candidateIndexSha256());
    assert.equal(receipt.restoredSha256, candidateIndexSha256());
    assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
    assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
  });

  it("proves queued-activity boundary assertion catches an omitted follow-up", async () => {
    const proof = FAULT_PROOFS.queuedActivityBoundary;
    const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\\n`) });
    assert.equal(receipt.faultInjection, "fixture-env");
    assert.equal(receipt.baselineSha256, candidateIndexSha256());
    assert.equal(receipt.restoredSha256, candidateIndexSha256());
    assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
    assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
  });

  it("proves a malformed null-edit lineage faults the v2 Auto recovery assertion", async () => {
    const proof = FAULT_PROOFS.nullEditLineageV2;
    const sourceHash = createHash("sha256").update(readFileSync(EXTENSION, "utf8")).digest("hex");
    assert.equal(sourceHash, candidateIndexSha256(), "the proof must capture the candidate's current source");

    const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\n`) });
    assert.equal(receipt.guard, proof.guard);
    assert.equal(receipt.testName, proof.testName);
    assert.equal(receipt.baselineSha256, candidateIndexSha256());
    assert.notEqual(receipt.mutantSha256, receipt.baselineSha256, "the boundary fault must change the source hash");
    assert.equal(receipt.restoredSha256, candidateIndexSha256(), "the proof must restore the baseline source");
    assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
    assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
  });
});

// Additional bounded proofs; the queued-follow-up pair remains unproven.
describe("G03 remaining zero-effect allowance proof", () => {
  it("proves allowanceRetryBoundaryStillSafe faults the v1 Auto allowance-retry assertion", async () => {
    const proof = FAULT_PROOFS.allowanceRetryBoundaryV1;
    const sourceHash = createHash("sha256").update(readFileSync(EXTENSION, "utf8")).digest("hex");
    assert.equal(sourceHash, candidateIndexSha256(), "the proof must capture the candidate's current source");

    const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\n`) });
    assert.equal(receipt.guard, proof.guard);
    assert.equal(receipt.testName, proof.testName);
    assert.equal(receipt.baselineSha256, candidateIndexSha256());
    assert.notEqual(receipt.mutantSha256, receipt.baselineSha256, "the boundary fault must change the source hash");
    assert.equal(receipt.restoredSha256, candidateIndexSha256(), "the proof must restore the baseline source");
    assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
    assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
  });

  for (const mode of ["v1", "v2"]) {
    it(`proves the ${mode} Auto alternate limit with a compound lineage fault`, async () => {
      const proof = FAULT_PROOFS[`singleAlternate${mode.toUpperCase()}`];
      const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\n`) });
      assert.equal(receipt.baselineSha256, candidateIndexSha256());
      assert.notEqual(receipt.mutantSha256, receipt.baselineSha256);
      assert.equal(receipt.restoredSha256, candidateIndexSha256());
      assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
      assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
    });
  }

  for (const [label, proof] of Object.entries(FAULT_PROOFS).filter(([key]) => key.startsWith("diagnosticBecomesRetryAuthority"))) {
    it(`proves diagnostic-only and contradictory failures cannot authorize replay (${label})`, async () => {
      const receipt = await runReplayGuardFaultProof({ root: ROOT, proof, log: (message) => process.stderr.write(`${message}\n`) });
      assert.equal(receipt.guard, proof.guard);
      assert.equal(receipt.baselineSha256, candidateIndexSha256());
      assert.notEqual(receipt.mutantSha256, receipt.baselineSha256, "the diagnostic-promotion fault must change the source hash");
      assert.equal(receipt.restoredSha256, candidateIndexSha256());
      assert.equal(receipt.redAssertionMessage, proof.redAssertionMessage);
      assert.deepEqual(receipt.phases, { copy: "ok", green: 0, red: 1, restoredGreen: 0 });
    });
  }

  it("keeps PROVEN pairs backed by a matching proof and unproven pairs OUTSTANDING", () => {
    const proofs = Object.values(FAULT_PROOFS);
    const proven = NAMED_REPLAY_ASSERTIONS.filter((entry) => entry.status === "PROVEN");
    for (const entry of proven) {
      assert.ok(proofs.some((proof) => proof.guard === entry.guard
        && proof.testFile === entry.testFile && proof.testName === entry.testName),
      `PROVEN pair has no matching executable proof: ${entry.testName}`);
    }
    const provenKeys = new Set(proven.map((entry) => `${entry.testFile}::${entry.testName}`));
    for (const proof of proofs) {
      assert.ok(provenKeys.has(`${proof.testFile}::${proof.testName}`),
        `executable proof is not backed by a PROVEN pair: ${proof.testName}`);
    }
    const outstanding = NAMED_REPLAY_ASSERTIONS.filter((entry) => entry.status === "OUTSTANDING");
    for (const entry of outstanding) {
      assert.ok(typeof entry.remainingEvidence === "string" && entry.remainingEvidence.length > 0,
        `OUTSTANDING pair must record its missing evidence: ${entry.testName}`);
      assert.ok(!proofs.some((proof) => proof.testFile === entry.testFile && proof.testName === entry.testName),
        `OUTSTANDING pair must not have a weaker proof posing as support: ${entry.testName}`);
    }
  });
});
