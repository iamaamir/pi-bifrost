import { readFileSync } from "node:fs";

const prefix = "@earendil-works/pi-";
const [expected, npm, revision] = process.argv.slice(2);
const chord = "@earendil-works/chord";
const required = ["ai", "coding-agent", "agent-core", "codemode", "mcp", "telemetry", "tui"]
  .map(name => prefix + name);
if (expected === "1.0.1") required.push(chord);
const inventory = JSON.parse(readFileSync(0, "utf8"));
if (!Array.isArray(inventory)) throw new Error("Expected npm query inventory");
const packages = inventory.filter(entry => entry.name?.startsWith(prefix) || entry.name === chord)
  .map(({ name, version, location }) => ({ name, version, location }));
const errors = required.filter(name => !packages.some(entry =>
  entry.name === name && entry.location === `node_modules/${name}`))
  .map(name => `Missing root package: ${name}`);
for (const entry of packages) {
  if (entry.version !== expected) {
    errors.push(`Incompatible version: ${entry.name}@${entry.version} at ${entry.location}; expected ${expected}`);
  }
}
const valid = errors.length === 0;
console.log(JSON.stringify({ expected, revision, node: process.version, npm, valid, packages, errors }, null, 2));
if (!valid) process.exitCode = 1;
