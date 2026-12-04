import { registerDimoutRuntimeSources } from "../runtime-allowance-composition.ts";
import { emptyEconomicSnapshot, publishEconomicEvidence, publishSparseEconomicEvidence } from "../modules/economics/publication.ts";
import { inspectDimoutConfig } from "../modules/dimout/configuration.ts";
import type { ReservePolicy } from "../modules/economics/contracts.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { projectDimout, type DimoutProjection } from "../modules/dimout/projection.ts";
import { createDimoutObservations } from "../runtime-dimout-observation.ts";

function pressure(periodSequence = 1, validUntil = 100_000, keys = ["q/a", "q/b", "q/c", "q/d", "q/e"]): DimoutProjection {
  return {
    status: "would_prefer", reason: "pressure_reached", modelKeys: keys,
    evidence: {
      evaluatedAt: 1000, observedAt: 900, oldestObservedAt: 900, scopeRef: "quota", windowId: "day",
      periodId: `p${periodSequence}`, periodSequence, sourceId: "manual", revision: 1, authority: "declared",
      ratio: 0.2, threshold: 0.25, validUntil,
    },
  };
}

function fakeUI() {
  const calls: (string[] | undefined)[] = [];
  const colors: string[] = [];
  const ui = {
    theme: { fg: (color: string, text: string) => { colors.push(color); return text; }, bold: (text: string) => text },
    setWidget: (key: string, lines?: string[]) => {
      assert.equal(key, "bifrost-dimout");
      calls.push(lines);
    },
  } as unknown as ExtensionUIContext;
  return { ui, calls, colors };
}

function context(manager: object, id: string, ui?: ExtensionUIContext): ExtensionContext {
  return {
    sessionManager: Object.assign(manager, { getSessionId: () => id }),
    mode: "tui", hasUI: ui !== undefined, ui,
  } as unknown as ExtensionContext;
}

const authorized = () => true;

it("expires idle widgets without repeating or losing the same episode", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, { ui, calls, colors } = fakeUI();
  const update = (projection = pressure()) => state.update(context(manager, "session", ui), 1, "routine", projection, authorized);
  update();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    "! Bifrost · Allowance pressure",
    "  ━━──────────  20% left · day",
    "Alternatives (5): q/a · q/b · q/c · q/d (1 not listed; ask agent)",
    "Dimout did not change selection. Ask your agent to preview alternative models.",
  ]);
  assert.equal(colors.filter((color) => color === "warning").length, 2);
  assert.equal(colors.includes("accent"), false);
  t.mock.timers.tick(20_000);
  update();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(10_000);
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1), undefined);
  update();
  assert.equal(calls.length, 2);
  const report = state.inspect(context(manager, "session"), 1);
  assert.equal(report.observations[0]?.validity, "within_evidence_deadline");
  assert.equal(report.observations[0]?.alternativeCount, 5);
  assert.deepEqual(report.observations[0]?.alternativeIds, ["q/a", "q/b", "q/c", "q/d"]);
  update({ status: "neutral", reason: "no_eligible_alternative" });
  update({ status: "neutral", reason: "bypassed_origin" });
  update();
  assert.equal(calls.length, 2);
  update({ status: "neutral", reason: "above_threshold" });
  update();
  assert.equal(calls.length, 3);
  update(pressure(2));
  assert.equal(calls.length, 5, "new period removes the old slot and shows once");
  state.resetAll();
  assert.equal(calls.at(-1), undefined);
});

it("cleans all live UI owners and prevents old session work from reviving a widget", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), a = {}, b = {};
  const left = fakeUI(), right = fakeUI();
  const pending = state.capture(context(a, "a"), 1, "observe", true);
  state.update(context(a, "a", left.ui), 1, "routine", pressure(1, 1500), authorized);
  state.update(context(b, "b", right.ui), 1, "routine", pressure(), authorized);
  assert.equal(left.calls.length, 1);
  assert.equal(right.calls.length, 1);
  t.mock.timers.tick(500);
  assert.equal(left.calls.at(-1), undefined);
  assert.equal(state.inspect(context(a, "a"), 1).observations[0]?.validity, "expired_or_unverified");
  state.resetAll();
  assert.equal(pending(), false);
  assert.equal(right.calls.at(-1), undefined);
  assert.equal(state.inspect(context(a, "a"), 1).state, "not_evaluated");
  assert.equal(state.inspect(context(b, "b"), 1).state, "not_evaluated");
  state.update(context(a, "a2", left.ui), 2, "routine", pressure(2), authorized);
  assert.ok(left.calls.at(-1));
  t.mock.timers.tick(29_500);
  assert.ok(left.calls.at(-1), "old timer must not remove the replacement");
  state.reset(a);
  assert.equal(left.calls.at(-1), undefined);
});

it("keeps one active slot, consumes occupied episodes, and bounds retained evidence", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, { ui, calls } = fakeUI();
  const keys = Array.from({ length: 64 }, (_, index) => `q/${index}-\x1b${"x".repeat(250)}`);
  for (let index = 0; index < 70; index++) {
    state.update(context(manager, "session", ui), 1, `tier-${index}`, pressure(1, 100_000, keys), authorized);
  }
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0]!.join("\n"), /\x1b/);
  const report = state.inspect(context(manager, "session"), 1);
  assert.equal(report.total, 64);
  assert.equal(report.observations.length, 4);
  assert.equal(report.observations[0]?.alternativeIds.length, 4);
  assert.equal(report.observations[0]?.alternativeCount, 64);
  assert.ok(report.observations[0]!.alternativeIds.every((id) => id.length <= 256 * 10 && !id.includes("\x1b")));
  state.hideAll();
  state.update(context(manager, "session", ui), 1, "tier-1", pressure(), authorized);
  assert.equal(calls.length, 2, "occupied episode is not queued or re-armed by hiding");
  state.reset(manager);
  assert.equal(state.inspect(context(manager, "session"), 1).total, 0);
});

it("uses truthful percentages, arbitrary windows and unambiguous identities", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, { ui, calls } = fakeUI();
  const common = "q/" + "common-prefix-".repeat(3);
  const keys = [common + "a", common + "b", "q/safe", "q/\x1bunsafe"];
  const projection = pressure(1, 100_000, keys);
  assert.ok(projection.status === "would_prefer" && projection.evidence);
  for (const [windowId, ratio, threshold, label] of [
    ["5-hour", 0.256, 0.256, "25.6% left"],
    ["weekly", 0.000001, 0.25, "<0.01% left"],
    ["custom-window", 0, 0.25, "0% left"],
  ] as const) {
    state.resetAll();
    state.update(context(manager, "session", ui), 1, "routine", { ...projection, evidence: { ...projection.evidence, windowId, ratio, threshold } }, authorized);
    const lines = calls.at(-1)!;
    assert.ok(lines[1]?.endsWith(`${label} · ${windowId}`));
    assert.equal(lines.filter((line) => line.includes("% left")).length, 1);
    assert.ok(lines.includes("Alternatives (4): q/safe (3 not listed; ask agent)"));
    assert.equal(lines.length, 4);
    const narrow = lines.flatMap((line) => new Text(line, 1, 0).render(32));
    assert.ok(narrow.every((line) => visibleWidth(line) <= 32));
    assert.match(narrow.join("\n"), /preview alternative models\./);
    assert.deepEqual(state.inspect(context(manager, "session"), 1).observations[0]?.alternativeIds,
      [keys[0], keys[1], keys[2], "q/\\u{1b}unsafe"]);
  }
  state.resetAll();
});

it("escapes Unicode line separators without confusing literal escapes", () => {
  const state = createDimoutObservations(() => 1000);
  const ctx = context({}, "session");
  const keys = ["q/a\u2028b", "q/a\u2029b", "q/a\\u{2028}b", "q/a\\u{2029}b"];
  const projection = pressure(1, 100_000, keys);
  assert.ok(projection.status === "would_prefer" && projection.evidence);
  state.update(ctx, 1, "routine", { ...projection, evidence: {
    ...projection.evidence, triggeringWindowIds: ["day\u2028night", "week\u001b[31m", "day\\u{2028}night"],
  } }, authorized);
  assert.deepEqual(state.inspect(ctx, 1).observations[0]?.evidence?.triggeringWindowIds, [
    "day\\u{2028}night", "week\\u{1b}[31m", "day\\u{5c}u{2028}night",
  ]);
  assert.deepEqual(state.inspect(ctx, 1).observations[0]?.alternativeIds, [
    "q/a\\u{2028}b", "q/a\\u{2029}b", "q/a\\u{5c}u{2028}b", "q/a\\u{5c}u{2029}b",
  ]);
  state.resetAll();
});

it("hides superseded evidence without rearming a pressure episode", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, { ui, calls } = fakeUI();
  const original = pressure();
  assert.ok(original.status === "would_prefer" && original.evidence);
  const changed = { ...original, evidence: { ...original.evidence, ratio: 0.1, revision: 2 } };
  state.update(context(manager, "session", ui), 1, "routine", original, authorized);
  state.update(context(manager, "session", ui), 1, "routine", changed, authorized);
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1), undefined);
  state.update(context(manager, "session", ui), 1, "routine", changed, authorized);
  assert.equal(calls.length, 2);
  assert.equal(state.inspect(context(manager, "session"), 1).observations[0]?.evidence?.revision, 2);
  state.resetAll();
});

it("does not replace or clear another session's occupied UI", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), a = {}, b = {}, { ui, calls } = fakeUI();
  state.update(context(a, "a", ui), 1, "routine", pressure(), authorized);
  state.update(context(b, "b", ui), 1, "routine", pressure(), authorized);
  assert.equal(calls.length, 1);
  state.reset(a);
  assert.equal(calls.at(-1), undefined);
  state.update(context(b, "b", ui), 1, "routine", pressure(), authorized);
  assert.equal(calls.length, 2, "occupied episode must not be replayed");
  state.update(context(b, "b", ui), 1, "routine", { status: "neutral", reason: "above_threshold" }, authorized);
  state.update(context(b, "b", ui), 1, "routine", pressure(), authorized);
  assert.equal(calls.length, 3);
  state.resetAll();
  assert.equal(calls.at(-1), undefined);
});

it("hidden observation and presentation failure do not suppress retained diagnostics", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {};
  const broken = { theme: {}, setWidget() { throw new Error("fixture UI failure"); } } as unknown as ExtensionUIContext;
  state.update(context(manager, "session"), 1, "hidden", pressure(), authorized);
  assert.doesNotThrow(() => state.update(context(manager, "session", broken), 1, "broken", pressure(), authorized));
  assert.equal(state.inspect(context(manager, "session"), 1).total, 2);
  assert.equal(state.inspect(context({}, "other"), 1).state, "not_evaluated");
  const pending = state.capture(context(manager, "session"), 1, "observe", true);
  state.hideAll();
  assert.equal(pending(), false);
  state.resetAll();
});

it("isolates context failures and rejects unauthorized or obsolete observations", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, { ui, calls } = fakeUI();
  const ctx = context(manager, "session", ui);
  const current = state.capture(ctx, 1, "observe", true);
  assert.equal(state.capture(ctx, 1, "policy", true)(), false);
  assert.equal(state.capture(ctx, 1, "observe", false)(), false);
  assert.equal(state.capture(ctx, 1, undefined, undefined)(), false);
  const denied = () => false;
  state.update(ctx, 1, "routine", pressure(), denied);
  state.update(ctx, undefined, "routine", pressure(), authorized);
  state.update(ctx, 1, "routine", pressure(), () => { throw new Error("route guard"); });
  assert.equal(state.inspect(ctx, 1).state, "not_evaluated");
  assert.equal(calls.length, 0);

  state.reset(manager);
  state.update(ctx, 1, "routine", pressure(), current);
  assert.equal(state.inspect(ctx, 1).state, "not_evaluated");
  state.update(ctx, 1, "routine", pressure(), authorized, false);
  assert.equal(state.inspect(ctx, 1).total, 1);
  assert.equal(calls.length, 0);

  const broken = { get sessionManager() { throw new Error("missing session"); } } as unknown as ExtensionContext;
  assert.equal(state.capture(broken, 1, "observe", true)(), false);
  state.update(broken, 1, "routine", pressure(), authorized);
  assert.equal(state.inspect(broken, 1).state, "not_evaluated");
  state.resetAll();
});


it("D451 current per-rule inactivity, manual fallback, expiry and notification faults stay bounded and independent", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, baseUI = fakeUI();
  const notices: string[] = [];
  let throws = false;
  const ui = Object.assign(baseUI.ui, { notify(text: string) { notices.push(text); if (throws) throw Error("optional notification fault"); } });
  const ctx = context(manager, "session", ui);
  const base: ReservePolicy = { mode: "observe", admission: [], scopes: { quota: { kind: "provider", provider: "openai-codex" }, unsupported: { kind: "provider", provider: "custom" } },
    sources: [{ id: "manual", scopeRef: "quota", authority: "declared" }] };
  const parsed = inspectDimoutConfig({ tiers: {
    any: { scopeRef: "quota", alternatives: ["q/a"] },
    exact: { scopeRef: "quota", windowId: "weekly", alternatives: ["q/a"] },
    high: { scopeRef: "quota", alternatives: ["q/a"], minimumAuthority: "authoritative" },
    custom: { scopeRef: "unsupported", alternatives: ["q/a"] },
  } }, base);
  assert.ok(parsed.valid);
  const policy = registerDimoutRuntimeSources(base, parsed.policy, { provider: "openai-codex", expectedWindowIds: ["5h", "weekly"] })!;
  let snapshot = emptyEconomicSnapshot();
  const assess = () => state.assess(ctx, 1, policy, snapshot, parsed.policy,
    (scopeRef) => scopeRef === "unsupported" ? "allowance.scope_unsupported" : undefined);
  for (let i = 0; i < 100; i++) assess();
  assert.equal(notices.length, 2, "one per actionable cause, not per tier or attempt");
  assert.match(notices[0]!, /for any, exact, high:/);
  assert.match(notices.find((notice) => notice.includes("for custom:")) ?? "", /Automatic acquisition is unsupported/);
  assert.equal(state.inspect(ctx, 1).rules?.find((rule) => rule.tier === "any")?.reason, "missing_fact");
  assert.equal(state.inspect(ctx, 1).rules?.find((rule) => rule.tier === "custom")?.reason, "allowance.scope_unsupported");
  const source = policy.sources.find((entry) => entry.id !== "manual")!;
  const fact = { id: "5h", period: { id: "synthetic", sequence: 1 }, unit: "ratio" as const, remaining: 0.2 };
  snapshot = publishSparseEconomicEvidence(snapshot, policy, { sourceId: source.id, scopeRef: "quota", billing: "unknown", observedAt: 1000, expiresAt: 2000, revision: 1, windows: [fact] }).snapshot;
  assess();
  assert.equal(state.inspect(ctx, 1).rules?.find((rule) => rule.tier === "any")?.state, "pressure");
  assert.equal(state.inspect(ctx, 1).rules?.find((rule) => rule.tier === "exact")?.state, "inactive");
  assert.equal(state.inspect(ctx, 1).rules?.find((rule) => rule.tier === "high")?.state, "inactive");
  assert.equal(notices.length, 3, "the high-authority rule changes to an actionable cause");
  // Failed sample cannot withdraw still-valid facts or cause notification churn.
  const rejected = publishSparseEconomicEvidence(snapshot, policy, { sourceId: source.id, scopeRef: "quota", billing: "unknown", observedAt: 1001, expiresAt: 2001, revision: 0, windows: [fact] });
  assert.equal(rejected.accepted, false);
  snapshot = rejected.snapshot;
  assess();
  t.mock.timers.tick(1000);
  assess();
  assert.equal(notices.length, 4, "recovered tier and changed stale cause are grouped");
  assert.match(notices.at(-1)!, /for any, high:/);
  assert.equal(state.inspect(ctx, 1).rules?.find((rule) => rule.tier === "any")?.state, "inactive");
  snapshot = publishEconomicEvidence(snapshot, policy, { sourceId: "manual", scopeRef: "quota", billing: "subscription", observedAt: 2000, expiresAt: 4000, revision: 1,
    windows: [{ ...fact, id: "weekly" }] }).snapshot;
  assess();
  assert.equal(state.inspect(ctx, 1).rules?.find((rule) => rule.tier === "exact")?.state, "pressure");
  const bytes = JSON.stringify({ policy, snapshot, dimout: parsed.policy });
  state.assess(ctx, 1, policy, snapshot, { ...parsed.policy, enabled: false });
  assert.equal(notices.length, 5, "explicit disable never notifies or enables policy");
  assert.equal(JSON.stringify({ policy, snapshot, dimout: parsed.policy }), bytes);
  t.mock.timers.tick(2000);
  throws = true;
  assess();
  assess();
  assert.equal(notices.length, 6, "one grouped expiry notice consumed even when UI throws");
  assert.equal(state.inspect(ctx, 1).rules?.length, 4);
  state.resetAll();
  assert.equal(state.inspect(ctx, 1).state, "not_evaluated");
});

it("D451 any-window pressure episode survives trigger/revision changes until healthy or unavailable", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, { ui, calls } = fakeUI();
  const ctx = context(manager, "session", ui);
  const anyPressure = (windowId: string, revision: number) => {
    const result = pressure(revision);
    assert.ok(result.status === "would_prefer" && result.evidence);
    return { ...result, evidence: { ...result.evidence, windowId, revision, triggeringWindowIds: [windowId] } };
  };
  state.update(ctx, 1, "routine", anyPressure("5h", 1), authorized);
  const shown = calls.filter(Boolean).length;
  state.update(ctx, 1, "routine", anyPressure("weekly", 2), authorized);
  state.update(ctx, 1, "routine", anyPressure("weekly", 3), authorized);
  assert.equal(calls.filter(Boolean).length, shown, "ongoing pressure never rearms because another window remains pressured");
  state.update(ctx, 1, "routine", { status: "neutral", reason: "above_threshold" }, authorized);
  state.update(ctx, 1, "routine", anyPressure("5h", 4), authorized);
  assert.equal(calls.filter(Boolean).length, shown + 1);
  state.resetAll();
});

it("D498 reports material cause changes without repeating transient attempts", () => {
  const state = createDimoutObservations(() => 1000);
  const notices: string[] = [];
  const { ui } = fakeUI();
  Object.assign(ui, { notify(text: string) { notices.push(text); } });
  const ctx = context({}, "session", ui);
  const policy: ReservePolicy = { mode: "observe", admission: [], sources: [], scopes: { quota: { kind: "provider", provider: "openai-codex" } } };
  const parsed = inspectDimoutConfig({ tiers: { routine: { scopeRef: "quota", alternatives: ["q/a"] } } }, policy);
  assert.ok(parsed.valid);
  for (const reason of [undefined, "allowance.metadata_unavailable", "allowance.unsupported_host", "allowance.unsupported_host", "allowance.metadata_unavailable", "allowance.unsupported_binding"]) {
    state.assess(ctx, 1, policy, emptyEconomicSnapshot(), parsed.policy, () => reason);
  }
  assert.equal(notices.length, 4);
  assert.match(notices[0]!, /Waiting for usable allowance evidence/);
  assert.match(notices[1]!, /unsupported on this host.*manual allowance facts/);
  assert.match(notices[2]!, /Waiting for usable allowance evidence/);
  assert.match(notices[3]!, /unsupported for this binding/);
  assert.equal(state.inspect(ctx, 1).rules?.[0]?.reason, "allowance.unsupported_binding");
});

it("AX477-02 hides obsolete pressure on incomplete evidence without rearming", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const state = createDimoutObservations(), { ui, calls } = fakeUI();
  const ctx = context({}, "session", ui);
  const base: ReservePolicy = { mode: "observe", admission: [], sources: [], scopes: { quota: { kind: "provider", provider: "openai-codex" } } };
  const parsed = inspectDimoutConfig({ tiers: { routine: { scopeRef: "quota", alternatives: ["q/a"] } } }, base);
  assert.ok(parsed.valid);
  const policy = registerDimoutRuntimeSources(base, parsed.policy, { provider: "openai-codex", expectedWindowIds: ["5h", "weekly"] })!;
  const source = policy.sources[0]!;
  let snapshot = emptyEconomicSnapshot();
  const sample = (remaining: number, revision: number) => {
    snapshot = publishSparseEconomicEvidence(snapshot, policy, { sourceId: source.id, scopeRef: "quota", billing: "unknown", observedAt: 1000, expiresAt: 100_000, revision,
      windows: [{ id: "5h", period: { id: "p", sequence: 1 }, unit: "ratio", remaining }] }).snapshot;
    state.assess(ctx, 1, policy, snapshot, parsed.policy);
  };
  const projection = pressure();
  assert.ok(projection.status === "would_prefer" && projection.evidence);
  const any = { ...projection, evidence: { ...projection.evidence, windowId: "5h", triggeringWindowIds: ["5h"] } };
  sample(0.2, 1);
  state.update(ctx, 1, "routine", any, authorized);
  assert.ok(calls.at(-1));
  sample(0.8, 2);
  assert.equal(state.inspect(ctx, 1).rules?.[0]?.state, "incomplete");
  assert.equal(calls.at(-1), undefined);
  sample(0.2, 3);
  state.update(ctx, 1, "routine", any, authorized);
  assert.equal(calls.filter(Boolean).length, 1);
  state.resetAll();
});

it("AX477-02-R1 preserves the episode through an authorized incomplete manual-inventory projection", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const state = createDimoutObservations(), { ui, calls } = fakeUI();
  const ctx = context({}, "session", ui);
  const policy: ReservePolicy = { mode: "observe", admission: [], scopes: { quota: { kind: "provider", provider: "p" } },
    sources: [{ id: "manual", scopeRef: "quota", authority: "declared" }] };
  const parsed = inspectDimoutConfig({ tiers: { routine: { scopeRef: "quota", alternatives: ["q/a"] } } }, policy);
  assert.ok(parsed.valid);
  let snapshot = emptyEconomicSnapshot();
  const step = (remaining: number, revision: number) => {
    const publication = publishEconomicEvidence(snapshot, policy, { sourceId: "manual", scopeRef: "quota", billing: "subscription",
      observedAt: 1000, expiresAt: 100_000, revision,
      windows: [{ id: "5h", period: { id: "p", sequence: 1 }, unit: "ratio", remaining }] });
    assert.ok(publication.accepted);
    snapshot = publication.snapshot;
    state.assess(ctx, 1, policy, snapshot, parsed.policy);
    const projection = projectDimout({ policy, snapshot, dimout: parsed.policy, intent: "automatic_classified_tier",
      requestedTier: "routine", evaluatedTier: "routine", now: 1000,
      candidates: [{ provider: "p", model: "p/a" }, { provider: "q", model: "q/a" }] });
    state.update(ctx, 1, "routine", projection, authorized);
    return projection;
  };
  assert.equal(step(0.2, 1).status, "would_prefer");
  assert.equal(calls.filter(Boolean).length, 1);
  assert.deepEqual(step(0.8, 2), { status: "neutral", reason: "missing_fact" });
  assert.equal(state.inspect(ctx, 1).rules?.[0]?.state, "incomplete");
  assert.equal(calls.at(-1), undefined);
  assert.equal(step(0.2, 3).status, "would_prefer");
  assert.equal(calls.filter(Boolean).length, 1, "unknown inventory must not rearm through route update");
  state.resetAll();
});

it("AX477-03 observation inspection is read-only even after its evidence deadline", () => {
  let now = 1000;
  const state = createDimoutObservations(() => now), { ui, calls } = fakeUI();
  const ctx = context({}, "session", ui);
  state.update(ctx, 1, "routine", pressure(1, 2000), authorized);
  now = 2000;
  assert.equal(state.inspect(ctx, 1).observations[0]?.validity, "expired_or_unverified");
  assert.equal(calls.length, 1, "inspection does not own widget expiry");
  state.resetAll();
  assert.equal(calls.at(-1), undefined);
});
