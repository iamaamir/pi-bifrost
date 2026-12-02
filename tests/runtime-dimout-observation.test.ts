import assert from "node:assert/strict";
import { it } from "node:test";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { DimoutProjection } from "../modules/dimout/projection.ts";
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
    "! Dimout · Allowance pressure · Observe",
    "quota · day · 25% threshold",
    "  ━━──────────  20% left",
    "5 eligible alternatives (1 not listed; ask agent)",
    "q/a · q/b",
    "q/c · q/d",
    "Source: manual/declared · Fresh at evaluation",
    "Model selection unchanged.",
    'Ask your agent: "Preview protection for approval."',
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
    assert.ok(lines[1]?.includes(windowId));
    assert.ok(lines[2]?.endsWith(label));
    assert.equal(lines.filter((line) => line.includes("% left")).length, 1);
    assert.ok(lines.includes("4 eligible alternatives (3 not listed; ask agent)"));
    assert.ok(lines.includes("q/safe"));
    assert.ok(lines.includes("Source: manual/declared · Fresh at evaluation"));
    assert.ok(lines.length <= 10);
    const narrow = lines.flatMap((line) => new Text(line, 1, 0).render(32));
    assert.ok(narrow.every((line) => visibleWidth(line) <= 32));
    assert.match(narrow.join("\n"), /approval/);
    assert.deepEqual(state.inspect(context(manager, "session"), 1).observations[0]?.alternativeIds,
      [keys[0], keys[1], keys[2], "q/\\u{1b}unsafe"]);
  }
  state.resetAll();
});

it("escapes Unicode line separators without confusing literal escapes", () => {
  const state = createDimoutObservations(() => 1000);
  const ctx = context({}, "session");
  const keys = ["q/a\u2028b", "q/a\u2029b", "q/a\\u{2028}b", "q/a\\u{2029}b"];
  state.update(ctx, 1, "routine", pressure(1, 100_000, keys), authorized);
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
