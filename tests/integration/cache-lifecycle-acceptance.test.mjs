import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { processGroupExists, terminateProcessGroup } from "../../scripts/acceptance/core.mjs";
import { copyModuleSources } from "../../scripts/module-tests.mjs";
import { startFakeProviderServer } from "../fixtures/http-pi-harness.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PI = join(ROOT, "node_modules", ".bin", "pi");
const OUTBOUND_GUARD = join(ROOT, "scripts", "test-outbound-guard.cjs");

/** Configured cache threshold; every fuzzy expectation is calculated against this value. */
const THRESHOLD = 0.85;
const TTL_HOURS = 720;
/** Models registered in the fixture but never placed in a routed tier: forbidden decoys. */
const DECOY_MODELS = ["alt", "decoy"];
/** Second routed tier, used by the late-eligibility scenario. */
const ALTERNATE_MODEL = "quick";

let server;

function piEnvironment(home, extension) {
  const base = Object.fromEntries(["PATH", "TMPDIR", "LANG", "TERM"]
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]));
  return {
    ...base,
    HOME: home,
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    PI_SKIP_VERSION_CHECK: "1",
    PI_OFFLINE: "1",
    NODE_OPTIONS: `--require=${OUTBOUND_GUARD}`,
    BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${server.port}`,
    BIFROST_TEST_NETWORK_VIOLATIONS: join(home, "network-violations.log"),
    BIFROST_TEST_EXTENSION_PATH: extension,
  };
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// ── fake provider ───────────────────────────────────────────────
// Sole owner: tests/fixtures/http-pi-harness.mjs. Ownership is cancellation-
// safe because the provider stays in this worker's process group.

async function stats() {
  const response = await fetch(`http://127.0.0.1:${server.port}/_stats`);
  assert.equal(response.ok, true);
  return response.json();
}

/** Exact per-model provider attempt delta between two /_stats snapshots. */
function delta(before, after, model) {
  return (after.attempts[model] ?? 0) - (before.attempts[model] ?? 0);
}

/** Every routed fixture model plus every registered decoy. */
const OBSERVED_MODELS = ["chat", "classifier", ALTERNATE_MODEL, ...DECOY_MODELS];

function assertExactRequestDelta(before, after, expected, label) {
  const actual = Object.fromEntries(OBSERVED_MODELS.map((model) => [model, delta(before, after, model)]));
  assert.deepEqual(actual, expected, `${label}: exact provider request identity/count`);
}

// ── fixture ─────────────────────────────────────────────────────

function fixture({ cacheEnabled = true, cacheThreshold = THRESHOLD, extension = join(ROOT, "index.ts") } = {}) {
  const home = mkdtempSync(join(tmpdir(), "bifrost-cache-lifecycle-home-"));
  const work = mkdtempSync(join(tmpdir(), "bifrost-cache-lifecycle-work-"));
  const agent = join(home, ".pi", "agent");
  const project = join(work, ".pi");
  mkdirSync(agent, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(home, "network-violations.log"), "");
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        api: "openai-completions",
        apiKey: "fixture-only",
        models: [
          { id: "chat", reasoning: false, contextWindow: 8192, maxTokens: 512 },
          { id: "classifier", reasoning: false, contextWindow: 8192, maxTokens: 512 },
          { id: ALTERNATE_MODEL, reasoning: false, contextWindow: 8192, maxTokens: 512 },
          ...DECOY_MODELS.map((id) => ({ id, reasoning: false, contextWindow: 8192, maxTokens: 512 })),
        ],
      },
    },
  }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: false }, enabledModels: ["fake/*"] }));
  writeConfig(project, { cacheEnabled, cacheThreshold });
  return { home, work, project, extension, agent };
}

function env_config(project, { cacheEnabled, cacheThreshold }) {
  return {
    path: join(project, "bifrost.json"),
    value: {
      enabled: true,
      default: "general",
      classifier: { enabled: true, backend: "prompt", model: "fake/classifier" },
      models: { general: ["fake/chat"], quick: [`fake/${ALTERNATE_MODEL}`] },
      cache: { enabled: cacheEnabled, maxEntries: 50, ...(cacheThreshold === null ? {} : { threshold: cacheThreshold }), ttlHours: TTL_HOURS },
    },
  };
}

function writeConfig(project, { cacheEnabled, cacheThreshold }) {
  const { path, value } = env_config(project, { cacheEnabled, cacheThreshold });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function readConfig(project) {
  return JSON.parse(readFileSync(join(project, "bifrost.json"), "utf8"));
}

function writeConfigObject(project, config) {
  writeFileSync(join(project, "bifrost.json"), JSON.stringify(config, null, 2));
}

// ── owned RPC session ───────────────────────────────────────────

function startRpc({ home, work, extension, persisted = false, resumeFile, sessionId }) {
  const sessionArgs = resumeFile ? ["--session", resumeFile] : persisted ? [] : ["--no-session"];
  const identityArgs = sessionId ? ["--session-id", sessionId] : [];
  const child = spawn(PI, ["-e", extension, "--mode", "rpc", ...sessionArgs, ...identityArgs, "--no-tools", "--model", "fake/chat"], {
    cwd: work,
    stdio: ["pipe", "pipe", "pipe"],
    env: piEnvironment(home, extension),
    detached: true,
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
  child.once("error", (error) => { spawnError = error; wake?.(); });
  child.stdin.on("error", (error) => { spawnError ??= error; wake?.(); });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const lines = `${incompleteLine}${chunk}`.split("\n");
    incompleteLine = lines.pop();
    for (const line of lines) {
      try { records.push(JSON.parse(line)); }
      catch { /* malformed output stays a protocol assertion failure */ }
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

  async function request(command, timeoutMs = 60_000) {
    const id = `cache-${records.length}-${Date.now()}`;
    // Turn start index is recorded before the prompt is written so an
    // already-buffered settlement for this turn can never be missed.
    const startIndex = records.length;
    const stderrStart = stderr.length;
    const deadline = Date.now() + timeoutMs;
    child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    let index = startIndex;
    while (Date.now() < deadline) {
      while (index < records.length) {
        const record = records[index++];
        if (record.type === "extension_ui_request" && record.method === "confirm") {
          child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, confirmed: true })}\n`);
        } else if (record.id === id && record.type === "response") {
          assert.equal(record.success, true, JSON.stringify(record));
          return { response: record, stderr: stderr.slice(stderrStart), startIndex };
        }
      }
      assert.ifError(spawnError);
      if (closeInfo) throw new Error(`Pi RPC exited before responding: ${command.type}`);
      await waitForActivity(deadline);
    }
    throw new Error(`Pi RPC timed out on ${command.type}`);
  }

  function prompt(message) {
    return request({ type: "prompt", message });
  }

  async function userTurn(message) {
    const accepted = await prompt(message);
    if (accepted.response.data?.disposition !== "started") return accepted;
    const deadline = Date.now() + 60_000;
    let index = accepted.startIndex;
    while (Date.now() < deadline) {
      while (index < records.length) {
        const record = records[index++];
        if (record.type === "agent_settled") return accepted;
      }
      assert.ifError(spawnError);
      if (closeInfo) throw new Error(`Pi RPC exited before settling: ${message}`);
      await waitForActivity(deadline);
    }
    throw new Error(`Pi RPC turn did not settle: ${message}`);
  }

  function close(home) {
    closePromise ??= (async () => {
      try { child.stdin.end(); } catch {}
      await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      if (!closeInfo) {
        const terminated = await terminateProcessGroup(child, { graceMs: 1_000, cleanupTimeoutMs: 2_000 });
        await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
        // On a denied-signaling path the child's pipes may still be open; destroy
        // and unref them so the test worker can exit, while keeping the cleanup
        // failure observable for releaseScratch.
        try { child.stdout.destroy(); } catch {}
        try { child.stderr.destroy(); } catch {}
        try { child.unref(); } catch {}
        if (!terminated) return { closed: Boolean(closeInfo), groupGone: !processGroupExists(child.pid) };
      }
      try { child.stdout.destroy(); } catch {}
      try { child.stderr.destroy(); } catch {}
      try { child.unref(); } catch {}
      return { closed: Boolean(closeInfo), groupGone: !processGroupExists(child.pid), code: closeInfo?.code, signal: closeInfo?.signal };
    })();
    return closePromise.then(async (result) => {
      // A missing violations log is a failure, not an empty pass: a blocked
      // request whose log write failed must not pass undetected.
      let violations;
      try { violations = readFileSync(join(home, "network-violations.log"), "utf8"); }
      catch (error) {
        if (error.code === "ENOENT") throw new Error("network-violations log is missing");
        throw error;
      }
      // Captured stderr indicating a blocked request is also a failure.
      if (/blocked|network.?violation|violation/i.test(stderr)) {
        throw new Error(`blocked request observed in captured stderr: ${stderr.trim()}`);
      }
      return { ...result, violations };
    });
  }

  async function interrupt() {
    assert.equal(child.kill("SIGKILL"), true, "abrupt-exit control signals its owned Pi child");
    const result = await Promise.race([childClosed, new Promise((resolve) => setTimeout(() => resolve(undefined), 2_000))]);
    assert.equal(result?.signal, "SIGKILL", "abrupt-exit control observes child termination");
  }

  return { request, prompt, userTurn, close, interrupt };
}

// Shared-cache scenarios require positive native new-session authority (#179).
async function startSharedRpc(options, sessions) {
  const rpc = startRpc(options);
  sessions.push(rpc);
  const before = (await rpc.request({ type: "get_state" })).response.data;
  assert.equal(typeof before?.sessionId, "string");
  assert.ok(before.sessionId.length > 0);
  const replaced = await rpc.request({ type: "new_session" });
  assert.equal(replaced.response.data?.cancelled, false, "native new must complete");
  const after = (await rpc.request({ type: "get_state" })).response.data;
  assert.equal(typeof after?.sessionId, "string");
  assert.ok(after.sessionId.length > 0);
  assert.notEqual(after.sessionId, before.sessionId, "native new must replace the logical session");
  return rpc;
}

/**
 * Owns scratch removal. Every owned session is closed first; scratch is removed
 * only when every session produced an observed close AND confirmed group
 * absence. Any failure keeps scratch on disk and is reported to the caller.
 */
async function releaseScratch(env, sessions) {
  const failures = [];
  const receipts = [];
  for (const session of sessions) {
    if (!session) continue;
    let receipt;
    try {
      receipt = await session.close(env.home);
    } catch (error) {
      failures.push(error);
      continue;
    }
    receipts.push(receipt);
    if (!receipt.closed) failures.push(new Error("owned RPC session did not close"));
    if (!receipt.groupGone) failures.push(new Error("owned RPC process group still present"));
    if (receipt.violations !== "") failures.push(new Error(`network violations observed: ${receipt.violations}`));
  }
  if (failures.length > 0) {
    return { removed: false, failures, receipts, retained: [env.home, env.work] };
  }
  rmSync(env.home, { recursive: true, force: true });
  rmSync(env.work, { recursive: true, force: true });
  return { removed: !existsSync(env.home) && !existsSync(env.work), failures, receipts, retained: [] };
}

/** Runs one scenario body with owned scratch; body failures never hide cleanup failures. */
async function scenario(run) {
  const env = fixture(run.fixtureOptions ?? {});
  const sessions = [];
  let bodyError;
  try {
    await run.body({ env, sessions });
  } catch (error) {
    bodyError = error;
  }
  const released = await releaseScratch(env, sessions);
  if (!released.removed || released.failures.length > 0) {
    const cleanup = new Error(`cache lifecycle scratch retained at ${released.retained.join(", ")}: ${released.failures.map((f) => f.message).join("; ")}`);
    if (bodyError) {
      cleanup.cause = bodyError;
      throw cleanup;
    }
    throw cleanup;
  }
  if (bodyError) throw bodyError;
  return released;
}

// ── cache file helpers ──────────────────────────────────────────

function cacheFile(project) {
  return join(project, "bifrost-cache.jsonl");
}

function readCacheEntries(project) {
  if (!existsSync(cacheFile(project))) return [];
  return readFileSync(cacheFile(project), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean)
    .join(" ");
}

function tokenSet(text) {
  return new Set(normalize(text).split(" ").filter(Boolean));
}

/** Independently calculated Jaccard score for the fuzzy-hit scenario. */
function jaccard(a, b) {
  const left = tokenSet(a);
  const right = tokenSet(b);
  const intersection = [...left].filter((token) => right.has(token)).length;
  const union = new Set([...left, ...right]).size;
  return union === 0 ? 0 : intersection / union;
}

const SEED_PROMPT = "CANARY_Alpha please implement a simple feature for the routing cache today";
const FUZZY_PROMPT = "CANARY_Alpha please implement a simple feature for the routing cache today with tests";
const FUZZY_SCORE = jaccard(SEED_PROMPT, FUZZY_PROMPT);
const MISS_PROMPT = "CANARY_Alpha unrelated wording that shares no tokens with the seed request";

async function expectTurn(rpc, prompt, expected, label) {
  const before = await stats();
  await rpc.userTurn(prompt);
  assertExactRequestDelta(before, await stats(), expected, label);
}

async function seedConflictingShared(env, sessions) {
  const seed = await startSharedRpc(env, sessions);
  await seed.userTurn(SEED_PROMPT);
  await seed.close(env.home);
  const entries = readCacheEntries(env.project);
  assert.equal(entries.length, 1, "native new persists one decision");
  entries[0].category = "quick";
  writeFileSync(cacheFile(env.project), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

// ── scenarios ───────────────────────────────────────────────────

describe("cache lifecycle acceptance", { timeout: 600_000, concurrency: 1 }, () => {
  before(async () => { server = await startFakeProviderServer(); });
  after(async () => { await server?.stop(); });

  it("exact cache hit avoids the classifier and decoy models", async () => {
    await scenario({
      body: async ({ env, sessions }) => {
        const rpc = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        const first = await stats();
        await rpc.userTurn(SEED_PROMPT);
        const afterFirst = await stats();
        assertExactRequestDelta(first, afterFirst, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "first turn classifies once");

        await rpc.userTurn(SEED_PROMPT);
        const afterSecond = await stats();
        assertExactRequestDelta(afterFirst, afterSecond, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "exact hit avoids classifier");
      },
    });
  });

  it("default cache misses prompts with reordered tokens", async () => {
    await scenario({
      fixtureOptions: { cacheThreshold: null },
      body: async ({ env, sessions }) => {
        const seeded = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await seeded.userTurn(SEED_PROMPT);
        const entries = readCacheEntries(env.project);
        assert.equal(entries.length, 1, "seed turn should persist one classifier decision");
        entries[0].category = "quick";
        writeFileSync(cacheFile(env.project), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
        const closed = await seeded.close(env.home);
        assert.equal(closed.closed, true);
        assert.equal(closed.groupGone, true);
        assert.equal(closed.violations, "");

        const rpc = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        const before = await stats();
        await rpc.userTurn("today cache routing the for feature simple a implement please Alpha CANARY");
        const after = await stats();
        assertExactRequestDelta(before, after, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "default exact cache must not reuse reordered prompt");
      },
    });
  });

  it("skips persisted cache decisions when classifier is disabled", async () => {
    await scenario({
      body: async ({ env, sessions }) => {
        const seeded = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await seeded.userTurn(SEED_PROMPT);
        const entries = readCacheEntries(env.project);
        assert.equal(entries.length, 1, "enabled classifier should persist one decision");
        // Force a different valid tier so a stale cache hit is observable.
        entries[0].category = "quick";
        writeFileSync(cacheFile(env.project), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
        const closed = await seeded.close(env.home);
        assert.equal(closed.closed, true);
        assert.equal(closed.groupGone, true);
        assert.equal(closed.violations, "");

        const config = readConfig(env.project);
        config.classifier.enabled = false;
        writeConfigObject(env.project, config);
        const disabled = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        const before = await stats();
        await disabled.userTurn(SEED_PROMPT);
        const after = await stats();
        assertExactRequestDelta(before, after, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "disabled classifier ignores the persisted decision");
      },
    });
  });

  it("fuzzy cache hit avoids the classifier and an unrelated prompt still misses", async () => {
    assert.ok(FUZZY_SCORE >= THRESHOLD, `fuzzy fixture must be a real hit, score ${FUZZY_SCORE} < ${THRESHOLD}`);
    assert.notEqual(normalize(SEED_PROMPT), normalize(FUZZY_PROMPT), "fuzzy prompt must not normalize identically");
    await scenario({
      body: async ({ env, sessions }) => {
        const rpc = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        const first = await stats();
        await rpc.userTurn(SEED_PROMPT);
        const afterFirst = await stats();
        assertExactRequestDelta(first, afterFirst, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "seed turn classifies once");

        await rpc.userTurn(FUZZY_PROMPT);
        const afterFuzzy = await stats();
        assertExactRequestDelta(afterFirst, afterFuzzy, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, `fuzzy hit (jaccard ${FUZZY_SCORE})`);

        await rpc.userTurn(MISS_PROMPT);
        const afterMiss = await stats();
        assertExactRequestDelta(afterFuzzy, afterMiss, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "unrelated prompt is a miss control");
      },
    });
  });

  describe("native new admission after process restart", () => {
    it("restart preserves the cache hit with empty network violations", async () => {
      await scenario({
        body: async ({ env, sessions }) => {
          const first = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
          await first.userTurn(SEED_PROMPT);
          const closed = await first.close(env.home);
          assert.equal(closed.closed, true);
          assert.equal(closed.groupGone, true);
          assert.equal(closed.violations, "", "seed session must record no network violations");

          const before = await stats();
          const restarted = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
          await restarted.userTurn(SEED_PROMPT);
          const after = await stats();
          assertExactRequestDelta(before, after, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "native new after restart preserves shared hit");
          const restartReceipt = await restarted.close(env.home);
          assert.equal(restartReceipt.violations, "", "restarted session must record no network violations");
        },
      });
    });
  });

  it("O-T1: off revokes shared access and re-enable starts empty local cache", async () => {
    await offIsolationScenario();
  });

  it("O-T4: reload and inherit do not restore revoked shared authority", async () => {
    await reloadIsolationScenario();
  });

  it("O-T4: legacy conflict and invalid runtime state revoke shared access", async () => {
    await scenario({
      body: async ({ env, sessions }) => {
        await seedConflictingShared(env, sessions);
        const rpc = await startSharedRpc(env, sessions);
        const runtimePath = join(env.project, "bifrost-state.json");
        const bytes = readFileSync(cacheFile(env.project));
        writeFileSync(runtimePath, JSON.stringify({ classifierEnabled: false }));
        await rpc.prompt("/bifrost reload");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "legacy conflict off");
        writeFileSync(runtimePath, "{}");
        await rpc.prompt("/bifrost reload");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "legacy repair cannot restore shared access");
        writeFileSync(runtimePath, "{");
        await rpc.prompt("/bifrost reload");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "invalid state off");
        writeFileSync(runtimePath, "{}");
        await rpc.prompt("/bifrost reload");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "invalid state repair starts fresh");
        assert.deepEqual(readFileSync(cacheFile(env.project)), bytes);
      },
    });
  });

  it("O-T5: off preserves explicit tier, direct model rule, tier rule and fallback", async () => {
    await routePrecedenceScenario();
  });

  it("O-T4: ambiguous initial startup never uses seeded shared decisions", async () => {
    await startupIsolationScenario();
  });

  it("O-T4: custom startup identity cannot establish shared admission", async () => {
    await startupIsolationScenario(join(ROOT, "index.ts"), "179-explicit-startup-id");
  });

  it("O-T4: native fork retires parent shared authority", async () => {
    await forkIsolationScenario();
  });

  it("O-T4: persisted same-session resume cannot reopen shared authority", async () => {
    await resumeIsolationScenario();
  });

  for (const [priorOff, abrupt] of [[false, false], [false, true], [true, true]]) {
    it(`O-T4: persisted resume after ${abrupt ? "abrupt" : "clean"} exit with prior off=${priorOff}`, async () => {
      await resumeIsolationScenario(join(ROOT, "index.ts"), priorOff, abrupt);
    });
  }

  it("TTL expiry invalidates the entry using a persisted out-of-window timestamp", async () => {
    await scenario({
      body: async ({ env, sessions }) => {
        const seed = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await seed.userTurn(SEED_PROMPT);
        const seedReceipt = await seed.close(env.home);
        assert.equal(seedReceipt.violations, "", "seed session must record no network violations");

        // Deterministic TTL control: age the persisted entry past the configured window.
        const entries = readCacheEntries(env.project);
        assert.equal(entries.length, 1);
        entries[0].lastUsed = Date.now() - (TTL_HOURS + 1) * 60 * 60 * 1000;
        writeFileSync(cacheFile(env.project), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

        const before = await stats();
        const rpc = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await rpc.userTurn(SEED_PROMPT);
        const after = await stats();
        assertExactRequestDelta(before, after, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "expired entry reclassifies");
        const receipt = await rpc.close(env.home);
        assert.equal(receipt.violations, "", "expiry session must record no network violations");
      },
    });
  });

  it("a cache hit with no eligible candidate recomputes selection instead of dispatching the cached model", async () => {
    await scenario({
      body: async ({ env, sessions }) => {
        const seed = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await seed.userTurn(SEED_PROMPT);
        const seedReceipt = await seed.close(env.home);
        assert.equal(seedReceipt.violations, "", "seed session must record no network violations");

        // The cached tier "general" keeps its name but loses every candidate, so
        // late eligibility must be recomputed rather than honouring the stale
        // cached physical identity.
        const config = readConfig(env.project);
        config.models = { general: [], quick: [`fake/${ALTERNATE_MODEL}`] };
        config.default = "quick";
        writeConfigObject(env.project, config);

        const before = await stats();
        const rpc = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await rpc.userTurn(SEED_PROMPT);
        const after = await stats();
        // The cached tier still short-circuits the classifier, but the stale
        // cached model is never generated on and selection lands on the only
        // eligible pool.
        assertExactRequestDelta(before, after, { chat: 0, classifier: 0, quick: 1, alt: 0, decoy: 0 }, "stale cached identity is not dispatched");
        const receipt = await rpc.close(env.home);
        assert.equal(receipt.violations, "", "late-eligibility session must record no network violations");
      },
    });
  });

  it("cache disabled skips lookup and write without deleting prior entries", async () => {
    await scenario({
      body: async ({ env, sessions }) => {
        const seed = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await seed.userTurn(SEED_PROMPT);
        const seedReceipt = await seed.close(env.home);
        assert.equal(seedReceipt.violations, "", "seed session must record no network violations");

        const beforeBytes = readFileSync(cacheFile(env.project));
        const config = readConfig(env.project);
        config.cache.enabled = false;
        writeConfigObject(env.project, config);

        const before = await stats();
        const rpc = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await rpc.userTurn(SEED_PROMPT);
        const after = await stats();
        assertExactRequestDelta(before, after, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "disabled cache reclassifies");
        const receipt = await rpc.close(env.home);
        assert.equal(receipt.violations, "", "disabled-cache session must record no network violations");

        assert.deepEqual(readFileSync(cacheFile(env.project)), beforeBytes, "disabled cache must not delete or rewrite prior entries");
      },
    });
  });

  it("persists normalized prompt words and no response content", async () => {
    await scenario({
      body: async ({ env, sessions }) => {
        const rpc = await startSharedRpc({ home: env.home, work: env.work, extension: env.extension }, sessions);
        await rpc.userTurn(SEED_PROMPT);
        const receipt = await rpc.close(env.home);
        assert.equal(receipt.violations, "", "privacy session must record no network violations");

        const raw = readFileSync(cacheFile(env.project), "utf8");
        const entries = readCacheEntries(env.project);
        assert.equal(entries.length, 1);
        const entry = entries[0];
        assert.equal(entry.category, "general");
        assert.equal(entry.normalized, normalize(SEED_PROMPT));
        assert.deepEqual(
          Object.keys(entry).sort(),
          ["category", "hits", "lastUsed", "normalized", "semanticKey", "seq"],
          "persisted entry must hold only cache contract fields",
        );
        // Normalized prompt words only: no original casing, punctuation, or model output.
        assert.doesNotMatch(raw, /CANARY_Alpha/u, "cache must not persist original prompt casing");
        assert.doesNotMatch(raw, /"response"|"content"|"messages"/u, "cache must not persist response payloads");
        assert.doesNotMatch(raw, /gate released|"ok"/u, "cache must not persist provider output");
        assert.equal(Number.isFinite(entry.lastUsed), true);
        assert.equal(entry.hits >= 1, true);
      },
    });
  });

  it("O-T1 fault control: removal of the revocation fence must fail", async () => {
    await cacheAuthorityFault(
      "session.sharedCacheAdmitted = false;\n    session.localCacheEntries = [];",
      "session.localCacheEntries = [];",
      offIsolationScenario, /O-T1 re-enable must miss/u,
    );
  });

  it("O-T4 fault control: removing reload revocation must fail", async () => {
    await cacheAuthorityFault(
      "session.sharedCacheAdmitted = false;\n    session.localCacheEntries = [];",
      "session.localCacheEntries = [];",
      reloadIsolationScenario, /reload on must miss revoked shared cache/u,
    );
  });

  it("O-T4 fault control: admitting startup must fail", async () => {
    await cacheAuthorityFault(
      'event.reason === "new"',
      '(event.reason === "new" || event.reason === "startup")',
      startupIsolationScenario, /O-T4 startup must miss shared/u,
    );
  });

  it("O-T4 fault control: regranting shared authority on native fork must fail", async () => {
    await cacheAuthorityFault(
      'event.reason === "new"',
      '(event.reason === "new" || event.reason === "fork")',
      forkIsolationScenario, /O-T4 native fork must miss shared/u,
    );
  });

  it("O-T5: direct-model rule wins before a conflicting eligible shared decision", async () => {
    await directCachePrecedenceScenario();
  });

  it("O-T5 fault control: deleting direct-model precedence must fail", async () => {
    await cacheAuthorityFault(
      'if (pre && pre.includes("/") && !tiers.includes(pre)) {',
      'if (false) {',
      directCachePrecedenceScenario, /O-T5 direct model before conflicting cache/u, "classification-pipeline.ts",
    );
  });

  it("O-T4 fault control: admitting persisted startup or resume as new must fail", async () => {
    await cacheAuthorityFault(
      'event.reason === "new"',
      '(event.reason === "new" || event.reason === "startup" || event.reason === "resume")',
      resumeIsolationScenario, /O-T4 resumed must miss shared/u,
    );
  });

  it("O-T1 fault control: local write sent to shared partition must fail", async () => {
    await cacheAuthorityFault(
      "if (session.sharedCacheAdmitted === true) {",
      "if (session.sharedCacheAdmitted !== undefined) {",
      offIsolationScenario, /O-T1 fresh local hit/u,
    );
  });

  it("a changed classifier criterion (semantic key) invalidates the cached decision", async () => {
    assert.equal(await semanticInvalidationScenario(join(ROOT, "index.ts")), true, "semantic-key change must reclassify");
  });

  it("fault control: removing the semantic-key guard turns the named invalidation assertion RED", async () => {
    const sourcePath = join(ROOT, "cache.ts");
    const original = readFileSync(sourcePath, "utf8");
    const originalHash = sha256(original);
    const guard = "entry.lastUsed >= cutoff && (semanticKey === undefined || entry.semanticKey === semanticKey)";
    assert.ok(original.includes(guard), "semantic-key guard must exist before mutation");
    const mutated = original.replace(guard, "entry.lastUsed >= cutoff");
    assert.notEqual(mutated, original, "semantic-key guard mutation must apply");
    assert.notEqual(sha256(mutated), originalHash, "mutation must be a real source change");

    const copy = mkdtempSync(join(tmpdir(), "bifrost-cache-lifecycle-fault-"));
    try {
      for (const file of readdirSync(ROOT)) {
        if (file.endsWith(".ts") || file === "schema.json" || file === "package.json") copyFileSync(join(ROOT, file), join(copy, file));
      }
      copyModuleSources(ROOT, copy);
      cpSync(join(ROOT, "ui"), join(copy, "ui"), { recursive: true });
      symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
      writeFileSync(join(copy, "cache.ts"), mutated);

      // RED: the mutated private copy must fail the named assertion, not merely
      // start up or time out.
      const redError = await semanticInvalidationScenario(join(copy, "index.ts")).then(
        () => undefined,
        (error) => error,
      );
      assert.ok(redError, "mutated source must fail the semantic-key invalidation assertion");
      assert.match(String(redError.message), /semantic-key change reclassifies/u, "mutation must fail the named assertion");
      assert.equal(redError.name, "AssertionError", "mutation must fail by assertion, not by startup or runtime error");
      assert.equal(sha256(readFileSync(join(copy, "cache.ts"), "utf8")), sha256(mutated), "mutated copy must stay mutated");

      // GREEN: the untouched production source is still green and unchanged.
      const restored = await semanticInvalidationScenario(join(ROOT, "index.ts")).then(
        (value) => value,
        (error) => error,
      );
      assert.equal(restored, true, `restored source must reclassify after a semantic-key change: ${restored}`);
      assert.equal(sha256(readFileSync(sourcePath, "utf8")), originalHash, "production source must be unchanged");
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

/**
 * Shared body for the semantic-key case and its fault control: seed the cache,
 * change the classifier criteria (which changes the semantic key), then assert
 * that the next turn reclassified instead of reusing the stale decision.
 *
 * The named assertion lives here so the fault control observes exactly the
 * assertion a real regression would break.
 */
async function semanticInvalidationScenario(extension) {
  await scenario({
    fixtureOptions: { extension },
    body: async ({ env, sessions }) => {
      const seed = await startSharedRpc({ home: env.home, work: env.work, extension }, sessions);
      await seed.userTurn(SEED_PROMPT);
      const seedReceipt = await seed.close(env.home);
      assert.equal(seedReceipt.violations, "", "semantic-key seed session must record no network violations");

      const config = readConfig(env.project);
      config.classifier.criteria = { general: "changed criteria for the semantic key" };
      writeConfigObject(env.project, config);

      const before = await stats();
      const rpc = await startSharedRpc({ home: env.home, work: env.work, extension }, sessions);
      await rpc.userTurn(SEED_PROMPT);
      const after = await stats();
      assertExactRequestDelta(before, after, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "semantic-key change reclassifies");
      const receipt = await rpc.close(env.home);
      assert.equal(receipt.violations, "", "semantic-key session must record no network violations");
    },
  });
  return true;
}
async function offIsolationScenario(extension = join(ROOT, "index.ts")) {
  await scenario({
    fixtureOptions: { extension },
    body: async ({ env, sessions }) => {
      await seedConflictingShared(env, sessions);
      const a = await startSharedRpc(env, sessions);
      const b = await startSharedRpc(env, sessions);
      await expectTurn(a, SEED_PROMPT, { chat: 0, classifier: 0, quick: 1, alt: 0, decoy: 0 }, "A admitted shared hit");
      const bytes = readFileSync(cacheFile(env.project));
      await a.prompt("/bifrost classifier off");
      await expectTurn(a, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "O-T1 off bypass");
      assert.deepEqual(readFileSync(cacheFile(env.project)), bytes, "off must not write shared cache");
      await expectTurn(b, SEED_PROMPT, { chat: 0, classifier: 0, quick: 1, alt: 0, decoy: 0 }, "O-T2 unaffected B shared hit");
      await a.prompt("/bifrost classifier on");
      await expectTurn(a, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "O-T1 re-enable must miss");
      await expectTurn(a, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "O-T1 fresh local hit");
      assert.deepEqual(readFileSync(cacheFile(env.project)), bytes, "local write must not modify shared cache");
      await a.prompt("/bifrost classifier off");
      await a.prompt("/bifrost classifier on");
      await expectTurn(a, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "repeated off retires local decisions");
      assert.deepEqual(readFileSync(cacheFile(env.project)), bytes);
    },
  });
}

async function reloadIsolationScenario(extension = join(ROOT, "index.ts")) {
    await scenario({
      fixtureOptions: { extension },
      body: async ({ env, sessions }) => {
        await seedConflictingShared(env, sessions);
        const rpc = await startSharedRpc(env, sessions);
        const bytes = readFileSync(cacheFile(env.project));
        const config = readConfig(env.project);
        config.classifier.enabled = false;
        writeConfigObject(env.project, config);
        await rpc.prompt("/bifrost reload");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "reload off bypass");
        config.classifier.enabled = true;
        writeConfigObject(env.project, config);
        await rpc.prompt("/bifrost reload");
        await rpc.prompt("/bifrost classifier inherit");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "reload on must miss revoked shared cache");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "reload on fresh local hit");
        assert.deepEqual(readFileSync(cacheFile(env.project)), bytes);
        await rpc.prompt("/bifrost cache clear");
        await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "explicit clear also clears local decisions");
        assert.deepEqual(readCacheEntries(env.project), [], "local result must not repopulate cleared shared cache");
      },
    });
}

async function directCachePrecedenceScenario(extension = join(ROOT, "index.ts")) {
  await scenario({
    fixtureOptions: { extension },
    body: async ({ env, sessions }) => {
      await seedConflictingShared(env, sessions);
      const config = readConfig(env.project);
      config.rules = [{ pattern: ".*", model: "fake/chat" }];
      writeConfigObject(env.project, config);
      const rpc = await startSharedRpc(env, sessions);
      await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "O-T5 direct model before conflicting cache");
    },
  });
}

async function routePrecedenceScenario(extension = join(ROOT, "index.ts")) {
  await scenario({
    fixtureOptions: { extension },
    body: async ({ env, sessions }) => {
      await seedConflictingShared(env, sessions);
      const config = readConfig(env.project);
      config.rules = [
        { pattern: "^DIRECT_CASE", model: "fake/chat" },
        { pattern: "^TIER_CASE", model: "quick" },
      ];
      writeConfigObject(env.project, config);
      const rpc = await startSharedRpc(env, sessions);
      await rpc.prompt("/bifrost classifier off");
      const bytes = readFileSync(cacheFile(env.project));
      await expectTurn(rpc, "quick DIRECT_CASE", { chat: 0, classifier: 0, quick: 1, alt: 0, decoy: 0 }, "O-T5 inline tier wins");
      await expectTurn(rpc, "DIRECT_CASE", { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "O-T5 direct model rule");
      await expectTurn(rpc, "TIER_CASE", { chat: 0, classifier: 0, quick: 1, alt: 0, decoy: 0 }, "O-T5 tier rule");
      await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "O-T5 default instead of old shared tier");
      assert.deepEqual(readFileSync(cacheFile(env.project)), bytes);
    },
  });
}

async function resumeIsolationScenario(extension = join(ROOT, "index.ts"), priorOff = true, abrupt = false) {
  await scenario({
    fixtureOptions: { extension },
    body: async ({ env, sessions }) => {
      await seedConflictingShared(env, sessions);
      const rpc = await startSharedRpc({ ...env, persisted: true }, sessions);
      await expectTurn(rpc, SEED_PROMPT, { chat: 0, classifier: 0, quick: 1, alt: 0, decoy: 0 }, "positive native new");
      const saved = (await rpc.request({ type: "get_state" })).response.data;
      assert.ok(saved.sessionFile);
      if (priorOff) await rpc.prompt("/bifrost classifier off");
      if (abrupt) await rpc.interrupt();
      await rpc.close(env.home);
      const bytes = readFileSync(cacheFile(env.project));
      const resumed = startRpc({ ...env, resumeFile: saved.sessionFile });
      sessions.push(resumed);
      const observed = (await resumed.request({ type: "get_state" })).response.data;
      assert.equal(observed.sessionId, saved.sessionId, "actual same logical session resumed");
      await expectTurn(resumed, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "O-T4 resumed must miss shared");
      await expectTurn(resumed, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "resumed fresh local hit");
      assert.deepEqual(readFileSync(cacheFile(env.project)), bytes);
    },
  });
}

async function forkIsolationScenario(extension = join(ROOT, "index.ts")) {
  await scenario({
    fixtureOptions: { extension },
    body: async ({ env, sessions }) => {
      await seedConflictingShared(env, sessions);
      const rpc = await startSharedRpc({ ...env, persisted: true }, sessions);
      await expectTurn(rpc, SEED_PROMPT, { chat: 0, classifier: 0, quick: 1, alt: 0, decoy: 0 }, "native fork parent admitted shared hit");
      const parent = (await rpc.request({ type: "get_state" })).response.data;
      const messages = (await rpc.request({ type: "get_fork_messages" })).response.data.messages;
      assert.equal(typeof messages[0]?.entryId, "string", "real Pi provides user fork entry");
      const result = (await rpc.request({ type: "fork", entryId: messages[0].entryId })).response.data;
      assert.equal(result.cancelled, false);
      const child = (await rpc.request({ type: "get_state" })).response.data;
      assert.notEqual(child.sessionId, parent.sessionId, "native fork replaces logical identity");
      const bytes = readFileSync(cacheFile(env.project));
      await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "O-T4 native fork must miss shared");
      await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "native fork fresh local hit");
      assert.deepEqual(readFileSync(cacheFile(env.project)), bytes);
    },
  });
}

async function startupIsolationScenario(extension = join(ROOT, "index.ts"), sessionId) {
  await scenario({
    fixtureOptions: { extension },
    body: async ({ env, sessions }) => {
      await seedConflictingShared(env, sessions);
      const bytes = readFileSync(cacheFile(env.project));
      const rpc = startRpc({ ...env, sessionId });
      sessions.push(rpc);
      await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 1, quick: 0, alt: 0, decoy: 0 }, "O-T4 startup must miss shared");
      await expectTurn(rpc, SEED_PROMPT, { chat: 1, classifier: 0, quick: 0, alt: 0, decoy: 0 }, "startup local hit");
      assert.deepEqual(readFileSync(cacheFile(env.project)), bytes, "startup local partition stays private");
    },
  });
}

async function cacheAuthorityFault(anchor, replacement, runScenario, expectedFailure, sourceFile = "index.ts") {
  const source = join(ROOT, sourceFile);
  const original = readFileSync(source, "utf8");
  assert.equal(original.split(anchor).length, 2, "fault anchor must occur exactly once");
  const mutated = original.replace(anchor, replacement);
  assert.notEqual(sha256(mutated), sha256(original));
  const copy = mkdtempSync(join(tmpdir(), "bifrost-cache-authority-fault-"));
  try {
    for (const file of readdirSync(ROOT)) {
      if (file.endsWith(".ts") || file === "schema.json" || file === "package.json") {
        copyFileSync(join(ROOT, file), join(copy, file));
      }
    }
    copyModuleSources(ROOT, copy);
    cpSync(join(ROOT, "ui"), join(copy, "ui"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
    writeFileSync(join(copy, sourceFile), mutated);
    await assert.rejects(runScenario(join(copy, "index.ts")), {
      name: "AssertionError",
      message: expectedFailure,
    });
    assert.equal(sha256(readFileSync(join(copy, sourceFile), "utf8")), sha256(mutated));
    assert.equal(sha256(readFileSync(source, "utf8")), sha256(original));
    await runScenario(join(ROOT, "index.ts"));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
