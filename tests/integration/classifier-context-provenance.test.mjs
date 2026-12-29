import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "node:test";

const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/classifier-context-provenance.mjs", import.meta.url));
it("preserves extension-origin taint across tree invalidation before C is consumed",  { timeout: 30_000 }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), "bifrost-classifier-provenance-"));
  const agentDir = join(scratch, "agent");
  const cwd = join(scratch, "work");
  await Promise.all([mkdir(agentDir), mkdir(cwd), mkdir(join(scratch, "home"))]);
  await writeFile(join(scratch, "violations"), "");
  const env = { ...process.env, HOME: join(scratch, "home"), PI_CODING_AGENT_DIR: agentDir,
    BIFROST_PROVENANCE_SCRATCH: scratch, PI_OFFLINE: "1", TYPESAFE_API_KEY: "fixture-only",
    BIFROST_TEST_DENY_ALL: "1", BIFROST_TEST_NETWORK_VIOLATIONS: join(scratch, "violations"),
    NODE_OPTIONS: `--require=${join(root, "scripts/test-outbound-guard.cjs")} --experimental-strip-types` };
  delete env.PI_SUBAGENT_CHILD;
  delete env.PI_PACKAGE_DIR;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [fixture], { cwd: root, env, timeout: 25_000 });
    const result = JSON.parse(stdout.trim().split("\n").at(-1));
    const finalState = result.states.at(-1);
    assert.ok(finalState === "provenance classifier receiver" || finalState?.prompt === "provenance classifier receiver");
    assert.equal(result.states.at(-1)?.previous_exchange, undefined, "unproved extension A reached receiver");
    assert.deepEqual(result.hostErrors, []);
    assert.equal(result.violations, "");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
