import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { processGroupExists } from "../scripts/acceptance/core.mjs";
import { FAMILY_PACKAGES, readPinnedVersion } from "../scripts/check-pi-version.mjs";
import { fixtureGitEnv } from "./fixtures/git-env.mjs";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const gateScripts = ["test", "typecheck", "build:router", "test:integration", "test:ui", "test:ui:reliability"];
// Real preflight validates the installed Pi family, so the fixture ships a
// coherent one at the project's own pin.
const PINNED_PI = readPinnedVersion(project);

async function until(predicate, message, boundMs = 10_000) {
  const deadline = Date.now() + boundMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(25);
  }
}

function fixture(mode) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bifrost-native-verifier-")));
  mkdirSync(join(root, "scripts", "acceptance"), { recursive: true });
  for (const file of ["verify-release.mjs", "resolve-test-binary.mjs", "check-pi-version.mjs", "acceptance/core.mjs"]) {
    copyFileSync(join(project, "scripts", file), join(root, "scripts", file));
  }
  for (const name of FAMILY_PACKAGES) {
    const directory = join(root, "node_modules", ...name.split("/"));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version: PINNED_PI }));
  }
  // Accelerate only the copied deadline; production retains its 20-minute bound.
  if (mode === "timeout") {
    const path = join(root, "scripts", "verify-release.mjs");
    writeFileSync(path, readFileSync(path, "utf8").replace("20 * 60 * 1000", "4000"));
  }
  // These gates use real npm/Pi, not Python UI. Unit-only CI need not install Pillow.
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "python3"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(root, ".gitignore"), "screenshots/\n");
  // Every declaration Pi supports must repeat the pin, so the fixture mirrors
  // the repository's dev and peer pins rather than dev-only.
  const piPins = Object.fromEntries(FAMILY_PACKAGES
    .filter((name) => ["pi-ai", "pi-coding-agent", "pi-tui"].some((suffix) => name === `@earendil-works/${suffix}`))
    .map((name) => [name, PINNED_PI]));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    scripts: Object.fromEntries(gateScripts.map((name) => [name, `node gate.cjs ${name}`])),
    devDependencies: piPins,
    peerDependencies: piPins,
    pi: { minPiVersion: PINNED_PI },
  }));
  writeFileSync(join(root, "gate.cjs"), `const fs = require("node:fs");
const http = require("node:http");
const { spawn } = require("node:child_process");
const gate = process.argv[2];
const active = gate === "typecheck" || gate === "test:integration" || gate === "test:ui";
const server = http.createServer((req, res) => res.end("owned"));
let pi;
// Independent lifetime contains intentionally broken cancellation in fault runs.
setTimeout(() => { pi?.kill("SIGKILL"); process.exit(9); }, 15_000).unref();
process.on("SIGTERM", () => {});
server.listen(0, "127.0.0.1", () => {
  const ready = () => fs.writeFileSync("screenshots/" + gate.replaceAll(":", "-") + ".json", JSON.stringify({ pid: process.pid, piPid: pi?.pid, port: server.address().port, inherited: process.env.BIFROST_NATIVE_VERIFIER_CANARY }));
  if (${JSON.stringify(mode)} === "failure") {
    ready();
    process.stderr.write("NATIVE_GATE_FAILURE_DIAGNOSTIC\\n");
    return server.close(() => process.exit(gate === "typecheck" ? 7 : 0));
  }
  if (!active) { ready(); return server.close(() => process.exit(0)); }
  const home = "screenshots/home-" + gate.replaceAll(":", "-");
  fs.mkdirSync(home + "/agent", { recursive: true });
  fs.writeFileSync("screenshots/" + gate.replaceAll(":", "-") + ".violations", "");
  pi = spawn(${JSON.stringify(join(project, "node_modules", ".bin", "pi"))}, ["--mode", "rpc", "--no-session"], {
    env: { ...process.env, HOME: process.cwd() + "/" + home, PI_CODING_AGENT_DIR: process.cwd() + "/" + home + "/agent", PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", NODE_OPTIONS: ${JSON.stringify("--require=" + join(project, "scripts", "test-outbound-guard.cjs"))}, BIFROST_TEST_DENY_ALL: "1", BIFROST_TEST_ALLOWED_ORIGIN: "", BIFROST_TEST_ALLOW_LOOPBACK: "", BIFROST_TEST_NETWORK_VIOLATIONS: process.cwd() + "/screenshots/" + gate.replaceAll(":", "-") + ".violations" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  pi.stdout.on("data", (chunk) => { if (chunk.toString().includes('"id":"native-ready"')) ready(); });
  pi.stderr.pipe(process.stderr);
  pi.stdin.write(JSON.stringify({ type: "get_state", id: "native-ready" }) + "\\n");
});
`);
  execFileSync("git", ["init", "-q"], { cwd: root, env: fixtureGitEnv() });
  execFileSync("git", ["add", "."], { cwd: root, env: fixtureGitEnv() });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "native fixture"], { cwd: root, env: fixtureGitEnv() });
  return root;
}

function manifest(root) {
  const path = join(root, "screenshots", "verification");
  return JSON.parse(readFileSync(join(path, readdirSync(path)[0], "result.json"), "utf8"));
}

function groupId(pid) {
  return Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
}

async function assertResourcesStopped(resources) {
  for (const { group, port } of resources) {
    assert.equal(processGroupExists(group), false, "owned npm process group must settle before verifier exit");
    await assert.rejects(fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) }), "owned HTTP listener must close");
  }
}

function assertFailureAdmission(result, mode) {
  for (const id of ["unit", "router-build"]) {
    const gate = result.gates.find((row) => row.id === id);
    assert.equal(gate.exitCode, null, "failed typecheck must block its dependent gates");
    assert.ok(gate.blocked);
    assert.equal(gate.logPath, undefined);
  }
  // Independent UI can finish before typecheck fails; its successor is
  // legitimate only if admitted before that failure. Timeout peers fail too.
  const reliability = result.gates.find(({ id }) => id === "pinned-pi-reliability-ui");
  if (mode === "timeout") {
    assert.equal(reliability.exitCode, null);
    assert.ok(reliability.blocked);
  } else {
    assert.ok(reliability.exitCode === 0 || (reliability.exitCode === null && reliability.blocked));
  }
}

for (const mode of ["SIGINT", "SIGTERM", "timeout", "failure"]) {
  test(`native npm default verifier: ${mode} settles resources and preserves foreign sentinel`, { skip: process.platform === "win32", timeout: 45_000 }, async () => {
    const root = fixture(mode);
    const sentinel = spawn(process.execPath, ["-e", "setTimeout(() => {}, 40000)"], { stdio: "ignore" });
    const sentinelClosed = once(sentinel, "close");
    const child = spawn(process.execPath, [join(root, "scripts", "verify-release.mjs")], {
      cwd: root,
      env: { ...fixtureGitEnv(), PATH: join(root, "bin") + delimiter + process.env.PATH, PI_BIN: join(project, "node_modules", ".bin", "pi"), AGENT_TUI_BIN: join(project, "node_modules", ".bin", "agent-tui"), BIFROST_NATIVE_VERIFIER_CANARY: "inherited" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    const resources = [];
    try {
      if (mode !== "failure") {
        const paths = ["typecheck", "test-integration", "test-ui"].map((id) => join(root, "screenshots", id + ".json"));
        await until(() => paths.every(existsSync), "all three real npm gates must start");
        for (const path of paths) {
          const resource = JSON.parse(readFileSync(path, "utf8"));
          resources.push({ ...resource, group: groupId(resource.pid) });
          assert.equal(resource.inherited, "inherited", "default executor must preserve inherited environment");
          assert.ok(resource.piPid > 0, "native Pi RPC readiness must precede cancellation");
          assert.equal(await (await fetch(`http://127.0.0.1:${resource.port}`)).text(), "owned");
        }
        if (mode.startsWith("SIG")) child.kill(mode);
      }
      await until(() => child.exitCode !== null, "native verifier must finish", 12_000);
      const [code, signal] = await closed;
      assert.equal(signal, null, Buffer.concat(output).toString());
      assert.equal(code, 1, Buffer.concat(output).toString());
      await assertResourcesStopped(resources);
      assert.equal(sentinel.exitCode, null, "foreign sentinel must survive");
      assert.equal(sentinel.signalCode, null, "foreign sentinel must not receive verifier signals");
      for (const name of readdirSync(join(root, "screenshots")).filter((name) => name.endsWith(".violations"))) {
        assert.equal(readFileSync(join(root, "screenshots", name), "utf8"), "", "native guard must record no outbound calls");
      }
      const result = manifest(root);
      assert.equal(result.exitCode, 1);
      assert.equal(result.gates.length, 7);
      const typecheck = result.gates.find(({ id }) => id === "typecheck");
      if (mode.startsWith("SIG")) {
        assert.match(result.error, new RegExp(mode));
        assert.deepEqual(readdirSync(join(root, "screenshots")).filter((name) => name.endsWith(".json")).sort(), ["test-integration.json", "test-ui.json", "typecheck.json"]);
      } else {
        assert.equal(typecheck.exitCode, mode === "timeout" ? 124 : 7);
        if (mode === "failure") assert.match(readFileSync(join(root, typecheck.logPath), "utf8"), /NATIVE_GATE_FAILURE_DIAGNOSTIC/);
        assertFailureAdmission(result, mode);
      }
    } finally {
      child.kill("SIGKILL");
      await closed;
      sentinel.kill("SIGTERM");
      await sentinelClosed;
      // Independent fixture deadline contains faults without signalling file-derived PIDs.
      await until(() => resources.every(({ group }) => !processGroupExists(group)), "fixture groups must expire", 18_000);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
