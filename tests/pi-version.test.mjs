import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FAMILY_PACKAGES, readPinnedVersion } from "../scripts/check-pi-version.mjs";

const script = fileURLToPath(new URL("../scripts/check-pi-version.mjs", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
const version = readPinnedVersion(root);

function graph(pinned = version) {
  return FAMILY_PACKAGES.map((name) => ({ name, version: pinned, location: `node_modules/${name}` }));
}

function fixture(pins) {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-pi-version-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: pins }));
  return dir;
}

function validate(inventory, pinnedRoot = root) {
  const result = spawnSync(process.execPath, [script, pinnedRoot, "fixture-npm", "fixture-sha"], {
    input: JSON.stringify(inventory), encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return { status: result.status, receipt: JSON.parse(result.stdout) };
}

test("the repository pin is one exact version shared by every direct dependency", () => {
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  assert.equal(readPinnedVersion(root), version);
});

test("coherent installed family is accepted", () => {
  const { status, receipt } = validate(graph());
  assert.equal(status, 0);
  assert.equal(receipt.valid, true);
  assert.equal(receipt.expected, version);
  assert.equal(receipt.packages.length, FAMILY_PACKAGES.length);
  assert.deepEqual(receipt.errors, []);
  assert.equal(receipt.revision, "fixture-sha");
  assert.equal(receipt.npm, "fixture-npm");
});

test("mixed nested package is rejected before behavioral tests", () => {
  const inventory = graph();
  inventory.push({ name: "@earendil-works/pi-codemode", version: "1.7.0",
    location: "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-codemode" });
  const { status, receipt } = validate(inventory);
  assert.equal(status, 1);
  assert.equal(receipt.valid, false);
  assert.match(receipt.errors.join("\n"), /pi-codemode@1\.7\.0.*expected/u);
});

test("missing root package is rejected even with a matching nested version", () => {
  const inventory = graph();
  inventory.find((entry) => entry.name === "@earendil-works/pi-schema").location =
    "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-schema";
  const { status, receipt } = validate(inventory);
  assert.equal(status, 1);
  assert.deepEqual(receipt.errors, ["Missing root package: @earendil-works/pi-schema"]);
});

test("mismatched direct package is rejected", () => {
  const inventory = graph();
  inventory.find((entry) => entry.name === "@earendil-works/pi-tui").version = "1.4.0";
  const { status, receipt } = validate(inventory);
  assert.equal(status, 1);
  assert.match(receipt.errors.join("\n"), /pi-tui@1\.4\.0.*expected/u);
});

test("a floating or absent dependency pin is rejected", () => {
  const floating = fixture({ "@earendil-works/pi-ai": "^" + version, "@earendil-works/pi-coding-agent": version, "@earendil-works/pi-tui": version });
  const absent = fixture({ "@earendil-works/pi-coding-agent": version, "@earendil-works/pi-tui": version });
  const divergent = fixture({ "@earendil-works/pi-ai": "1.0.1", "@earendil-works/pi-coding-agent": version, "@earendil-works/pi-tui": version });
  try {
    for (const [dir, pattern] of [[floating, /must be an exact version/u], [absent, /must be an exact version/u], [divergent, /disagree on the pinned version/u]]) {
      const result = spawnSync(process.execPath, [script, dir], { input: "[]", encoding: "utf8", timeout: 10_000 });
      assert.equal(result.status, 1, `${dir}: ${result.stderr}`);
      assert.match(result.stderr, pattern);
    }
  } finally {
    for (const dir of [floating, absent, divergent]) rmSync(dir, { recursive: true, force: true });
  }
});
