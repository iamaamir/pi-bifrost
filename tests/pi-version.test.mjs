import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DIRECT_PACKAGES, FAMILY_PACKAGES, readPinnedVersion } from "../scripts/check-pi-version.mjs";
import { preflight } from "../scripts/verify-release.mjs";

const script = fileURLToPath(new URL("../scripts/check-pi-version.mjs", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
const version = readPinnedVersion(root);

function graph(pinned = version) {
  return FAMILY_PACKAGES.map((name) => ({ name, version: pinned, location: `node_modules/${name}` }));
}

function pins(value = version) {
  return Object.fromEntries(DIRECT_PACKAGES.map((name) => [name, value]));
}

/** A complete, valid declaration manifest that each red control mutates. */
function fixture(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bifrost-pi-version-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    devDependencies: pins(),
    peerDependencies: pins(),
    pi: { minPiVersion: version },
    ...overrides,
  }));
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

/** Run the CLI against a mutated declaration manifest and expect a refusal. */
function rejects(overrides, pattern) {
  const dir = fixture(overrides);
  try {
    const result = spawnSync(process.execPath, [script, dir], { input: "[]", encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 1, `${JSON.stringify(overrides)}: ${result.stderr}`);
    assert.match(result.stderr, pattern);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the repository pin is one exact version shared by every declaration", () => {
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  assert.equal(readPinnedVersion(root), version);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const name of DIRECT_PACKAGES) {
    assert.equal(manifest.devDependencies[name], version, `${name} devDependency`);
    assert.equal(manifest.peerDependencies[name], version, `${name} peerDependency`);
  }
  assert.equal(manifest.pi.minPiVersion, version);
});

test("current installation pages name the exact supported host", () => {
  for (const path of ["docs/index.html", "docs/llms.txt"]) {
    const text = readFileSync(join(root, path), "utf8");
    const versions = [...text.matchAll(/\bPi (\d+\.\d+\.\d+)( or newer)?/gu)];
    assert.ok(versions.length > 0, `${path} must state the supported host`);
    for (const match of versions) {
      assert.equal(match[1], version, `${path} must match the pin`);
      assert.equal(match[2], undefined, `${path} must not promise newer hosts`);
    }
  }
});

test("a complete declaration manifest is accepted", () => {
  const dir = fixture();
  try {
    assert.equal(readPinnedVersion(dir), version);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("a floating, absent or divergent devDependency pin is rejected", () => {
  rejects({ devDependencies: { ...pins(), "@earendil-works/pi-ai": "^" + version } }, /devDependencies @earendil-works\/pi-ai must be an exact version/u);
  const absent = pins();
  delete absent["@earendil-works/pi-coding-agent"];
  rejects({ devDependencies: absent }, /devDependencies @earendil-works\/pi-coding-agent must be an exact version, got null/u);
  rejects({ devDependencies: { ...pins(), "@earendil-works/pi-ai": "1.0.1" } }, /disagree on the pinned version/u);
});

test("an absent, floating or divergent peerDependency pin is rejected", () => {
  const absent = pins();
  delete absent["@earendil-works/pi-tui"];
  rejects({ peerDependencies: absent }, /peerDependencies @earendil-works\/pi-tui must be an exact version, got null/u);
  rejects({ peerDependencies: { ...pins(), "@earendil-works/pi-coding-agent": "~" + version } }, /peerDependencies @earendil-works\/pi-coding-agent must be an exact version/u);
  rejects({ peerDependencies: { ...pins(), "@earendil-works/pi-ai": "1.8.0" } }, /disagree on the pinned version/u);
});

test("an absent, invalid or divergent minimum is rejected", () => {
  rejects({ pi: {} }, /pi\.minPiVersion must be an exact version, got null/u);
  rejects({ pi: { minPiVersion: 1.9 } }, /pi\.minPiVersion must be an exact version, got 1\.9/u);
  rejects({ pi: { minPiVersion: ">=" + version } }, /pi\.minPiVersion must be an exact version/u);
  rejects({ pi: { minPiVersion: "1.9.1" } }, /pi\.minPiVersion 1\.9\.1 does not match the pinned host/u);
});

test("the release preflight refuses a malformed declaration before it checks any binary", () => {
  const absent = pins();
  delete absent["@earendil-works/pi-ai"];
  const dir = fixture({ peerDependencies: absent });
  try {
    assert.throws(() => preflight(dir), (error) => {
      assert.match(error.message, /peerDependencies @earendil-works\/pi-ai must be an exact version/u);
      assert.doesNotMatch(error.message, /agent-tui|PI_BIN|Pi .* is required|Pillow/u);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
