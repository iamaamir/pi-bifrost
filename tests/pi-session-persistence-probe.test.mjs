import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const marker = "bifrost-179-persistence-probe";
const hasMarker = (session) =>
  session.getEntries().some((entry) => entry.type === "custom" && entry.customType === marker);

test("O2 native Pi persistence: successful marker survives branch and fresh-process reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-179-"));
  try {
    const session = SessionManager.create(dir, dir);
    const root = session.appendMessage({ role: "user", content: "probe", timestamp: 1 });
    const file = session.getSessionFile();
    assert.ok(file);
    session.appendCustomEntry(marker, { revoked: true });
    session.branch(root);
    session.appendCustomEntry("alternate-branch");
    assert.equal(session.getBranch().some((entry) => entry.type === "custom" && entry.customType === marker), false);
    assert.equal(hasMarker(session), true);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { SessionManager } from "@earendil-works/pi-coding-agent";
      const session = SessionManager.open(process.argv[1]);
      assert.equal(session.getEntries().some(e => e.type === "custom" && e.customType === process.argv[2]), true);
      assert.equal(session.getBranch().some(e => e.type === "custom" && e.customType === process.argv[2]), false);
      console.log("O2 success: all-entry recovery across branch and process");
    `, file, marker], { encoding: "utf8", timeout: 15000 });
    assert.equal(child.status, 0, child.stderr);
    console.log(child.stdout.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("O2 native Pi persistence: failed marker append plus process death leaves no evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-179-"));
  try {
    const session = SessionManager.create(dir, dir);
    session.appendMessage({ role: "user", content: "probe", timestamp: 1 });
    const file = session.getSessionFile();
    assert.ok(file);
    const before = readFileSync(file);
    const backup = join(dir, "original.jsonl.backup");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { mkdirSync, renameSync, writeSync } from "node:fs";
      import { SessionManager } from "@earendil-works/pi-coding-agent";
      const [file, backup, marker] = process.argv.slice(1);
      const session = SessionManager.open(file);
      renameSync(file, backup);
      mkdirSync(file);
      assert.throws(() => session.appendCustomEntry(marker, { revoked: true }), { code: "EISDIR" });
      assert.equal(session.getEntries().some(e => e.type === "custom" && e.customType === marker), false);
      writeSync(1, "O2 injected EISDIR; marker absent in memory\\n");
      process.kill(process.pid, "SIGKILL");
    `, file, backup, marker], { encoding: "utf8", timeout: 15000 });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.match(child.stdout, /injected EISDIR; marker absent/);
    rmSync(file, { recursive: true, force: true });
    renameSync(backup, file);
    assert.deepEqual(readFileSync(file), before);
    assert.equal(hasMarker(SessionManager.open(file)), false);
    console.log("O2 counterexample: failed append and process death preserve identical session bytes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("O2 native Pi persistence: setup-only marker does not create a session file", () => {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-179-"));
  try {
    const session = SessionManager.create(dir, dir);
    const file = session.getSessionFile();
    assert.ok(file);
    session.appendCustomEntry(marker, { revoked: true });
    assert.equal(hasMarker(session), true);
    assert.equal(existsSync(file), false);
    session.appendMessage({ role: "user", content: "probe", timestamp: 1 });
    assert.equal(hasMarker(SessionManager.open(file)), true);
    console.log("O2 setup-only marker is initially memory-only");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("O2 native Pi persistence: malformed marker is invisible to parsed entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-179-"));
  try {
    const session = SessionManager.create(dir, dir);
    session.appendMessage({ role: "user", content: "probe", timestamp: 1 });
    const file = session.getSessionFile();
    assert.ok(file);
    appendFileSync(file, JSON.stringify({ type: "custom", customType: marker }).slice(0, -1));
    assert.equal(hasMarker(SessionManager.open(file)), false);
    assert.match(readFileSync(file, "utf8"), /bifrost-179-persistence-probe/);
    console.log("O2 malformed marker: raw bytes present, parsed marker absent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
