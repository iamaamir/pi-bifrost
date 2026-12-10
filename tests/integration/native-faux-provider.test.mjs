import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  REPO_ROOT,
  assertNoViolations,
  assertOutboundFence,
  fixtureChildEnv,
  isolateAmbientCredentials,
  runFauxFixtureChild,
  runOwnedNode,
} from "../fixtures/faux-harness.mjs";

const CHILD = join(REPO_ROOT, "tests", "fixtures", "native-faux-provider-child.mjs");

it("routes real AgentSession behind tested HTTP, HTTPS, TCP, and UDP outbound fence", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "bifrost-native-faux-"));
  const violations = join(scratch, "network-violations.log");
  const restoreCredentials = isolateAmbientCredentials();
  const server = createServer((_request, response) => response.end("allowed loopback fixture"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const env = fixtureChildEnv({
      scratch,
      violations,
      allowedOrigin: `http://127.0.0.1:${port}`,
    });
    writeFileSync(violations, "");
    await assertOutboundFence({
      env,
      violations,
      allowedUrl: `http://127.0.0.1:${port}`,
      blockedPort: port + 1,
      expectAllowedText: "allowed loopback fixture",
    });

    for (const testCase of [
      // pi-subagents 0.77.0 producer marker: child host must preserve Pi's
      // explicitly selected physical model, even without a run id.
      { expectedModel: "physical-fast", child: "1" },
      // Ordinary parent sessions, including empty marker values, still route.
      { expectedModel: "physical-capable" },
      { expectedModel: "physical-capable", child: "" },
    ]) {
      writeFileSync(violations, "");
      const childEnv = {
        ...env,
        BIFROST_NATIVE_FAUX_SCRATCH: mkdtempSync(join(scratch, "session-")),
        BIFROST_EXPECTED_MODEL: testCase.expectedModel,
      };
      // Keep obsolete run IDs out of this fixture so only the verified child
      // marker can affect routing; this is an isolation control, not a contract.
      delete childEnv.PI_SUBAGENT_RUN_ID;
      if (testCase.child === undefined) delete childEnv.PI_SUBAGENT_CHILD;
      else childEnv.PI_SUBAGENT_CHILD = testCase.child;
      const result = await runFauxFixtureChild({ child: CHILD, env: childEnv });
      t.diagnostic(result.stdout.split("\n").filter(line => line.includes('"reloadVerifierCalls"')).join("\n"));
      assertNoViolations(violations, "faux AgentSession made a blocked outbound attempt");
    }
    await assertVerifierFault(scratch, env, violations);
  } finally {
    restoreCredentials();
    await new Promise((resolve) => server.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});

async function assertVerifierFault(scratch, env, violations) {
  // The fault uses a private source copy and the same native Pi journey.
  const faultRoot = join(scratch, "rule-fault");
  cpSync(REPO_ROOT, faultRoot, { recursive: true, filter: (path) => !path.includes("/.git") && !path.includes("/node_modules") && !path.includes("/coverage") });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(faultRoot, "node_modules"));
  const hostPath = join(faultRoot, "classification-host.ts");
  const original = readFileSync(hostPath, "utf8");
  const mutant = 'import { compileRule } from "./modules/rules/compiled.ts";\n' +
    original.replace("const compiled = compileRules(deps.regexRules);", "const compiled = deps.regexRules.map(compileRule);");
  assert.notEqual(mutant.split("\n").slice(1).join("\n"), original, "fault must bypass host verification");
  writeFileSync(hostPath, mutant);
  const childEnv = { ...env, BIFROST_NATIVE_FAUX_SCRATCH: join(scratch, "fault-session"), BIFROST_EXPECTED_MODEL: "physical-capable" };
  delete childEnv.PI_SUBAGENT_CHILD;
  delete childEnv.PI_SUBAGENT_RUN_ID;
  writeFileSync(violations, "");
  const result = await runOwnedNode(["--test", "--experimental-strip-types", join(faultRoot, "tests", "fixtures", "native-faux-provider-child.mjs")], { cwd: faultRoot, env: childEnv });
  assert.notEqual(result.status, 0, "unchecked host rule must fail the native journey");
  assert.match(result.stdout + result.stderr, /unsafe first rule must not override verified later rule/, "fault must reach the dispatch assertion");
  assertNoViolations(violations, "fault must not use network");
  writeFileSync(hostPath, original);
  childEnv.BIFROST_NATIVE_FAUX_SCRATCH = join(scratch, "restored-session");
  writeFileSync(violations, "");
  await runFauxFixtureChild({ child: join(faultRoot, "tests", "fixtures", "native-faux-provider-child.mjs"), env: childEnv, cwd: faultRoot });
  assertNoViolations(violations, "restored host must not use network");
  console.log(JSON.stringify({ fault: "active-host", redExit: result.status, restored: "green", outboundViolations: 0 }));
}
