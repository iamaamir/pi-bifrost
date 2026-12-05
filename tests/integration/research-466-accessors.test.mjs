// Research-only witness for #466 / CX466-02. Do not merge this experiment.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT, createHttpFixture, startFakeProviderServer, startRpc, readStats, reportJson } from "../fixtures/http-pi-harness.mjs";

const witnessExtension = `
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fileSnapshot() {
  const roots = [join(process.cwd(), ".pi"), join(process.env.HOME, ".pi", "agent")];
  return roots.map((root) => !existsSync(root) ? [] : readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => [entry.name, digest(readFileSync(join(root, entry.name)))]).sort());
}

function sample(receiver, method, args, summarize) {
  const fn = receiver?.[method];
  if (typeof fn !== "function") return { status: "unavailable" };
  const source = Function.prototype.toString.call(fn);
  const started = performance.now();
  try {
    const value = fn.apply(receiver, args);
    const elapsedMs = performance.now() - started;
    return { status: "observed", elapsedMs, result: summarize(value),
      sourceLength: source.length, sourceHash: digest(source), sourceExcerpt: source.slice(0, 1600) };
  } catch {
    return { status: "failed", sourceLength: source.length, sourceHash: digest(source), sourceExcerpt: source.slice(0, 1600) };
  }
}

function inventory(value) {
  return Array.isArray(value) ? { count: value.length, fixtureCount: value.filter((m) => m.provider === "fake").length } : { shape: typeof value };
}

export default function (pi) {
  pi.registerCommand("research-466-accessors", { description: "Temporary passive-access witness", handler: async (_args, ctx) => {
    const before = fileSnapshot();
    const registry = ctx.modelRegistry;
    const samples = {
      getAll: sample(registry, "getAll", [], inventory),
      getAvailable: sample(registry, "getAvailable", [], inventory),
      find: sample(registry, "find", ["fake", "fixture-0"], (v) => ({ found: v?.provider === "fake" && v?.id === "fixture-0" })),
      configuredAuth: sample(registry, "getProviderAuthStatus", ["fake"], (v) => ({ configured: v?.configured ?? null })),
      missingAuth: sample(registry, "getProviderAuthStatus", ["research-nonexistent-provider"], (v) => ({ configured: v?.configured ?? null })),
      getBranch: sample(ctx.sessionManager, "getBranch", [], (v) => ({ count: Array.isArray(v) ? v.length : null })),
    };
    const unchanged = JSON.stringify(before) === JSON.stringify(fileSnapshot());
    process.stderr.write("[bifrost-json] " + JSON.stringify({ samples, fixtureFilesUnchanged: unchanged }) + "\\n");
  } });
}
`;

test("observes actual pinned Pi accessors under the offline fixture at two catalog sizes", { timeout: 180_000 }, async () => {
  const outputDir = join(REPO_ROOT, "screenshots", "acceptance", "research-466-accessors");
  mkdirSync(outputDir, { recursive: true });
  const results = [];
  const server = await startFakeProviderServer();
  try {
    for (const size of [1, 4097]) {
      const fixture = createHttpFixture({
        prefix: "research-466", port: server.port,
        models: Array.from({ length: size }, (_, index) => ({ id: "fixture-" + index })),
        modelDefaults: { reasoning: false, contextWindow: 8192, maxTokens: 512 },
        settings: { retry: { enabled: false }, enabledModels: ["fake/*"] },
        config: { enabled: false, default: "general", models: { general: ["fake/fixture-0"] }, classifier: { enabled: false } },
        apiKey: "research-secret-canary",
      });
      const extension = join(fixture.work, "research-accessors.mjs");
      writeFileSync(extension, witnessExtension);
      const rpc = startRpc({ fixture, server, model: "fake/fixture-0", approve: true, jsonReports: true, extraArgs: ["-e", extension], timeoutMs: 45_000 });
      try {
        const before = await readStats(server.port);
        const observations = [];
        for (let repeat = 0; repeat < 3; repeat++) {
          const output = await rpc.prompt("/research-466-accessors --json");
          const report = reportJson(output);
          assert.doesNotMatch(JSON.stringify(report), /research-secret-canary/u);
          observations.push(report);
        }
        const after = await readStats(server.port);
        const providerTraffic = { before, after };
        const unchangedProviderStats = JSON.stringify(before) === JSON.stringify(after);
        const closed = await rpc.close({ assertClean: true });
        results.push({ size, observations, unchangedProviderStats, networkViolations: closed?.violations ?? null });
        writeFileSync(join(outputDir, "witness.json"), JSON.stringify({ results }, null, 2));
        assert.equal(unchangedProviderStats, true, "read commands must not make provider requests: " + JSON.stringify(providerTraffic));
        for (const report of observations) {
          assert.equal(report.fixtureFilesUnchanged, true, "read commands must preserve fixture file contents");
          assert.equal(report.samples.getAll.status, "observed");
          assert.equal(report.samples.getAvailable.status, "observed");
          assert.equal(report.samples.find.result?.found, true);
          assert.ok(report.samples.getAll.result.fixtureCount >= 1);
        }
      } finally {
        await rpc.close({ assertClean: true });
        fixture.cleanup();
      }
    }
  } finally {
    await server.stop();
  }
});
