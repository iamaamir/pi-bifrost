import { readFileSync, writeFileSync, mkdirSync, realpathSync, lstatSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { replaceOnce, schedule, classify, lineFindings } from "./core.mjs";

const corpus = JSON.parse(readFileSync(new URL("./corpus.json", import.meta.url), "utf8"));
const digest = text => createHash("sha256").update(text).digest("hex");
const [mode, rootArg, outputArg] = process.argv.slice(2);
const git = (root, args) => execFileSync("git", args, {
  cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
});
if (mode === "selftest") {
  assert.throws(() => replaceOnce("aa", "a", "b"), /ambiguous/);
  assert.throws(() => replaceOnce("a", "z", "b"), /absent/);
  assert.equal(replaceOnce("abc", "b", "B"), "aBc");
  const rows = schedule(corpus.tasks, ["M1", "M2"], 3);
  assert.equal(rows.length, 234);
  assert.equal(rows.filter(row => row.partition === "holdout").length, 162);
  assert.equal(new Set(rows.map(row =>
    [row.task, row.model, row.rep, row.arm].join(":"))).size, rows.length);
  for (const test of corpus.tasks.find(task => task.id === "Q13").cases) {
    assert.deepEqual(lineFindings(test.text).map(x => x.kind), test.expected, test.id);
  }
  assert.equal(classify("FAIL", "PASS"), "miss");
  assert.equal(classify("PASS", "FAIL"), "falsePositive");
  assert.equal(classify("PASS", "PASS"), "acceptedValid");
  assert.equal(classify("FAIL", "FAIL"), "detected");
  for (const state of ["UNKNOWN", "BLOCKED"]) {
    assert.equal(classify(state, "PASS"), "unqualified");
    assert.equal(classify("PASS", state), "unqualified");
  }
  console.log(JSON.stringify({ mode, rows: rows.length, formatCases: 13, status: "PASS" }));
} else if (mode === "prepare") {
  // Read immutable source objects only; never modify the product checkout.
  if (!rootArg || !outputArg) throw Error("prepare requires repo and new output directory");
  const root = resolve(rootArg);
  const output = resolve(outputArg);
  if (output === root || output.startsWith(root + "/")) {
    throw Error("output must be outside product checkout");
  }
  mkdirSync(output, { recursive: false });
  const records = [];
  for (const task of corpus.tasks) {
    const dir = join(output, task.id);
    mkdirSync(dir);
    if (task.id === "Q13") {
      for (const test of task.cases) {
        writeFileSync(join(dir, test.id + ".ts"), test.text, { flag: "wx" });
      }
      for (const variant of ["reference", "fault"]) {
        writeFileSync(join(dir, variant + ".ts"), task[variant], { flag: "wx" });
        records.push({ id: task.id, variant, digest: digest(task[variant]) });
      }
      continue;
    }
    const object = corpus.base + ":" + task.path;
    assert.equal(git(root, ["rev-parse", object]).trim(), task.sourceBlob);
    const source = git(root, ["show", object]);
    for (const variant of ["reference", "fault"]) {
      const changed = replaceOnce(source, task.anchor, task[variant]);
      const offset = source.indexOf(task.anchor);
      assert.equal(changed.slice(0, offset) + task.anchor +
        changed.slice(offset + task[variant].length), source);
      // Whole-file source patch payload, with strict original and replacement digests.
      writeFileSync(join(dir, variant + ".json"), JSON.stringify({
        path: task.path, originalSha256: digest(source),
        replacementSha256: digest(changed), replacement: changed,
      }), { flag: "wx" });
      records.push({ id: task.id, variant, path: task.path,
        source: digest(source), digest: digest(changed) });
    }
  }
  writeFileSync(join(output, "manifest.json"), JSON.stringify({
    base: corpus.base, records, status: "PREPARED_NOT_QUALIFIED",
  }, null, 2), { flag: "wx" });
  console.log(JSON.stringify({ mode, records: records.length, status: "PREPARED" }));
} else if (mode === "apply") {
  // Apply exactly one prepared variant to a clean, detached scratch worktree.
  if (!rootArg || !outputArg) throw Error("apply requires scratch root and payload JSON");
  const root = realpathSync(rootArg);
  if (git(root, ["rev-parse", "--show-toplevel"]).trim() !== root ||
      git(root, ["rev-parse", "HEAD"]).trim() !== corpus.base ||
      git(root, ["status", "--porcelain"]).trim() !== "") {
    throw Error("scratch worktree must be clean at the recorded base");
  }
  if (git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() !== "HEAD") {
    throw Error("use a detached disposable worktree, never a branch");
  }
  const payload = JSON.parse(readFileSync(outputArg, "utf8"));
  const path = join(root, payload.path);
  if (!corpus.tasks.some(task => task.path === payload.path && task.id !== "Q13") ||
      !lstatSync(path).isFile() || realpathSync(path) !== path) {
    throw Error("unexpected or non-regular target");
  }
  const source = readFileSync(path, "utf8");
  const permitted = corpus.tasks.filter(task => task.path === payload.path)
    .some(task => ["reference", "fault"].some(variant =>
      replaceOnce(source, task.anchor, task[variant]) === payload.replacement));
  if (!permitted || digest(source) !== payload.originalSha256 ||
      digest(payload.replacement) !== payload.replacementSha256) {
    throw Error("payload is not an exact corpus variant");
  }
  writeFileSync(path, payload.replacement);
  assert.equal(digest(readFileSync(path, "utf8")), payload.replacementSha256);
  console.log(JSON.stringify({ mode, path: payload.path,
    digest: payload.replacementSha256, status: "APPLIED_NOT_QUALIFIED" }));
} else if (mode === "score") {
  // Score external custodian-owned records; never infer a pass from missing evidence.
  if (!rootArg) throw Error("score requires JSON records");
  const records = JSON.parse(readFileSync(rootArg, "utf8"));
  if (!Array.isArray(records)) throw Error("expected records array");
  const counts = {};
  const keys = new Set();
  for (const record of records) {
    const { id, variant, arm, oracle, gate, evidence } = record;
    if (!corpus.tasks.some(task => task.id === id) ||
        !["reference", "fault"].includes(variant) || !["A", "B", "C"].includes(arm) ||
        typeof evidence !== "string" || evidence.length === 0) {
      throw Error("invalid or unbound record");
    }
    const key = [id, variant, arm].join(":");
    if (keys.has(key)) throw Error("duplicate record " + key);
    keys.add(key);
    const result = classify(oracle, gate);
    const group = counts[arm] ??= {};
    group[result] = (group[result] ?? 0) + 1;
  }
  console.log(JSON.stringify({
    counts, records: records.length, status: "DESCRIPTIVE_ONLY",
    limitation: "Not qualification: independent provenance and completeness required",
  }, null, 2));
} else {
  throw Error("Use selftest | prepare <repo> <new-output-dir> | apply <scratch> <payload> | score <records.json>");
}
