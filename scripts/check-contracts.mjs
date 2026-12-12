import { readFile } from "node:fs/promises";

const sources = ["index.ts", "debug.ts"];
const allowedSubagentVariables = new Set(["PI_SUBAGENT_CHILD"]);

// A read must be a complete literal property access: `process.env.NAME` or
// `process.env["NAME"]` / `process.env['NAME']`. A partial prefix (missing
// quote or closing bracket, or a computed key) is not proof of a read and
// therefore does not satisfy the required producer contract.
const readPatterns = [
  /process\.env\.(PI_SUBAGENT_[A-Z0-9_]+)/g,
  /process\.env\[\s*"(PI_SUBAGENT_[A-Z0-9_]+)"\s*\]/g,
  /process\.env\[\s*'(PI_SUBAGENT_[A-Z0-9_]+)'\s*\]/g,
];

const reads = [];
for (const file of sources) {
  const source = await readFile(file, "utf8");
  for (const pattern of readPatterns) {
    for (const match of source.matchAll(pattern)) reads.push({ file, variable: match[1] });
  }
}

const unsupported = reads.filter(({ variable }) => !allowedSubagentVariables.has(variable));
if (unsupported.length > 0) {
  for (const { file, variable } of unsupported) {
    console.error(`${file}: unsupported subagent environment contract ${variable}`);
  }
  process.exitCode = 1;
} else if (!reads.some(({ variable }) => variable === "PI_SUBAGENT_CHILD")) {
  console.error("No PI_SUBAGENT_CHILD producer contract read found");
  process.exitCode = 1;
} else {
  const variables = [...new Set(reads.map(({ variable }) => variable))];
  console.log(`Subagent environment contract OK: ${variables.join(", ")}`);
}
