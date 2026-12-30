import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelKey, resolveModelWithFallback } from "../routing.ts";
import {
  DEFAULT_RELIABILITY,
  emptyReliabilityState,
  loadReliability,
  recordModelFailure,
  recordModelSuccess,
  reliabilityPath,
  saveReliability,
} from "../reliability.ts";
import { makeCtx, makeModel } from "./helpers.ts";
import { RuntimeReliabilityTracker, allowancePauseNotice, ProviderAdmissionBlocked, providerAdmissionNotice, providerAdmissionParts } from "../runtime-reliability.ts";

describe("runtime reliability simulation", () => {
  it("opens circuit on runtime failure, routes around it, then closes after successful probe", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bifrost-runtime-"));
    const bad = makeModel("openai", "gpt-5.4", 10, 10);
    const good = makeModel("openai", "gpt-4.1-mini", 1, 1);
    const ctx = makeCtx([bad, good]);
    const cfg = {
      ...DEFAULT_RELIABILITY,
      failureThreshold: 1,
      windowMinutes: 5,
      cooldownMinutes: 60,
    };
    const frontierPattern = ["openai/gpt-5.4"];
    const economicalPattern = ["openai/gpt-4.1-mini"];
    const path = reliabilityPath(cwd);
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);

    try {
      let state = emptyReliabilityState();

      const first = resolveModelWithFallback(ctx, {
        requestedTier: "frontier",
        requestedPattern: frontierPattern,
        requestedStrategy: "first",
        defaultTier: "economical",
        defaultPattern: economicalPattern,
        defaultStrategy: "first",
        reliabilityState: state,
        reliabilityConfig: cfg,
        now: t0,
      });
      assert.equal(modelKey(first.selected), "openai/gpt-5.4");
      assert.equal(first.fallbackReason, undefined);

      state = recordModelFailure(state, "openai/gpt-5.4", cfg, t0, "setModel", "setModel returned false");
      saveReliability(path, state);

      const afterFailure = loadReliability(path);
      assert.ok(afterFailure.models["openai/gpt-5.4"]?.openUntil, "circuit should open after runtime failure");

      const second = resolveModelWithFallback(ctx, {
        requestedTier: "frontier",
        requestedPattern: frontierPattern,
        requestedStrategy: "first",
        defaultTier: "economical",
        defaultPattern: economicalPattern,
        defaultStrategy: "first",
        reliabilityState: afterFailure,
        reliabilityConfig: cfg,
        now: t0 + 1,
      });
      assert.equal(modelKey(second.selected), "openai/gpt-4.1-mini");
      assert.equal(second.selectedTier, "economical");
      assert.equal(second.fallbackReason, "requested_tier_unhealthy");

      const afterProbe = recordModelSuccess(afterFailure, "openai/gpt-5.4", t0 + 2, "probe");
      saveReliability(path, afterProbe);
      const reopened = loadReliability(path);
      assert.equal(reopened.models["openai/gpt-5.4"]?.openUntil, undefined);
      assert.deepEqual(reopened.models["openai/gpt-5.4"]?.failures ?? [], []);

      const third = resolveModelWithFallback(ctx, {
        requestedTier: "frontier",
        requestedPattern: frontierPattern,
        requestedStrategy: "first",
        defaultTier: "economical",
        defaultPattern: economicalPattern,
        defaultStrategy: "first",
        reliabilityState: reopened,
        reliabilityConfig: cfg,
        now: t0 + 3,
      });
      assert.equal(modelKey(third.selected), "openai/gpt-5.4");
      assert.equal(third.fallbackReason, undefined);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("RuntimeReliabilityTracker ledger", () => {
  it("settles every model dispatched within one run", () => {
    const tracker = new RuntimeReliabilityTracker();
    tracker.begin("a/one");
    tracker.begin("b/two");
    tracker.observe([
      { role: "assistant", provider: "a", model: "one", stopReason: "error", errorMessage: "boom" },
      { role: "assistant", provider: "b", model: "two", stopReason: "stop" },
    ]);
    assert.deepEqual(tracker.settle(), [
      { model: "a/one", outcome: "failure", reason: "provider request failed" },
      { model: "b/two", outcome: "success" },
    ]);
  });

  it("releases one dispatch without disturbing others", () => {
    const tracker = new RuntimeReliabilityTracker();
    tracker.begin("a/one");
    tracker.begin("b/two");
    tracker.release("a/one");
    assert.deepEqual(tracker.settle(), [{ model: "b/two", outcome: "abandoned" }]);
  });

  it("abandons a dispatch when no matching assistant message was produced", () => {
    const tracker = new RuntimeReliabilityTracker();
    tracker.begin("a/one");
    assert.deepEqual(tracker.settle(), [{ model: "a/one", outcome: "abandoned" }]);
  });
});

describe("allowance pause notice", () => {
  const now = new Date(2026, 0, 1, 20, 3).getTime();
  const until = now + 57 * 60_000;
  it("identifies provider scope and distinguishes cooldown from provider reset", () => {
    assert.match(allowancePauseNotice("fixture/model", true, until, now), /provider fixture paused until 9:00 PM \(in 57 min\)/);
    assert.match(allowancePauseNotice("fixture/model", true, until, now), /provider reset time not confirmed/);
  });
  it("identifies model-only scope", () => {
    assert.match(allowancePauseNotice("fixture/model", false, until, now), /fixture\/model paused until/);
    assert.doesNotMatch(allowancePauseNotice("fixture/model", false, until, now), /provider fixture paused/);
  });
  it("includes the date for a later day", () => {
    const next = new Date(2026, 0, 2, 21).getTime();
    assert.match(allowancePauseNotice("fixture/model", true, next, now), /2 Jan, 9:00 PM \(in 24 hr 57 min\)/);
  });
  it("includes the year across a year boundary", () => {
    const next = new Date(2027, 0, 1, 21).getTime();
    assert.match(allowancePauseNotice("fixture/model", true, next, now), /1 Jan 2027, 9:00 PM/);
  });
  for (const value of [undefined, now, now - 1, NaN, Infinity, 9e15, now + 0.5]) {
    it(`does not claim an active pause for ${value}`, () => {
      const notice = allowancePauseNotice("fixture/model", true, value, now);
      assert.match(notice, /no active cooldown was confirmed/);
      assert.doesNotMatch(notice, /paused until/);
    });
  }
});

describe("provider admission notice", () => {
  it("reports a confirmed pause without leaking arbitrary errors", () => {
    const blocked = new ProviderAdmissionBlocked("Bifrost: provider fixture is paused; no request was sent.");
    assert.match(providerAdmissionNotice("fixture", blocked), /is paused; no request was sent/);
    assert.deepEqual(providerAdmissionParts("fixture", blocked), {
      outcome: "Bifrost: provider fixture is paused.", action: "Run /bifrost inspect.",
    });
    const unknown = providerAdmissionNotice("fixture", new Error("private provider response"));
    assert.match(unknown, /admission could not be confirmed/);
    assert.doesNotMatch(unknown, /private provider response|is paused|active recovery trial/);
    assert.match(unknown, /Run \/bifrost inspect/);
  });
});
