#!/usr/bin/env node
/**
 * Installed Pi-family coherence for the one pinned host version.
 *
 * Bifrost supports exactly one Pi release. `package.json` holds the pin; this
 * module reads it, so the expected version is never repeated in CI or tests.
 * The three direct packages must declare that exact pin in both devDependencies
 * and peerDependencies, and `pi.minPiVersion` must repeat it: a floor alone
 * cannot express "this exact version only". It then reads an `npm query '*'
 * --json` inventory and fails when a required package is missing from the root
 * install or when any Pi-family package, including a nested copy, does not
 * match the pin.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PREFIX = "@earendil-works/pi-";
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u;
/** Packages the extension imports directly, so all three carry the pin. */
export const DIRECT_PACKAGES = ["ai", "coding-agent", "tui"].map((name) => PREFIX + name);
/** Every package that must resolve to the pin, including transitive ones. */
export const FAMILY_PACKAGES = [
  "agent-core", "ai", "codemode", "coding-agent", "mcp", "schema", "telemetry", "tui",
].map((name) => PREFIX + name);

/** Manifest fields that must each declare the single pinned host version. */
const PIN_FIELDS = ["devDependencies", "peerDependencies"];

/** Read one exact declaration or fail with the offending field. */
function exactPin(manifest, field, name) {
  const pin = manifest[field]?.[name];
  if (typeof pin !== "string" || !EXACT_VERSION.test(pin)) {
    throw new Error(`Pi ${field} ${name} must be an exact version, got ${JSON.stringify(pin ?? null)}`);
  }
  return pin;
}

/** Read the single pinned host version from the exact package declarations. */
export function readPinnedVersion(root) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const declared = PIN_FIELDS.flatMap((field) =>
    DIRECT_PACKAGES.map((name) => ({ field, name, pin: exactPin(manifest, field, name) })));
  const [{ pin: version }] = declared;
  if (declared.some((entry) => entry.pin !== version)) {
    throw new Error(`Pi dependency declarations disagree on the pinned version: ${declared.map(({ field, name, pin }) => `${field} ${name}@${pin}`).join(", ")}`);
  }
  const minimum = manifest.pi?.minPiVersion;
  if (typeof minimum !== "string" || !EXACT_VERSION.test(minimum)) {
    throw new Error(`pi.minPiVersion must be an exact version, got ${JSON.stringify(minimum ?? null)}`);
  }
  if (minimum !== version) {
    throw new Error(`pi.minPiVersion ${minimum} does not match the pinned host ${version}`);
  }
  return version;
}

/** Validate one npm query inventory against the pinned version. */
export function validateInventory(inventory, expected) {
  if (!Array.isArray(inventory)) throw new Error("Expected npm query inventory");
  const packages = inventory
    .filter((entry) => entry.name?.startsWith(PREFIX))
    .map(({ name, version, location }) => ({ name, version, location }));
  const errors = FAMILY_PACKAGES.filter((name) => !packages.some((entry) =>
    entry.name === name && entry.location === `node_modules/${name}`))
    .map((name) => `Missing root package: ${name}`);
  for (const entry of packages) {
    if (entry.version !== expected) {
      errors.push(`Incompatible version: ${entry.name}@${entry.version} at ${entry.location}; expected ${expected}`);
    }
  }
  return { expected, valid: errors.length === 0, packages, errors };
}

function main() {
  const [root = process.cwd(), npm = "", revision = ""] = process.argv.slice(2);
  const expected = readPinnedVersion(root);
  const receipt = {
    expected,
    revision,
    node: process.version,
    npm,
    ...validateInventory(JSON.parse(readFileSync(0, "utf8")), expected),
  };
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.valid) process.exitCode = 1;
}

if (process.argv[1]?.endsWith("check-pi-version.mjs")) main();
