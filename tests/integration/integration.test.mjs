import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = join(__dirname, "..", "..", "index.ts");

const PI_ARGS = [
  "-e",
  EXTENSION_PATH,
  "--approve",
  "--no-session",
  "--print",
  "-p",
];

let integrationDir;
// Isolate HOME per run: a developer's ~/.pi/agent may load other bifrost
// copies or extensions, which collides with this suite's extension instance.
let integrationHome;
function homeEnv() {
  integrationHome ??= mkdtempSync(join(tmpdir(), "bifrost-integration-home-"));
  return { HOME: integrationHome };
}

async function runPi(command, cwd = process.cwd(), env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("pi", [...PI_ARGS, command], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...homeEnv(), ...env },
      cwd,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      const error = new Error(`pi timed out: ${command}`);
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    }, 120_000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const error = new Error(`pi exited ${code}: ${command}`);
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function combined(output) {
  return `${output.stderr}\n${output.stdout}`;
}

const JSON_PREFIX = "[bifrost-json] ";

/**
 * Read a machine-readable command report. Asserts on the parsed object so a
 * change to the report shape fails here instead of being silently scraped past.
 */
function readJsonReport(output, label = "command") {
  const line = combined(output).split("\n").find((candidate) => candidate.startsWith(JSON_PREFIX));
  assert.ok(line, `expected a ${JSON_PREFIX}report from ${label}, got:\n${combined(output)}`);
  return JSON.parse(line.slice(JSON_PREFIX.length));
}

describe("bifrost integration", { timeout: 300_000, concurrency: 1 }, () => {
  before(async () => {
    integrationDir = mkdtempSync(join(tmpdir(), "bifrost-integration-"));
    mkdirSync(join(integrationDir, ".pi"), { recursive: true });
    writeFileSync(
      join(integrationDir, ".pi", "bifrost.json"),
      JSON.stringify({
        default: "general",
        classifier: { enabled: true, backend: "prompt", model: "integration/test-classifier" },
        models: { quick: [], general: [], frontier: [] },
      }),
    );
    await runPi("/bifrost cache clear", integrationDir);
  });

  after(() => {
    rmSync(integrationDir, { recursive: true, force: true });
    if (integrationHome) rmSync(integrationHome, { recursive: true, force: true });
  });

  it("reports classifier status", async () => {
    const out = combined(await runPi("/bifrost classifier status", integrationDir));
    assert.match(out, /Status\s+On · ready \(configuration\)/);
    assert.match(out, /Model\s+integration\/test-classifier/);
    assert.match(out, /Endpoint\s+registry/);
  });

  it("detects env TypeSafe backend in status and a network-free preview trace", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bifrost-detected-backend-"));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(join(tempDir, ".pi", "bifrost.json"), JSON.stringify({
      default: "general", classifier: { enabled: true }, debug: { enabled: true, path: ".pi/bifrost-debug.jsonl" },
      models: { quick: [], general: [] },
      rules: [{ pattern: "direct hit", model: "fake/chat" }],
    }));
    const env = { HOME: tempDir, TYPESAFE_API_KEY: "fixture-only" };
    try {
      const status = combined(await runPi("/bifrost classifier status", tempDir, env));
      assert.match(status, /Backend\s+auto: typesafe \(env key detected\)/);
      // Direct-model regex runs before the classifier transport; no external API call.
      const preview = readJsonReport(await runPi("/bifrost preview --json direct hit", tempDir, env), "preview");
      assert.equal(preview.ok, true);
      assert.equal(preview.source, "regex");
      assert.equal(preview.prompt, "direct hit");
      assert.equal(preview.tier, "fake/chat");
      assert.equal(preview.defaultTier, "general");
      assert.ok(Array.isArray(preview.requestedCandidates));
      assert.ok(Array.isArray(preview.fallbackCandidates));
      const events = readFileSync(join(tempDir, ".pi", "bifrost-debug.jsonl"), "utf8")
        .trim().split("\n").map((line) => JSON.parse(line));
      assert(events.some((event) => event.module === "classifier" && event.event === "backend.detected" && event.backend === "typesafe"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("smokes TypeSafe production composition without credentials", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bifrost-typesafe-smoke-"));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(
      join(tempDir, ".pi", "bifrost.json"),
      JSON.stringify({
        default: "general",
        classifier: { enabled: true, backend: "typesafe" },
        models: { quick: [], general: [], frontier: [] },
      }),
    );

    try {
      const out = combined(await runPi("/bifrost classifier test", tempDir, {
        HOME: tempDir,
        TYPESAFE_API_KEY: "",
      }));
      assert.ok(out.includes("backend: typesafe"));
      assert.ok(out.includes("credential: missing"));
      assert.ok(out.includes("outcome: missing_key"));
      assert.ok(!out.includes("request observed: yes"), "missing credentials must not report a classifier request");
      assert.ok(out.includes("model: jev-1.13.0"));
      assert.ok(out.includes("accepted: no"));
      assert.ok(out.includes("final result: general"));
      assert.ok(out.includes("final source: fallback"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to configured general tier for an unmatched prompt", async () => {
    const out = combined(await runPi("/bifrost preview hello", integrationDir));
    assert.ok(out.includes("source:    fallback"));
    assert.ok(out.includes("tier:      general"));
  });

  it("routes architecture prompt to frontier by regex", async () => {
    const out = combined(await runPi("/bifrost preview design the system architecture", integrationDir));
    assert.ok(out.includes("source:    regex"));
    assert.ok(out.includes("tier:      frontier"));
  });

  it("clears and reports an isolated cache", async () => {
    const cacheDir = join(integrationDir, ".pi");
    const cacheFile = join(cacheDir, "bifrost-cache.jsonl");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cacheFile, JSON.stringify({ normalized: "seed", category: "general", lastUsed: 1, hits: 1 }) + "\n");
    assert.ok(readFileSync(cacheFile, "utf8").trim().length > 0);
    await runPi("/bifrost cache clear", integrationDir);
    assert.equal(readFileSync(cacheFile, "utf8").trim(), "");
    const out = combined(await runPi("/bifrost cache stats", integrationDir));
    assert.ok(out.includes("cache: 0 entries"));
  });

  it("falls back to regex when classifier is disabled in config", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bifrost-test-"));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(
      join(tempDir, ".pi", "bifrost.json"),
      JSON.stringify({ classifier: { enabled: false }, default: "quick", models: { quick: [] } }),
    );

    try {
      const out = combined(
        await runPi("/bifrost preview fix lint this file", tempDir),
      );
      assert.ok(out.includes("source:    regex"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("uses project-local tier names in preview output", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bifrost-test-"));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(
      join(tempDir, ".pi", "bifrost.json"),
      JSON.stringify({
        classifier: { enabled: false, backend: "prompt" },
        default: "general",
        models: { quick: [], general: [], frontier: [] },
      }),
    );

    try {
      const out = combined(await runPi("/bifrost preview hello", tempDir));
      assert.ok(out.includes("source:    fallback"));
      assert.ok(out.includes("tier:      general"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports a usage failure as one json line when the prompt is missing", async () => {
    const report = readJsonReport(await runPi("/bifrost preview --json", integrationDir), "preview usage");

    assert.deepEqual(report, { ok: false, prompt: "", error: "usage" });
  });

  it("reports an unclassified failure as one json line when no tier matches", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bifrost-unclassified-"));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    // No default tier, no classifier, no cache: nothing can classify this prompt.
    writeFileSync(
      join(tempDir, ".pi", "bifrost.json"),
      JSON.stringify({
        default: null,
        classifier: { enabled: false },
        cache: { enabled: false },
        models: { quick: [], general: [] },
      }),
    );

    try {
      const report = readJsonReport(
        await runPi("/bifrost preview --json hello", tempDir),
        "preview unclassified",
      );
      assert.deepEqual(report, { ok: false, prompt: "hello", error: "unclassified" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("omits the unresolved selection keys instead of reporting a none sentinel", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bifrost-unresolved-"));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    // An empty general tier cannot resolve a model in the isolated registry, so
    // selectedTier and selected must be absent keys, not the string "none".
    writeFileSync(
      join(tempDir, ".pi", "bifrost.json"),
      JSON.stringify({
        classifier: { enabled: false },
        default: "general",
        models: { general: [] },
      }),
    );

    try {
      const report = readJsonReport(await runPi("/bifrost preview --json hello", tempDir), "preview unresolved");
      assert.equal(report.ok, true);
      assert.equal(report.tier, "general");
      assert.equal("selectedTier" in report, false);
      assert.equal("selected" in report, false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
