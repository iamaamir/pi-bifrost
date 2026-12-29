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
const scenarios = {
  observed: /real Pi TUI Escape handled held classifier and outer admission/,
  consume: /earlier listener consume hides Escape/,
  transform: /earlier listener transform hides Escape/,
  empty: /restores original prompt/,
  draft: /preserves newer editor draft/,
  "exact-model": /exact-model rule switched and generated without classifier context/,
  "strict-no-route": /strict no-route discloses classifier context; generation did not start/,
  "admission-reject": /held provider-admission rejection discloses classifier context; generation did not start/,
};
for (const [mode, expected] of Object.entries(scenarios)) {
  it(`qualifies physical TUI preflight Escape: ${mode}`, { timeout: 60_000 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [script, mode], { timeout: 55_000 });
    assert.match(stdout, expected);
  });
}
