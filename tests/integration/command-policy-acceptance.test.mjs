import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  attemptsDelta,
  assertOffline,
  createHttpFixture,
  readStats,
  reportJson,
  runPi,
  startFakeProviderServer,
  startRpc,
  statsEntriesDelta,
} from "../fixtures/http-pi-harness.mjs";

let server;

// Command-policy fixture policy: narrow child env, project (.pi) config source,
// the synthetic provider discovered with reasoning/context defaults, and only
// the fake provider family enabled. The isolated env / server handshake /
// pinned-Pi / RPC / stats / guarded-shutdown mechanics live in the shared
// fixture (tests/fixtures/http-pi-harness.mjs).
function fixture({ models = [], config = {}, initialConfig, ownership, apiKey = "fixture-only" } = {}) {
  return createHttpFixture({
    prefix: "bifrost-command-policy",
    port: server.port,
    models,
    apiKey,
    modelDefaults: { reasoning: false, contextWindow: 8192, maxTokens: 512 },
    settings: { retry: { enabled: false }, enabledModels: ["fake/*"] },
    config,
    initialConfig,
    ownership,
  });
}

function attemptCount(delta, key) {
  return delta[key] ?? 0;
}

function truncationNotices(records, messagePattern) {
  return records.filter((r) =>
    r?.type === "extension_ui_request"
    && r?.method === "notify"
    && typeof r?.message === "string"
    && messagePattern.test(r.message));
}

function writeFixtureReceipt(generatedByTier) {
  const ownershipSource = `pi-models-v1-${createHash("sha256").update(JSON.stringify(["fake", "general"])).digest("hex").slice(0, 40)}`;
  return JSON.stringify({ version: 1, sources: {
    [ownershipSource]: { generated: { general: generatedByTier }, tombstones: {} },
  } });
}

describe("pinned Pi command and routing acceptance", { concurrency: 1, timeout: 180_000 }, () => {
  before(async () => { server = await startFakeProviderServer(); });
  after(async () => { await server?.stop(); });

  it("dispatches to the fresh declared billing-class preference and makes no classifier call", async () => {
    const env = fixture({
      models: [
        { id: "metered", cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0 } },
        { id: "subscription", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      ],
      config: {
        schemaVersion: 2,
        enabled: true,
        default: "general",
        strategy: "cheapest",
        classifier: { enabled: false },
        models: { general: ["fake/metered", "fake/subscription"] },
        economics: {
          mode: "policy",
          scopes: {
            metered: { kind: "model", model: "fake/metered" },
            subscription: { kind: "model", model: "fake/subscription" },
          },
          sources: [
            { id: "metered-fact", scopeRef: "metered", authority: "declared" },
            { id: "subscription-fact", scopeRef: "subscription", authority: "declared" },
          ],
          sourceOrder: { metered: ["metered-fact"], subscription: ["subscription-fact"] },
          admission: [],
          preference: { billingClass: "subscription" },
          observations: [
            { sourceId: "metered-fact", scopeRef: "metered", billing: "metered", observedAt: 1, expiresAt: 4102444800000, revision: 1, windows: [] },
            { sourceId: "subscription-fact", scopeRef: "subscription", billing: "subscription", observedAt: 1, expiresAt: 4102444800000, revision: 1, windows: [] },
          ],
        },
      },
    });
    try {
      const beforeStats = await readStats(server.port);
      const result = await runPi({ fixture: env, server, args: ["--no-session", "--model", "fake/metered", "-p", "ordinary implementation task"] });
      const afterStats = await readStats(server.port);
      assertOffline(result);
      assert.equal(result.code, 0, result.stderr);
      const delta = statsEntriesDelta(beforeStats, afterStats);
      assert.deepEqual(delta.map((item) => [item.kind, item.model]), [["generation", "subscription"]]);
      const changes = attemptsDelta(beforeStats, afterStats);
      assert.deepEqual(changes, { subscription: 1 });
    } finally { env.cleanup(); }
  });

  it("runs inspect, validate, and a direct-rule preview offline without provider requests", async () => {
    const env = fixture({
      models: [{ id: "chat" }],
      config: {
        enabled: true,
        default: "general",
        classifier: { enabled: true, backend: "prompt", model: "fake/chat" },
        models: { general: ["fake/chat", "missing-fragment"] },
        rules: [{ pattern: "POLICY_ACCEPTANCE_DIRECT", model: "fake/chat" }],
        debug: { enabled: true },
        privateMetadata: "private-config-canary",
      },
      apiKey: "synthetic-provider-secret-canary",
    });
    try {
      const beforeStats = await readStats(server.port);
      const commandOutputs = [];
      for (const command of ["/bifrost inspect --json", "/bifrost validate --json", "/bifrost preview --json POLICY_ACCEPTANCE_DIRECT"]) {
        const result = await runPi({ fixture: env, server, args: ["--no-session", "-p", command] });
        commandOutputs.push(`${command}: ${result.stderr}\n${result.stdout}`);
        assertOffline(result);
        if (command.includes("preview")) {
          const preview = reportJson(result);
          assert.equal(preview.source, "regex");
          assert.equal(preview.selected, "fake/chat");
        } else {
          const diagnostic = reportJson(result);
          assert.equal(diagnostic.kind, command.includes("inspect") ? "inspection" : "validation");
          if (diagnostic.kind === "inspection") {
            const inspected = diagnostic.tiers.flatMap((tier) => tier.candidates).find((candidate) => candidate.model === "fake/chat");
            assert.equal(inspected?.available, true);
            assert.equal(inspected?.auth, "configured");
            assert.equal(inspected?.circuit, "closed");
          } else {
            assert.ok(diagnostic.diagnostics.some((entry) => entry.code === "pool.pattern_unresolved" && entry.entryIndex === 1));
            assert.equal(diagnostic.diagnostics.filter((entry) => entry.severity === "error").length, 0);
            assert.doesNotMatch(JSON.stringify(diagnostic), /missing-fragment/u);
          }
        }
        assert.doesNotMatch(`${result.stderr}\n${result.stdout}`, /private-config-canary|synthetic-provider-secret-canary/u);
      }
      const trace = await runPi({ fixture: env, server, args: ["--no-session", "-p", "/bifrost preview --offline --trace ordinary task"] });
      assertOffline(trace);
      assert.match(`${trace.stderr}\n${trace.stdout}`, /missing-fragment.*pattern_unavailable.*registry_snapshot/u);
      const afterStats = await readStats(server.port);
      assert.deepEqual(afterStats.attempts, beforeStats.attempts, `commands made provider attempts:\n${commandOutputs.join("\n")}`);
      assert.deepEqual(afterStats.stats, beforeStats.stats, `commands made provider requests:\n${commandOutputs.join("\n")}`);
      assert.equal(afterStats.catalogRequests, beforeStats.catalogRequests, "offline diagnostics must not refresh provider catalogs");
      const debugPath = join(env.project, "bifrost-debug.jsonl");
      if (existsSync(debugPath)) {
        const debugLog = readFileSync(debugPath, "utf8");
        assert.doesNotMatch(debugLog, /private-config-canary|synthetic-provider-secret-canary/u);
      }
    } finally { env.cleanup(); }
  });

  it("waits for a delayed complete JSON line after the RPC response", async () => {
    const env = fixture({ models: [{ id: "chat" }] });
    const extension = join(env.work, "delayed-report.mjs");
    writeFileSync(extension, `export default function (pi) {
      pi.registerCommand("delayed-report", { description: "fixture", handler: async () => {
        setTimeout(() => {
          process.stderr.write('[bifrost-json] {"delayed":');
          setTimeout(() => process.stderr.write('true}\\n'), 50);
        }, 100);
      } });
    }`);
    const rpc = startRpc({ fixture: env, server, model: "fake/chat", jsonReports: true, extraArgs: ["-e", extension] });
    try {
      const output = await rpc.prompt("/delayed-report --json");
      assert.deepEqual(reportJson(output), { delayed: true }, "RPC completion must include the complete delayed report");
      assert.equal(output.response.data.disposition, "handled");
    } finally {
      try { await rpc.close({ assertClean: true }); } finally { env.cleanup(); }
    }
  });

  it("waits for a new JSON report instead of accepting a previous turn's report", async () => {
    const env = fixture({ models: [{ id: "chat" }] });
    // Deadline headroom: the parallel release lanes share the runner, so the
    // migrate RPC occasionally exceeds the serial-era 2s budget. The tested
    // contract is that the first report completes and the second prompt hits
    // the deadline instead of accepting a stale report.
    const rpc = startRpc({ fixture: env, server, model: "fake/chat", timeoutMs: 10_000, jsonReports: true });
    try {
      const first = reportJson(await rpc.prompt("/bifrost config migrate --source project --json"));
      assert.ok(first.status);
      await assert.rejects(rpc.prompt("/bifrost reload", { expectedStderr: "[bifrost-json] " }), /timed out waiting for JSON report/);
    } finally {
      try { await rpc.close(); } finally { env.cleanup(); }
    }
  });

  it("previews and applies one reviewed schema migration with exact backup and layer isolation", async () => {
    const original = Buffer.from('{\n  "enabled": true,\n  "default": "general",\n  "classifier": { "enabled": false },\n  "models": { "general": ["fake/chat"] },\n  "retained": { "owner": "handwritten" }\n}\n');
    const env = fixture({ models: [{ id: "chat" }], initialConfig: original });
    const workspacePath = join(env.work, "bifrost.json");
    writeFileSync(workspacePath, original);
    const userPath = join(env.home, ".pi", "agent", "bifrost.json");
    const userBytes = Buffer.from('{"enabled":true}\n');
    mkdirSync(join(env.home, ".pi", "agent"), { recursive: true });
    writeFileSync(userPath, userBytes);
    const rpc = startRpc({ fixture: env, server, model: "fake/chat", jsonReports: true });
    try {
      const beforeStats = await readStats(server.port);
      const preview = reportJson(await rpc.prompt("/bifrost config migrate --source project --json"));
      assert.equal(preview.status, "ready", JSON.stringify(preview));
      assert.deepEqual(preview.changes, [{ path: "schemaVersion", from: "absent", to: 2 }]);
      assert.equal(typeof preview.proposalDigest, "string");
      assert.deepEqual(readFileSync(join(env.project, "bifrost.json")), original, "preview must not write source");
      assert.deepEqual(readFileSync(userPath), userBytes, "project migration must not rewrite user layer");

      const invalid = Buffer.from(original.toString("utf8").replace('"enabled": false', '"enabled": false, "totalTimeoutMs": 0'));
      writeFileSync(join(env.project, "bifrost.json"), invalid);
      for (const suffix of ["", ` --apply --proposal ${preview.proposalDigest}`]) {
        const rejected = reportJson(await rpc.prompt(`/bifrost config migrate --source project${suffix} --json`));
        assert.equal(rejected.status, "blocked");
        assert.equal(rejected.reason, "merged_config_invalid");
        assert.deepEqual(readFileSync(join(env.project, "bifrost.json")), invalid, "invalid migration must not write source");
      }
      for (const requirements of [{ mode: "enforce" }, { description: { mode: "enforce" } }]) {
        const unsupported = Buffer.from(original.toString("utf8").replace('"enabled": true,', `"enabled": true, "requirements": ${JSON.stringify(requirements)},`));
        writeFileSync(join(env.project, "bifrost.json"), unsupported);
        for (const suffix of ["", ` --apply --proposal ${preview.proposalDigest}`]) {
          const rejected = reportJson(await rpc.prompt(`/bifrost config migrate --source project${suffix} --json`));
          assert.equal(rejected.status, "blocked");
          assert.equal(rejected.reason, "merged_config_invalid");
          assert.deepEqual(readFileSync(join(env.project, "bifrost.json")), unsupported);
        }
      }
      writeFileSync(join(env.project, "bifrost.json"), original);

      const changed = Buffer.from(original.toString("utf8").replace("handwritten", "edited-after-preview"));
      writeFileSync(join(env.project, "bifrost.json"), changed);
      const stale = reportJson(await rpc.prompt(`/bifrost config migrate --source project --apply --proposal ${preview.proposalDigest} --json`));
      assert.equal(stale.status, "blocked");
      assert.equal(stale.reason, "proposal_mismatch");
      assert.deepEqual(readFileSync(join(env.project, "bifrost.json")), changed, "stale proposal must not overwrite edits");

      const refreshed = reportJson(await rpc.prompt("/bifrost config migrate --source project --json"));
      const currentSource = readFileSync(join(env.project, "bifrost.json"));
      const applied = reportJson(await rpc.prompt(`/bifrost config migrate --source project --apply --proposal ${refreshed.proposalDigest} --json`));
      assert.equal(applied.status, "committed", JSON.stringify(applied));
      assert.deepEqual(readFileSync(applied.backupPath), currentSource, "backup must preserve exact selected-source bytes");
      assert.equal(statSync(applied.backupPath).mode & 0o777, 0o600, "backup must be private");
      const migrated = JSON.parse(readFileSync(join(env.project, "bifrost.json"), "utf8"));
      assert.equal(migrated.schemaVersion, 2);
      assert.deepEqual(migrated.retained, { owner: "edited-after-preview" });
      assert.deepEqual(readFileSync(workspacePath), original, "project migration must leave workspace layer unchanged");
      assert.deepEqual(readFileSync(userPath), userBytes, "project migration must leave user layer unchanged");

      for (const [source, path, untouched] of [
        ["workspace", workspacePath, join(env.project, "bifrost.json")],
        ["user", userPath, workspacePath],
      ]) {
        const beforeSelected = readFileSync(path);
        const otherLayer = readFileSync(untouched);
        const layerPreview = reportJson(await rpc.prompt(`/bifrost config migrate --source ${source} --json`));
        assert.equal(layerPreview.status, "ready", JSON.stringify(layerPreview));
        assert.deepEqual(readFileSync(path), beforeSelected, `${source} preview must not write source`);
        const layerApplied = reportJson(await rpc.prompt(`/bifrost config migrate --source ${source} --apply --proposal ${layerPreview.proposalDigest} --json`));
        assert.equal(layerApplied.status, "committed", JSON.stringify(layerApplied));
        assert.deepEqual(readFileSync(layerApplied.backupPath), beforeSelected, `${source} backup must match exact source`);
        assert.equal(JSON.parse(readFileSync(path, "utf8")).schemaVersion, 2);
        assert.deepEqual(readFileSync(untouched), otherLayer, `${source} migration must not rewrite another layer`);
      }
      const afterStats = await readStats(server.port);
      assert.equal(afterStats.catalogRequests, beforeStats.catalogRequests, "migration must not refresh provider catalogs");
      assert.deepEqual(afterStats.attempts, beforeStats.attempts, "migration must not generate provider requests");
    } finally {
      try {
        const stopped = await rpc.close();
        assert.equal(stopped.code, 0);
        assert.equal(stopped.violations, "");
      } finally {
        env.cleanup();
      }
    }
  });

  it("applies only a reviewed Pi-command reconciliation digest and preserves manual config", async () => {
    const original = Buffer.from('{\n  "enabled": true,\n  "default": "general",\n  "classifier": { "enabled": false },\n  "models": { "general": ["fake/old", "handwritten/model"] },\n  "retained": { "owner": "user" }\n}\n');
    const env = fixture({
      models: [{ id: "new" }],
      initialConfig: original,
      ownership: writeFixtureReceipt(["fake/old"]),
    });
    const rpc = startRpc({ fixture: env, server, model: "fake/new", jsonReports: true });
    try {
      const beforeStats = await readStats(server.port);
      const previewOutput = await rpc.prompt("/bifrost config reconcile --tier general --provider fake --refresh --json");
      const refreshedPreview = reportJson(previewOutput);
      assert.equal(refreshedPreview.status, "ready", JSON.stringify(refreshedPreview));
      assert.equal(refreshedPreview.inventoryStatus, "complete");
      assert.deepEqual(readFileSync(join(env.project, "bifrost.json")), original, "preview must not change config bytes");

      const offlinePreviewOutput = await rpc.prompt("/bifrost config reconcile --tier general --provider fake --json");
      const proposal = reportJson(offlinePreviewOutput);
      assert.equal(proposal.status, "ready", JSON.stringify(proposal));
      assert.equal(proposal.proposalDigest, refreshedPreview.proposalDigest);
      assert.ok(proposal.proposalDigest);
      assert.deepEqual(readFileSync(join(env.project, "bifrost.json")), original, "preview must not change config bytes");

      const configBeforeRejectedApply = readFileSync(join(env.project, "bifrost.json"));
      const receiptBeforeRejectedApply = readFileSync(join(env.project, "bifrost-reconcile-ownership.json"));
      const rejectedOutput = await rpc.prompt(`/bifrost config reconcile --tier general --provider fake --apply --proposal ${"0".repeat(64)} --json`);
      const rejected = reportJson(rejectedOutput);
      assert.notEqual(rejected.status, "committed", "an unreviewed digest must not commit");
      assert.deepEqual(readFileSync(join(env.project, "bifrost.json")), configBeforeRejectedApply);
      assert.deepEqual(readFileSync(join(env.project, "bifrost-reconcile-ownership.json")), receiptBeforeRejectedApply);

      const appliedOutput = await rpc.prompt(`/bifrost config reconcile --tier general --provider fake --apply --proposal ${proposal.proposalDigest} --json`);
      const applied = reportJson(appliedOutput);
      assert.equal(applied.status, "committed");
      const config = JSON.parse(readFileSync(join(env.project, "bifrost.json"), "utf8"));
      assert.deepEqual(config.models.general, ["handwritten/model", "fake/new"]);
      assert.deepEqual(config.retained, { owner: "user" });
      const receiptPath = join(env.project, "bifrost-reconcile-ownership.json");
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
      const ownership = Object.values(receipt.sources);
      assert.ok(ownership.some((source) => source.generated.general?.includes("fake/new")));
      assert.equal(ownership.some((source) => source.generated.general?.includes("fake/old")), false);
      assert.ok(existsSync(applied.applyResult.configBackupPath));
      assert.deepEqual(readFileSync(applied.applyResult.configBackupPath), original);
      const oldReceipt = writeFixtureReceipt(["fake/old"]);
      assert.ok(existsSync(applied.applyResult.ownershipBackupPath));
      assert.deepEqual(readFileSync(applied.applyResult.ownershipBackupPath), Buffer.from(oldReceipt));
      const afterStats = await readStats(server.port);
      assert.deepEqual(afterStats.attempts, beforeStats.attempts);
      assert.deepEqual(afterStats.stats, beforeStats.stats);
      assert.equal(afterStats.catalogRequests, beforeStats.catalogRequests,
        "the command boundary should not make hidden catalog requests beyond its explicit refresh operation");
    } finally {
      try {
        const stopped = await rpc.close();
        assert.equal(stopped.code, 0);
        assert.equal(stopped.violations, "");
      } finally {
        env.cleanup();
      }
    }
  });

  it("saves generated ownership after long probes without replacing handwritten config", async () => {
    const original = Buffer.from(JSON.stringify({
      enabled: true,
      default: "quick",
      classifier: { enabled: false },
      probe: { timeoutMs: 45_000, concurrency: 2 },
      models: { quick: ["handwritten/model"] },
      metadata: { createdAt: "2020-01-02T03:04:05.000Z" },
    }, null, 2) + "\n");
    const env = fixture({
      models: [{ id: "new" }, { id: "probe-slow" }],
      initialConfig: original,
    });
    try {
      const beforeStats = await readStats(server.port);
      const result = await runPi({
        fixture: env,
        server,
        args: ["--no-session", "-p", "/bifrost init -f --write"],
        timeoutMs: 70_000,
      });
      const afterStats = await readStats(server.port);
      assertOffline(result);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(statsEntriesDelta(beforeStats, afterStats).map((item) => [item.kind, item.model]), [
        ["probe", "new"],
        ["probe", "probe-slow"],
      ]);
      assert.equal(afterStats.catalogRequests, beforeStats.catalogRequests,
        "init probes configured models directly and does not need a provider catalog refresh");
      const saved = JSON.parse(readFileSync(join(env.project, "bifrost.json"), "utf8"));
      assert.equal(saved.metadata.createdAt, "2020-01-02T03:04:05.000Z");
      assert.ok(saved.models.quick.includes("handwritten/model"));
      assert.ok(saved.models.quick.includes("fake/new"));
      assert.ok(saved.models.quick.includes("fake/probe-slow"));
      const receipt = JSON.parse(readFileSync(join(env.project, "bifrost-reconcile-ownership.json"), "utf8"));
      const generated = Object.values(receipt.sources).flatMap((source) => source.generated.quick ?? []);
      assert.ok(generated.includes("fake/new"));
      assert.ok(generated.includes("fake/probe-slow"));
      assert.equal(generated.includes("handwritten/model"), false);
    } finally { env.cleanup(); }
  });

  it("warns on prompt-classifier timeout, falls back locally, then generates on the physical model", async () => {
    const env = fixture({
      models: [{ id: "slow" }, { id: "healthy" }],
      config: {
        enabled: true,
        default: "general",
        strategy: "first",
        classifier: { enabled: true, backend: "prompt", model: "fake/slow", totalTimeoutMs: 1_000 },
        models: { general: ["fake/healthy"] },
        debug: { enabled: true },
      },
    });
    try {
      const beforeStats = await readStats(server.port);
      const result = await runPi({ fixture: env, server, args: ["--no-session", "--model", "fake/healthy", "-p", "a task that needs a model"], timeoutMs: 20_000 });
      const afterStats = await readStats(server.port);
      assertOffline(result);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /classifier time budget expired/i);
      assert.deepEqual(statsEntriesDelta(beforeStats, afterStats).map((item) => [item.kind, item.model]), [
        ["classifier", "slow"],
        ["generation", "healthy"],
      ]);
      const attempts = attemptsDelta(beforeStats, afterStats);
      assert.equal(attempts.slow ?? 0, 1);
      assert.equal(attempts.healthy ?? 0, 1);
    } finally { env.cleanup(); }
  });

  it("truncates classifier input at maxPromptChars, warns once with counts, and still generates", async () => {
    const env = fixture({
      models: [{ id: "classifier" }, { id: "healthy" }],
      config: {
        enabled: true,
        default: "general",
        strategy: "first",
        classifier: { enabled: true, backend: "prompt", model: "fake/classifier", maxPromptChars: 100 },
        models: { general: ["fake/healthy"] },
        debug: { enabled: true },
      },
    });
    try {
      const beforeStats = await readStats(server.port);
      const longPrompt = "TRUNCATION_CASE " + "x".repeat(180); // 196 chars
      const result = await runPi({ fixture: env, server, args: ["--no-session", "--model", "fake/healthy", "-p", longPrompt], timeoutMs: 20_000 });
      const afterStats = await readStats(server.port);
      assertOffline(result);
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stderr,
        /Bifrost truncated classifier input to 100 UTF-16 code units \(196 received\)\. Generation still receives the full prompt\. Set classifier\.maxPromptChars in .*\.pi[\\/]bifrost\.json to adjust, then run \/bifrost reload\./,
      );
      assert.deepEqual(statsEntriesDelta(beforeStats, afterStats).map((item) => [item.kind, item.model]), [
        ["classifier", "classifier"],
        ["generation", "healthy"],
      ]);
      const attempts = attemptsDelta(beforeStats, afterStats);
      assert.equal(attempts.classifier ?? 0, 1);
      assert.equal(attempts.healthy ?? 0, 1);
      // The classifier must receive exactly the bounded prefix (inside the
      // formatted classification prompt), never the full prompt.
      const formatted = (text) =>
        `Categories: general\n\nClassify the request into exactly one category. Respond with only the category name.\n\nRequest: ${text}\n\nCategory:`;
      const digestOf = (text) => createHash("sha256").update(text).digest("hex");
      const deltaEntries = statsEntriesDelta(beforeStats, afterStats);
      const classifierDigests = deltaEntries
        .filter((entry) => entry.kind === "classifier")
        .map((entry) => entry.userMessageDigest);
      assert.deepEqual(classifierDigests, [digestOf(formatted(longPrompt.slice(0, 100)))],
        `classifier must receive only the 100-unit prefix; digests=${JSON.stringify(classifierDigests)}`);
      assert.notEqual(classifierDigests[0], digestOf(formatted(longPrompt)));
      // The cap bounds only classifier input; generation must still receive the full prompt.
      const generationDigests = deltaEntries
        .filter((entry) => entry.kind === "generation")
        .map((entry) => entry.userMessageDigest);
      assert.ok(
        generationDigests.includes(digestOf(longPrompt)),
        `generation must receive the full untruncated prompt; digests=${JSON.stringify(generationDigests)}`,
      );
    } finally { env.cleanup(); }
  });

  it("emits classifier truncation notice only once per session across turns", async () => {
    const config = {
      enabled: true,
      default: "general",
      strategy: "first",
      classifier: { enabled: true, backend: "prompt", model: "fake/classifier", maxPromptChars: 100 },
      models: { general: ["fake/healthy"] },
      debug: { enabled: true },
    };
    const env = fixture({
      models: [{ id: "classifier" }, { id: "healthy" }],
      config,
    });
    const rpc = startRpc({ fixture: env, server, model: "bifrost/auto" });
    // In RPC mode log() emits ui.notify (extension_ui_request), not stderr.
    const noticesAt = (cap, received) => truncationNotices(rpc.records,
      new RegExp(`Bifrost truncated classifier input to ${cap} UTF-16 code units \\(${received} received\\)\\. Generation still receives the full prompt\\.`));
    try {
      const before = await readStats(server.port);
      const firstPrompt = "TRUNCATION_CASE_ONE " + "x".repeat(180); // 200 chars
      const first = await rpc.userTurn(firstPrompt);
      const afterFirst = await readStats(server.port);
      assert.equal(first.response.data.disposition, "started");
      const second = await rpc.userTurn("TRUNCATION_CASE_TWO " + "y".repeat(180)); // 200 chars, different prompt
      const afterSecond = await readStats(server.port);
      assert.equal(second.response.data.disposition, "started");

      const firstDelta = attemptsDelta(before, afterFirst);
      const secondDelta = attemptsDelta(afterFirst, afterSecond);
      assert.equal(attemptCount(firstDelta, "classifier"), 1, "first turn should classify");
      assert.equal(attemptCount(firstDelta, "healthy"), 1, "first turn should generate");
      assert.equal(attemptCount(secondDelta, "classifier"), 1, "second turn should classify (different prompt, cache miss)");
      assert.equal(attemptCount(secondDelta, "healthy"), 1, "second turn should generate");
      assert.equal(noticesAt(100, 200).length, 1, "one truncation notice for the session at this cap");

      // Repeating the first prompt is a cache hit: no classifier request is
      // sent, so no new notice may claim a truncation.
      const cached = await rpc.userTurn(firstPrompt);
      const afterCached = await readStats(server.port);
      assert.equal(cached.response.data.disposition, "started");
      const cachedDelta = attemptsDelta(afterSecond, afterCached);
      assert.equal(attemptCount(cachedDelta, "classifier"), 0, "cached turn must not call the classifier");
      assert.equal(attemptCount(cachedDelta, "healthy"), 1, "cached turn should still generate");
      assert.equal(noticesAt(100, 200).length, 1, "cache hit must not re-notify");

      // Lowering the effective cap and reloading arms one notice at the new cap.
      writeFileSync(join(env.project, "bifrost.json"), JSON.stringify({
        ...config,
        classifier: { ...config.classifier, maxPromptChars: 50 },
      }));
      const reloaded = await rpc.prompt("/bifrost reload");
      assert.equal(reloaded.response.data.disposition, "handled");
      const third = await rpc.userTurn("TRUNCATION_CASE_THREE " + "z".repeat(180)); // 202 chars
      const afterThird = await readStats(server.port);
      assert.equal(third.response.data.disposition, "started");
      const thirdDelta = attemptsDelta(afterCached, afterThird);
      assert.equal(attemptCount(thirdDelta, "classifier"), 1, "cap change must classify again under the new semantic key");
      assert.equal(noticesAt(50, 202).length, 1, "one truncation notice at the new cap");

      const fourth = await rpc.userTurn("TRUNCATION_CASE_FOUR " + "w".repeat(180)); // 201 chars
      const afterFourth = await readStats(server.port);
      assert.equal(fourth.response.data.disposition, "started");
      assert.equal(attemptCount(attemptsDelta(afterThird, afterFourth), "classifier"), 1, "fourth turn should classify (different prompt)");
      assert.equal(noticesAt(50, 201).length, 0, "no repeated notice at the same cap");
      assert.equal(noticesAt(100, 200).length, 1);
    } finally {
      const stopped = await rpc.close();
      assert.equal(stopped.code, 0);
      assert.equal(stopped.violations, "");
      env.cleanup();
    }
  });

  it("notifies truncation again in a new Pi session", async () => {
    const env = fixture({
      models: [{ id: "classifier" }, { id: "healthy" }],
      config: {
        enabled: true,
        default: "general",
        strategy: "first",
        classifier: { enabled: true, backend: "prompt", model: "fake/classifier", maxPromptChars: 100 },
        models: { general: ["fake/healthy"] },
        debug: { enabled: true },
      },
    });
    const noticesIn = (records) => truncationNotices(records, /Bifrost truncated classifier input to 100 UTF-16 code units/);
    try {
      const firstPrompt = "TRUNCATION_SESSION_ONE " + "x".repeat(180);
      const first = startRpc({ fixture: env, server, model: "bifrost/auto" });
      try {
        await first.userTurn(firstPrompt);
        assert.equal(noticesIn(first.records).length, 1, "first session notifies once");
      } finally {
        assert.equal((await first.close()).code, 0);
      }
      const second = startRpc({ fixture: env, server, model: "bifrost/auto" });
      try {
        const before = await readStats(server.port);
        await second.userTurn("TRUNCATION_SESSION_TWO " + "y".repeat(180));
        const after = await readStats(server.port);
        assert.equal(attemptCount(attemptsDelta(before, after), "classifier"), 1, "second session should classify its different prompt");
        assert.equal(noticesIn(second.records).length, 1, "a new session must notify again (dedupe is not global)");
      } finally {
        assert.equal((await second.close()).code, 0);
      }
      // A first-in-session cache hit (same prompt as session one, cache
      // persisted across processes) sends nothing and must stay silent:
      // unlike a repeat turn, session dedupe cannot mask a false notice here.
      const third = startRpc({ fixture: env, server, model: "bifrost/auto" });
      try {
        const before = await readStats(server.port);
        await third.userTurn(firstPrompt);
        const after = await readStats(server.port);
        assert.equal(attemptCount(attemptsDelta(before, after), "classifier"), 0, "third session turn should be a cache hit");
        assert.equal(noticesIn(third.records).length, 0, "a first-in-session cache hit must not claim truncation");
      } finally {
        assert.equal((await third.close()).code, 0);
      }
    } finally {
      env.cleanup();
    }
  });

  it("never shows the truncation notice for internal diagnostic classifier calls", async () => {
    const env = fixture({
      models: [{ id: "classifier" }, { id: "healthy" }],
      config: {
        enabled: true,
        default: "general",
        strategy: "first",
        // Far below the synthetic classifier-test prompt length: without
        // diagnostic suppression the prompt fallback would toast here.
        classifier: { enabled: true, backend: "prompt", model: "fake/classifier", maxPromptChars: 10 },
        models: { general: ["fake/healthy"] },
        debug: { enabled: true },
      },
    });
    const rpc = startRpc({ fixture: env, server, model: "bifrost/auto" });
    try {
      const before = await readStats(server.port);
      const tested = await rpc.prompt("/bifrost classifier test");
      const after = await readStats(server.port);
      assert.equal(tested.response.data.disposition, "handled");
      assert.ok(attemptCount(attemptsDelta(before, after), "classifier") >= 1,
        "the diagnostic must actually send to the classifier for this to prove suppression");
      assert.equal(truncationNotices(rpc.records, /Bifrost truncated classifier input/).length, 0,
        "diagnostic classifier calls must never emit the truncation notice");
    } finally {
      const stopped = await rpc.close();
      assert.equal(stopped.code, 0);
      assert.equal(stopped.violations, "");
      env.cleanup();
    }
  });

  it("uses reloaded v2 model-scope allowance policy for the next Auto turn", async () => {
    const config = {
      schemaVersion: 2,
      enabled: true,
      default: "quick",
      strategy: "first",
      categoryStrategies: { quick: "first" },
      classifier: { enabled: false },
      models: { quick: ["fake/usage-exhausted", "fake/sibling"] },
      reliability: {
        enabled: true,
        stateVersion: 2,
        failureThreshold: 3,
        windowMinutes: 5,
        cooldownMinutes: 1,
        allowanceCooldownScope: "provider",
        cooldownOnAllowanceExhausted: true,
        retryOnAllowanceExhausted: false,
      },
    };
    const env = fixture({ models: [{ id: "usage-exhausted" }, { id: "sibling" }], config });
    const rpc = startRpc({ fixture: env, server, model: "bifrost/auto" });
    try {
      const migrated = await rpc.prompt("/bifrost reliability migrate --fresh");
      assert.equal(migrated.response.data.disposition, "handled");
      assert.ok(existsSync(join(env.project, "bifrost-reliability-v2.json")), "the registered migration command must initialize v2 state");

      const changed = { ...config, reliability: { ...config.reliability, allowanceCooldownScope: "model" } };
      writeFileSync(join(env.project, "bifrost.json"), JSON.stringify(changed));
      const reloaded = await rpc.prompt("/bifrost reload");
      assert.equal(reloaded.response.data.disposition, "handled");

      const before = await readStats(server.port);
      const firstTurn = await rpc.userTurn("first ordinary coding task");
      const afterFailure = await readStats(server.port);
      assert.equal(firstTurn.response.data.disposition, "started");
      const failureDelta = attemptsDelta(before, afterFailure);
      assert.equal(failureDelta["usage-exhausted"] ?? 0, 1,
        `expected one usage-exhausted provider call; stats delta: ${JSON.stringify(statsEntriesDelta(before, afterFailure))}`);
      assert.equal(failureDelta.sibling ?? 0, 0,
        "allowance retry is disabled, so the failed turn must stop on its original model");

      const providerStatePath = join(env.project, "bifrost-provider-reliability.json");
      if (existsSync(providerStatePath)) {
        const providerState = JSON.parse(readFileSync(providerStatePath, "utf8"));
        assert.equal(Object.keys(providerState.scopes ?? {}).some((key) => key.includes("bifrost-provider-usage/fake")), false,
          "the reloaded model scope must not write a provider usage pause");
      }
      const statePath = join(env.project, "bifrost-reliability-v2.json");
      const reliabilityState = JSON.parse(readFileSync(statePath, "utf8"));
      assert.ok(Object.keys(reliabilityState.scopes ?? {}).some((key) => key.includes("fake/usage-exhausted")),
        "the allowance failure should be recorded against the failed model");

      await rpc.userTurn("second ordinary coding task");
      const afterSecond = await readStats(server.port);
      const secondDelta = attemptsDelta(afterFailure, afterSecond);
      assert.equal(secondDelta["usage-exhausted"] ?? 0, 0,
        "the model-scoped pause must exclude the failed model on the following turn");
      assert.equal(secondDelta.sibling ?? 0, 1,
        "the next Auto turn should use the healthy sibling on the same provider");
    } finally {
      try {
        const stopped = await rpc.close();
        assert.equal(stopped.code, 0);
        assert.equal(stopped.violations, "");
      } finally {
        env.cleanup();
      }
    }
  });
});
