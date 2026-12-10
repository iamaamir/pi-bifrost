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
    await assertVerifierFault(scratch, env, violations, t);
  } finally {
    restoreCredentials();
    await new Promise((resolve) => server.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});

async function assertVerifierFault(scratch, env, violations, t) {
  // The fault uses a private source copy and the same native Pi journey.
  const faultRoot = join(scratch, "rule-fault");
  cpSync(REPO_ROOT, faultRoot, { recursive: true, filter: (path) => !path.includes("/.git") && !path.includes("/node_modules") && !path.includes("/coverage") });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(faultRoot, "node_modules"));
  const hostPath = join(faultRoot, "classification-host.ts");
  const original = readFileSync(hostPath, "utf8");
  const mutant = 'import { compileRule } from "./modules/rules/compiled.ts";\n' +
    original.replace("const compiled = compileRules(deps.regexRules, report);", "const compiled = deps.regexRules.map(compileRule);");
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
  t.diagnostic(JSON.stringify({ fault: "active-host", redExit: result.status, restored: "green", outboundViolations: 0 }));
  await assertCandidateFaults(faultRoot, env, violations, t);
}

async function assertCandidateFaults(root, env, violations, t) {
  const target = join(root, "config-agent.ts");
  const pristine = readFileSync(target, "utf8");
  const args = ["--test", "--experimental-strip-types",
    "--test-name-pattern=AX527 candidate rules use verified preview and real probe targets",
    join(root, "tests", "integration", "config-agent-acceptance.test.mjs")];
  const run = () => runOwnedNode(args, { cwd: root, env });
  const initial = await run();
  assert.equal(initial.status, 0, initial.stdout + initial.stderr);
  const faults = [
    { name: "candidate-probe", anchor: "for (const rule of compileRules(policy.rules, policy.report))", replacement: "for (const rule of policy.rules)", red: "AX527 rejected target must receive zero real probes" },
    { name: "candidate-preview", anchor: "}, {}, (rules) => compileRules(rules, policy.report));", replacement: "}, {}, (rules) => rules.map(compileRule));", prefix: 'import { compileRule } from "./modules/rules/compiled.ts";\n', red: "AX527 candidate preview must select the verified later rule" },
  ];
  for (const fault of faults) await assertCandidateFault({ target, pristine, run, fault, violations, t });
}

async function assertCandidateFault({ target, pristine, run, fault, violations, t }) {
  assert.equal(pristine.split(fault.anchor).length, 2, fault.name);
  const mutated = (fault.prefix ?? "") + pristine.replace(fault.anchor, fault.replacement);
  writeFileSync(violations, "");
  try {
    writeFileSync(target, mutated);
    const red = await run();
    assert.equal(red.deadlineExceeded, false, red.stderr);
    assert.notEqual(red.status, 0, fault.name);
    assert.match(red.stdout + red.stderr, /AssertionError/, "fault must reach an assertion");
    assert.ok((red.stdout + red.stderr).includes(fault.red), red.stdout + red.stderr);
    assertNoViolations(violations, fault.name);
    t.diagnostic(JSON.stringify({ fault: fault.name, redExit: red.status, assertion: fault.red }));
  } finally {
    writeFileSync(target, pristine);
  }
  const restored = await run();
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.equal(readFileSync(target, "utf8"), pristine);
  assertNoViolations(violations, fault.name);
  t.diagnostic(JSON.stringify({ fault: fault.name, restoredExit: restored.status, output: restored.stdout }));
}
