import assert from "node:assert/strict";
import { createServer } from "node:http";
import { appendFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { createOwnedRunner } from "../fixtures/owned-process.mjs";
import { assertOutboundFence, fixtureChildEnv } from "../fixtures/faux-harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const child = join(root, "tests", "fixtures", "native-classifier-child.mjs");
const guard = join(root, "scripts", "test-outbound-guard.cjs");
const credentials = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "TYPESAFE_API_KEY", "HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];

const { state: runnerState, runNode } = createOwnedRunner({ defaultTimeoutMs: 90000 });

async function verifyHistoryCounts(runChild, violations) {
  for (const count of ["default", "1", "10"]) {
    const history = await runChild({ BIFROST_CONTEXT_ENABLED: "1", BIFROST_CONTEXT_HISTORY_COUNT: count }, join(root, "tests/fixtures/native-typesafe-context-child.mjs"));
    assert.equal(history.status, 0, `${history.stdout}\n${history.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", `history count ${count} scenario made blocked outbound attempt`);
  }
}

it("routes real AgentSession through Pi-native classifier behind a proven deny-all fence", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-native-classifier-"));
  const violations = join(scratch, "network-violations.log");
  const server = createServer((_request, response) => response.end("allowed loopback fixture"));
  writeFileSync(violations, "");
  const previousCredentials = Object.fromEntries(credentials.map((name) => [name, process.env[name]]));
  let cleanupVerified = false;
  let cleanupSafe = true;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    const forbiddenPort = port === 65535 ? 65534 : port + 1;
    for (const name of credentials) process.env[name] = "ambient-secret-fixture";
    const isolatedEnv = {
      PATH: process.env.PATH,
      HOME: join(scratch, "home"),
      BIFROST_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${port}`,
      BIFROST_TEST_NETWORK_VIOLATIONS: violations,
      BIFROST_NATIVE_CLASSIFIER_SCRATCH: scratch,
      NODE_OPTIONS: `--require=${guard}`,
    };
    const childEnv = { ...isolatedEnv };
    delete childEnv.BIFROST_TEST_ALLOWED_ORIGIN;
    childEnv.BIFROST_TEST_DENY_ALL = "1";
    for (const name of credentials) assert.equal(isolatedEnv[name], undefined, `${name} must not enter child env`);

    cleanupSafe = false;
    const probe = await runNode(["-e", `
      const net = require("node:net");
      const tls = require("node:tls");
      const dgram = require("node:dgram");
      (async () => {
        const allowed = await fetch("http://127.0.0.1:${port}");
        if (await allowed.text() !== "allowed loopback fixture") process.exitCode = 8;
        for (const attempt of [
          () => fetch("https://127.0.0.1:${forbiddenPort}"),
          () => fetch("http://127.0.0.1:${forbiddenPort}"),
        ]) { try { await attempt(); } catch {} }
        try {
          const socket = new net.Socket();
          socket.on("error", () => {});
          socket.connect({ port: ${forbiddenPort}, host: "127.0.0.1" });
          socket.destroy();
        } catch {}
        try {
          const tlsSocket = tls.connect({ port: ${forbiddenPort}, host: "127.0.0.1" });
          tlsSocket.on("error", () => {});
          tlsSocket.destroy();
        } catch {}
        try {
          const udp = dgram.createSocket("udp4");
          udp.on("error", () => {});
          udp.send(Buffer.from("fixture"), ${forbiddenPort}, "127.0.0.1", () => { try { udp.close(); } catch {} });
        } catch {}
        if (${JSON.stringify(credentials)}.some((name) => process.env[name] !== undefined)) process.exitCode = 9;
      })();
    `], { cwd: root, env: isolatedEnv });
    assert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
    cleanupSafe = probe.groupTerminated === true;
    const attempts = readFileSync(violations, "utf8");
    assert.match(attempts, /blocked fetch to https:\/\/127\.0\.0\.1:/);
    assert.match(attempts, /blocked fetch to http:\/\/127\.0\.0\.1:/);
    assert.match(attempts, /blocked socket connection to 127\.0\.0\.1:/);
    assert.match(attempts, /blocked UDP datagram to 127\.0\.0\.1/);

    writeFileSync(violations, "");
    cleanupSafe = false;
    const denyAllProbe = await runNode(["-e", `
      const net = require("node:net");
      const dgram = require("node:dgram");
      (async () => {
        let allowedOriginReached = false;
        try {
          await fetch("http://127.0.0.1:${port}");
          allowedOriginReached = true;
        } catch {}
        try {
          const socket = new net.Socket();
          socket.on("error", () => {});
          socket.connect({ port: ${port}, host: "127.0.0.1" });
          socket.destroy();
        } catch {}
        try {
          const udp = dgram.createSocket("udp4");
          udp.on("error", () => {});
          udp.send(Buffer.from("fixture"), ${port}, "127.0.0.1", () => { try { udp.close(); } catch {} });
        } catch {}
        if (allowedOriginReached) process.exitCode = 10;
      })();
    `], { cwd: root, env: childEnv });
    cleanupSafe = denyAllProbe.groupTerminated === true;
    assert.equal(denyAllProbe.status, 0, `${denyAllProbe.stdout}\n${denyAllProbe.stderr}`);
    const denyAllAttempts = readFileSync(violations, "utf8");
    assert.match(denyAllAttempts, new RegExp(`blocked fetch to http://127\\.0\\.0\\.1:${port}`));
    assert.match(denyAllAttempts, new RegExp(`blocked socket connection to 127\\.0\\.0\\.1:${port}`));
    assert.match(denyAllAttempts, /blocked UDP datagram to 127\.0\.0\.1/);

    let runCounter = 0;
    async function runChild(extraEnv, childPath = child) {
      runCounter += 1;
      const runScratch = join(scratch, `run-${runCounter}`);
      mkdirSync(runScratch, { recursive: true });
      writeFileSync(violations, "");
      cleanupSafe = false;
      const result = await runNode(["--test", "--experimental-strip-types", childPath], { cwd: root, env: { ...childEnv, BIFROST_NATIVE_CLASSIFIER_SCRATCH: runScratch, ...extraEnv }, timeoutMs: 90000 });
      cleanupSafe = result.groupTerminated === true;
      return result;
    }

    const green = await runChild({});
    assert.equal(green.status, 0, `${green.stdout}\n${green.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "native classifier AgentSession made blocked outbound attempt");

    const autoPick = await runChild({ BIFROST_NATIVE_CLASSIFIER_SCENARIO: "auto-pick" });
    assert.equal(autoPick.status, 0, `${autoPick.stdout}\n${autoPick.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "auto-pick scenario made blocked outbound attempt");

    const precedence = await runChild({ BIFROST_NATIVE_CLASSIFIER_SCENARIO: "backend-precedence" });
    assert.equal(precedence.status, 0, `${precedence.stdout}\n${precedence.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "backend precedence scenario made blocked outbound attempt");

    const deadline = await runChild({ BIFROST_NATIVE_CLASSIFIER_SCENARIO: "deadline-late" });
    assert.equal(deadline.status, 0, `${deadline.stdout}\n${deadline.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "deadline scenario made blocked outbound attempt");

    // The only case that observes a command's visible output through a real
    // AgentSession: `preview` is dispatched by Pi, not by a handler mock.
    const preview = await runChild({ BIFROST_NATIVE_CLASSIFIER_SCENARIO: "preview-command" });
    assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
    assert.match(preview.stdout, /ℹ pass 1\b/u, "preview command scenario must run its single assertion group");
    assert.match(preview.stdout, /ℹ fail 0\b/u, "preview command scenario must not report a failure");
    assert.equal(readFileSync(violations, "utf8"), "", "preview command scenario made blocked outbound attempt");

    const typeSafeBaseline = await runChild({}, join(root, "tests/fixtures/native-typesafe-context-child.mjs"));
    assert.equal(typeSafeBaseline.status, 0, `${typeSafeBaseline.stdout}\n${typeSafeBaseline.stderr}`);
    assert.match(typeSafeBaseline.stdout, /ℹ pass 1\b/u);
    assert.equal(readFileSync(violations, "utf8"), "", "TypeSafe Auto baseline made blocked outbound attempt");
    const contextual = await runChild({ BIFROST_CONTEXT_ENABLED: "1", BIFROST_CONTEXT_MAX_EXCHANGES: "1" }, join(root, "tests/fixtures/native-typesafe-context-child.mjs"));
    assert.equal(contextual.status, 0, `${contextual.stdout}\n${contextual.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "TypeSafe contextual scenario made blocked outbound attempt");
    const physical = await runChild({ BIFROST_CONTEXT_ENABLED: "1", BIFROST_CONTEXT_PHYSICAL: "1" }, join(root, "tests/fixtures/native-typesafe-context-child.mjs"));
    assert.equal(physical.status, 0, `${physical.stdout}\n${physical.stderr}`);
    assert.match(physical.stdout, /physical prompt-only receipt/);
    assert.equal(readFileSync(violations, "utf8"), "", "physical scenario made blocked outbound attempt");
    await verifyHistoryCounts(runChild, violations);
    const branch = await runChild({ BIFROST_CONTEXT_ENABLED: "1", BIFROST_CONTEXT_BRANCH: "1" }, join(root, "tests/fixtures/native-typesafe-context-child.mjs"));
    assert.equal(branch.status, 0, `${branch.stdout}\n${branch.stderr}`);
    assert.match(branch.stdout, /D03 branch receipt/);
    console.log(branch.stdout);
    assert.equal(readFileSync(violations, "utf8"), "", "branch scenario made blocked outbound attempt");
    const privacy = await runChild({ BIFROST_CONTEXT_ENABLED: "1", BIFROST_CONTEXT_PRIVACY: "1" }, join(root, "tests/fixtures/native-typesafe-context-child.mjs"));
    assert.equal(privacy.status, 0, `${privacy.stdout}\n${privacy.stderr}`);
    assert.match(privacy.stdout, /D03 privacy receipt/);
    console.log(privacy.stdout);
    assert.equal(readFileSync(violations, "utf8"), "", "privacy scenario made blocked outbound attempt");

    const faultRoot = join(scratch, "late-result-fault-source");
    cpSync(root, faultRoot, { recursive: true, filter: (source) => !source.includes("/.git") && !source.includes("/node_modules") && !source.includes("/coverage") });
    symlinkSync(join(root, "node_modules"), join(faultRoot, "node_modules"));
    const pipelinePath = join(faultRoot, "classification-pipeline.ts");
    const nativePath = join(faultRoot, "classifier-pi-native.ts");
    const originalPipeline = readFileSync(pipelinePath, "utf8");
    const originalNative = readFileSync(nativePath, "utf8");
    const indexPath = join(faultRoot, "index.ts");
    const originalIndex = readFileSync(indexPath, "utf8");
    const typeSafeOnly = originalNative.replace(
      'getAvailableOfType("classifier", undefined, { signal })',
      'getAvailableOfType("classifier", "typesafe", { signal })',
    );
    assert.notEqual(typeSafeOnly, originalNative, "auto-pick mutant must restore the old provider filter");
    writeFileSync(nativePath, typeSafeOnly);
    const autoPickFault = await runChild(
      { BIFROST_NATIVE_CLASSIFIER_SCENARIO: "auto-pick" },
      join(faultRoot, "tests/fixtures/native-classifier-child.mjs"),
    );
    assert.notEqual(autoPickFault.status, 0, "TypeSafe-only auto-pick must fail real Pi dispatch");
    assert.match(`${autoPickFault.stdout}\n${autoPickFault.stderr}`, /native classifier must be invoked exactly once/, "auto-pick mutant must fail its intended assertion");
    writeFileSync(nativePath, originalNative);
    const faultyPipeline = originalPipeline
      .replace("const abort = () => finish({ status: \"aborted\" });", "const abort = () => {};" )
      .replace("if (classificationOutcome === \"deadline\" || (deadlineAt !== undefined && performance.now() >= deadlineAt)) {", "if (false) {")
      .replace("      if (directCancelled(signal, options?.directContext, directObservation)) return stop(\"aborted\");", "");
    const faultyNative = originalNative
      .replace("result = await abortableResult(options.registry.classify(resolved.model, context, requestOptions), controller.signal);", "result = await options.registry.classify(resolved.model, context, requestOptions);")
      .replace("        if (isCancelled()) return finish(\"aborted\");\n        if (deadlineExpired()) {\n          recordFailure(\"timeout\");\n          return finish(\"timeout\");\n        }\n\n        if (result?.stopReason === \"aborted\")", "        if (result?.stopReason === \"aborted\")");
    assert.notEqual(faultyPipeline, originalPipeline, "controlled late-result fault must mutate pipeline deadline guards");
    assert.ok(!faultyPipeline.includes('if (directCancelled(signal, options?.directContext, directObservation)) return stop("aborted");'));
    assert.notEqual(faultyNative, originalNative, "controlled late-result fault must bypass native abort guards");
    assert.ok(faultyNative.includes("result = await options.registry.classify(resolved.model, context, requestOptions);"));
    assert.ok(!faultyNative.includes('if (deadlineExpired()) {\n          recordFailure("timeout");\n          return finish("timeout");\n        }\n\n        if (result?.stopReason === "aborted")'));
    writeFileSync(pipelinePath, faultyPipeline);
    writeFileSync(nativePath, faultyNative);
    const lateFault = await runChild({ BIFROST_NATIVE_CLASSIFIER_SCENARIO: "deadline-late" }, join(faultRoot, "tests/fixtures/native-classifier-child.mjs"));
    assert.notEqual(lateFault.status, 0, `late-result mutant must fail Pi dispatch assertions\n${lateFault.stdout}\n${lateFault.stderr}`);
    assert.match(`${lateFault.stdout}\n${lateFault.stderr}`, /deadline fallback dispatches configured default tier/, "mutant must fail intended dispatch assertion, not startup");

    writeFileSync(nativePath, originalNative);
    const nativeMissMutant = originalNative.replace(
      "const judgment = decodePiNativeJudgment(result, request.tiers, 0, modelId);",
      "const judgment = undefined;",
    );
    assert.notEqual(nativeMissMutant, originalNative, "precedence mutant must force native classification miss");
    writeFileSync(nativePath, nativeMissMutant);
    const precedenceFault = await runChild(
      { BIFROST_NATIVE_CLASSIFIER_SCENARIO: "backend-precedence-mutant" },
      join(faultRoot, "tests/fixtures/native-classifier-child.mjs"),
    );
    assert.equal(precedenceFault.status, 0, `${precedenceFault.stdout}\n${precedenceFault.stderr}`);
    assert.match(precedenceFault.stdout, /pass 1/, "native-miss mutant must prove prompt-decoy fallback assertions");

    // Both earlier faults are still on disk; a preview fault control must vary
    // exactly one file or it proves nothing.
    writeFileSync(nativePath, originalNative);
    writeFileSync(pipelinePath, originalPipeline);
    const confidenceMutant = originalIndex.replace("        ...(confidence !== undefined ? { confidence } : {}),\n", "");
    assert.notEqual(confidenceMutant, originalIndex, "confidence mutant must remove the propagation line");
    writeFileSync(indexPath, confidenceMutant);
    const previewFault = await runChild(
      { BIFROST_NATIVE_CLASSIFIER_SCENARIO: "preview-command" },
      join(faultRoot, "tests/fixtures/native-classifier-child.mjs"),
    );
    assert.notEqual(previewFault.status, 0, `confidence mutant must fail the preview command assertions\n${previewFault.stdout}\n${previewFault.stderr}`);
    assert.match(
      `${previewFault.stdout}\n${previewFault.stderr}`,
      /exact rejected confidence must survive the real command path/,
      "mutant must fail the intended confidence assertion, not startup",
    );
    writeFileSync(indexPath, originalIndex);

    const typeSafePath = join(faultRoot, "typesafe-classifier.ts");
    const originalTypeSafe = readFileSync(typeSafePath, "utf8");
    const changedState = originalTypeSafe.replace(": input.prompt,\n    model,", ": { prompt: input.prompt },\n    model,");
    assert.notEqual(changedState, originalTypeSafe, "fault must change the TypeSafe request state shape");
    const typeSafeScenario = {};
    const copiedChild = join(faultRoot, "tests/fixtures/native-typesafe-context-child.mjs");
    try {
      writeFileSync(typeSafePath, changedState);
      const red = await runChild(typeSafeScenario, copiedChild);
      assert.notEqual(red.status, 0, "changed prompt-only bytes must fail the native test");
      assert.match(`${red.stdout}\n${red.stderr}`, /default-off TypeSafe request must retain prompt-only bytes/, "fault must fail the intended payload assertion");
    } finally {
      writeFileSync(typeSafePath, originalTypeSafe);
    }
    const typeSafeRestored = await runChild(typeSafeScenario, copiedChild);
    assert.equal(typeSafeRestored.status, 0, `${typeSafeRestored.stdout}\n${typeSafeRestored.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "restored TypeSafe baseline made blocked outbound attempt");

    const semanticsPath = join(faultRoot, "classifier-semantics.ts");
    const originalSemantics = readFileSync(semanticsPath, "utf8");
    const enabledCache = originalSemantics.replace(" && !contextualDecision", "");
    assert.notEqual(enabledCache, originalSemantics, "fault must remove contextual cache guard");
    try {
      writeFileSync(semanticsPath, enabledCache);
      const red = await runChild({ BIFROST_CONTEXT_ENABLED: "1" }, copiedChild);
      assert.notEqual(red.status, 0, "cache guard fault must fail native context scenario");
      assert.match(`${red.stdout}\n${red.stderr}`, /context-enabled decisions must (bypass existing prompt cache|not change the prompt cache)|capable/, "cache guard fault must fail a dispatch or cache assertion");
    } finally {
      writeFileSync(semanticsPath, originalSemantics);
    }
    const contextRestored = await runChild({ BIFROST_CONTEXT_ENABLED: "1" }, copiedChild);
    assert.equal(contextRestored.status, 0, `${contextRestored.stdout}\n${contextRestored.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "restored context scenario made blocked outbound attempt");

    // Restore the old reliability-v2-only lifecycle behavior, not a synthetic
    // invalidation flag. Both effects of the native branch boundary are removed.
    const staleBranch = originalIndex.replace(
      '    conversationContext.invalidate(ctx.sessionManager, "branch_changed");\n    v2Receipts.advanceBranch(ctx.sessionManager);\n    retireAllowanceBinding();',
      '    retireAllowanceBinding();',
    );
    assert.notEqual(staleBranch, originalIndex, "fault must remove the native branch invalidation boundary");
    const branchEnv = { BIFROST_CONTEXT_ENABLED: "1", BIFROST_CONTEXT_BRANCH: "1" };
    try {
      writeFileSync(indexPath, staleBranch);
      const red = await runChild(branchEnv, copiedChild);
      assert.notEqual(red.status, 0, "missing branch invalidation must fail on restored native branch");
      assert.match(`${red.stdout}\n${red.stderr}`, /restored branch must invalidate old settled witness/);
    } finally {
      writeFileSync(indexPath, originalIndex);
    }
    const branchRestored = await runChild(branchEnv, copiedChild);
    assert.equal(branchRestored.status, 0, `${branchRestored.stdout}\n${branchRestored.stderr}`);
    assert.match(branchRestored.stdout, /D03 branch receipt/);
    console.log(branchRestored.stdout);
    assert.equal(readFileSync(violations, "utf8"), "", "restored branch control made blocked outbound attempt");

    for (const fault of ["wrong-tier", "disabled", "no-extension"]) {
      const red = await runChild({ BIFROST_NATIVE_CLASSIFIER_FAULT: fault });
      assert.notEqual(red.status, 0, `fault ${fault} must turn the dispatch assertions RED`);
    }

    writeFileSync(violations, "");
    const restored = await runChild({});
    assert.equal(restored.status, 0, `${restored.stdout}\n${restored.stderr}`);
    assert.equal(readFileSync(violations, "utf8"), "", "restored run made blocked outbound attempt");
    cleanupVerified = true;
    void cleanupVerified;
  } catch (error) {
    cleanupSafe = cleanupSafe || runnerState.cleanupSafeForCaller;
    throw error;
  } finally {
    for (const [name, value] of Object.entries(previousCredentials)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await new Promise((resolve) => server.close(resolve));
    if (cleanupSafe) rmSync(scratch, { recursive: true, force: true });
  }
});

it("qualifies the complete native contextual user journey and discriminating faults", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-native-context-journey-"));
  const violations = join(scratch, "violations.log");
  const childPath = "tests/fixtures/native-typesafe-journey-child.mjs";
  let counter = 0;
  let cleanupSafe = true;
  async function runJourney(source, fixture = childPath) {
    writeFileSync(violations, "");
    cleanupSafe = false;
    const result = await runNode(["--test", "--experimental-strip-types", join(source, fixture)], {
      cwd: root, env: {
        PATH: process.env.PATH, HOME: join(scratch, "home"),
        BIFROST_TEST_DENY_ALL: "1", BIFROST_TEST_NETWORK_VIOLATIONS: violations,
        BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, `journey-${counter++}`),
        BIFROST_DIAGNOSTIC_MEMORY_PROBE: source !== root && fixture === "tests/fixtures/native-classifier-diagnostic-child.mjs" ? "1" : "0",
        NODE_OPTIONS: `--require=${guard}`,
      },
    });
    cleanupSafe = result.groupTerminated === true;
    assert.equal(cleanupSafe, true, "journey child process group must settle");
    return result;
  }
  async function green(source, fixture = childPath, receipt = /D03 native journey /) {
    const result = await runJourney(source, fixture);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, receipt);
    assert.equal(readFileSync(violations, "utf8"), "");
    console.log(result.stdout);
  }
  async function fault(source, file, from, to, intended, fixture = childPath) {
    const path = join(source, file);
    const original = readFileSync(path, "utf8");
    const changed = original.replace(from, to);
    assert.notEqual(changed, original, "fault must modify the intended boundary");
    try {
      writeFileSync(path, changed);
      const red = await runJourney(source, fixture);
      assert.notEqual(red.status, 0, "journey must detect controlled fault");
      assert.match(red.stdout + red.stderr, intended, "fault must fail intended journey assertion");
      console.log("D03 fault receipt " + JSON.stringify({ file, intended: String(intended), status: red.status, output: red.stdout + red.stderr }));
    } finally {
      writeFileSync(path, original);
    }
  }
  try {
    await green(root);
    const source = join(scratch, "fault-source");
    cpSync(root, source, { recursive: true, filter: path => !path.includes("/.git") && !path.includes("/node_modules") && !path.includes("/coverage") });
    symlinkSync(join(root, "node_modules"), join(source, "node_modules"));
    await fault(source, "typesafe-classifier.ts", "buildTypeSafeRequest(input, history, resolvedModel)", "buildTypeSafeRequest(input, undefined, resolvedModel)", /identical prompt with small context selects quick: physical dispatch exactly once/);
    await fault(source, "typesafe-classifier.ts", 'activeSignal?.addEventListener("abort", abort, { once: true });', "", /native cancellation must reach the classifier transport signal/);
    await fault(source, "typesafe-classifier.ts", "status === undefined || status === 429 || status === 529", "status === undefined || status === 402 || status === 429 || status === 529", /classifier failure keeps the proven contiguous suffix: classifier call count/);
    await fault(source, "classifier-semantics.ts", "config.classifier?.context?.enabled === true", "config.classifier !== undefined", /default-off second turn: exact classifier state/);
    await green(source);
    const correction = "tests/fixtures/native-typesafe-correction-child.mjs";
    await green(root, correction, /D03 correction receipt /);
    await fault(source, "classification-pipeline.ts", "eligible === false ? undefined : cacheLookup(text)", "cacheLookup(text)", /Auto with missing witness must bypass cache lookup/, correction);
    await fault(source, "index.ts", "saveClassifierDecision(prompt, classification, cacheEligible)", "saveClassifierDecision(prompt, classification, true)", /Auto with missing witness must bypass cache write/, correction);
    await fault(source, "commands.ts", "    revokeClassifierContext(state, ctx, reloadLog);", "", /rejected activation must report revoked history/, correction);
    await fault(source, "typesafe-classifier.ts", 'history: historyIncluded ? "included" : "prompt-only"', 'history: "prompt-only"', /actual-send trace must match the intercepted request shape/, correction);
    await fault(source, "commands.ts", 'debug("command", "dispatch", { command: route.value });', 'debug("command", "dispatch", { command: sub });', /The input was expected to not match the regular expression/, correction);
    await fault(source, "debug.ts", "...requestDebugFields(), ...meta", "...meta", /TypeSafe trace must share routing request correlation/, correction);
    await fault(source, "modules/pi/classifier-context.ts", '"witness_missing"', '"unknown"', /undeclared context reason: history_omitted\/unknown/, correction);
    await green(source, correction, /D03 correction receipt /);
    const diagnostic = "tests/fixtures/native-classifier-diagnostic-child.mjs";
    await green(root, diagnostic, /D07 diagnostic isolation receipt /);
    // Inspect the actual cache closure without adding a production API. This
    // source copy already belongs to the isolated mutation runner.
    const indexPath = join(source, "index.ts");
    const originalIndex = readFileSync(indexPath, "utf8");
    const lookupAnchor = "    cacheLookup: (text) => {";
    const stateAnchor = "  const dimoutObservations = createDimoutObservations();";
    assert.equal(originalIndex.split(lookupAnchor).length, 2, "unique cache lookup probe anchor");
    assert.equal(originalIndex.split(stateAnchor).length, 2, "unique state probe anchor");
    writeFileSync(indexPath, originalIndex.replace(lookupAnchor,
      lookupAnchor + '\n      Reflect.get(globalThis, Symbol.for("bifrost.test.diagnostic-cache")).lookups++;')
      .replace(stateAnchor, '  Reflect.get(globalThis, Symbol.for("bifrost.test.diagnostic-cache")).snapshot = () => ({ entries: structuredClone(state.cacheEntries), lookups: Reflect.get(globalThis, Symbol.for("bifrost.test.diagnostic-cache")).lookups });\n' + stateAnchor));
    await green(source, diagnostic, /"memoryCompared":true/);
    await fault(source, "modules/pi/commands/classifier.ts",
      'purpose: "diagnostic-prompt", requestId, cacheEligible: false',
      'purpose: "diagnostic-prompt", requestId, cacheEligible: true',
      /prompt diagnostic must preserve full in-memory cache and lookup count/, diagnostic);
    await fault(source, "modules/pi/commands/classifier.ts",
      'purpose: "diagnostic-context", requestId, cacheEligible: false',
      'purpose: "diagnostic-context", requestId, cacheEligible: true',
      /context diagnostic must preserve full in-memory cache and lookup count/, diagnostic);
    await fault(source, "typesafe-classifier.ts", "if (!claim.allowed) {",
      "if (!claim.allowed) { context?.capture();",
      /ordinary open-circuit Auto must not capture history before trial admission/, diagnostic);
    await fault(source, "index.ts",
      'options?.purpose === undefined || options.purpose === "routing"',
      "true",
      /(?=[\s\S]*prompt: false)(?=[\s\S]*context: false)both diagnostic modes must preserve the last Auto observation/,
      diagnostic);
    await green(source, diagnostic, /"memoryCompared":true/);
    writeFileSync(indexPath, originalIndex);
  } finally {
    if (cleanupSafe || runnerState.cleanupSafeForCaller) rmSync(scratch, { recursive: true, force: true });
  }
});

it("qualifies alternate native activation rejections and physical cache persistence", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-native-activation-"));
  const violations = join(scratch, "violations.log");
  const fixture = "tests/fixtures/native-typesafe-activation-child.mjs";
  const scenarios = ["policy", "classifier", "reconcile", "setup", "physical"];
  let counter = 0;
  let cleanupSafe = true;
  async function runCase(source, scenario) {
    writeFileSync(violations, "");
    cleanupSafe = false;
    const result = await runNode(["--test", "--experimental-strip-types", join(source, fixture)], {
      cwd: root, env: {
        PATH: process.env.PATH, HOME: join(scratch, "home"),
        BIFROST_TEST_DENY_ALL: "1", BIFROST_TEST_NETWORK_VIOLATIONS: violations,
        BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, `case-${counter++}`),
        BIFROST_CONTEXT_ACTIVATION_CASE: scenario,
        NODE_OPTIONS: `--require=${guard}`,
      },
    });
    cleanupSafe = result.groupTerminated === true;
    assert.equal(cleanupSafe, true, "activation child process group must settle");
    return result;
  }
  async function green(source, scenario) {
    const result = await runCase(source, scenario);
    assert.equal(result.status, 0, scenario + ": " + result.stdout + result.stderr);
    assert.match(result.stdout, /D03 activation receipt /);
    assert.equal(readFileSync(violations, "utf8"), "");
    console.log(result.stdout);
  }
  async function fault(source, scenario, file, from, to, intended) {
    const path = join(source, file);
    const original = readFileSync(path, "utf8");
    const changed = original.replace(from, to);
    assert.notEqual(changed, original, "fault must change exact target");
    try {
      writeFileSync(path, changed);
      const result = await runCase(source, scenario);
      assert.notEqual(result.status, 0, scenario + ": fault must fail");
      assert.match(result.stdout + result.stderr, intended, scenario + ": discriminating fault");
      console.log("D03 activation fault " + JSON.stringify({ scenario, file, intended: String(intended), status: result.status, output: result.stdout + result.stderr }));
    } finally {
      writeFileSync(path, original);
    }
  }
  try {
    for (const scenario of scenarios) await green(root, scenario);
    const source = join(scratch, "fault-source");
    cpSync(root, source, { recursive: true, filter: path => !path.includes("/.git") && !path.includes("/node_modules") && !path.includes("/coverage") });
    symlinkSync(join(root, "node_modules"), join(source, "node_modules"));
    await fault(source, "policy", "commands.ts", "if (!installed) revokeClassifierContext(state, ctx, reloadLog);", "", /policy: rejected activation must revoke history/);
    for (const scenario of ["classifier", "reconcile", "setup"]) {
      await fault(source, scenario, "commands.ts", "    revokeClassifierContext(state, ctx, reloadLog);", "", /rejected activation must revoke history/);
    }
    await fault(source, "physical", "index.ts", "if (cacheEligible) {", "if (false) {", /physical miss must persist classifier cache entry/);
    for (const scenario of scenarios) await green(source, scenario);
  } finally {
    if (cleanupSafe || runnerState.cleanupSafeForCaller) rmSync(scratch, { recursive: true, force: true });
  }
});

it("qualifies the native System One contextual request through the host registry", async () => {
  await qualifyNativeHost("typesafe-system-one");
});

it("qualifies the additional native contextual APIs through the host registry", async () => {
  for (const api of ["cloudflare-workers-ai-system-one", "openai-decisions", "pi-decision"]) {
    await qualifyNativeHost(api);
  }
});

// The owned runner bounds the child; an outer test timeout could overlap cleanup.
it("retains native classifier scratch when capped child termination is unproved", async () => {
  let scratch;
  let runs = 0;
  let firstSettled = false;
  const controlledRun = async (args, options) => {
    if (++runs === 2) {
      runnerState.cleanupSafeForCaller = false;
      throw new Error("controlled unproved capped child termination");
    }
    scratch = options.env.BIFROST_NATIVE_CLASSIFIER_SCRATCH;
    const result = await runNode(args, options);
    firstSettled = result.groupTerminated === true;
    return result;
  };
  try {
    await assert.rejects(qualifyNativeHost("typesafe-system-one", controlledRun), /controlled unproved capped child termination/);
    assert.equal(runs, 2);
    assert.ok(scratch && existsSync(scratch), "unproved child termination must preserve scratch");
  } finally {
    // The controlled second run never starts a child; the first settled normally.
    if (firstSettled) {
      runnerState.cleanupSafeForCaller = true;
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }
});

async function qualifyNativeHost(api, runOwned = runNode) {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-native-system-one-"));
  const violations = join(scratch, "violations.log");
  const received = [];
  let heldResponseClosed = false;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const state = nativeWireState(payload);
    received.push({ path: request.url, authorization: request.headers.authorization, body: payload, state });
    if (state.prompt === "repair native fallback") {
      response.writeHead(402, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Payment required" } }));
      return;
    }
    const choice = state.previous_exchange?.assistant === "original response" ? "quick" : "general";
    response.setHeader("Content-Type", "application/json");
    if (state.prompt === "revoke native response by model selection") {
      response.on("close", () => { heldResponseClosed = !response.writableFinished; });
      response.flushHeaders();
      return;
    }
    response.end(JSON.stringify(nativeWireAnswer(request.url, state.prompt, choice)));
  });
  let cleanupSafe = true;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = "http://127.0.0.1:" + server.address().port;
    writeFileSync(violations, "");
    cleanupSafe = false;
    const result = await runOwned(["--test", "--experimental-strip-types", join(root, "tests/fixtures/native-typesafe-context-child.mjs")], {
      cwd: root, env: {
        PATH: process.env.PATH, HOME: join(scratch, "home"),
        BIFROST_TEST_ALLOWED_ORIGIN: origin, BIFROST_TEST_NETWORK_VIOLATIONS: violations,
        BIFROST_NATIVE_CLASSIFIER_SCRATCH: scratch, BIFROST_CONTEXT_ENABLED: "1", BIFROST_CONTEXT_MAX_EXCHANGES: "1",
        BIFROST_NATIVE_SYSTEM_ONE: "1", BIFROST_CONTEXT_BRANCH: "1",
        BIFROST_NATIVE_TRANSPORT_API: api, BIFROST_NATIVE_RECEIVER_ORIGIN: origin,
        NODE_OPTIONS: `--require=${guard}`,
      },
    });
    cleanupSafe = result.groupTerminated === true;
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /D03 branch receipt/);
    assert.equal(readFileSync(violations, "utf8"), "");
    assert.equal(received.length, 19, "receiver must observe prior lifecycle sends, held response, authorized recovery and scope controls");
    assert.deepEqual(received.slice(16).map(entry => entry.state), [
      { prompt: "establish preview and child witness" }, { prompt: "preview scope miss" }, { prompt: "child scope miss" },
    ]);
    assert.ok(received.every(entry => !["revoke native auth by reload", "cancel native auth before branch"].includes(entry.state.prompt)), "revoked prompts must never reach the HTTP receiver");
    for (const entry of received) {
      assert.equal(entry.path, "/native/v1/" + nativeEndpoint(api), "request-time Pi auth must select the endpoint");
      assert.equal(entry.authorization, "Bearer fixture-only");
      assert.equal(entry.body.model, "fixture-jev");
    }
    assert.deepEqual(received[1].state, {
      prompt: "continue native request",
      previous_exchange: { user: "prior native user canary", assistant: "first assistant canary" },
    });
    assert.deepEqual(received[2].state, { prompt: "restore original leaf" });
    assert.equal(received[6].state.prompt, received[1].state.prompt);
    assert.notDeepEqual(received[6].state.previous_exchange, received[1].state.previous_exchange);
    assert.deepEqual(received[8].state, { prompt: "physical cache persistence witness" });
    const host = transportReceiptWithPrefix(result.stdout, "D04 host receipt ");
    const agent = transportReceiptWithPrefix(result.stdout, "D04 agent diagnostic receipt ");
    assert.equal(agent.sends, 2);
    const unsupported = transportReceiptWithPrefix(result.stdout, "D04 unsupported diagnostic receipt ");
    assert.equal(unsupported.calls, 2);
    const opaque = transportReceiptWithPrefix(result.stdout, "D04 opaque adapter receipt ");
    assert.equal(opaque.calls, 2);
    const lifecycle = transportReceiptWithPrefix(result.stdout, "D04 native lifecycle receipt ");
    assert.equal(lifecycle.sends, 3);
    assert.equal(lifecycle.navigationBlockedWhileActive, true);
    const modelSelection = transportReceiptWithPrefix(result.stdout, "D04 model selection receipt ");
    assert.deepEqual(modelSelection, { aborted: true, dispatches: 1, sends: 2 });
    assert.equal(heldResponseClosed, true, "model selection must close the held HTTP response before recovery");
    const scopes = transportReceiptWithPrefix(result.stdout, "D05 scope receipt ");
    assert.deepEqual(scopes, { api, witnessSends: 1, previewSends: 1, previewCacheHit: true,
      childSends: 1, childCacheHit: true, dispatches: ["capable", "capable", "capable"] });
    retainTransportReceipts([{ api, host, agent, unsupported, opaque, lifecycle, modelSelection, scopes, sends: received.length, paths: received.map(entry => entry.path) }], api === "typesafe-system-one" ? "d04-native-host" : "d05-native-host-" + api);
    cleanupSafe = false;
    const capped = await assertThreeExchangeCap({ api, root, scratch, origin, violations, guard, runNode: runOwned, received });
    cleanupSafe = capped.groupTerminated === true;
    console.log(result.stdout);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (cleanupSafe || runnerState.cleanupSafeForCaller) rmSync(scratch, { recursive: true, force: true });
  }
}

async function assertThreeExchangeCap({ api, root, scratch, origin, violations, guard, runNode, received }) {
  const result = await runNode(["--test", "--experimental-strip-types", join(root, "tests/fixtures/native-typesafe-context-child.mjs")], {
    cwd: root, env: {
      PATH: process.env.PATH, HOME: join(scratch, "home-capped"),
      BIFROST_TEST_ALLOWED_ORIGIN: origin, BIFROST_TEST_NETWORK_VIOLATIONS: violations,
      BIFROST_NATIVE_CLASSIFIER_SCRATCH: join(scratch, "capped"), BIFROST_CONTEXT_ENABLED: "1",
      BIFROST_CONTEXT_HISTORY_COUNT: "default", BIFROST_CONTEXT_MAX_EXCHANGES: "3",
      BIFROST_NATIVE_SYSTEM_ONE: "1", BIFROST_NATIVE_TRANSPORT_API: api, BIFROST_NATIVE_RECEIVER_ORIGIN: origin,
      NODE_OPTIONS: `--require=${guard}`,
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(received.at(-1).state, {
    prompt: "history count turn 5",
    previous_exchanges: [
      { user: "history count turn 2", assistant: "second response" },
      { user: "history count turn 3", assistant: "restored response" },
      { user: "history count turn 4", assistant: "new witness response" },
    ],
  }, "real Pi HTTP receiver must see exactly newest three exchanges in order");
  assert.equal(readFileSync(violations, "utf8"), "", "three-exchange HTTP request made blocked outbound attempt");
  return result;
}

function nativeEndpoint(api) {
  return { "typesafe-system-one": "systemone", "cloudflare-workers-ai-system-one": "run", "openai-decisions": "decisions", "pi-decision": "decision" }[api];
}

function systemOneAnswer(choice = "general") {
  return { answers: { tier: {
    type: "choice", choice, confidence: 0.85,
    probabilities: { quick: choice === "quick" ? 0.85 : 0.15, general: choice === "general" ? 0.85 : 0.15 },
  } } };
}

function transportReceiver(wirePath) {
  const counts = new Map();
  return createServer(async (request, response) => {
    if (request.url === "/probe") {
      response.end("loopback fixture");
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const state = nativeWireState(body);
    const prompt = state.prompt;
    if (readFileSync(wirePath, "utf8") === "") counts.clear();
    const count = (counts.get(prompt) ?? 0) + 1;
    counts.set(prompt, count);
    appendFileSync(wirePath, JSON.stringify({ path: request.url, body, authorized: request.headers.authorization === "Bearer fixture-only" }) + "\n");
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/sink") {
      response.end(JSON.stringify(systemOneAnswer()));
      return;
    }
    if (respondTransportFault(request, response, prompt, count)) return;
    response.end(JSON.stringify(nativeWireAnswer(request.url, prompt)));
  });
}

function fixtureFailureStatus(prompt, count) {
  if (["decisions-504", "missing-504", "off-504"].includes(prompt)) return 504;
  if (prompt === "503-504") return count === 1 ? 503 : 504;
  if (["exhausted", "retry-revoked"].includes(prompt)) return 503;
  if (prompt === "auth-rejected") return 401;
  if (prompt === "retry-success" && count === 1) return 503;
  return undefined;
}

function respondTransportFault(request, response, prompt, count) {
  const status = fixtureFailureStatus(prompt, count);
  if (status === 504) {
    response.writeHead(504, { "Content-Type": "text/html" }).end("<html>Gateway timeout</html>");
    return true;
  }
  if (status === 401) {
    response.writeHead(401).end(JSON.stringify({ error: { message: "Unauthorized" } }));
    return true;
  }
  if (status === 503) {
    response.writeHead(503).end(JSON.stringify({ error: { message: "Service unavailable" } }));
    return true;
  }
  if (prompt === "no-response" && count === 1) {
    request.socket.destroy();
    return true;
  }
  if (prompt === "cloudflare-rejected") {
    response.end(JSON.stringify({ success: false, errors: [{ message: "Rejected" }] }));
    return true;
  }
  if (prompt === "cloudflare-incomplete") {
    response.end(JSON.stringify({ success: true, result: { state: "Failed" } }));
    return true;
  }
  if (prompt === "redirect") {
    response.writeHead(307, { Location: "/sink" }).end();
    return true;
  }
  if (prompt === "deadline") {
    setTimeout(() => response.end(JSON.stringify(nativeWireAnswer(request.url, prompt))), 1_500);
    return true;
  }
  return false;
}

function nativeWireState(body) {
  if (typeof body.input === "string") return JSON.parse(body.input);
  return body.input?.state ?? body.context?.state ?? body.state;
}

function nativeWireAnswer(path, prompt, choice = "general") {
  const answer = systemOneAnswer(choice);
  if (prompt === "invalid-confidence") answer.answers.tier.confidence = 1.2;
  if (prompt === "low-confidence") answer.answers.tier.confidence = 0.2;
  if (prompt === "invalid-probabilities") answer.answers.tier.probabilities.quick = 0.05;
  if (path.endsWith("/decisions")) {
    const tier = answer.answers.tier;
    return { answers: [{ ...tier, name: "tier", probabilities: Object.entries(tier.probabilities).map(([value, probability]) => ({ value, probability })) }] };
  }
  if (path.endsWith("/run")) {
    return { success: true, result: prompt === "cloudflare-wrapped" ? { state: "Completed", result: answer } : answer };
  }
  return answer;
}

function transportReceiptWithPrefix(stdout, prefix) {
  const line = stdout.split("\n").find(value => value.includes(prefix));
  assert.ok(line, "missing actual native transport receipt");
  return JSON.parse(line.slice(line.indexOf(prefix) + prefix.length));
}

it("qualifies native System One retries, revocation and redirect faults at the HTTP receiver", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-system-one-transport-"));
  const violations = join(scratch, "violations.log");
  const wirePath = join(scratch, "wire.jsonl");
  const server = transportReceiver(wirePath);
  const receipts = [];
  let cleanupSafe = true;
  let sequence = 0;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = "http://127.0.0.1:" + server.address().port;
    const env = fixtureChildEnv({ scratch, violations, allowedOrigin: origin });
    await assertOutboundFence({ env, violations, allowedUrl: origin + "/probe",
      expectAllowedText: "loopback fixture", blockedPort: server.address().port === 65535 ? 65534 : server.address().port + 1 });

    async function runCase(source, testCase) {
      const [scenario, api = "typesafe-system-one"] = testCase.split(":");
      const runScratch = join(scratch, "case-" + ++sequence);
      mkdirSync(runScratch, { recursive: true });
      writeFileSync(violations, "");
      writeFileSync(wirePath, "");
      cleanupSafe = false;
      const result = await runNode(["--test", "--experimental-strip-types", join(source, "tests/fixtures/native-system-one-transport-child.mjs")], {
        cwd: root, env: { ...env, BIFROST_NATIVE_CLASSIFIER_SCRATCH: runScratch,
          BIFROST_NATIVE_RECEIVER_ORIGIN: origin, BIFROST_NATIVE_WIRE: wirePath, BIFROST_NATIVE_TRANSPORT_CASE: scenario, BIFROST_NATIVE_TRANSPORT_API: api },
      });
      cleanupSafe = result.groupTerminated === true;
      assert.ok(cleanupSafe, "owned native transport child must terminate");
      assert.equal(readFileSync(violations, "utf8"), "");
      return result;
    }
    async function green(source, scenario) {
      const result = await runCase(source, scenario);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      receipts.push(transportReceiptWithPrefix(result.stdout, "D04_TRANSPORT "));
    }
    const scenarios = ["off", "missing", "retry-success", "exhausted", "redirect", "auth-revoked", "retry-revoked", "late-revoked", "admission-revoked", "deadline", "capability-fault", "authority-fault", "initial-authority-fault"];
    for (const scenario of scenarios) await green(root, scenario);

    await qualifyAdditionalTransports(green);
    await proveNativeTransportFaults(scratch, runCase, green, receipts);
    retainTransportReceipts(receipts);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (cleanupSafe || runnerState.cleanupSafeForCaller) rmSync(scratch, { recursive: true, force: true });
  }
});

async function qualifyAdditionalTransports(green) {
  for (const api of ["cloudflare-workers-ai-system-one", "openai-decisions", "pi-decision"]) {
    for (const scenario of ["off", "missing", "retry-success", "redirect", "auth-revoked", "retry-revoked", "late-revoked", "low-confidence", "invalid-probabilities", "auth-rejected", "deadline", "paired-off", "paired-on"]) {
      await green(root, scenario + ":" + api);
    }
  }
  for (const scenario of ["decisions-504", "missing-504", "503-504", "off-504", "no-response", "invalid-confidence"]) {
    await green(root, scenario + ":openai-decisions");
  }
  for (const scenario of ["cloudflare-wrapped", "cloudflare-rejected", "cloudflare-incomplete", "invalid-confidence"]) {
    await green(root, scenario + ":cloudflare-workers-ai-system-one");
  }
}

async function proveNativeTransportFaults(scratch, runCase, green, receipts) {
  const source = join(scratch, "fault-source");
  cpSync(root, source, { recursive: true, filter: path => !path.includes("/.git") && !path.includes("/node_modules") && !path.includes("/coverage") });
  symlinkSync(join(root, "node_modules"), join(source, "node_modules"));
  const path = join(source, "classifier-pi-native.ts");
  const original = readFileSync(path, "utf8");
  const faults = [
    { scenario: "decisions-504:openai-decisions", from: 'if (decisionsStatus === 504) return { outcome: "network", retry: false };', to: "", assertion: /actual (registry call|HTTP send) count/ },
    { scenario: "redirect", from: 'redirect: "error"', to: 'redirect: "follow"', assertion: /actual HTTP send count/ },
    { scenario: "auth-revoked", from: "        isCancelled();\n        if (strict && !qualifyContext(model)) {", to: "        if (strict && !qualifyContext(model)) {", assertion: /actual HTTP send count/ },
    { scenario: "auth-revoked", from: 'controller.abort(new DOMException("Aborted", "AbortError"));', to: "", assertion: /actual HTTP send count/ },
    { scenario: "capability-fault", from: 'console.error("[bifrost] pi-native adapter capability read failed");\n        cancel();', to: 'console.error("[bifrost] pi-native adapter capability read failed");', assertion: /exceptional authority must not delegate HTTP|local read fault must stop the pipeline/ },
    { scenario: "capability-fault", from: "options.reliability?.abandonTrial(key);", to: "", assertion: /owned half-open trial must be released/ },
    { scenario: "initial-authority-fault", from: 'callerSignal?.removeEventListener("abort", cancel);', to: "", assertion: /native caller abort listener must be released/ },
    { scenario: "authority-fault", from: 'console.error("[bifrost] pi-native context authority read failed");\n        cancel();', to: 'console.error("[bifrost] pi-native context authority read failed");', assertion: /exceptional authority must not delegate HTTP/ },
  ];
  for (const fault of faults) {
    const changed = original.replace(fault.from, fault.to);
    assert.notEqual(changed, original, "fault must modify its exact guard boundary");
    try {
      writeFileSync(path, changed);
      const red = await runCase(source, fault.scenario);
      assert.notEqual(red.status, 0, "native receiver must detect controlled fault");
      assert.match(red.stdout + red.stderr, fault.assertion);
      receipts.push({ fault: fault.scenario, removed: fault.from, status: red.status, assertion: String(fault.assertion) });
    } finally {
      writeFileSync(path, original);
    }
    await green(source, fault.scenario);
  }
}

function retainTransportReceipts(receipts, name = "d04-native-transport") {
  const artifactRoot = process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR;
  if (!artifactRoot) return;
  const directory = join(artifactRoot, "cases", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "transport.json"), JSON.stringify(receipts, null, 2) + "\n");
}
