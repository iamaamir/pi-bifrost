import assert from "node:assert/strict";
import { it } from "node:test";
import type { AgentBeforeSettleEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiClassifierContext } from "../modules/pi/classifier-context.ts";
import { createPhysicalContextInput } from "../modules/pi/physical-context-input.ts";
import { createTypeSafeClassifier } from "../typesafe-classifier.ts";
import { collectPhysicalMessages, verifyPhysicalMessages, type PhysicalMessage } from "../modules/pi/physical-context-proof.ts";

function fixture(content: unknown, toolContent?: unknown, competingExtensionInput = false) {
  const user = { role: "user", content: "question" };
  const assistant = { role: "assistant", content, stopReason: "stop" };
  const tool = { role: "toolResult", content: toolContent };
  const entries = [
    { type: "message", id: "u", parentId: "root", message: user },
    ...(toolContent === undefined ? [] : [{ type: "message", id: "t", parentId: "u", message: tool }]),
    { type: "message", id: "a", parentId: toolContent === undefined ? "u" : "t", message: assistant },
  ];
  let leaf = "root";
  const manager = { getLeafId: () => leaf, getHeader: () => ({ id: "session" }),
    getSessionId: () => "session", getEntry: (id: string) => entries.find(entry => entry.id === id) };
  const ctx = { sessionManager: manager, model: { provider: "fixture", id: "model" },
    isIdle: () => true, hasPendingMessages: () => false } as unknown as ExtensionContext;
  const config = { classifier: { enabled: true, backend: "typesafe" as const, context: { enabled: true } } };
  const state = { config, enabled: true, pinned: false, configGeneration: 0 };
  const epochs = { branchEpoch: 0, manualGeneration: 0 };
  const owner = createPiClassifierContext({
    getState: () => state,
    getEpochs: () => epochs, classifierEnabled: () => true,
    classifierGeneration: () => 0, typeSafeCredentialAvailable: () => true,
    lastProof: () => undefined, trace: () => {},
  });
  if (competingExtensionInput) owner.startPhysicalInput(ctx.sessionManager, false);
  const token = owner.startPhysicalInput(ctx.sessionManager, true);
  const input = owner.forPhysical(ctx, token)!;
  owner.acceptPhysicalInput(ctx, token, input);
  leaf = "a";
  const event = { outcome: "completed", continue: false, context: {
    contextEntries: entries.map(sourceEntry => ({ sourceEntry, messages: [sourceEntry.message] })),
    contextMessages: entries.map(entry => entry.message), llmMessages: entries.map(entry => entry.message), pendingMessages: [], canContinue: false,
  } } as unknown as AgentBeforeSettleEvent;
  owner.remember(ctx, event);
  owner.settle(ctx, false);
  const nextToken = owner.startPhysicalInput(ctx.sessionManager, true);
  const next = owner.forPhysical(ctx, nextToken)!;
  return { next, assistant, user, owner, ctx, state, epochs, event };
}

it("omits reasoning blocks without reading their payload", () => {
  const reasoning = new Proxy({ type: "thinking" }, { get(target, key, receiver) {
    if (key !== "type") throw new Error("reasoning payload accessed");
    return Reflect.get(target, key, receiver);
  } });
  const { next } = fixture([reasoning, { type: "text", text: "answer" }]);
  assert.equal(next.capture(), undefined);
});

it("rejects in-place content mutation after a physical settlement", () => {
  const { next, assistant } = fixture([{ type: "text", text: "answer" }]);
  (assistant.content as { text: string }[])[0]!.text = "changed";
  assert.equal(next.capture(), undefined);
});

it("captures unchanged ordinary physical messages", () => {
  const { next } = fixture([{ type: "text", text: "answer" }]);
  assert.deepEqual(next.capture(), { user: "question", assistant: "answer" });
});

it("omits older proven history after extension input taints same-leaf context", () => {
  const { next, owner, ctx, event } = fixture([{ type: "text", text: "answer" }]);
  assert.deepEqual(next.capture(), { user: "question", assistant: "answer" });
  owner.startPhysicalInput(ctx.sessionManager, false);
  owner.remember(ctx, event);
  const token = owner.startPhysicalInput(ctx.sessionManager, true);
  const afterExtension = owner.forPhysical(ctx, token)!;
  assert.equal(afterExtension.capture(), undefined);
});

it("requires text proof digests while allowing tool proofs without digests", () => {
  const user = { role: "user", content: "question" };
  const tool = { role: "toolResult", content: [{ type: "text", text: "result" }] };
  const entries = [
    { type: "message", id: "u", parentId: "root", message: user },
    { type: "message", id: "t", parentId: "u", message: tool },
  ];
  const projected = entries.map(sourceEntry => ({ sourceEntry, messages: [sourceEntry.message] }));
  const getEntry = (id: string) => entries.find(entry => entry.id === id);
  const proofs = collectPhysicalMessages(projected, [user, tool], [user, tool], "t", getEntry);
  assert.ok(proofs);
  assert.equal(proofs[0]?.role, "user");
  assert.equal(proofs[1]?.role, "toolResult");
  assert.equal("digest" in proofs[1]!, false);
  assert.deepEqual(verifyPhysicalMessages(proofs, getEntry), [user, tool]);
  const missingDigest = { ...proofs[0], digest: undefined } as unknown as PhysicalMessage;
  assert.equal(verifyPhysicalMessages([missingDigest, proofs[1]!], getEntry), undefined);
});

it("revokes captured physical history when overlapping forced-tier input is accepted", () => {
  const { owner, ctx } = fixture([{ type: "text", text: "answer" }]);
  Object.assign(ctx, { mode: "tui", hasUI: true, ui: { onTerminalInput: () => () => {} } });
  const forcedTierA = createPhysicalContextInput(ctx, owner, true, () => {});
  const contextualB = createPhysicalContextInput(ctx, owner, true, () => {});
  contextualB.start();
  const receiverContext = contextualB.classifierContext();
  assert.ok(receiverContext);
  assert.deepEqual(receiverContext?.capture(), { user: "question", assistant: "answer" });
  assert.match(contextualB.modelChangeNotice("provider/recommended", "provider/current", false)!,
    /^Bifrost recommends provider\/recommended; generation did not start\. Prior conversation context may have been sent to the classifier\..*select it, then resubmit\./);
  const cancelled = contextualB.contextualRejection("Bifrost contextual routing was cancelled.", "Resubmit.");
  assert.ok(cancelled.indexOf("Generation did not start") < cancelled.indexOf("Prior conversation context may have been sent"));
  assert.ok(cancelled.indexOf("Prior conversation context may have been sent") < cancelled.indexOf("Resubmit"));
  assert.match(cancelled, /cancelled\. Generation did not start\./);
  const noRoute = contextualB.contextualRejection('Bifrost strict route for tier "resubmit" has no healthy model.', "Resubmit after repair.");
  assert.match(noRoute, /tier "resubmit" has no healthy model\. Generation did not start\./);
  assert.ok(noRoute.indexOf("Generation did not start") < noRoute.indexOf("Prior conversation context may have been sent"));
  assert.ok(noRoute.indexOf("Prior conversation context may have been sent") < noRoute.indexOf("Resubmit after repair"));

  forcedTierA.markUnattributedAccepted();

  assert.equal(receiverContext?.isCurrent(), false);
  assert.equal(receiverContext?.signal?.aborted, true);
  assert.equal(contextualB.admissionCurrent(true, false), false);
  assert.equal(receiverContext?.capture(), undefined);
  const stale = contextualB.contextualRejection("Bifrost contextual routing became stale.", "Resubmit.");
  assert.match(stale, /prior conversation context may have been sent to the classifier/i);
  assert.ok(stale.indexOf("Generation did not start") < stale.indexOf("Prior conversation context may have been sent"));
  contextualB.release();
});

it("keeps prompt-only physical routing current after provenance becomes ambiguous", () => {
  const { owner, ctx } = fixture([{ type: "text", text: "answer" }]);
  Object.assign(ctx, { mode: "tui", hasUI: true, ui: { onTerminalInput: () => () => {} } });
  const forcedTierA = createPhysicalContextInput(ctx, owner, true, () => {});
  const promptOnlyB = createPhysicalContextInput(ctx, owner, true, () => {});
  promptOnlyB.start();
  const context = promptOnlyB.classifierContext();
  assert.ok(context);
  forcedTierA.markUnattributedAccepted();
  assert.equal(context.capture(), undefined);
  assert.equal(context.isCurrent(), true);
  promptOnlyB.release();
});

it("rejects overlapping physical history at TypeSafe send boundary after first disclosure", async () => {
  const { owner, ctx } = fixture([{ type: "text", text: "answer" }]);
  Object.assign(ctx, { mode: "tui", hasUI: true, ui: { onTerminalInput: () => () => {} } });
  const forcedTierA = createPhysicalContextInput(ctx, owner, true, () => {});
  const contextualB = createPhysicalContextInput(ctx, owner, true, () => {});
  contextualB.start();
  const receiverContext = contextualB.classifierContext();
  assert.ok(receiverContext);

  let fetches = 0;
  let sentBody = "";
  let enterRetry!: () => void;
  const retryEntered = new Promise<void>(resolve => { enterRetry = resolve; });
  let releaseRetry!: () => void;
  const retryRelease = new Promise<void>(resolve => { releaseRetry = resolve; });
  const outcomes: string[] = [];
  const classify = createTypeSafeClassifier({
    apiKey: "test-key",
    maxAttempts: 2,
    fetchImpl: async (_url, init) => {
      fetches++;
      sentBody = String(init?.body);
      return new Response("busy", { status: 429 });
    },
    sleepImpl: async () => { enterRetry(); await retryRelease; },
  });
  const pending = classify({
    prompt: "current prompt", tiers: ["quick", "general"],
    criteria: { quick: "short", general: "normal" }, purpose: "diagnostic-context",
  }, undefined, observation => outcomes.push(observation.outcome), receiverContext);

  await retryEntered;
  assert.match(sentBody, /previous_exchange/);
  assert.match(sentBody, /question/);
  assert.equal(fetches, 1);
  forcedTierA.markUnattributedAccepted();
  releaseRetry();

  assert.equal(await pending, undefined);
  assert.deepEqual(outcomes, ["aborted"]);
  assert.equal(fetches, 1, "revoked classifier must not make retry send");
  assert.equal(receiverContext.isCurrent(), false);
  assert.equal(receiverContext.capture(), undefined);
  contextualB.release();
});

it("omits history when extension-origin input overlaps later TUI input", () => {
  const { next } = fixture([{ type: "text", text: "answer" }], undefined, true);
  assert.equal(next.capture(), undefined);
});


it("revokes captured history when its content changes after capture", () => {
  const { next, user } = fixture([{ type: "text", text: "answer" }]);
  assert.ok(next.capture());
  user.content = "edited";
  assert.equal(next.isCurrent(), false);
  assert.equal(next.signal?.aborted, true);
});

it("revokes overlapping input and mutable authority epochs", () => {
  const first = fixture([{ type: "text", text: "answer" }]);
  first.owner.startPhysicalInput(first.ctx.sessionManager, true);
  assert.equal(first.next.isCurrent(), false);
  assert.equal(first.next.signal?.aborted, true);
  const second = fixture([{ type: "text", text: "answer" }]);
  second.epochs.manualGeneration++;
  assert.equal(second.next.isCurrent(), false);
  const third = fixture([{ type: "text", text: "answer" }]);
  third.state.configGeneration++;
  assert.equal(third.next.isCurrent(), false);
});


it("checks tool-result block metadata without inspecting payload elements", () => {
  const tool = new Proxy([{ type: "text", text: "private" }], { get(target, key, receiver) {
    if (key !== "length") throw new Error("tool payload accessed");
    return Reflect.get(target, key, receiver);
  } });
  const { next } = fixture([{ type: "text", text: "answer" }], tool);
  assert.deepEqual(next.capture(), { user: "question", assistant: "answer" });
  assert.equal(next.isCurrent(), true);
  const tooMany = fixture([{ type: "text", text: "answer" }], Array.from({ length: 31 }));
  assert.equal(tooMany.next.capture(), undefined);
});


it("does not enumerate text-block properties during bounded proof", () => {
  const block = new Proxy({ type: "text", text: "answer" }, {
    ownKeys() { throw new Error("unbounded property enumeration"); },
  });
  const { next } = fixture([block]);
  assert.deepEqual(next.capture(), { user: "question", assistant: "answer" });
});
