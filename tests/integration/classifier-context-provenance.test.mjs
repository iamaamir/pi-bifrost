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

async function runScenario(scenario) {
  const scratch = await mkdtemp(join(tmpdir(), `bifrost-classifier-provenance-${scenario}-`));
  const agentDir = join(scratch, "agent");
  const cwd = join(scratch, "work");
  await Promise.all([mkdir(agentDir), mkdir(cwd), mkdir(join(scratch, "home"))]);
  await writeFile(join(scratch, "violations"), "");
  const env = { ...process.env, HOME: join(scratch, "home"), PI_CODING_AGENT_DIR: agentDir,
    BIFROST_PROVENANCE_SCRATCH: scratch, BIFROST_PROVENANCE_SCENARIO: scenario, PI_OFFLINE: "1", TYPESAFE_API_KEY: "fixture-only",
    BIFROST_TEST_DENY_ALL: "1", BIFROST_TEST_NETWORK_VIOLATIONS: join(scratch, "violations"),
    NODE_OPTIONS: `--require=${join(root, "scripts/test-outbound-guard.cjs")} --experimental-strip-types` };
  delete env.PI_SUBAGENT_CHILD;
  delete env.PI_PACKAGE_DIR;
  delete env.BIFROST_TEST_ALLOWED_ORIGIN;
  delete env.BIFROST_TEST_ALLOW_LOOPBACK;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [fixture], { cwd: root, env, timeout: 25_000 });
    if (scenario === "busy-retry") {
      assert.match(stdout, /PASS: busy same-leaf host revoked physical classifier retry/);
      return;
    }
    const result = JSON.parse(stdout.trim().split("\n").at(-1));
    const receiverState = result.states.find(state => state === "provenance classifier receiver" || state?.prompt === "provenance classifier receiver");
    assert.ok(receiverState, `${scenario}: current classifier request must reach receiver`);
    assert.equal(receiverState?.previous_exchange, undefined, `${scenario}: prior input reached receiver in singular history form`);
    assert.equal(receiverState?.previous_exchanges, undefined, `${scenario}: prior input reached receiver in plural history form`);
    const afterReload = result.states.at(-1);
    assert.equal(afterReload?.previous_exchange, undefined, `${scenario}: physical history remained enabled after reload`);
    assert.equal(afterReload?.previous_exchanges, undefined, `${scenario}: plural physical history remained enabled after reload`);
    assert.deepEqual(result.hostErrors, []);
    assert.equal(result.violations, "");
    const inspections = result.diagnostics.filter(line => line.startsWith("[bifrost-json] "))
      .map(line => JSON.parse(line.slice("[bifrost-json] ".length)));
    assert.ok(inspections.some(report => report.classifierContext?.[0]?.reason === "input_provenance_ambiguous"), `${scenario}: physical diagnostics must expose taint reason`);
    assert.ok(inspections.some(report => report.classifierContext?.[0]?.status === "available"
      && report.classifierContext?.[0]?.facts?.scope === "eligible_auto"), `${scenario}: same-manager Auto diagnostics must remain eligible after taint`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

it("preserves extension-origin taint across tree invalidation before C is consumed", { timeout: 30_000 }, async () => {
  await runScenario("extension-tree");
});

it("omits prior history after bypassed interactive A overlaps consumed C", { timeout: 30_000 }, async () => {
  await runScenario("inline-overlap");
});

it("omits prior history after an unregistered slash prompt overlaps consumed C", { timeout: 30_000 }, async () => {
  await runScenario("slash-overlap");
});

it("revokes a history-bearing retry when Pi starts other work without changing its leaf", { timeout: 30_000 }, async () => {
  await runScenario("busy-retry");
});
