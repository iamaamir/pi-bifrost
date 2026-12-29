// Contract coverage for passive configuration path inspection. These tests
// exercise the real schema resolver, real layered loader, and real mergeConfig
// semantics through temporary config trees; no live host config is read.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_RUNTIME_SETTINGS, type BifrostConfig } from "../config.ts";
import { loadConfigForReload } from "../config-load.ts";
import { resolveConfigSchemaPath } from "../config-schema.ts";
import {
  MAX_CONFIG_PATH_CHARS,
  MAX_CONFIG_PATH_ISSUES,
  MAX_CONFIG_PATH_SEGMENTS,
  MAX_CONFIG_PATH_VALUE_CHARS,
  inspectConfigPath,
  parseConfigPath,
  redactConfigValue,
  type ConfigPathInspection,
  type ConfigPathValueView,
} from "../config-path-inspect.ts";

function withLayers(
  layers: { readonly global?: unknown; readonly workspace?: unknown; readonly project?: unknown },
  task: (paths: { readonly cwd: string; readonly extensionDir: string; readonly load: () => ReturnType<typeof loadConfigForReload> }) => void,
): void {
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-path-cwd-"));
  const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-path-extension-"));
  const agentDir = mkdtempSync(join(tmpdir(), "bifrost-path-agent-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const write = (path: string, value: unknown): void => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value, null, 2));
  };
  try {
    if (layers.global !== undefined) write(join(agentDir, "bifrost.json"), layers.global);
    if (layers.workspace !== undefined) write(join(cwd, "bifrost.json"), layers.workspace);
    if (layers.project !== undefined) write(join(cwd, ".pi", "bifrost.json"), layers.project);
    task({ cwd, extensionDir, load: () => loadConfigForReload(cwd, extensionDir) });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(extensionDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
}

function unavailable(): { readonly available: false; readonly reason: string } {
  return { available: false, reason: "runtime configuration is unavailable in this test host" };
}

function inspectPathSafe(path: string, loaded: ReturnType<typeof loadConfigForReload>): ConfigPathInspection {
  return inspectConfigPath({ path, loaded, runtime: unavailable() });
}
function inspect(
  path: string,
  load: () => ReturnType<typeof loadConfigForReload>,
  runtime: { readonly available: true; readonly config: BifrostConfig } | { readonly available: false; readonly reason: string } = unavailable(),
): ConfigPathInspection {
  return inspectConfigPath({ path, loaded: load(), runtime });
}

function valueOf(result: ConfigPathInspection): unknown {
  assert.equal(result.value.kind, "value", `expected a visible value, got ${result.value.kind}`);
  return result.value.kind === "value" ? result.value.value : undefined;
}

function assertRedactedOnly(view: ConfigPathValueView): void {
  assert.equal(view.kind, "redacted");
}

describe("config schema path support", () => {
  it("resolves refs, properties, dynamic maps, arrays, and composition", () => {
    for (const segments of [
      ["debug", "enabled"],
      ["classifier", "criteria", "general", "what"],
      ["models", "tier.with.dot"],
      ["models", "general", "0"],
      ["rules", "0", "pattern"],
      ["economics", "scopes", "scope", "model"],
      ["economics", "dimout", "tiers", "tier", "alternatives"],
      ["routingScope", "providers"],
      ["classifier", "typesafe", "metrics", "enabled"],
    ]) {
      assert.equal(resolveConfigSchemaPath(segments).supported, true, segments.join("."));
    }
  });

  it("rejects paths the schema does not support", () => {
    for (const segments of [
      ["bogus"],
      ["debug", "bogus"],
      ["rules", "pattern"],
      ["rules", "0", "bogus"],
      ["models", "general", "not-an-index"],
      ["classifier", "criteria", "general", "bogus"],
    ]) {
      const result = resolveConfigSchemaPath(segments);
      assert.equal(result.supported, false, segments.join("."));
      assert.ok(result.reason && result.reason.length > 0);
    }
  });
});

describe("config path parsing", () => {
  it("accepts dotted paths and RFC 6901 pointers", () => {
    assert.deepEqual(parseConfigPath("debug.enabled"), {
      ok: true, segments: ["debug", "enabled"], canonicalPath: "/debug/enabled",
    });
    assert.deepEqual(parseConfigPath("rules.0.pattern"), {
      ok: true, segments: ["rules", "0", "pattern"], canonicalPath: "/rules/0/pattern",
    });
    assert.deepEqual(parseConfigPath("/models/tier.with.dot"), {
      ok: true, segments: ["models", "tier.with.dot"], canonicalPath: "/models/tier.with.dot",
    });
    assert.deepEqual(parseConfigPath("/models/a~1b~0c"), {
      ok: true, segments: ["models", "a/b~c"], canonicalPath: "/models/a~1b~0c",
    });
  });

  it("rejects malformed, empty, overlong, and overly deep paths as usage errors", () => {
    const tooLong = `debug.${"a".repeat(MAX_CONFIG_PATH_CHARS)}`;
    const tooDeep = Array.from({ length: MAX_CONFIG_PATH_SEGMENTS + 1 }, (_, index) => `s${index}`).join(".");
    for (const input of ["", ".", "debug.", ".debug", "debug..enabled", "/models/~2bad", tooLong, tooDeep, 42, undefined]) {
      const parsed = parseConfigPath(input);
      assert.equal(parsed.ok, false, String(input));
      assert.ok(parsed.ok === false && parsed.reason.length > 0);
    }
  });
});

describe("config path inspection", () => {
  it("reports runtime defaults and distinguishes supported-but-unset paths", () => {
    withLayers({}, ({ load }) => {
      const debug = inspect("debug.enabled", load);
      assert.equal(debug.state, "default");
      assert.deepEqual(debug.origin, { kind: "default" });
      assert.equal(valueOf(debug), DEFAULT_RUNTIME_SETTINGS.debug.enabled);
      assert.deepEqual(debug.overridden, []);
      assert.equal(debug.runtime.availability, "unavailable");
      assert.match(debug.runtime.reason ?? "", /unavailable/u);

      const unset = inspect("probe.timeoutMs", load);
      assert.equal(unset.state, "unset");
      assert.deepEqual(unset.origin, { kind: "none" });
      assert.deepEqual(unset.value, { kind: "absent" });
    });
  });

  it("reports explicit values, their layer, and overridden lower values", () => {
    withLayers({
      global: { debug: { enabled: true } },
      workspace: { debug: { enabled: true } },
      project: { debug: { enabled: false } },
    }, ({ load }) => {
      const result = inspect("debug.enabled", load);
      assert.equal(result.state, "explicit");
      assert.deepEqual(result.origin, { kind: "layer", layer: "project" });
      assert.equal(valueOf(result), false);
      assert.deepEqual(result.overridden.map((entry) => entry.layer), ["default", "global", "workspace"]);
      assert.deepEqual(result.overridden.map((entry) => (entry.value.kind === "value" ? entry.value.value : entry.value.kind)), [false, true, true]);
    });
  });

  it("treats an explicit value equal to the default as explicit and lists the default as overridden", () => {
    withLayers({ project: { debug: { enabled: false } } }, ({ load }) => {
      const result = inspect("debug.enabled", load);
      assert.equal(result.state, "explicit");
      assert.deepEqual(result.origin, { kind: "layer", layer: "project" });
      assert.deepEqual(result.overridden.map((entry) => entry.layer), ["default"]);
    });
  });

  it("reports mixed origins for shallow-merged objects across layers", () => {
    withLayers({
      global: { models: { quick: ["alpha/strong"] } },
      project: { models: { general: ["beta/code"] } },
    }, ({ load }) => {
      const result = inspect("models", load);
      assert.equal(result.state, "mixed");
      assert.deepEqual(result.origin, { kind: "mixed", sources: ["global", "project"] });
      assert.deepEqual(valueOf(result), { quick: ["alpha/strong"], general: ["beta/code"] });

      const quick = inspect("models.quick", load);
      assert.equal(quick.state, "explicit");
      assert.deepEqual(quick.origin, { kind: "layer", layer: "global" });
      assert.deepEqual(valueOf(quick), ["alpha/strong"]);

      const indexed = inspect("/models/quick/0", load);
      assert.equal(indexed.state, "explicit");
      assert.deepEqual(indexed.origin, { kind: "layer", layer: "global" });
      assert.equal(valueOf(indexed), "alpha/strong");
    });
  });

  it("allows pointer syntax for keys containing dots and slashes", () => {
    withLayers({
      project: {
        models: { "tier.with.dot": ["alpha/strong"], "a/b~c": ["beta/code"] },
      },
    }, ({ load }) => {
      const dottedKey = inspect("/models/tier.with.dot", load);
      assert.equal(dottedKey.state, "explicit");
      assert.deepEqual(valueOf(dottedKey), ["alpha/strong"]);
      const escapedKey = inspect("/models/a~1b~0c", load);
      assert.equal(escapedKey.state, "explicit");
      assert.deepEqual(valueOf(escapedKey), ["beta/code"]);
    });
  });

  it("follows special classifier criteria merge and null-delete semantics", () => {
    withLayers({
      global: { classifier: { criteria: { general: "general work" } } },
      project: { classifier: { criteria: { general: null } } },
    }, ({ load }) => {
      const deleted = inspect("classifier.criteria.general", load);
      assert.equal(deleted.state, "unset");
      assert.deepEqual(deleted.value, { kind: "absent" });
      assert.deepEqual(deleted.overridden.map((entry) => entry.layer), ["global"]);
      assertRedactedOnly(deleted.overridden[0]!.value);
      assert.ok(deleted.notes.some((note) => /null|remov/iu.test(note)));
    });

    withLayers({
      global: { classifier: { criteria: { general: { what: "A" } } } },
      project: { classifier: { criteria: { general: { notFor: "B" } } } },
    }, ({ load }) => {
      const merged = inspect("classifier.criteria.general", load);
      assert.equal(merged.state, "mixed");
      assert.deepEqual(merged.origin, { kind: "mixed", sources: ["global", "project"] });
      assertRedactedOnly(merged.value);
    });
  });

  it("follows direct classifier prompt-field removal and routingScope intersection", () => {
    withLayers({
      global: { classifier: { systemPrompt: "do not reveal this prompt" } },
      project: { classifier: { backend: "typesafe" } },
    }, ({ load }) => {
      const removed = inspect("classifier.systemPrompt", load);
      assert.equal(removed.state, "unset");
      assert.deepEqual(removed.overridden.map((entry) => entry.layer), ["global"]);
      assertRedactedOnly(removed.overridden[0]!.value);
    });

    withLayers({
      global: { schemaVersion: 2, routingScope: { providers: ["alpha", "beta"] } },
      project: { schemaVersion: 2, routingScope: { providers: ["beta", "gamma"] } },
    }, ({ load }) => {
      const result = inspect("routingScope.providers", load);
      assert.equal(result.state, "mixed");
      assert.deepEqual(result.origin, { kind: "mixed", sources: ["global", "project"] });
      assert.deepEqual(valueOf(result), ["beta"]);
    });
  });

  it("reports loader-generated default rules as default and explicit rules as layered", () => {
    withLayers({
      project: { schemaVersion: 2, default: "general", models: { general: ["alpha/strong"] } },
    }, ({ load }) => {
      const rules = inspect("rules", load);
      assert.equal(rules.state, "default");
      assert.deepEqual(rules.origin, { kind: "default" });
      const value = valueOf(rules);
      assert.ok(Array.isArray(value) && value.length > 0);
      assert.ok(value.every((rule) => (rule as { model?: unknown }).model === "general"));
    });

    withLayers({
      project: {
        schemaVersion: 2,
        models: { general: ["alpha/strong"] },
        rules: [{ pattern: "one", model: "general" }, { pattern: "two", model: "general" }],
      },
    }, ({ load }) => {
      const rule = inspect("rules.1.pattern", load);
      assert.equal(rule.state, "explicit");
      assert.deepEqual(rule.origin, { kind: "layer", layer: "project" });
      assert.equal(valueOf(rule), "two");
      const outOfRange = inspect("rules.2.pattern", load);
      assert.equal(outOfRange.state, "unset");
      assert.deepEqual(outOfRange.value, { kind: "absent" });
    });
  });

  it("marks schema-invalid effective values as invalid and unknown paths distinctly", () => {
    withLayers({
      project: { debug: { enabled: "yes" } },
    }, ({ load }) => {
      const invalid = inspect("debug.enabled", load);
      assert.equal(invalid.state, "invalid");
      assert.equal(valueOf(invalid), "yes");
      assert.ok(invalid.issues.some((issue) => issue.code === "config.schema_type" && issue.path === "debug.enabled"));

      const unknown = inspect("debug.bogus", load);
      assert.equal(unknown.state, "unknown_path");
      assert.deepEqual(unknown.value, { kind: "absent" });
      assert.deepEqual(unknown.origin, { kind: "none" });
      assert.match(unknown.reason ?? "", /bogus/u);
    });
  });

  it("reports usage errors without reading layers for malformed paths", () => {
    withLayers({}, ({ load }) => {
      for (const path of ["", "debug..enabled", "/models/~9bad"]) {
        const result = inspect(path, load);
        assert.equal(result.state, "usage");
        assert.ok(result.reason && result.reason.length > 0);
        assert.deepEqual(result.value, { kind: "absent" });
        assert.deepEqual(result.origin, { kind: "none" });
        assert.equal(result.runtime.availability, "unavailable");
      }
    });
  });

  it("does not read layers for malformed or schema-unsupported paths", () => {
    let reads = 0;
    const loaded = () => {
      reads += 1;
      throw new Error("layers must not be read");
    };
    for (const path of ["", "debug..enabled", "/models/~2bad", "debug.bogus"]) {
      const result = inspectConfigPath({ path, loaded, runtime: unavailable });
      assert.ok(result.state === "usage" || result.state === "unknown_path", path);
      assert.deepEqual(result.value, { kind: "absent" });
    }
    assert.equal(reads, 0);
  });

  it("redacts credential-like keys and classifier prompt content from views and overrides", () => {
    withLayers({
      global: {
        classifier: {
          enabled: true,
          systemPrompt: "SECRET SYSTEM PROMPT",
          criteria: { general: "SECRET CRITERIA" },
          maxTokens: 20,
        },
      },
      project: {
        classifier: {
          systemPrompt: "SECRET PROJECT PROMPT",
          criteria: { general: "SECRET PROJECT CRITERIA" },
        },
      },
    }, ({ load }) => {
      const prompt = inspect("classifier.systemPrompt", load);
      assert.equal(prompt.state, "explicit");
      assertRedactedOnly(prompt.value);
      assert.ok(prompt.overridden.every((entry) => entry.value.kind === "redacted"));

      const criteria = inspect("classifier.criteria.general", load);
      assert.equal(criteria.state, "explicit");
      assertRedactedOnly(criteria.value);

      const classifier = inspect("classifier", load);
      assert.equal(classifier.state, "mixed");
      assert.equal(classifier.value.kind, "value");
      assert.ok(classifier.value.kind === "value" && classifier.value.redacted);
      assert.ok(!JSON.stringify(classifier).includes("SECRET"));
      assert.doesNotMatch(JSON.stringify(classifier), /SECRET/u);
      if (classifier.value.kind === "value" && classifier.value.value && typeof classifier.value.value === "object") {
        const value = classifier.value.value as Record<string, unknown>;
        assert.equal(value.systemPrompt, "[redacted]");
        assert.equal(value.criteria, "[redacted]");
        assert.equal(value.maxTokens, 20);
        assert.equal(value.enabled, true);
      }

      const redacted = redactConfigValue({
        apiKey: "secret-value",
        auth_token: "secret-token",
        password: "secret-password",
        maxTokens: 42,
        nested: { criteria: "secret-criteria", systemPrompt: "secret-prompt", keep: "ok" },
      }) as Record<string, unknown>;
      assert.equal(redacted.apiKey, "[redacted]");
      assert.equal(redacted.auth_token, "[redacted]");
      assert.equal(redacted.password, "[redacted]");
      assert.equal(redacted.maxTokens, 42);
      assert.deepEqual(redacted.nested, { criteria: "[redacted]", systemPrompt: "[redacted]", keep: "ok" });
      assert.doesNotMatch(JSON.stringify(redacted), /secret-/u);
    });
  });

  it("reports loaded runtime values separately or says runtime is unavailable", () => {
    withLayers({
      project: { default: "saved", models: { saved: ["p/m"] } },
    }, ({ load }) => {
      const runtimeConfig = { default: "running" } as BifrostConfig;
      const available = inspect("default", load, { available: true, config: runtimeConfig });
      assert.equal(available.state, "explicit");
      assert.equal(valueOf(available), "saved");
      assert.equal(available.runtime.availability, "available");
      assert.equal(available.runtime.value.kind, "value");
      assert.equal(available.runtime.value.kind === "value" ? available.runtime.value.value : undefined, "running");

      const unavailableResult = inspect("default", load);
      assert.equal(unavailableResult.runtime.availability, "unavailable");
      assert.ok(unavailableResult.runtime.reason.length > 0);
    });
  });

  it("bounds path values and issue lists with visible omission metadata", () => {
    const rules = Array.from({ length: 300 }, (_, index) => ({ pattern: `rule-${index}`, model: "general" }));
    withLayers({
      project: { schemaVersion: 2, models: { general: ["alpha/strong"] }, rules },
    }, ({ load }) => {
      const result = inspect("rules", load);
      assert.equal(result.value.kind, "truncated");
      assert.ok(result.value.kind === "truncated");
      assert.ok(result.value.preview.length <= MAX_CONFIG_PATH_VALUE_CHARS + 32);
      assert.ok(result.notes.some((note) => /truncat/iu.test(note)));
    });

    const invalidTiers = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`t${index}`, 42]));
    withLayers({
      global: { models: invalidTiers },
      workspace: { models: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`w${index}`, 42])) },
      project: { models: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`p${index}`, 42])) },
    }, ({ load }) => {
      const result = inspect("models", load);
      assert.equal(result.state, "invalid");
      assert.equal(result.issues.length, MAX_CONFIG_PATH_ISSUES);
      assert.ok(result.omittedIssues > 0);
      assert.ok(result.notes.some((note) => /issue/iu.test(note)));
    });

    const manyInvalidTiers = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`t${index}`, 42]));
    withLayers({ project: { models: manyInvalidTiers } }, ({ load }) => {
      const result = inspect("models", load);
      assert.equal(result.state, "invalid");
      assert.equal(result.issues.length, MAX_CONFIG_PATH_ISSUES);
      assert.ok(result.omittedIssues >= 18);
      assert.ok(result.notes.some((note) => /omitted|schema findings/iu.test(note)));
    });
  });

describe("AX-623 regressions", () => {
  it("AX-623-01 bounds rejected path echo in structured result", () => {
    const huge = "debug." + "a".repeat(1024 * 1024);
    const result = inspectConfigPath({ path: huge, loaded: { config: {} as never, diagnostics: [], warnings: [], sourceFields: [], publicDefaultFields: [], loadedLayers: [] }, runtime: unavailable() });
    assert.equal(result.status, "usage");
    const serialized = JSON.stringify(result) ?? "";
    assert.ok(serialized.length < 10_000, `serialized result too large: ${serialized.length}`);
    assert.equal(serialized.includes(huge.slice(0, 4096)), false);
  });

  it("AX-623-02 reports a relevant invalid entry beyond the first 12 schema findings", () => {
    const models: Record<string, unknown> = {};
    for (let i = 0; i < 13; i++) models[`tier${String(i).padStart(2, "0")}`] = 123;
    withLayers({ project: { models } }, ({ load }) => {
      const result = inspect("models.tier12", load);
      assert.equal(result.state, "invalid");
      assert.ok(result.issues.some((issue) => issue.path === "models.tier12"), JSON.stringify(result.issues));
    });
  });

  it("AX-623-02 matches issues for dynamic keys containing dots and slashes", () => {
    withLayers({ project: { models: { "a.b/c": 123 } } }, ({ load }) => {
      const result = inspectConfigPath({ path: "/models/a.b~1c", loaded: load(), runtime: unavailable() });
      assert.equal(result.state, "invalid");
      assert.ok(result.issues.some((issue) => (issue.path ?? "").includes("a.b/c") || (issue.path ?? "").includes("a.b~1c")), JSON.stringify(result.issues));
    });
  });

  it("AX-623-03 does not report unrelated workspace layer as an override", () => {
    withLayers({
      global: { debug: { enabled: true } },
      workspace: { probe: { timeoutMs: 1000 } },
      project: { debug: { enabled: false } },
    }, ({ load }) => {
      const result = inspect("debug.enabled", load);
      assert.deepEqual(result.overridden.map((o) => o.layer), ["default", "global"]);
    });
  });

  it("AX-623-03 reports mixed-origin overrides when a higher layer replaces one member", () => {
    withLayers({
      global: { schemaVersion: 3, models: { general: ["openai/gpt-4o"], fast: ["openai/gpt-4o-mini"] } },
      workspace: { models: { general: ["anthropic/claude-sonnet-4-5"] } },
    }, ({ load }) => {
      const result = inspect("models", load);
      assert.equal(result.state, "mixed");
      assert.ok(result.overridden.length > 0, "expected overridden contributions");
      assert.ok(result.overridden.some((o) => o.layer === "global"));
    });
  });

  it("AX-623-04 bounds issue path/message fields in structured output", () => {
    const longKey = "k".repeat(400);
    const models: Record<string, unknown> = { [longKey]: 123 };
    withLayers({ project: { models } }, ({ load }) => {
      const result = inspectPathSafe("/models/" + longKey, load());
      const serialized = JSON.stringify(result) ?? "";
      // path/message should be bounded (not echo huge unbounded strings)
      const issue = result.issues[0];
      if (issue?.path) assert.ok(issue.path.length <= 260, `issue path too long: ${issue.path.length}`);
      if (issue?.message) assert.ok(issue.message.length <= 260, `issue message too long: ${issue.message.length}`);
      assert.ok(serialized.length < 20_000, `serialized too large: ${serialized.length}`);
    });
  });

  it("AX-623-04 bounds wide/deep values and never leaks secret sentinels in output", () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) wide[`k${i}`] = { token: "SECRET_SENTINEL", nested: { apiKey: "SECRET_SENTINEL", v: "x".repeat(50) } };
    let deep: unknown = { token: "SECRET_SENTINEL" };
    for (let i = 0; i < 5000; i++) deep = { wrap: deep, token: "SECRET_SENTINEL" };
    const config = { debug: { wide, deep } } as unknown as BifrostConfig;
    const result = inspectConfigPath({
      path: "debug",
      loaded: { config, diagnostics: [], warnings: [], sourceFields: [], publicDefaultFields: [], loadedLayers: [] },
      runtime: { available: true, config },
    });
    const serialized = JSON.stringify(result) ?? "";
    assert.equal(serialized.includes("SECRET_SENTINEL"), false);
    assert.ok(serialized.length < 200_000, `serialized too large: ${serialized.length}`);
  });
});

  it("does not leak sensitive values through diagnostics on sensitive paths", () => {
    withLayers({
      project: {
        schemaVersion: 2,
        models: { token: ["p/good"] },
        tierPolicies: { token: { fallbackTiers: ["SENSITIVE_SENTINEL"] } },
      },
    }, ({ load }) => {
      const inspected = inspect("tierPolicies.token.fallbackTiers", load);
      const text = JSON.stringify(inspected);
      assert.doesNotMatch(text, /SENSITIVE_SENTINEL/u);
    });
  });

  it("keeps effective validity when a historical source error is overridden by a valid layer", () => {
    withLayers({
      global: { models: { general: 123, fast: ["p/fast"] } },
      project: { models: { general: ["p/new"] } },
    }, ({ load }) => {
      const inspected = inspect("models", load);
      assert.notEqual(inspected.state, "invalid");
    });
  });

  it("keeps default origin when defaults still supply surviving members", () => {
    withLayers({
      project: { cache: { enabled: false } },
    }, ({ load }) => {
      const inspected = inspect("cache", load);
      assert.equal(inspected.state, "mixed");
      assert.deepEqual(inspected.origin, { kind: "mixed", sources: ["default", "project"] });
    });
  });
});
