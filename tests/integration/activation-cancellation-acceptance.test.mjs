import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
import { describe, it } from "node:test";
import { makeModel } from "../helpers.ts";
import bifrostExtension from "../../index.ts";
import { TYPE_SAFE_API_KEY_ENV } from "../../classifier-backends.ts";
import { copyModuleSources } from "../../scripts/module-tests.mjs";
import { ProviderCooldownStore } from "../../provider-cooldowns.ts";

function strictConfig(overrides = {}) {
  return {
    schemaVersion: 2,
    enabled: true,
    default: "restricted",
    strategy: "first",
    classifier: { enabled: false },
    models: { restricted: ["fixture/missing"] },
    tierPolicies: { restricted: { fallbackTiers: [] } },
    rules: [],
    ...overrides,
  };
}

function makeHarness(config, available = [], options = {}) {
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousTypeSafeKey = process.env[TYPE_SAFE_API_KEY_ENV];
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-activation-cancel-"));
  const agentDir = join(cwd, "agent");
  const configDir = join(cwd, ".pi");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, "bifrost.json");
  const writeConfig = (next) => writeFileSync(configPath, JSON.stringify(next));
  writeConfig(config);
  process.chdir(cwd);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env[TYPE_SAFE_API_KEY_ENV];

  const selected = [];
  // Every activation/dispatch attempt, recorded before the host hook resolves so
  // a rejected or throwing activation still counts as an attempted dispatch.
  const dispatchAttempts = [];
  const notices = [];
  const editor = { value: "" };
  const active = options.active ?? makeModel("fixture", "active");
  const modelRegistry = {
    getAvailable: () => available,
    find: (provider, id) => available.find((model) => model.provider === provider && model.id === id),
    getProviderAuthStatus: () => ({ configured: false }),
    getModelOfType: (type, provider, id) => options.classifierModel?.provider === provider && options.classifierModel.id === id ? options.classifierModel : undefined,
    getAvailableOfType: async () => options.classifierModel ? [options.classifierModel] : [],
    classify: options.classify ?? (async () => { throw new Error("unexpected fake classifier request"); }),
    streamSimple: options.streamSimple,
    refresh: options.refresh ?? (async () => ({ refreshed: [], errors: [] })),
  };
  const sessionManager = {
    getBranch: () => [],
    getSessionId: () => options.sessionId,
    getHeader: () => ({ id: options.sessionId }),
  };
  const ui = {
    getEditorText: () => editor.value,
    setEditorText: (text) => { editor.value = text; },
    setWidget: () => {},
    setStatus: () => {
      if (options.statusThrows || (options.statusThrowsAfterSetModel && selected.length > 0)) {
        throw new Error("injected status cleanup failure");
      }
    },
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    notify: (message) => { notices.push(String(message)); },
    custom: async () => null,
    theme: { fg: (_color, text) => text },
  };
  const ctx = {
    cwd,
    mode: options.mode ?? "rpc",
    hasUI: options.mode === "tui",
    model: active,
    modelRegistry,
    sessionManager,
    ui,
    signal: undefined,
    thinkingLevel: "low",
  };
  let input;
  const commands = {};
  let definition;
  const pi = {
    registerVirtualModel: (registered) => { definition = registered; },
    registerCommand: (name, opts) => { commands[name] = opts.handler; },
    on: (event, handler) => { if (event === "input") input = handler; return () => {}; },
    setModel: async (model) => {
      dispatchAttempts.push(`${model.provider}/${model.id}`);
      selected.push(`${model.provider}/${model.id}`);
      return options.setModel ? options.setModel(model) : true;
    },
  };
  const extension = options.extension ?? bifrostExtension;
  extension(pi);
  if (!input || !definition?.route) throw new Error("extension did not register required hooks");

  return {
    cwd,
    ctx,
    input: async (event = { text: "do the task", source: "interactive", streamingBehavior: "steer" }) => input(event, ctx),
    command: async (name, args = "") => {
      if (!commands[name]) throw new Error(`unknown command ${name}`);
      return commands[name](args, ctx);
    },
    route: definition.route,
    selected,
    dispatchAttempts,
    notices,
    editor,
    cleanup: () => {
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousTypeSafeKey === undefined) delete process.env[TYPE_SAFE_API_KEY_ENV];
      else process.env[TYPE_SAFE_API_KEY_ENV] = previousTypeSafeKey;
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

function sendInput(harness, text = "do the task") {
  return harness.input({ text, source: "interactive", streamingBehavior: "steer" });
}

function latch() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function assertStaleClassifierTurn({ mode, boundary, settled, dispatchAttempts, before, after }) {
  if (mode === "physical") assert.deepEqual(settled.result, { action: "handled" }, "O-T3 physical stale turn is handled");
  else assert.match(String(settled.error?.message), /classifier|context|aborted|configured tier/i, "O-T3 virtual stale route is rejected");
  const authorizedActivations = boundary === "activation" ? ["fixture/allowed"] : [];
  assert.deepEqual(dispatchAttempts, authorizedActivations, "O-T3 no stale physical activation");
  assert.equal(after, before, "O-T3 stale completion cannot persist a cache decision");
  return authorizedActivations;
}

async function classifierOffRace(extension, mode, backend, boundary, CooldownStore = ProviderCooldownStore) {
  const target = makeModel("fixture", "allowed");
  const started = latch();
  const held = latch();
  let calls = 0;
  const nativeResult = {
    api: "systemone", provider: "typesafe", model: "fixture",
    answers: { tier: { type: "choice", choice: "restricted", confidence: 0.9, probabilities: { restricted: 1 } } },
    stopReason: "stop", timestamp: Date.now(),
  };
  const judgment = async () => {
    calls += 1;
    if (boundary === "backend" && calls === 1) {
      started.release();
      await held.promise; // Deliberately ignores cancellation.
    }
    return backend === "prompt" ? { content: [{ type: "text", text: "restricted" }] } : nativeResult;
  };
  const originalClaim = CooldownStore.prototype.claimTrial;
  const harness = makeHarness(strictConfig({
    models: { restricted: ["fixture/allowed"] },
    cache: { enabled: true, threshold: 1 },
    classifier: {
      enabled: true, backend, model: "fixture/allowed", fallback: "regex",
      criteria: { restricted: "Bounded fixture work." }, minConfidence: 0.1,
      piNative: { model: "typesafe/fixture", timeoutMs: 5000, maxAttempts: 1 },
    },
  }), [target], {
    extension, sessionId: `off-race-${mode}-${backend}-${boundary}`,
    classifierModel: { type: "classifier", provider: "typesafe", id: "fixture" },
    classify: judgment, streamSimple: () => ({ result: judgment }),
    setModel: async () => {
      if (boundary === "activation" && calls === 1) {
        started.release();
        await held.promise;
      }
      return true;
    },
  });
  const cachePath = join(harness.cwd, ".pi", "bifrost-cache.jsonl");
  const cacheBytes = () => {
    try { return readFileSync(cachePath, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  };
  const before = cacheBytes();
  let pending;
  let deadline;
  const timeout = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new Error("classifier-off race exceeded 5-second deadline")), 5000);
  });
  const turn = () => mode === "physical" ? sendInput(harness, "bounded race task") : harness.route({
    model: harness.ctx.model, reason: "user", thinkingLevel: "low",
    messages: [{ role: "user", content: [{ type: "text", text: "bounded race task" }] }],
  }, harness.ctx);
  try {
    if (boundary === "admission") {
      CooldownStore.prototype.claimTrial = async function (...args) {
        started.release();
        await held.promise;
        return originalClaim.apply(this, args);
      };
    }
    pending = turn().then((result) => ({ result }), (error) => ({ error }));
    await Promise.race([started.promise, timeout]);
    assert.equal(calls, 1, "O-T3 reached selected boundary after exactly one classifier call");
    await harness.command("bifrost", "classifier off");
    await harness.command("bifrost", "classifier on");
    const noticesBeforeRelease = harness.notices.length;
    held.release();
    const settled = await Promise.race([pending, timeout]);
    assert.equal(harness.notices.slice(noticesBeforeRelease).some((notice) => notice.includes(" → ")), false,
      "O-T3 stale completion cannot publish a new route decision");
    const authorizedActivations = assertStaleClassifierTurn({
      mode, boundary, settled, dispatchAttempts: harness.dispatchAttempts, before, after: cacheBytes(),
    });
    CooldownStore.prototype.claimTrial = originalClaim;
    const fresh = await turn();
    assert.equal(calls, 2, "O-T3 fresh turn must classify, not reuse stale decision");
    if (mode === "virtual") assert.equal(fresh.model.id, target.id);
    else assert.deepEqual(harness.dispatchAttempts, [...authorizedActivations, "fixture/allowed"], "fresh physical turn activates once");
    await turn();
    assert.equal(calls, 2, "O-T3 fresh local result is reusable");
  } finally {
    held.release();
    await pending;
    clearTimeout(deadline);
    CooldownStore.prototype.claimTrial = originalClaim;
    harness.cleanup();
  }
}

async function withClassifierFault(anchor, replacement, check) {
  const source = readFileSync(join(ROOT, "index.ts"), "utf8");
  assert.equal(source.split(anchor).length, 2, "classifier fault anchor is unique");
  const copy = mkdtempSync(join(tmpdir(), "bifrost-off-fault-"));
  try {
    for (const file of readdirSync(ROOT)) {
      if (file.endsWith(".ts") || file === "schema.json" || file === "package.json") copyFileSync(join(ROOT, file), join(copy, file));
    }
    copyModuleSources(ROOT, copy);
    cpSync(join(ROOT, "ui"), join(copy, "ui"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
    writeFileSync(join(copy, "index.ts"), source.replace(anchor, replacement));
    const extension = (await import(pathToFileURL(join(copy, "index.ts")).href)).default;
    const { ProviderCooldownStore: CooldownStore } = await import(pathToFileURL(join(copy, "provider-cooldowns.ts")).href);
    await check(extension, CooldownStore);
    assert.equal(readFileSync(join(ROOT, "index.ts"), "utf8"), source, "fault leaves production source unchanged");
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

describe("activation cancellation acceptance", { timeout: 120_000 }, () => {
  it("O-T3 fault: virtual dispatch generation guard rejects stale admission", async () => {
    const anchor = 'if (classifierDispatchGuardEnabled\n          && (classifierDispatchGeneration === undefined || !classifierDispatchSession\n            || !classifierSessionIsCurrent(ctx.sessionManager, classifierDispatchSession, classifierDispatchGeneration))) {';
    await withClassifierFault(anchor, 'if (false) {', async (extension, CooldownStore) => {
      await assert.rejects(classifierOffRace(extension, "virtual", "prompt", "admission", CooldownStore), {
        name: "AssertionError", message: /O-T3 virtual stale route is rejected/u,
      });
    });
    await classifierOffRace(bifrostExtension, "virtual", "prompt", "admission");
  });

  it("O-T3 fault: physical route guard prevents stale activation", async () => {
    await withClassifierFault(
      'physicalDimoutCurrent() && (!enabled || classifierSessionIsCurrent(ctx.sessionManager, session, generation));',
      'physicalDimoutCurrent();',
      async (extension, CooldownStore) => {
        await assert.rejects(classifierOffRace(extension, "physical", "pi-native", "admission", CooldownStore), {
          name: "AssertionError", message: /O-T3 no stale physical activation/u,
        });
      },
    );
  });

  it("O-T3 fault: final physical admission has an independent pre-activation guard", async () => {
    await withClassifierFault(
      '&& (!admissionClassifier || classifierSessionIsCurrent(admissionSession, admissionClassifier.session, admissionClassifier.generation))',
      '&& true',
      async (extension, CooldownStore) => { await classifierOffRace(extension, "physical", "prompt", "admission", CooldownStore); },
    );
  });

  it("O-T3 fault: producer generation guard is backed by route authority", async () => {
    await withClassifierFault(
      'const current: ClassificationResult = classifierSessionIsCurrent(ctx.sessionManager, session, generation)\n      ? result',
      'const current: ClassificationResult = true\n      ? result',
      async (extension) => { await classifierOffRace(extension, "virtual", "pi-native", "backend"); },
    );
  });
  for (const [mode, backend, boundary] of [
    ["physical", "pi-native", "backend"], ["physical", "pi-native", "admission"], ["physical", "pi-native", "activation"],
    ["physical", "prompt", "backend"], ["physical", "prompt", "admission"], ["physical", "prompt", "activation"],
    ["virtual", "pi-native", "backend"], ["virtual", "pi-native", "admission"],
    ["virtual", "prompt", "backend"], ["virtual", "prompt", "admission"],
  ]) {
    it(`O-T3: ${mode} ${backend} rejects off/on at ${boundary}`, async () => {
      await classifierOffRace(bifrostExtension, mode, backend, boundary);
    });
  }
  it("O-T5: disabled classifier preserves configured fallback and physical continuation", async () => {
    const active = makeModel("fixture", "allowed");
    const harness = makeHarness(strictConfig({
      models: { restricted: ["fixture/allowed"] }, classifier: { enabled: false }, cache: { enabled: true },
    }), [active], { active, sessionId: "off-continuation" });
    const request = (reason) => ({
      model: active, reason, previous: { model: active, thinkingLevel: "low" }, thinkingLevel: "low",
      messages: [{ role: "user", content: [{ type: "text", text: "unmatched zero tier task" }] }],
    });
    try {
      assert.deepEqual(await sendInput(harness), { action: "continue" }, "O-T5 physical fallback keeps already active model");
      assert.deepEqual(harness.dispatchAttempts, [], "fallback must not reactivate the already active model");
      assert.equal((await harness.route(request("user"), harness.ctx)).model, active, "O-T5 Auto uses configured default without classifier");
      for (const reason of ["tool", "retry"]) {
        assert.equal((await harness.route(request(reason), harness.ctx)).model, active, `O-T5 ${reason} keeps original physical model`);
      }
    } finally {
      harness.cleanup();
    }
  });

  it("handles false and throwing physical activation without late dispatch", async () => {
    for (const activate of [async () => false, async () => { throw new Error("injected activation failure"); }]) {
      const target = makeModel("fixture", "allowed");
      const harness = makeHarness(strictConfig({ models: { restricted: ["fixture/allowed"] } }), [target], {
        mode: "tui",
        setModel: activate,
      });
      try {
        assert.deepEqual(await sendInput(harness), { action: "handled" });
        assert.deepEqual(harness.selected, ["fixture/allowed"]);
        assert.ok(harness.notices.some((message) => /could not activate fixture\/allowed/i.test(message)),
          "activation failure must surface an actionable user-visible error, not fail silently");
      } finally {
        harness.cleanup();
      }
    }
  });

  it("stops an aborted registry wait and preserves a newer editor draft", async () => {
    let markRefreshStarted;
    const refreshStarted = new Promise((resolve) => { markRefreshStarted = resolve; });
    const refreshGate = new Promise(() => {});
    const controller = new AbortController();
    const target = makeModel("fixture", "allowed");
    const harness = makeHarness(strictConfig({ classifier: { enabled: true } }), [target], {
      mode: "tui",
      refresh: async () => { markRefreshStarted(); return refreshGate; },
    });
    harness.ctx.signal = controller.signal;
    harness.editor.value = "original request";
    let deadline;
    try {
      const input = sendInput(harness, "original request");
      const timeout = new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("strict abort test exceeded 5-second deadline")), 5000);
      });
      await Promise.race([refreshStarted, timeout]);
      harness.editor.value = "newer draft";
      controller.abort();
      assert.deepEqual(await Promise.race([input, timeout]), { action: "handled" });
      assert.equal(harness.editor.value, "newer draft");
      assert.deepEqual(harness.selected, []);
      assert.deepEqual(harness.dispatchAttempts, [], "an aborted registry wait must make no activation attempt");
    } finally {
      if (deadline) clearTimeout(deadline);
      harness.cleanup();
    }
  });

  it("does not dispatch after a late classifier result", async () => {
    const controller = new AbortController();
    let markClassificationStarted;
    const classificationStarted = new Promise((resolve) => { markClassificationStarted = resolve; });
    let releaseClassification;
    const classificationGate = new Promise((resolve) => { releaseClassification = resolve; });
    const classifierModel = { type: "classifier", provider: "typesafe", id: "fixture" };
    const target = makeModel("fixture", "allowed");
    const harness = makeHarness(strictConfig({
      models: { restricted: ["fixture/allowed"] },
      classifier: {
        enabled: true,
        backend: "pi-native",
        criteria: { restricted: "Bounded fixture classification criterion." },
        minConfidence: 0.1,
        piNative: { model: "typesafe/fixture", timeoutMs: 5000, maxAttempts: 1 },
      },
    }), [target], {
      classifierModel,
      classify: async () => { markClassificationStarted(); return classificationGate; },
    });
    harness.ctx.signal = controller.signal;
    let deadline;
    try {
      const input = sendInput(harness);
      const timeout = new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("classifier cancellation test exceeded 5-second deadline")), 5000);
      });
      await Promise.race([classificationStarted, timeout]);
      releaseClassification({
        api: "systemone",
        provider: "typesafe",
        model: "fixture",
        answers: { tier: { type: "choice", choice: "restricted", confidence: 0.9, probabilities: { restricted: 1 } } },
        stopReason: "stop",
        timestamp: Date.now(),
      });
      controller.abort();
      assert.deepEqual(await Promise.race([input, timeout]), { action: "handled" });
      assert.deepEqual(harness.selected, []);
      assert.deepEqual(harness.dispatchAttempts, [], "a late classifier result must make no activation attempt");
    } finally {
      if (deadline) clearTimeout(deadline);
      harness.cleanup();
    }
  });

  it("lets a manual pin win over an in-flight registry refresh", async () => {
    let markRefreshStarted;
    const refreshStarted = new Promise((resolve) => { markRefreshStarted = resolve; });
    let releaseRefresh;
    const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
    const target = makeModel("fixture", "allowed");
    const active = makeModel("fixture", "active");
    const harness = makeHarness(strictConfig({
      models: { restricted: ["fixture/allowed"] },
      classifier: { enabled: true, backend: "prompt", fallback: "regex" },
    }), [target, active], {
      active,
      refresh: async () => { markRefreshStarted(); await refreshGate; return { refreshed: [], errors: [] }; },
    });
    let deadline;
    try {
      const input = sendInput(harness);
      const timeout = new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("manual pin race exceeded 5-second deadline")), 5000);
      });
      await Promise.race([refreshStarted, timeout]);
      await harness.command("bifrost", "pin");
      releaseRefresh();
      assert.deepEqual(await Promise.race([input, timeout]), { action: "continue" });
      assert.deepEqual(harness.selected, []);
      assert.deepEqual(harness.dispatchAttempts, [], "a manual pin must make no automatic activation attempt");
    } finally {
      if (deadline) clearTimeout(deadline);
      releaseRefresh?.();
      harness.cleanup();
    }
  });

  it("fault control: removing the late-abort guard allows forbidden late dispatch", async () => {
    const sha256 = (text) => createHash("sha256").update(text).digest("hex");
    const original = readFileSync(join(ROOT, "index.ts"), "utf8");
    const guard = `      if (ctx.signal?.aborted) {
        endClassify({ kind: classification.kind, outcome: "aborted" });
        endInput({ outcome: "aborted" });
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing was cancelled; the turn was not sent. Resubmit after repair.")
          : defaultAction;
      }`;
    assert.ok(original.includes(guard), "late-abort guard must exist in production source");
    const mutantSource = original.replace(guard, "      console.error('MUTANT_GUARD_REMOVED_REACHED');");
    assert.notEqual(mutantSource, original, "fault injection must change the production source");

    const scratch = mkdtempSync(join(tmpdir(), "bifrost-activation-fault-"));
    const copyDir = join(scratch, "src");
    mkdirSync(copyDir, { recursive: true });
    for (const file of readdirSync(ROOT)) {
      if (file.endsWith(".ts") || file === "schema.json") copyFileSync(join(ROOT, file), join(copyDir, file));
    }
    copyModuleSources(ROOT, copyDir);
    cpSync(join(ROOT, "ui"), join(copyDir, "ui"), { recursive: true });
    writeFileSync(join(copyDir, "index.ts"), mutantSource);
    symlinkSync(join(ROOT, "node_modules"), join(copyDir, "node_modules"));
    const mutantExtension = (await import(pathToFileURL(join(copyDir, "index.ts")).href + `?fault=${Date.now()}`)).default;

    // Hard admission turns the aborted classifier result into a default-tier
    // fallback before the late-abort guard, and disabling reliability removes the
    // provider-admission abort gate. The late-abort guard is then the only abort
    // gate left between classification and dispatch, so removing it is observable.
    const faultConfig = () => strictConfig({
      models: { restricted: ["fixture/allowed"] },
      reliability: { enabled: false },
      economics: {
        mode: "policy",
        scopes: { selected: { kind: "model", model: "fixture/allowed" } },
        sources: [{ id: "manual", scopeRef: "selected", authority: "declared" }],
        admission: [{ id: "daily", scopeRef: "selected", windowId: "day", reserveRatio: 0.2, unknown: "block" }],
        observations: [{
          sourceId: "manual", scopeRef: "selected", billing: "metered", observedAt: 100,
          expiresAt: 8_000_000_000_000_000, revision: 1,
          windows: [{ id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.4 }],
        }],
      },
      classifier: {
        enabled: true,
        backend: "pi-native",
        criteria: { restricted: "Bounded fixture classification criterion." },
        minConfidence: 0.1,
        piNative: { model: "typesafe/fixture", timeoutMs: 5000, maxAttempts: 1 },
      },
    });
    const classifierModel = { type: "classifier", provider: "typesafe", id: "fixture" };
    const classificationResult = () => ({
      api: "systemone",
      provider: "typesafe",
      model: "fixture",
      answers: { tier: { type: "choice", choice: "restricted", confidence: 0.9, probabilities: { restricted: 1 } } },
      stopReason: "stop",
      timestamp: Date.now(),
    });

    // Deterministic sequence: start the turn, abort while the classifier gate is
    // still pending, yield a macrotask so the abort has taken effect, then release
    // the classification result. This exercises the mutant's missing guard.
    const runGatedAbort = async (extension) => {
      let releaseClassification;
      const classificationGate = new Promise((resolve) => { releaseClassification = resolve; });
      let markClassificationStarted;
      const classificationStarted = new Promise((resolve) => { markClassificationStarted = resolve; });
      const target = makeModel("fixture", "allowed");
      const harness = makeHarness(faultConfig(), [target], {
        classifierModel,
        extension,
        classify: async () => { markClassificationStarted(); return classificationGate; },
      });
      const controller = new AbortController();
      harness.ctx.signal = controller.signal;
      let deadline;
      try {
        const input = harness.input({ text: "do the task", source: "interactive", streamingBehavior: "steer" });
        const timeout = new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error("fault control exceeded 5-second deadline")), 5000);
        });
        await Promise.race([classificationStarted, timeout]);
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 0));
        releaseClassification(classificationResult());
        const result = await Promise.race([input, timeout]);
        return { harness, result };
      } catch (error) {
        harness.cleanup();
        throw error;
      } finally {
        if (deadline) clearTimeout(deadline);
      }
    };

    // The fault-sensitive assertion: under abort no model may be selected and no
    // activation may be attempted.
    const assertNoForbiddenLateDispatch = (run, label) => {
      assert.deepEqual(run.harness.selected, [],
        "late-abort guard removal must allow forbidden late dispatch");
      assert.deepEqual(run.harness.dispatchAttempts, [],
        "late-abort guard removal must allow forbidden late dispatch");
      assert.deepEqual(run.result, { action: "handled" }, `${label} must handle the aborted turn`);
    };

    try {
      // GREEN reference: pristine production extension passes the assertion.
      const pristine = await runGatedAbort(bifrostExtension);
      try {
        assertNoForbiddenLateDispatch(pristine, "pristine");
      } finally {
        pristine.harness.cleanup();
      }

      // RED fault: the guard-removed mutant must fail that exact assertion, and the
      // failure must be the named AssertionError, not a startup or syntax failure.
      const mutant = await runGatedAbort(mutantExtension);
      try {
        assert.throws(
          () => assertNoForbiddenLateDispatch(mutant, "mutant"),
          (error) => error instanceof assert.AssertionError
            && /late-abort guard removal must allow forbidden late dispatch/.test(error.message),
          "the guard-removed mutant must fail the forbidden-dispatch assertion",
        );
        assert.deepEqual(mutant.harness.dispatchAttempts, ["fixture/allowed"],
          "the forbidden late dispatch must be observable in the harness dispatch counter");
      } finally {
        mutant.harness.cleanup();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    assert.equal(sha256(readFileSync(join(ROOT, "index.ts"), "utf8")), sha256(original),
      "production index.ts must remain byte-identical after the fault control restored the copy");
  });
});
