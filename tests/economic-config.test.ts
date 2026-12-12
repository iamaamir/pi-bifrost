import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { hostModelRuntime } from "../commands.ts";
import { readJson } from "../config-load.ts";
import { validateEconomicConfig, type BifrostConfig, type EconomicConfig } from "../config.ts";
import { normalizeEconomicPolicy, reconcileEconomicSnapshot } from "../economic-config.ts";
import type { EconomicSnapshotReconciliation as RootReconciliation } from "../economic-config.ts";
import { normalizeEconomicPolicy as normalizeEconomicPolicyOwner } from "../modules/economics/normalize.ts";
import { reconcileEconomicSnapshot as reconcileEconomicSnapshotOwner } from "../modules/economics/reconciliation.ts";
import type { EconomicSnapshotReconciliation as ModuleReconciliation } from "../modules/economics/reconciliation.ts";
import type { EconomicSignal } from "../economic-signals.ts";
import { inspectEconomicComposition } from "../economic-composition.ts";
import { hasHardEconomicAdmission } from "../economic-signals.ts";

function observation(overrides: Partial<EconomicSignal> = {}): EconomicSignal {
  return {
    sourceId: "manual", scopeRef: "selected", billing: "metered", observedAt: 100, expiresAt: 2_000, revision: 1,
    windows: [{ id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.4 }],
    ...overrides,
  };
}

function config(overrides: Partial<EconomicConfig> = {}): EconomicConfig {
  return {
    mode: "observe",
    scopes: { selected: { kind: "model", model: "fixture/a" } },
    sources: [{ id: "manual", scopeRef: "selected", authority: "declared" }],
    admission: [{ id: "daily", scopeRef: "selected", windowId: "day", reserveRatio: 0.2, unknown: "block" }],
    observations: [observation()],
    ...overrides,
  };
}

const dimoutTiers = { quick: { scopeRef: "selected", windowId: "day", alternatives: ["fixture/b"] } };

for (const [parent, enabled, mode, expectedMode, expectedSource] of [
  ["observe", true, undefined, "observe", "inherited"],
  ["observe", false, undefined, "observe", "inherited"],
  ["observe", true, "observe", "observe", "explicit"],
  ["observe", false, "observe", "observe", "explicit"],
  ["policy", true, undefined, "policy", "inherited"],
  ["policy", false, undefined, "policy", "inherited"],
  ["policy", true, "observe", "observe", "explicit"],
  ["policy", false, "observe", "observe", "explicit"],
] as const) {
  it(`normalizes Dimout ${parent}/${enabled}/${mode} without changing Economics`, () => {
    const policy = { ...config({ mode: parent }), dimout: { tiers: dimoutTiers, enabled, mode } };
    const result = inspectEconomicComposition(policy, { quick: [] });
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.invalidDimout, undefined);
    assert.equal(result.dimout?.mode, expectedMode);
    assert.equal(result.dimout?.modeSource, expectedSource);
    assert.equal(result.dimout?.enabled, enabled);
    assert.equal(policy.mode, parent);
    assert.equal(Object.isFrozen(result.dimout), true);
  });
}

for (const [mode, enabled] of [
  ["policy", true], ["policy", false], ["off", true], ["off", false],
  [null, true], [null, false], [false, true], [false, false],
] as const) {
  it(`rejects invalid Dimout mode ${mode} with enabled=${enabled}`, () => {
    const economics = { ...config({ mode: "policy" }), dimout: { enabled, tiers: dimoutTiers, mode } } as unknown as NonNullable<BifrostConfig["economics"]>;
    assert.ok(validateEconomicConfig({ schemaVersion: 2, models: { quick: ["fixture/a", "fixture/b"] }, economics })
      .some((issue) => issue.code === "config.dimout_invalid" && issue.severity === "error"));
  });
}

describe("economic config integration", () => {

  it("retains root compatibility exports as the canonical Economics owners", () => {
    assert.equal(normalizeEconomicPolicy, normalizeEconomicPolicyOwner);
    assert.equal(reconcileEconomicSnapshot, reconcileEconomicSnapshotOwner);
    const rootResult: RootReconciliation = reconcileEconomicSnapshotOwner(undefined, undefined, config({ observations: [] }));
    const moduleResult: ModuleReconciliation = rootResult;
    assert.equal(moduleResult.policy, rootResult.policy);
  });

  it("requires schema version 2 and rejects account, authoritative, adapter, and unknown namespace fields", () => {
    const missingVersion = validateEconomicConfig({ economics: config() });
    assert.ok(missingVersion.some((issue) => issue.code === "config.economics_requires_v2"));
    const invalid = validateEconomicConfig({
      schemaVersion: 2,
      economics: {
        ...config(),
        unsupported: true,
        scopes: { selected: { kind: "account", provider: "fixture", accountRef: "acct", epoch: "one" } },
        sources: [{ id: "manual", scopeRef: "selected", authority: "authoritative", kind: "live" }],
      },
    } as unknown as BifrostConfig);
    assert.ok(invalid.some((issue) => issue.code === "config.economics_account_scope_unsupported"));
    assert.ok(invalid.some((issue) => issue.code === "config.economics_authority_forbidden"));
    assert.ok(invalid.some((issue) => issue.code === "config.economics_unknown_field"));
  });

  it("warns once for enabled authoritative Dimout rules at the effective Pi boundary only", () => {
    const rule = { scopeRef: "selected", windowId: "day", alternatives: ["fixture/b"], minimumAuthority: "authoritative" as const };
    const economics = { ...config(), dimout: { tiers: { quick: rule, general: rule } } };
    const candidate: BifrostConfig = {
      schemaVersion: 2, models: { quick: ["fixture/a", "fixture/b"], general: ["fixture/a", "fixture/b"] }, economics,
    };
    assert.deepEqual(validateEconomicConfig(candidate), [{
      severity: "warning", code: "config.dimout_authority_unsupported", path: "economics.dimout.tiers.*.minimumAuthority",
      message: "A Dimout rule requires authoritative allowance facts. Pi cannot supply them from configuration. Use declared for user-supplied facts.",
    }]);
    assert.deepEqual(validateEconomicConfig(candidate, "source"), []);
    assert.deepEqual(validateEconomicConfig({ ...candidate, economics: { ...economics, dimout: { ...economics.dimout, enabled: false } } }), []);
    for (const minimumAuthority of [undefined, "declared", "estimated"] as const) {
      const ordinary = { ...economics, dimout: { tiers: { quick: { ...rule, minimumAuthority } } } };
      assert.deepEqual(validateEconomicConfig({ ...candidate, economics: ordinary }), []);
    }
    const invalid = validateEconomicConfig({ ...candidate, economics: { ...economics, dimout: { tiers: { quick: { ...rule, minimumAuthority: "invalid" as never } } } } });
    assert.ok(invalid.some((issue) => issue.code === "config.dimout_invalid" && issue.severity === "error"));
    assert.ok(invalid.every((issue) => issue.severity === "error"));
  });

  for (const [label, pool, alternatives, scope, warn] of [
    ["outside tier", ["fixture/a", "fixture/b"], ["other/c"], { kind: "model", model: "fixture/a" }, true],
    ["inside model scope", ["fixture/a", "fixture/b"], ["fixture/a"], { kind: "model", model: "fixture/a" }, true],
    ["inside provider scope", ["fixture/a", "fixture/b"], ["fixture/b"], { kind: "provider", provider: "fixture" }, true],
    ["same provider different model", ["fixture/a", "fixture/b"], ["fixture/b"], { kind: "model", model: "fixture/a" }, false],
    ["mixed list", ["fixture/a", "fixture/b"], ["other/c", "fixture/a", "fixture/b"], { kind: "model", model: "fixture/a" }, false],
    ["ID substring", ["fixture/a", "STANDARD"], ["other/standard"], { kind: "model", model: "fixture/a" }, false],
    ["provider substring", ["fixture/a", "OTHER"], ["other/standard"], { kind: "model", model: "fixture/a" }, false],
    ["exact case mismatch", ["fixture/a", "Other/standard"], ["other/standard"], { kind: "model", model: "fixture/a" }, true],
    ["nested identity", ["fixture/a", "other/nested/id"], ["other/nested/id"], { kind: "model", model: "fixture/a" }, false],
    ["literal slash star", ["fixture/a", "other/*"], ["other/standard"], { kind: "model", model: "fixture/a" }, true],
    ["literal bare star", ["fixture/a", "*"], ["other/standard"], { kind: "model", model: "fixture/a" }, true],
    ["literal star identity", ["fixture/a", "other/*"], ["other/*"], { kind: "model", model: "fixture/a" }, false],
    ["empty scalar", "", ["other/standard"], { kind: "model", model: "fixture/a" }, true],
    ["empty array entry", ["fixture/a", ""], ["other/standard"], { kind: "model", model: "fixture/a" }, false],
    ["malformed pool", ["fixture/a", 42], ["other/standard"], { kind: "model", model: "fixture/a" }, false],
  ] as const) it(`checks structural Dimout alternatives: ${label}`, () => {
    const rule = { scopeRef: "selected", windowId: "day", alternatives: [...alternatives] };
    const economics = { ...config({ scopes: { selected: scope } }), dimout: { tiers: { quick: rule } } };
    const candidate: BifrostConfig = { schemaVersion: 2, models: { quick: pool as unknown as string | string[] }, economics };
    assert.deepEqual(validateEconomicConfig(candidate), warn ? [{
      severity: "warning", code: "config.dimout_no_structural_alternative", path: "economics.dimout.tiers.*.alternatives",
      message: "A Dimout rule has no usable alternative in its tier. Check the tier's models and allowance scope; set allowSameScope only for an intended same-scope preference.",
    }] : []);
    assert.deepEqual(validateEconomicConfig(candidate, "source"), []);
    assert.deepEqual(validateEconomicConfig({ ...candidate, economics: { ...economics, dimout: { ...economics.dimout, enabled: false } } }), []);
  });

  it("requires opt-in for same-provider alternatives and still checks tier membership", () => {
    const scope = { kind: "provider", provider: "fixture" } as const;
    const base = config({ scopes: { selected: scope } });
    const models = { quick: ["fixture/a", "fixture/b"] };
    for (const [allowSameScope, alternative, warn] of [
      [undefined, "fixture/b", true], [false, "fixture/b", true],
      [true, "fixture/b", false], [true, "fixture/missing", true],
    ] as const) {
      const candidate: BifrostConfig = { schemaVersion: 2, models, economics: {
        ...base, dimout: { tiers: { quick: { scopeRef: "selected", alternatives: [alternative], allowSameScope } } },
      } };
      assert.equal(validateEconomicConfig(candidate).some(issue => issue.code === "config.dimout_no_structural_alternative"), warn);
    }
  });

  it("keeps Dimout warnings independent and malformed alternatives invalid", () => {
    const rule = { scopeRef: "selected", windowId: "day", alternatives: ["other/c"], minimumAuthority: "authoritative" as const };
    const economics = { ...config(), dimout: { tiers: { quick: rule, general: rule } } };
    const candidate: BifrostConfig = {
      schemaVersion: 2, models: { quick: ["fixture/a"], general: ["fixture/a"] }, economics,
    };
    assert.deepEqual(validateEconomicConfig(candidate).map(({ code, severity }) => [code, severity]), [
      ["config.dimout_authority_unsupported", "warning"], ["config.dimout_no_structural_alternative", "warning"],
    ]);
    for (const alternatives of [["invalid"], ["other/c", "other/c"]]) {
      const invalid = validateEconomicConfig({ ...candidate, economics: { ...economics, dimout: { tiers: { quick: { ...rule, alternatives } } } } });
      assert.ok(invalid.some((issue) => issue.code === "config.dimout_invalid" && issue.severity === "error"));
      assert.ok(invalid.every((issue) => issue.severity === "error"));
    }
  });

  it("accepts static declared or estimated sources and immutable observations", () => {
    const configured = config({ sources: [{ id: "manual", scopeRef: "selected", authority: "estimated" }] });
    const configuredScope = configured.scopes.selected;
    const valid = { schemaVersion: 2, economics: configured };
    assert.deepEqual(validateEconomicConfig(valid), []);
    const reconciled = reconcileEconomicSnapshot(undefined, undefined, valid.economics);
    assert.equal(reconciled.snapshot.signals.length, 1);
    assert.equal(Object.isFrozen(reconciled.snapshot), true);
    assert.equal(Object.isFrozen(configuredScope), false, "normalization must not freeze caller-owned scope records");
    assert.equal(Object.isFrozen(configured), false, "normalization must not freeze caller-owned config records");
    assert.equal(Object.isFrozen(configured.observations?.[0]), false, "publication must not freeze caller-owned facts");
  });

  it("accepts preference-only policy with empty-window billing facts but keeps empty policy invalid without preference", () => {
    const preferenceOnly = config({
      mode: "policy",
      admission: [],
      preference: { billingClass: "subscription" },
      observations: [observation({ windows: [] })],
    });
    assert.deepEqual(validateEconomicConfig({ schemaVersion: 2, economics: preferenceOnly }), []);
    assert.equal(hasHardEconomicAdmission(normalizeEconomicPolicy(preferenceOnly)), false);
    assert.equal(normalizeEconomicPolicy(preferenceOnly)?.preference?.billingClass, "subscription");

    const emptyPolicy = validateEconomicConfig({
      schemaVersion: 2,
      economics: config({ mode: "policy", admission: [], observations: [] }),
    });
    assert.ok(emptyPolicy.some((issue) => issue.code === "config.economics_policy_empty_admission"));
    assert.equal(hasHardEconomicAdmission(normalizeEconomicPolicy(config({ mode: "policy", admission: [] }))), false);
  });

  it("reports malformed preference with a safe field path", () => {
    const issues = validateEconomicConfig({
      schemaVersion: 2,
      economics: config({ preference: { billingClass: "private-secret", extra: "never echo" } as never }),
    });
    assert.ok(issues.some((issue) => issue.code === "config.economics_preference_invalid"
      && issue.path === "economics.preference.billingClass"));
    assert.equal(issues.some((issue) => issue.message.includes("private-secret") || issue.message.includes("never echo")), false);
  });

  it("keeps the preference-only example valid against the config contract", () => {
    const example = JSON.parse(readFileSync(new URL("../examples/economic-billing-preference.json", import.meta.url), "utf8")) as BifrostConfig;
    assert.deepEqual(validateEconomicConfig(example), []);
  });

  it("copies mutable prior facts and watermarks and drops the policy when economics is removed", () => {
    const policy = config({ observations: [] });
    const signal = observation();
    const watermark = { sourceId: "manual", scopeRef: "selected", windowId: "day", periodId: "p1", periodSequence: 1, revision: 1 };
    const prior = { revision: 1, signals: [signal], watermarks: [watermark] };
    const installed = reconcileEconomicSnapshot(prior, normalizeEconomicPolicy(policy), policy);
    assert.equal(Object.isFrozen(signal), false);
    assert.equal(Object.isFrozen(watermark), false);
    assert.equal(installed.snapshot.signals[0] === signal, false);
    assert.equal(installed.snapshot.watermarks[0] === watermark, false);

    const disabled = reconcileEconomicSnapshot(installed.snapshot, installed.policy, undefined, installed.quarantinedSourceRevisions);
    assert.equal(disabled.policy, undefined);
    assert.equal(disabled.historyPolicy?.mode, policy.mode);
    assert.equal(disabled.snapshot, installed.snapshot);

    const reenabled = reconcileEconomicSnapshot(disabled.snapshot, disabled.historyPolicy, policy, disabled.quarantinedSourceRevisions);
    assert.equal(reenabled.snapshot.signals[0]?.revision, signal.revision);
    assert.equal(reenabled.policy?.mode, policy.mode);
  });

  it("invalidates observations when a source scope binding changes and reports no retained signal", () => {
    const initial = reconcileEconomicSnapshot(undefined, undefined, config());
    const changed = config({ scopes: { selected: { kind: "model", model: "fixture/b" } } });
    const next = reconcileEconomicSnapshot(initial.snapshot, initial.policy, changed);
    assert.equal(next.snapshot.signals.length, 0);
    assert.ok(next.diagnostics.some((item) => item.code === "observation.binding_invalidated"));
    const repeated = reconcileEconomicSnapshot(next.snapshot, next.policy, changed, next.quarantinedSourceRevisions);
    assert.equal(repeated.snapshot.signals.length, 0);
    const refreshed = config({
      scopes: { selected: { kind: "model", model: "fixture/b" } },
      observations: [observation({ revision: 2, observedAt: 101, expiresAt: 2_001, windows: [{ id: "day", period: { id: "p2", sequence: 2 }, unit: "ratio", remaining: 0.4 }] })],
    });
    const accepted = reconcileEconomicSnapshot(repeated.snapshot, repeated.policy, refreshed, repeated.quarantinedSourceRevisions);
    assert.equal(accepted.snapshot.signals.length, 1);
    assert.deepEqual(accepted.quarantinedSourceRevisions, new Map());
  });

  it("accepts revision-zero facts for a changed binding when the source had no prior fact", () => {
    const initial = reconcileEconomicSnapshot(undefined, undefined, config({ observations: [] }));
    assert.equal(initial.snapshot.signals.length, 0);
    const changed = config({
      scopes: { selected: { kind: "model", model: "fixture/b" } },
      observations: [observation({ revision: 0, observedAt: 100, expiresAt: 2_000, windows: [] })],
    });

    const reconciled = reconcileEconomicSnapshot(
      initial.snapshot,
      initial.policy,
      changed,
      initial.quarantinedSourceRevisions,
    );

    assert.equal(reconciled.snapshot.signals.length, 1);
    assert.equal(reconciled.snapshot.signals[0]?.revision, 0);
    assert.equal(reconciled.quarantinedSourceRevisions.has("manual"), false);
  });

  it("quarantines changed bindings for prototype-collision source IDs until a higher revision", () => {
    for (const sourceId of ["__proto__", "constructor"]) {
      const sourceConfig = (model: string, revision = 1) => config({
        scopes: { selected: { kind: "model", model } },
        sources: [{ id: sourceId, scopeRef: "selected", authority: "declared" }],
        observations: [observation({ sourceId, revision, observedAt: 100 + revision, expiresAt: 2_000 + revision,
          windows: [{ id: "day", period: { id: `p${revision}`, sequence: revision }, unit: "ratio", remaining: 0.4 }] })],
      });
      const initial = reconcileEconomicSnapshot(undefined, undefined, sourceConfig("fixture/a"));
      assert.equal(initial.snapshot.signals.length, 1);
      const disabled = reconcileEconomicSnapshot(initial.snapshot, initial.historyPolicy, undefined, initial.quarantinedSourceRevisions);
      assert.equal(disabled.policy, undefined);

      const changed = sourceConfig("fixture/b");
      const invalidated = reconcileEconomicSnapshot(disabled.snapshot, disabled.historyPolicy, changed, disabled.quarantinedSourceRevisions);
      assert.equal(invalidated.snapshot.signals.length, 0);
      assert.equal(invalidated.quarantinedSourceRevisions.get(sourceId), 1);
      const stale = reconcileEconomicSnapshot(invalidated.snapshot, invalidated.historyPolicy, changed, invalidated.quarantinedSourceRevisions);
      assert.equal(stale.snapshot.signals.length, 0, `${sourceId} cannot relabel its old fact to the new scope`);

      const fresh = reconcileEconomicSnapshot(stale.snapshot, stale.historyPolicy, sourceConfig("fixture/b", 2), stale.quarantinedSourceRevisions);
      assert.equal(fresh.snapshot.signals.length, 1);
      assert.equal(fresh.snapshot.signals[0]?.revision, 2);
      assert.equal(fresh.quarantinedSourceRevisions.has(sourceId), false);
    }
  });

  // Wave-1 A3 adjudication: raw-record projection keeps downstream codes.
  it("reports invalid mode as the only issue, without a spurious observation cascade", () => {
    const economics: unknown = { ...config(), mode: "bogus" };
    const issues = validateEconomicConfig({ schemaVersion: 2 }, "effective", economics);
    assert.deepEqual(issues.map(({ code, severity }) => [code, severity]), [
      ["config.economics_policy_invalid_mode", "error"],
    ]);
  });

  it("does not throw on a null observation entry", () => {
    const economics: unknown = { ...config(), observations: [null] };
    const issues = validateEconomicConfig({ schemaVersion: 2 }, "effective", economics);
    assert.ok(issues.some((issue) => issue.code === "config.economics_observation_invalid" && issue.severity === "error"));
  });

  it("preserves primary codes for malformed containers and authority", () => {
    const raw = (economics: unknown) => validateEconomicConfig({ schemaVersion: 2 }, "effective", economics);
    assert.ok(raw({ ...config(), scopes: "x" }).some((i) => i.code === "config.economics_policy_invalid_scopes"));
    assert.ok(raw({ ...config(), sources: {} }).some((i) => i.code === "config.economics_policy_source_limit"));
    assert.ok(raw({ ...config(), admission: {} }).some((i) => i.code === "config.economics_policy_rule_limit"));
    const authoritative = raw({ ...config(), sources: [{ id: "manual", scopeRef: "selected", authority: "authoritative" }] });
    assert.ok(authoritative.some((i) => i.code === "config.economics_authority_forbidden"));
    assert.ok(raw("x").some((i) => i.code === "config.economics_invalid"));
  });

  it("recovers the genuine ModelRuntime from a pinned-Pi ModelRegistry, and cancels otherwise", () => {
    const fakeRuntime = Object.assign(Object.create(ModelRuntime.prototype) as ModelRuntime, {
      getAvailableSnapshot: () => [], getModel: () => undefined, getError: () => undefined,
      refresh: async () => ({ errors: new Map() }),
    });
    assert.equal(hostModelRuntime(new ModelRegistry(fakeRuntime)), fakeRuntime);
    assert.equal(hostModelRuntime({ getAvailable: () => [] }), undefined);
    assert.equal(hostModelRuntime(null), undefined);
  });

  it("readJson returns unknown JSON and supports the validator form", () => {
    const dir = mkdtempSync(join(tmpdir(), "bifrost-readjson-"));
    try {
      const good = join(dir, "good.json");
      const bad = join(dir, "bad.json");
      writeFileSync(good, '{"ok":true}\n');
      writeFileSync(bad, "{nope\n");
      assert.deepEqual(readJson(good), { ok: true });
      assert.equal(readJson(good, (v) => (typeof v === "object" && v !== null && "ok" in v ? "typed" : undefined)), "typed");
      assert.equal(readJson(bad), undefined);
      assert.equal(readJson(join(dir, "missing.json")), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
