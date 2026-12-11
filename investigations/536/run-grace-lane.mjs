// Diagnostic only. Exact file inventory from PR552 artifact 16452317951.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [rootArg, outArg, inventoryArg] = process.argv.slice(2);
const root = resolve(rootArg), out = resolve(outArg);
const files = JSON.parse(readFileSync(inventoryArg, 'utf8'));
mkdirSync(out, { recursive: true });
const { executeVerificationGate, registerTerminationHandlers } = await import(pathToFileURL(join(root, 'scripts/acceptance.mjs')).href);
const finish = registerTerminationHandlers();
const events = [];
try {
  const result = await executeVerificationGate({ root, script: 'test:integration', testEvents: events, artifactDir: out, files });
  writeFileSync(join(out, 'stdout.log'), result.stdout);
  writeFileSync(join(out, 'stderr.log'), result.stderr);
  writeFileSync(join(out, 'test-events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const leaves = events.filter(event => event.type === 'test:complete' && !event.name?.startsWith('tests/'));
  const summary = { status: result.status, passed: leaves.filter(e => e.passed && !e.skipped).length,
    failed: leaves.filter(e => e.passed === false && e.failure?.failureType !== 'subtestsFailed').map(e => ({ name: e.name, file: e.file, failure: e.failure })),
    skipped: leaves.filter(e => e.skipped).length };
  writeFileSync(join(out, 'result.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ status: summary.status, passed: summary.passed, failed: summary.failed.length, skipped: summary.skipped }));
  process.exitCode = result.status;
} finally { finish(); }
