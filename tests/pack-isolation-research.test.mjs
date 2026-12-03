import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

const root = realpathSync(process.cwd());
const execute = promisify(execFile);
const worker = `
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [root, output, lockModule, mode] = process.argv.slice(1);
const entered = Date.now();
let release;
if (mode === "locked") {
  const { acquirePackLock } = await import(lockModule);
  release = acquirePackLock(root, { timeoutMs: 120000 });
}
const admitted = Date.now();
let record;
try {
  const packed = JSON.parse(execFileSync("npm", [
    "pack", "--json", "--offline", "--cache", join(output, "cache"),
    "--pack-destination", output,
  ], { cwd: root, encoding: "utf8", timeout: 90000, maxBuffer: 4 * 1024 * 1024 }))[0];
  if (!existsSync(join(root, "dist/router/router.js"))) throw new Error("real prepack did not compile JS");
  if (!existsSync(join(root, "dist/router/router.d.ts"))) throw new Error("real prepack did not compile declarations");
  record = {
    entered, admitted, packedAt: Date.now(),
    digest: createHash("sha256").update(readFileSync(join(output, packed.filename))).digest("hex"),
    files: packed.files.map(({path, size, mode}) => ({path, size, mode})).sort((a,b) => a.path.localeCompare(b.path)),
  };
} finally {
  release?.();
}
console.log(JSON.stringify({ ...record, released: Date.now() }));
`;

function stage(destination, tracked) {
  const start = performance.now();
  mkdirSync(destination);
  for (const file of tracked) {
    assert.ok(!file.startsWith("dist/") && !file.startsWith("node_modules/"), "never copy mutable output or dependencies");
    const from = join(root, file);
    const to = join(destination, file);
    assert.ok(lstatSync(from).isFile(), "research fixture expects ordinary tracked files");
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
  symlinkSync(join(root, "node_modules"), join(destination, "node_modules"), "dir");
  assert.equal(existsSync(join(destination, "dist/router")), false);
  return performance.now() - start;
}

test("research #391: private pack roots preserve exact archive bytes without shared lock", { timeout: 240000 }, async () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "bifrost-pack-isolation-")));
  let verified = false;
  try {
    const tracked = execFileSync("git", ["ls-files", "-z", "--cached"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
    const shared = join(temp, "shared");
    const first = join(temp, "private-a");
    const second = join(temp, "private-b");
    const violation = join(temp, "network.log");
    writeFileSync(violation, "");
    const env = { ...process.env, NODE_OPTIONS: "--require=" + join(root, "scripts/test-outbound-guard.cjs"),
      BIFROST_TEST_NETWORK_VIOLATIONS: violation, BIFROST_TEST_DENY_ALL: "1" };
    delete env.BIFROST_TEST_ALLOW_LOOPBACK;
    delete env.BIFROST_TEST_ALLOWED_ORIGIN;
    const lockModule = pathToFileURL(join(root, "tests/fixtures/pack-lock.mjs")).href;
    const sharedCopyMs = stage(shared, tracked);
    async function pack(cwd, name, mode) {
      const output = join(temp, name);
      mkdirSync(output);
      const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", worker, cwd, output, lockModule, mode],
        { cwd: root, env, timeout: 140000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout.trim());
    }
    async function pair(a, b) {
      const started = performance.now();
      const results = await Promise.allSettled([a(), b()]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      return { elapsedMs: performance.now() - started, values: results.map(result => result.value) };
    }
    const baseline = await pair(() => pack(shared, "locked-a", "locked"), () => pack(shared, "locked-b", "locked"));
    const marker = join(shared, "dist/router", "isolation-marker");
    writeFileSync(marker, "must survive independent builds");
    const copyStart = performance.now();
    const privateCopyMs = [stage(first, tracked), stage(second, tracked)];
    const stagingMs = performance.now() - copyStart;
    const isolated = await pair(() => pack(first, "isolated-a", "private"), () => pack(second, "isolated-b", "private"));
    assert.equal(readFileSync(marker, "utf8"), "must survive independent builds");
    const [reference, ...others] = [...baseline.values, ...isolated.values];
    for (const value of others) {
      assert.deepEqual(value.files, reference.files, "archive inventory must match");
      assert.equal(value.digest, reference.digest, "actual tarball bytes must match");
    }
    assert.ok(reference.files.some(file => file.path === "dist/router/router.js"));
    assert.ok(reference.files.some(file => file.path === "dist/router/router.d.ts"));
    const [a, b] = baseline.values.toSorted((x,y) => x.admitted-y.admitted);
    assert.ok(b.admitted >= a.packedAt, "actual shared pack intervals must not overlap");
    const overlapMs = Math.min(...isolated.values.map(x => x.packedAt)) - Math.max(...isolated.values.map(x => x.admitted));
    assert.ok(overlapMs > 0, "private pack command intervals must overlap");
    assert.equal(readFileSync(violation, "utf8"), "", "no outbound network attempts");
    const timings = ({values, elapsedMs}) => ({elapsedMs, workers: values.map(x => ({
      waitMs: x.admitted - x.entered, packMs: x.packedAt - x.admitted, holdMs: x.released - x.admitted,
    }))});
    const receipt = { revision: execFileSync("git", ["rev-parse","HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      trackedFiles: tracked.length, sharedCopyMs, privateCopyMs, stagingMs, overlapMs,
      baseline: timings(baseline), isolated: timings(isolated), isolatedTotalMs: isolated.elapsedMs + stagingMs,
      archiveDigest: reference.digest, archiveFiles: reference.files.length, networkViolations: 0,
      scope: "two real npm packs; baseline locks only pack, not entire unit consumer suite; disposable tracked-file copies; not full verification timing" };
    if (process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR) {
      writeFileSync(join(process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR, "pack-isolation-research.json"), JSON.stringify(receipt, null, 2));
    }
    console.log(JSON.stringify(receipt));
    verified = true;
  } finally {
    if (verified) rmSync(temp, { recursive: true, force: true });
    else console.error("Research scratch retained after uncertain failure:", temp);
  }
});
