import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const agentTui = join(root, "node_modules/.bin/agent-tui");
const scenario = process.argv[2] ?? "observed";
const scratch = await mkdtemp(join(tmpdir(), "bifrost-physical-tui-"));
const home = join(scratch, "home"), agent = join(scratch, "agent"), work = join(scratch, "work");
let sessionId;
const env = { ...process.env, HOME: home, TERM: "xterm-256color", PI_CODING_AGENT_DIR: agent,
  PI_OFFLINE: "1", TYPESAFE_API_KEY: "fixture-only", BIFROST_PHYSICAL_TUI_SCRATCH: scratch,
  BIFROST_TEST_DENY_ALL: "1", BIFROST_TEST_NETWORK_VIOLATIONS: join(scratch, "violations"),
  NODE_OPTIONS: `--require=${join(root, "scripts/test-outbound-guard.cjs")}`,
  BIFROST_PHYSICAL_CASE: scenario,
  BIFROST_PHYSICAL_EARLY: ["consume", "transform"].includes(scenario) ? scenario : "",
  AGENT_TUI_SOCKET: join(scratch, "agent-tui.sock"), AGENT_TUI_SESSION_STORE: join(scratch, "sessions.jsonl"),
  AGENT_TUI_WS_STATE: join(scratch, "ws.json"), AGENT_TUI_UI_STATE: join(scratch, "ui.json"), AGENT_TUI_WS_DISABLED: "true" };
delete env.PI_SUBAGENT_CHILD;
delete env.PI_PACKAGE_DIR;
delete env.BIFROST_TEST_ALLOWED_ORIGIN;
delete env.BIFROST_TEST_ALLOW_LOOPBACK;
const run = async (args, options = {}) => exec(agentTui, ["--json", ...args], { env, timeout: 10_000, ...options });
const lines = async name => { try { return (await readFile(join(scratch, name), "utf8")).trim().split("\n"); } catch { return []; } };
const wait = async (check, label, timeout = 15_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await delay(25); }
  throw new Error(`${label}: ${JSON.stringify(await lines("generation"))}`);
};
const screen = async () => (JSON.parse((await run(["--session", sessionId, "screenshot"])).stdout).rendered ?? "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ");
const waitScreen = async (pattern, label) => wait(async () => pattern.test(await screen()), `${label}: ${(await screen()).slice(-1800)}`);
const assertNoticeOrder = (text, action) => {
  const noticeStart = text.lastIndexOf("Error: Bifrost");
  const notice = noticeStart >= 0 ? text.slice(noticeStart) : text;
  const generation = notice.indexOf("Generation did not start");
  const disclosure = notice.indexOf("Prior conversation context may have been sent to the classifier");
  const nextAction = action ? notice.indexOf(action) : disclosure;
  assert.ok(generation >= 0 && disclosure > generation && nextAction >= disclosure, `notice order invalid: ${notice}`);
};
const typeSubmit = async text => { await run(["--session", sessionId, "type", text]); await run(["--session", sessionId, "press", "Enter"]); };
let executionError;
const cleanupErrors = [];
try {
  await Promise.all([mkdir(home), mkdir(agent), mkdir(work)]);
  const config = { schemaVersion: 2, enabled: true, default: "general", models: { general: ["faux/capable"], quick: ["faux/other"] }, affinity: { mode: "off" }, classifier: { enabled: true, backend: "typesafe", fallback: "regex", criteria: { general: "ordinary task", quick: "short task" }, context: { enabled: true } }, reliability: { enabled: true }, cache: { enabled: true, path: join(scratch, "cache") } };
  if (scenario === "exact-model") config.rules = [{ pattern: "select exact model", model: "faux/other" }];
  if (scenario === "strict-no-route") { config.models.quick = []; config.tierPolicies = { quick: { fallbackTiers: [] } }; }
  await writeFile(join(agent, "bifrost.json"), JSON.stringify(config));
  await run(["daemon", "start"]);
  const pi = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  const { stdout } = await run(["run", "--cwd", work, "--cols", "110", "--rows", "30", "--env", `PI_CODING_AGENT_DIR=${agent}`, "--env", "PI_OFFLINE=1", "--env", "TERM=xterm-256color", "--", process.execPath, pi, "--offline", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp", "--model", "faux/capable", "-e", join(root, "tests/fixtures/physical-context-tui.mjs")]);
  sessionId = JSON.parse(stdout).session_id;
  const press = (...keys) => run(["--session", sessionId, "press", ...keys]);
  await wait(async () => (await lines("ready")).length > 0, "Pi not ready");
  for (const [prompt, count] of [["warmup physical context", 1], ["second physical exchange", 2], ["third physical exchange", 3]]) { await typeSubmit(prompt); await wait(async () => (await lines("generation")).length === count, `generation ${count} missing`); await delay(400); }
  assert.equal((await lines("cache")).length, 0, "context-eligible physical turns wrote prompt cache");
  if (scenario === "admission-reject") {
    await typeSubmit("reject physical admission");
    await wait(async () => (await lines("waiting-admission")).length > 0, "provider admission was not held after classification");
    assert.equal((await lines("classifier")).length, 4, "classifier did not receive contextual request");
    assert.equal((await lines("generation")).length, 3, "held admission reached generation");
    await writeFile(join(scratch, "release-admission"), "release");
    await waitScreen(/prior conversation\s+context may have been sent to the classifier/i, "provider admission rejection omitted contextual disclosure");
    const rejectionNotice = await screen();
    assertNoticeOrder(rejectionNotice, "Run /bifrost inspect");
    assert.match(rejectionNotice, /provider faux recovery admission was denied/i, "provider rejection reason missing");
    assert.equal((await lines("generation")).length, 3, "rejected provider admission reached generation");
    console.log("PASS: held provider-admission rejection discloses classifier context; generation did not start");
  } else if (scenario === "strict-no-route") {
    await typeSubmit("strict no route");
    await waitScreen(/prior conversation\s+context may have been sent to the classifier/i, "strict no-route omitted contextual disclosure");
    assertNoticeOrder(await screen(), "Resubmit after repair");
    assert.equal((await lines("classifier")).length, 4, "strict route request did not reach classifier");
    assert.equal((await lines("generation")).length, 3, "strict no-route request reached generation");
    console.log("PASS: strict no-route discloses classifier context; generation did not start");
  } else if (scenario === "exact-model") {
    const classifiers = (await lines("classifier")).length;
    await typeSubmit("select exact model"); await wait(async () => (await lines("generation")).length === 4, "exact-model rule did not generate");
    assert.equal((await lines("classifier")).length, classifiers); assert.deepEqual(await lines("switch"), ["faux/other"]);
    console.log("PASS: exact-model rule switched and generated without classifier context");
  } else {
    await typeSubmit("hold physical classifier"); await wait(async () => (await lines("waiting")).length > 0, "classifier not held");
    const states = await lines("states"); const state = JSON.parse(states.at(-1));
    assert.equal(state.prompt, "hold physical classifier");
    assert.deepEqual(state.previous_exchanges, [{ user: "second physical exchange", assistant: "fixture response" }, { user: "third physical exchange", assistant: "fixture response" }]);
    let escapeAlreadySent = false;
    if (!env.BIFROST_PHYSICAL_EARLY && scenario !== "empty") {
      await run(["--session", sessionId, "type", "x"]); await wait(async () => (await lines("nonmatching")).length > 0, "nonmatching key not delivered");
      await run(["--session", sessionId, "type", "\u001b[27;1:3u"]);
      await wait(async () => (await lines("release-key")).length > 0, "release key not delivered");
      await run(["--session", sessionId, "type", "\u001b[200~\u001b\u001b[201~"]);
      await wait(async () => (await lines("paste")).length > 0, "paste not delivered");
      assert.equal((await lines("escape")).length, 0, "nonpress input cancelled preflight");
      await run(["--session", sessionId, "type", "d"]); await press("Escape"); escapeAlreadySent = true;
      await wait(async () => (await lines("dialog-closed")).length > 0, "dialog did not close");
    }
    if (!escapeAlreadySent) await press("Escape");
    if (env.BIFROST_PHYSICAL_EARLY) {
      await wait(async () => (await lines("escape")).length === 1, "earlier listener did not receive Escape"); await delay(100); await writeFile(join(scratch, "release"), "release");
      await wait(async () => (await lines("generation")).length === 4, "hidden Escape incorrectly cancelled");
      assert.deepEqual(await lines("switch"), []); console.log(`PASS: earlier listener ${env.BIFROST_PHYSICAL_EARLY} hides Escape from Bifrost`);
    } else {
      await wait(async () => (await lines("escape")).length === 1, "Escape not observed");
      await waitScreen(/prior conversation\s+context may have been sent to the classifier/i, "Escape cancellation omitted contextual disclosure");
      assertNoticeOrder(await screen(), "Resubmit");
      assert.equal((await lines("classifier")).length, 4, "classifier did not receive contextual request");
      assert.equal((await lines("generation")).length, 3, "cancelled user turn reached generation");
      await writeFile(join(scratch, "release"), "release"); await delay(400);
      assert.equal((await lines("generation")).length, 3); assert.deepEqual(await lines("switch"), []);
      if (scenario === "empty") {
        await press("Enter"); await wait(async () => (await lines("generation")).length === 4, "unchanged editor did not restore original prompt");
        assert.equal((await lines("classifier")).at(-1), "hold physical classifier"); console.log("PASS: Escape restores original prompt when editor stayed empty");
      } else {
        await press("Ctrl+U"); await typeSubmit("hold physical admission"); await wait(async () => (await lines("waiting-admission")).length > 0, "outer admission not held");
        if (scenario === "draft") await run(["--session", sessionId, "type", "newer draft"]);
        await press("Escape"); await wait(async () => (await lines("escape")).length === 2, "admission Escape not observed");
        await writeFile(join(scratch, "release-admission"), "release");
        await waitScreen(/routing became stale|contextual routing became stale/, "admission cancellation not handled");
        assertNoticeOrder(await screen());
        assert.equal((await lines("generation")).length, 3); assert.deepEqual(await lines("switch"), []);
        if (scenario === "draft") { await press("Enter"); await wait(async () => (await lines("generation")).length === 4, "new editor draft was overwritten"); assert.equal((await lines("classifier")).at(-1), "newer draft"); console.log("PASS: Escape preserves newer editor draft"); }
        else {
          await press("Ctrl+U"); await typeSubmit("choose different model");
          await waitScreen(/Open model\s+selector action/, "different-model decision missing");
          assert.match(await screen(), /prior conversation\s+context may have been sent to the classifier/i, "different-model notice omitted history disclosure");
          assert.match(await screen(), /pins Bifrost; run \/bifrost unpin to resume routing/, "different-model notice omitted pin recovery");
          assert.match(await screen(), /app\.model\.select[\s\S]*Ctrl\+L by default/, "different-model notice omitted Pi action and default keymap");
          assert.equal((await lines("generation")).length, 3); assert.deepEqual(await lines("switch"), []);
          assert.equal((await lines("cache")).length, 0); console.log("PASS: real Pi TUI Escape handled held classifier and outer admission; no late generation or setModel");
        }
      }
    }
  }
  assert.equal((await lines("violations")).join(""), "", "outbound network violation");
} catch (error) {
  executionError = error;
} finally {
  if (sessionId) await run(["--session", sessionId, "kill", "--yes"]).catch(error => cleanupErrors.push(error));
  await run(["sessions", "cleanup", "--all", "--yes"]).catch(error => cleanupErrors.push(error));
  await run(["daemon", "stop", "--force", "--yes"]).catch(error => cleanupErrors.push(error));
  if (!cleanupErrors.length) await rm(scratch, { recursive: true, force: true });
}
if (cleanupErrors.length) throw new AggregateError(executionError ? [executionError, ...cleanupErrors] : cleanupErrors, `agent-tui cleanup failed; retained ${scratch}`);
if (executionError) throw executionError;
