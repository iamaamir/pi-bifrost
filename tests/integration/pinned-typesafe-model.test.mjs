import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { assertNoViolations, assertOutboundFence, fixtureChildEnv, isolateAmbientCredentials, runFauxFixtureChild } from "../fixtures/faux-harness.mjs";

const root = join(process.cwd());
const child = join(root, "tests", "fixtures", "pinned-typesafe-model-child.mjs");

it("proves jev-1.16.0 reaches the provider through the actual Pi host", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-pinned-typesafe-"));
  const violations = join(scratch, "network-violations.log");
  const restore = isolateAmbientCredentials();
  writeFileSync(violations, "");
  try {
    const env = fixtureChildEnv({
      scratch,
      violations,
      denyAll: true,
      extra: { BIFROST_PINNED_TYPE_SAFE_SCRATCH: scratch, PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1" },
    });
    await assertOutboundFence({ env, violations, blockedPort: 2 });
    writeFileSync(violations, "");
    const result = await runFauxFixtureChild({ child, env });
    assert.equal(result.groupGone, true);
    assert.equal(result.closeObserved, true);
    assertNoViolations(violations);
  } finally {
    restore();
    rmSync(scratch, { recursive: true, force: true });
  }
});