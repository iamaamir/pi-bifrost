import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-pi-compatibility.mjs", import.meta.url));
const family = ["ai", "coding-agent", "agent-core", "codemode", "mcp", "telemetry", "tui"];
const name = suffix => `@earendil-works/pi-${suffix}`;
function graph(version) {
  const names = family.map(name);
  if (version === "1.0.1") names.push("@earendil-works/chord");
  return names.map(name => ({ name, version, location: `node_modules/${name}` }));
}

function validate(inventory, version = "1.0.1") {
  const result = spawnSync(process.execPath, [script, version, "fixture-npm", "fixture-sha"], {
    input: JSON.stringify(inventory), encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return { status: result.status, receipt: JSON.parse(result.stdout) };
}

for (const version of ["1.0.1", "1.3.0", "1.4.0"]) {
  test(`coherent Pi ${version} inventory is accepted`, () => {
    const { status, receipt } = validate(graph(version), version);
    assert.equal(status, 0);
    assert.equal(receipt.valid, true);
    assert.equal(receipt.packages.length, graph(version).length);
    assert.deepEqual(receipt.errors, []);
    assert.equal(receipt.revision, "fixture-sha");
    assert.equal(receipt.npm, "fixture-npm");
  });
}

test("mixed nested codemode is rejected before behavioral tests", () => {
  const inventory = graph("1.0.1");
  inventory.push({ name: name("codemode"), version: "1.7.0",
    location: `node_modules/${name("coding-agent")}/node_modules/${name("codemode")}` });
  const { status, receipt } = validate(inventory);
  assert.equal(status, 1);
  assert.equal(receipt.valid, false);
  assert.match(receipt.errors.join("\n"), /pi-codemode@1\.7\.0.*expected 1\.0\.1/u);
});

test("missing root package is rejected even with a matching nested version", () => {
  const inventory = graph("1.0.1");
  const codemode = inventory.find(entry => entry.name === name("codemode"));
  codemode.location = `node_modules/${name("coding-agent")}/node_modules/${name("codemode")}`;
  const { status, receipt } = validate(inventory);
  assert.equal(status, 1);
  assert.deepEqual(receipt.errors, [`Missing root package: ${name("codemode")}`]);
});

test("mismatched direct package is rejected", () => {
  const inventory = graph("1.0.1");
  inventory.find(entry => entry.name === name("tui")).version = "1.4.0";
  const { status, receipt } = validate(inventory);
  assert.equal(status, 1);
  assert.match(receipt.errors.join("\n"), /pi-tui@1\.4\.0.*expected 1\.0\.1/u);
});

test("newer chord and its Pi dependencies are rejected for the minimum host", () => {
  const inventory = graph("1.0.1");
  inventory.find(entry => entry.name === "@earendil-works/chord").version = "1.7.0";
  inventory.push({ name: name("telemetry"), version: "1.7.0",
    location: `node_modules/@earendil-works/chord/node_modules/${name("telemetry")}` });
  inventory.push({ name: name("schema"), version: "1.7.0", location: `node_modules/${name("schema")}` });
  const { status, receipt } = validate(inventory);
  assert.equal(status, 1);
  assert.equal(receipt.errors.length, 3);
  assert.match(receipt.errors.join("\n"), /chord@1\.7\.0/u);
  assert.match(receipt.errors.join("\n"), /pi-telemetry@1\.7\.0/u);
  assert.match(receipt.errors.join("\n"), /pi-schema@1\.7\.0/u);
});

test("minimum host requires chord", () => {
  const { status, receipt } = validate(graph("1.0.1").filter(entry => entry.name !== "@earendil-works/chord"));
  assert.equal(status, 1);
  assert.deepEqual(receipt.errors, ["Missing root package: @earendil-works/chord"]);
});
