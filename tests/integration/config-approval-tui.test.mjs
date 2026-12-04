import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { it } from "node:test";

it("applies without confirmation and rejects stale proposals in real Pi TUI", { timeout: 120_000 }, async () => {
  const script = fileURLToPath(new URL("../../scripts/test-config-approval-tui.py", import.meta.url));
  const { stdout } = await promisify(execFile)("python3", [script], { timeout: 110_000 });
  assert.match(stdout, /PASS: pinned Pi TUI applies without confirmation and rejects stale proposal/);
});
