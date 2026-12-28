import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { createPhysicalContextInput } from "../../modules/pi/physical-context-input.ts";

const script = fileURLToPath(new URL("../fixtures/physical-context-agent-tui.mjs", import.meta.url));
it("accepts current physical authority synchronously before queued revocation", async () => {
  let current = true;
  let accepted = 0;
  const candidate = { isCurrent: () => {
    queueMicrotask(() => { current = false; });
    return current;
  } };
  const owner = {
    startPhysicalInput: () => Symbol(),
    forPhysical: () => candidate,
    cancelPhysicalInput: () => {},
    physicalEnabled: () => true,
    physicalInputCurrent: () => true,
    releaseRoute: () => {},
    acceptPhysicalInput: () => { accepted++; },
  };
  const ctx = { sessionManager: {}, mode: "tui", hasUI: true,
    ui: { onTerminalInput: () => () => {} } };
  const input = createPhysicalContextInput(ctx, owner, true, () => {});
  input.start();
  assert.equal(input.acceptCurrent(true), true);
  assert.equal(accepted, 1);
  await Promise.resolve();
  assert.equal(current, false);
});
for (const mode of ["observed", "consume", "transform", "empty", "draft", "exact-model"]) {
  it(`qualifies physical TUI preflight Escape: ${mode}`, { timeout: 60_000 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [script, mode], { timeout: 55_000 });
    const expected = mode === "consume" || mode === "transform"
      ? new RegExp(`earlier listener ${mode} hides Escape`)
      : mode === "empty" ? /restores original prompt/
        : mode === "draft" ? /preserves newer editor draft/
          : mode === "exact-model" ? /exact-model rule switched and generated without classifier context/
            : /real Pi TUI Escape handled held classifier and outer admission/;
    assert.match(stdout, expected);
  });
}
