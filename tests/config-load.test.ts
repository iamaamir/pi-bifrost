import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RULES, validateConfig, validateTierPolicyConfig } from "../config.ts";
import { loadConfig, loadConfigForReload, loadRules } from "../config-load.ts";

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

describe("config load", () => {
  it("falls back to built-in rules when configured rules are not an array", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    try {
      writeJson(join(cwd, ".pi", "bifrost.json"), {
        default: "quick",
        models: { quick: ["fixture/quick"] },
        rules: { pattern: "mistyped", model: "quick" },
      });
      const config = loadConfig(cwd, extensionDir);
      assert.deepEqual(loadRules(cwd, config), DEFAULT_RULES);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  it("fails closed when the highest-priority route file is not an array", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    try {
      writeJson(join(cwd, ".pi", "bifrost.json"), {
        default: "quick",
        models: { quick: ["fixture/quick"] },
        rules: [{ pattern: "configured", model: "quick" }],
      });
      writeJson(join(cwd, "bifrost-routes.json"), [{ pattern: "lower-priority", model: "quick" }]);
      writeJson(join(cwd, ".pi", "bifrost-routes.json"), { pattern: "mistyped", model: "quick" });
      const config = loadConfig(cwd, extensionDir);
      assert.deepEqual(loadRules(cwd, config), []);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  it("uses in-code defaults when config files missing", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const config = loadConfig(cwd, extensionDir);
      assert.equal(config.default, "general");
      assert.equal(config.categoryStrategies, undefined);
      assert.deepEqual(config.models, {});
      assert.deepEqual(config.classifier, {
        enabled: true,
        method: "auto",
        maxTokens: 20,
        temperature: 0,
        fallbackToRegex: true,
      });
      assert.equal(config.rules, DEFAULT_RULES);
      assert.deepEqual(loadRules(cwd, config), DEFAULT_RULES);
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not let the package starter file add runtime tiers to custom config", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeJson(join(extensionDir, "bifrost.json"), {
        enabled: false,
        default: "general",
        models: { quick: [], general: [], frontier: [] },
        categoryStrategies: { quick: "random", general: "first", frontier: "first" },
      });
      writeJson(join(cwd, ".pi", "bifrost.json"), {
        default: "light",
        models: {
          trivial: ["fixture/trivial"],
          light: ["fixture/light"],
          heavy: ["fixture/heavy"],
          critical: ["fixture/critical"],
        },
        categoryStrategies: {
          trivial: "first",
          light: "first",
          heavy: "first",
          critical: "first",
        },
      });

      const config = loadConfig(cwd, extensionDir);
      assert.equal(config.enabled, true);
      assert.equal(config.default, "light");
      assert.deepEqual(config.models, {
        trivial: ["fixture/trivial"],
        light: ["fixture/light"],
        heavy: ["fixture/heavy"],
        critical: ["fixture/critical"],
      });
      assert.deepEqual(config.categoryStrategies, {
        trivial: "first",
        light: "first",
        heavy: "first",
        critical: "first",
      });
      assert.deepEqual(config.rules, []);
      assert.deepEqual(loadRules(cwd, config), []);
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("merges global, cwd, and project configs in order", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeJson(join(getAgentDir(), "bifrost.json"), {
        default: "frontier",
        categoryStrategies: { general: "cheapest" },
        models: { general: ["global-general"] },
      });

      writeJson(join(cwd, "bifrost.json"), {
        enabled: true,
        strategy: "random",
        models: { frontier: ["cwd-frontier"] },
      });

      writeJson(join(cwd, ".pi", "bifrost.json"), {
        default: "frontier",
        models: { quick: ["project-quick"], general: ["project-general"] },
      });

      const config = loadConfig(cwd, extensionDir);
      assert.equal(config.enabled, true);
      assert.equal(config.default, "frontier");
      assert.equal(config.strategy, "random");
      assert.deepEqual(config.categoryStrategies, {
        general: "cheapest",
      });
      assert.deepEqual(config.models, {
        quick: ["project-quick"],
        general: ["project-general"],
        frontier: ["cwd-frontier"],
      });
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("deep-merges tier criteria and lets null remove inherited criteria", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeJson(join(getAgentDir(), "bifrost.json"), { classifier: { criteria: {
        quick: { what: "bounded", examples: ["format"] },
        frontier: "complex",
        general: "normal",
      } } });
      writeJson(join(cwd, "bifrost.json"), { classifier: { criteria: {
        quick: { notFor: "architecture" },
        frontier: null,
      } } });
      assert.deepEqual(loadConfig(cwd, extensionDir).classifier?.criteria, {
        quick: { what: "bounded", examples: ["format"], notFor: "architecture" },
        general: "normal",
      });
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("activates TypeSafe from explicit project backend selection", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeJson(join(cwd, "bifrost.json"), { classifier: { backend: "typesafe" } });
      const config = loadConfig(cwd, extensionDir);
      assert.equal(config.classifier?.backend, "typesafe");
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("ignores corrupt config layers and keeps later valid layers", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeFileSync(join(extensionDir, "bifrost.json"), "{not json", "utf8");
      writeJson(join(cwd, "bifrost.json"), {
        default: "quick",
        models: { quick: ["cwd-quick"] },
      });

      const config = loadConfig(cwd, extensionDir);
      assert.equal(config.default, "quick");
      assert.deepEqual(config.models, { quick: ["cwd-quick"] });
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("preserves invalid strict namespaces from project config for startup rejection", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      for (const tierPolicies of [null, "invalid", []]) {
        writeJson(join(cwd, "bifrost.json"), {
          schemaVersion: 2,
          models: { general: ["fixture/model"] },
          tierPolicies,
        });
        const loaded = loadConfigForReload(cwd, extensionDir);
        assert.ok(loaded.diagnostics.some(({ message }) => message.includes("tierPolicies must be an object")));
      }
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("diagnoses a masked future version while allowing tier references split across layers", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeJson(join(cwd, "bifrost.json"), {
        schemaVersion: 999,
        models: { quick: [], general: ["fixture/general"], frontier: [] },
      });
      writeJson(join(cwd, ".pi", "bifrost.json"), {
        models: { frontier: ["fixture/frontier"] },
        tierPolicies: { general: { fallbackTiers: ["frontier"] } },
      });
      const loaded = loadConfigForReload(cwd, extensionDir);
      assert.ok(loaded.diagnostics.some(({ layer, message }) => layer === "workspace" && /schemaVersion is unsupported/u.test(message)));

      writeJson(join(cwd, "bifrost.json"), {
        schemaVersion: 2,
        models: { quick: [], general: ["fixture/general"], frontier: [] },
      });
      const split = loadConfigForReload(cwd, extensionDir);
      assert.deepEqual(split.diagnostics, []);
      assert.deepEqual(validateConfig(split.config).filter((issue) => issue.code?.startsWith("config.tier_policy_")), []);
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("validates each strict source while preserving legal partial object overrides", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeJson(join(cwd, "bifrost.json"), {
        schemaVersion: 2,
        models: { quick: [], general: ["fixture/general"], frontier: [] },
        tierPolicies: { general: { fallbackTiers: [] } },
        affinity: { mode: "observe", providerAdvisory: true },
        reliability: { failureThreshold: 5, cooldownOnAllowanceExhausted: false },
      });
      writeJson(join(cwd, ".pi", "bifrost.json"), {
        tierPolicies: { general: {} },
        affinity: { mode: "off" },
        reliability: { stateVersion: 1 },
      });
      const partial = loadConfigForReload(cwd, extensionDir);
      assert.deepEqual(partial.diagnostics, []);
      assert.deepEqual(partial.config.tierPolicies?.general?.fallbackTiers, []);
      assert.deepEqual(partial.config.affinity, { mode: "off" });
      assert.deepEqual(partial.config.reliability, { failureThreshold: 5, cooldownOnAllowanceExhausted: false, stateVersion: 1 });
      assert.deepEqual(validateConfig(partial.config).filter((issue) => issue.severity === "error"), []);

      writeJson(join(cwd, "bifrost.json"), { schemaVersion: 2, affinity: { mode: "invalid" } });
      writeJson(join(cwd, ".pi", "bifrost.json"), { affinity: { mode: "off" } });
      const badAffinity = loadConfigForReload(cwd, extensionDir);
      assert.ok(badAffinity.diagnostics.some(({ layer, message }) => layer === "workspace" && /affinity/u.test(message)));

      writeJson(join(cwd, "bifrost.json"), { schemaVersion: 2, affinity: {} });
      const emptyAffinity = loadConfigForReload(cwd, extensionDir);
      assert.ok(emptyAffinity.diagnostics.some(({ layer, message }) => layer === "workspace" && /affinity/u.test(message)));

      writeJson(join(cwd, "bifrost.json"), { schemaVersion: 2, reliability: { stateVersion: 999 } });
      writeJson(join(cwd, ".pi", "bifrost.json"), { reliability: { stateVersion: 1 } });
      const badReliability = loadConfigForReload(cwd, extensionDir);
      assert.ok(badReliability.diagnostics.some(({ layer, message }) => layer === "workspace" && /reliability/u.test(message)));

      writeJson(join(cwd, "bifrost.json"), {
        schemaVersion: 2,
        models: { quick: [], general: ["fixture/general"], frontier: [] },
      });
      writeJson(join(cwd, ".pi", "bifrost.json"), { tierPolicies: { general: {} } });
      const emptyFinalPolicy = loadConfigForReload(cwd, extensionDir);
      assert.deepEqual(emptyFinalPolicy.diagnostics, []);
      assert.ok(validateConfig(emptyFinalPolicy.config).some((issue) => issue.code === "config.tier_policy_fallback_invalid"));
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("intersects routing scopes across layers and diagnoses a disjoint override", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const home = mkdtempSync(join(tmpdir(), "bifrost-home-"));
    const agentDir = join(home, "agent");
    const oldHome = process.env.HOME;
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      writeJson(join(cwd, "bifrost.json"), {
        schemaVersion: 2,
        models: { general: ["fixture/general"] },
        routingScope: { providers: ["anthropic", "openai"] },
      });
      writeJson(join(cwd, ".pi", "bifrost.json"), { routingScope: { providers: ["openai"] } });
      const narrowed = loadConfigForReload(cwd, extensionDir);
      assert.deepEqual(narrowed.diagnostics, []);
      assert.deepEqual(narrowed.config.routingScope, { providers: ["openai"] });

      writeJson(join(cwd, ".pi", "bifrost.json"), { routingScope: { providers: ["google"] } });
      const conflict = loadConfigForReload(cwd, extensionDir);
      assert.ok(conflict.diagnostics.some(({ layer, message }) =>
        layer === "project" && message.includes("routingScope.providers conflicts")));
      assert.deepEqual(conflict.config.routingScope, { providers: ["anthropic", "openai"] });
    } finally {
      process.env.HOME = oldHome;
      process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("bounds config reads while following symlinks to regular config files", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-config-"));
    const extensionDir = mkdtempSync(join(tmpdir(), "bifrost-extension-"));
    const configPath = join(cwd, "bifrost.json");
    const targetPath = join(extensionDir, "linked-config.json");
    try {
      writeJson(targetPath, { models: { general: ["fixture/linked"] } });
      symlinkSync(targetPath, configPath);
      const linked = loadConfigForReload(cwd, extensionDir);
      assert.deepEqual(linked.diagnostics, []);
      assert.deepEqual(linked.config.models?.general, ["fixture/linked"]);

      rmSync(configPath);
      writeFileSync(configPath, Buffer.alloc(10_000_001, 0x20));
      const oversized = loadConfigForReload(cwd, extensionDir);
      assert.equal(oversized.diagnostics.length, 1);
      assert.match(oversized.diagnostics[0]!.message, /size limit/u);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  it("validates large acyclic and cyclic tier graphs without recursive stack growth", () => {
    const tiers = 6_000;
    const models = Object.fromEntries(Array.from({ length: tiers }, (_, index) => [`tier-${index}`, []]));
    const acyclic = Object.fromEntries(Array.from({ length: tiers }, (_, index) => [
      `tier-${index}`,
      { fallbackTiers: index + 1 < tiers ? [`tier-${index + 1}`] : [] },
    ]));
    const invalid = Object.fromEntries(Object.entries(acyclic));
    invalid[`tier-${tiers - 1}`] = { fallbackTiers: ["tier-0"] };

    assert.deepEqual(validateTierPolicyConfig({ schemaVersion: 2, models, tierPolicies: acyclic }), []);
    assert.ok(validateTierPolicyConfig({ schemaVersion: 2, models, tierPolicies: invalid })
      .some(({ code }) => code === "config.tier_policy_cycle"));
  });
});

function restoreContextTestAgentDir(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
    return;
  }
  process.env.PI_CODING_AGENT_DIR = previous;
}

it("allows context opt-in only from global config with explicit supported backend", () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-context-config-"));
  const cwd = join(scratch, "workspace");
  const agentDir = join(scratch, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const global = join(agentDir, "bifrost.json");
  const project = join(cwd, ".pi", "bifrost.json");
  try {
    writeJson(global, { classifier: { backend: "typesafe", context: { enabled: true } } });
    assert.equal(loadConfigForReload(cwd, scratch).config.classifier?.context?.enabled, true);
    assert.equal(loadConfigForReload(cwd, scratch).config.classifier?.context?.maxExchanges, undefined, "runtime default remains three exchanges when omitted");
    writeJson(global, { classifier: { backend: "typesafe", context: { enabled: true, maxExchanges: 1 } } });
    assert.equal(loadConfigForReload(cwd, scratch).config.classifier?.context?.maxExchanges, 1);
    writeJson(global, { classifier: { backend: "typesafe", context: { enabled: true, maxExchanges: 10 } } });
    assert.equal(loadConfigForReload(cwd, scratch).config.classifier?.context?.maxExchanges, 10);
    writeJson(global, { classifier: { backend: "pi-native", context: { enabled: true } } });
    assert.equal(loadConfigForReload(cwd, scratch).config.classifier?.context?.enabled, true);
    writeJson(project, { classifier: { context: { enabled: false } } });
    assert.equal(loadConfigForReload(cwd, scratch).config.classifier?.context?.enabled, false);
    writeJson(project, { classifier: { context: { enabled: false, maxExchanges: 10 } } });
    assert.ok(loadConfigForReload(cwd, scratch).diagnostics.some(issue => issue.layer === "project" && issue.message.includes("maxExchanges")));
    writeJson(project, { classifier: { context: { enabled: true } } });
    assert.ok(loadConfigForReload(cwd, scratch).diagnostics.some(issue => issue.layer === "project" && issue.message.includes("classifier.context.enabled")));
    rmSync(project);
    writeJson(global, { classifier: { context: { enabled: true } } });
    assert.ok(loadConfigForReload(cwd, scratch).diagnostics.some(issue => issue.layer === "global" && issue.message.includes("classifier.context.enabled")));
    writeJson(global, { classifier: { backend: "typesafe", context: { enabled: "true" } } });
    assert.ok(loadConfigForReload(cwd, scratch).diagnostics.some(issue => issue.layer === "global" && issue.message.includes("classifier.context")));
    writeJson(global, { classifier: { backend: "typesafe", context: { enabled: true, maxExchanges: 0 } } });
    assert.ok(loadConfigForReload(cwd, scratch).diagnostics.some(issue => issue.layer === "global" && issue.message.includes("classifier.context")));
  } finally {
    restoreContextTestAgentDir(previousAgentDir);
    rmSync(scratch, { recursive: true, force: true });
  }
});
