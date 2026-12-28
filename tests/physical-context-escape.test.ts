import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observePhysicalContextEscape } from "../ui/physical-context-escape.ts";

it("observes only Escape presses, without consuming terminal input, and unregisters", () => {
  let listener: ((data: string) => unknown) | undefined;
  let removed = 0;
  let cancelled = 0;
  let changed = 0;
  const ctx = { mode: "tui", hasUI: true, ui: { onTerminalInput: (handler: typeof listener) => {
    listener = handler;
    return () => { removed++; };
  } } } as unknown as ExtensionContext;
  const stop = observePhysicalContextEscape(ctx, () => cancelled++, () => changed++);
  assert.ok(stop);
  for (const data of ["x", "\u001b[200~\u001b\u001b[201~", "\u001b[27;1:3u"]) assert.equal(listener!(data), undefined);
  assert.equal(cancelled, 0);
  assert.equal(changed, 1);
  assert.equal(listener!("\u001b"), undefined);
  assert.equal(cancelled, 1);
  assert.equal(listener!("\u001b[27;1u"), undefined);
  assert.equal(cancelled, 2);
  stop();
  assert.equal(removed, 1);
  listener!("\u001b");
  assert.equal(cancelled, 2);
});

it("declines non-TUI or unavailable registration", () => {
  const ctx = { mode: "rpc", hasUI: true, ui: { onTerminalInput: () => { throw new Error("must not register"); } } } as unknown as ExtensionContext;
  assert.equal(observePhysicalContextEscape(ctx, () => {}, () => {}), undefined);
  assert.equal(observePhysicalContextEscape({ ...ctx, mode: "tui" }, () => {}, () => {}), undefined);
  assert.equal(observePhysicalContextEscape({ ...ctx, mode: "tui", ui: {} } as ExtensionContext, () => {}, () => {}), undefined);
});


it("keeps a failed unsubscribe from turning cancellation into continuation", () => {
  let listener: ((data: string) => unknown) | undefined;
  let cancelled = 0;
  const ctx = { mode: "tui", hasUI: true, ui: { onTerminalInput: (handler: typeof listener) => {
    listener = handler;
    return () => { throw new Error("cleanup failed"); };
  } } } as unknown as ExtensionContext;
  const stop = observePhysicalContextEscape(ctx, () => cancelled++, () => {})!;
  listener!("\u001b");
  assert.doesNotThrow(stop);
  listener!("\u001b");
  assert.equal(cancelled, 1);
});
