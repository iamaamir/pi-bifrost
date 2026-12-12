// E06 fault-control matrix for the D1 diagnostic path.
// Each case proves GREEN on the committed tree, RED with one isolated source
// mutation in a private copy, then GREEN after byte-for-byte restoration.
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runControlledFault } from "../fixtures/controlled-source-fault.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function mutateOnce(source, from, to) {
  if (!source.includes(from)) throw new Error(`fault mutation target missing: ${from}`);
  return source.replace(from, to);
}

async function prove(options) {
  const proof = await runControlledFault({ root: ROOT, ...options });
  return {
    baseline: proof.baseline.code,
    red: proof.red.code,
    restored: proof.restored.code,
    scratch: proof.scratch,
  };
}

describe("diagnostic fault-control matrix", { concurrency: 1, timeout: 180_000 }, () => {
  it("false healthy V2 evidence is detected by the registered tool path", async () => {
    const result = await prove({
      testFile: "tests/diagnostic-tool.test.ts",
      targetFile: "modules/pi/tools/diagnostics-tool.ts",
      testName: "V2 source failure never becomes V1 healthy",
      expectedRed: "unavailable",
      mutation: (source) => mutateOnce(source,
        'catch { return [unavailable("model_v2"), providerAfterV2Failure(state, provider, now, signal)]; }',
        'catch { return [{ source: "model_v2", status: "available", facts: { paused: false } }, providerAfterV2Failure(state, provider, now, signal)]; }'),
    });
    console.error("E06 false-healthy fault proof", JSON.stringify(result));
  });

  it("stale cached exclusion is detected", async () => {
    const result = await prove({
      testFile: "modules/diagnostics/tests/current-state.test.ts",
      targetFile: "modules/pi/diagnostic-peeks.ts",
      testName: "passive cache evidence rejects stale, mismatched, future and bootstrap facts",
      expectedRed: "unknown",
      mutation: (source) => mutateOnce(source, "now - entry.at >= ttl", "false"),
    });
    console.error("E06 stale-cache fault proof", JSON.stringify(result));
  });

  it("replaced classifier session is detected", async () => {
    const result = await prove({
      testFile: "modules/diagnostics/tests/current-state.test.ts",
      targetFile: "modules/pi/diagnostic-peeks.ts",
      testName: "passive cache evidence rejects stale, mismatched, future and bootstrap facts",
      expectedRed: "session_not_observed",
      mutation: (source) => mutateOnce(source, "session.sessionId !== sessionId", "false"),
    });
    console.error("E06 session-replacement fault proof", JSON.stringify(result));
  });

  it("missing classifier context evidence is detected by the tool boundary", async () => {
    const result = await prove({
      testFile: "tests/diagnostic-tool.test.ts",
      targetFile: "modules/pi/tools/diagnostics-tool.ts",
      testName: "classifier diagnostics project owner evidence without changing routing",
      expectedRed: "classifier_context_last",
      mutation: source => mutateOnce(source, '...(state.getClassifierContextEvidence?.(ctx) ?? [])', '...[]'),
    });
    console.error("D04 classifier context projection fault proof", JSON.stringify(result));
  });

  it("missing context session identity guard is detected", async () => {
    const result = await prove({
      testFile: "tests/diagnostic-tool.test.ts",
      targetFile: "modules/pi/classifier-context.ts",
      testName: "missing or throwing session identity does not interrupt context routing or retain evidence",
      expectedRed: "missing session identity must not interrupt routing",
      mutation: source => mutateOnce(source, '  try {\n    const getSessionId: unknown = manager.getSessionId;\n    if (typeof getSessionId !== "function") return undefined;\n    const sessionId: unknown = getSessionId.call(manager);\n    return typeof sessionId === "string" ? sessionId : undefined;\n  } catch {\n    return undefined;\n  }', '  return manager.getSessionId();'),
    });
    console.error("D04 diagnostic session identity fault proof", JSON.stringify(result));
  });

  it("invalid classifier configuration availability guard is detected", async () => {
    const result = await prove({
      testFile: "tests/diagnostic-tool.test.ts",
      targetFile: "modules/pi/classifier-context.ts",
      testName: "context evidence rejects invalid classifier configuration",
      expectedRed: "invalid classifier configuration must make context inactive",
      mutation: source => mutateOnce(source, 'if (hasClassifierConfigErrors(state.config, backend, true))', 'if (false)'),
    });
    console.error("D04 config availability fault proof", JSON.stringify(result));
  });

  it("missing direct credentials availability guard is detected", async () => {
    const result = await prove({
      testFile: "tests/diagnostic-tool.test.ts",
      targetFile: "modules/pi/classifier-context.ts",
      testName: "context evidence rejects missing direct credentials and recovers",
      expectedRed: "missing TypeSafe credentials must make context inactive",
      mutation: source => mutateOnce(source, 'if (backend === CLASSIFIER_BACKEND_IDS.typesafe && !deps.typeSafeCredentialAvailable())', 'if (false)'),
    });
    console.error("D04 credential availability fault proof", JSON.stringify(result));
  });

  it("missing serialized bounds are detected", async () => {
    const result = await prove({
      testFile: "modules/diagnostics/tests/report.test.ts",
      targetFile: "modules/diagnostics/report.ts",
      testName: "report remains bounded when individually valid records exceed the byte limit",
      expectedRed: "output_limit",
      mutation: (source) => mutateOnce(source, "if (bytes > 16_384) return undefined;", "if (false) return undefined;"),
    });
    console.error("E06 bounds fault proof", JSON.stringify(result));
  });

  it("incompatible affinity projection is detected", async () => {
    const result = await prove({
      testFile: "tests/diagnostic-tool.test.ts",
      targetFile: "modules/affinity/evidence.ts",
      testName: "uncollected affinity anchor remains unknown",
      expectedRed: "unknown",
      mutation: (source) => mutateOnce(source,
        'facts.status === "disabled" ? "disabled" : "unknown"',
        '"available"'),
    });
    console.error("E06 incompatible-projection fault proof", JSON.stringify(result));
  });

  it("SDK invalid-anchor admission is detected before classification", async () => {
    const result = await prove({
      testFile: "tests/router.test.ts",
      targetFile: "router.ts",
      testName: "rejects malformed and future affinity anchors before a granted classifier can run",
      expectedRed: "Missing expected exception",
      mutation: (source) => {
        const admission = mutateOnce(source,
          "  if (snapshot.affinity !== undefined) checkedAffinitySnapshot(snapshot.affinity, snapshot.now);",
          "  if (snapshot.affinity !== undefined && false) checkedAffinitySnapshot(snapshot.affinity, snapshot.now);");
        return mutateOnce(admission,
          "freezeTree(checkedAffinitySnapshot(normalized.affinity, now))",
          "freezeTree(normalized.affinity)");
      },
    });
    console.error("E06 SDK invalid-anchor fault proof", JSON.stringify(result));
  });

  it("reliability-disabled cached exclusion cannot be short-circuited", async () => {
    const result = await prove({
      testFile: "tests/diagnostic-tool.test.ts",
      targetFile: "modules/pi/tools/diagnostics-tool.ts",
      testName: "reliability disabled preserves current cached sign-in exclusion without reliability reads",
      expectedRed: "available",
      mutation: (source) => mutateOnce(source,
        'if (state.config.reliability?.enabled === false) return [cachedSignIn, { source: "reliability", status: "disabled" }];',
        'if (state.config.reliability?.enabled === false) return [{ source: "reliability", status: "disabled" }];'),
    });
    console.error("E06 cached-sign-in-disabled fault proof", JSON.stringify(result));
  });
});
