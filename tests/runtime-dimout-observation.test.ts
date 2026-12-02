import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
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

it("expires idle widgets without repeating or losing the same episode", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {}, { ui, calls, colors } = fakeUI();
  const update = (projection = pressure()) => state.update(manager, "session", 1, "routine", projection, ui);
  update();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    "! Dimout · Allowance pressure · Observe",
    "quota · day · 25% threshold",
    "  ━━──────────  20% left",
    "5 eligible alternatives (+1 not listed)",
    "q/a · q/b",
    "q/c · q/d",
    "Source: manual · Fresh at evaluation",
    "Model selection unchanged.",
    'Ask your agent: "Enable automatic allowance protection."',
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
  const report = state.inspect(manager, "session", 1);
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
  const pending = state.capture(a, "a", 1);
  state.update(a, "a", 1, "routine", pressure(1, 1500), left.ui);
  state.update(b, "b", 1, "routine", pressure(), right.ui);
  assert.equal(left.calls.length, 1);
  assert.equal(right.calls.length, 1);
  t.mock.timers.tick(500);
  assert.equal(left.calls.at(-1), undefined);
  assert.equal(state.inspect(a, "a", 1).observations[0]?.validity, "expired_or_unverified");
  state.resetAll();
  assert.equal(pending(), false);
  assert.equal(right.calls.at(-1), undefined);
  assert.equal(state.inspect(a, "a", 1).state, "not_evaluated");
  assert.equal(state.inspect(b, "b", 1).state, "not_evaluated");
  state.update(a, "a2", 2, "routine", pressure(2), left.ui);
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
    state.update(manager, "session", 1, `tier-${index}`, pressure(1, 100_000, keys), ui);
  }
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0]!.join("\n"), /\x1b/);
  const report = state.inspect(manager, "session", 1);
  assert.equal(report.total, 64);
  assert.equal(report.observations.length, 4);
  assert.equal(report.observations[0]?.alternativeIds.length, 4);
  assert.equal(report.observations[0]?.alternativeCount, 64);
  assert.ok(report.observations[0]!.alternativeIds.every((id) => id.length <= 256 && !id.includes("\x1b")));
  state.hideAll();
  state.update(manager, "session", 1, "tier-1", pressure(), ui);
  assert.equal(calls.length, 2, "occupied episode is not queued or re-armed by hiding");
  state.reset(manager);
  assert.equal(state.inspect(manager, "session", 1).total, 0);
});

it("hidden observation and presentation failure do not suppress retained diagnostics", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const state = createDimoutObservations(), manager = {};
  const broken = { theme: {}, setWidget() { throw new Error("fixture UI failure"); } } as unknown as ExtensionUIContext;
  state.update(manager, "session", 1, "hidden", pressure());
  assert.doesNotThrow(() => state.update(manager, "session", 1, "broken", pressure(), broken));
  assert.equal(state.inspect(manager, "session", 1).total, 2);
  assert.equal(state.inspect({}, "other", 1).state, "not_evaluated");
  const pending = state.capture(manager, "session", 1);
  state.hideAll();
  assert.equal(pending(), false);
  state.resetAll();
});
