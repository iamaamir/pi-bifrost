import assert from 'node:assert/strict';
import { it } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, assertNoViolations, fixtureChildEnv, runOwnedNode } from '../fixtures/faux-harness.mjs';

async function verifyNativeJourney(t, transport) {
  const scratch = mkdtempSync(join(tmpdir(), 'd498-native-active-'));
  const violations = join(scratch, 'violations.log');
  writeFileSync(violations, '');
  let cleanupSafe = false;
  t.after(() => {
    if (cleanupSafe) rmSync(scratch, { recursive: true, force: true });
  });
  const env = fixtureChildEnv({ scratch, violations, extra: {
    D498_SCRATCH: scratch,
    D498_REPO: REPO_ROOT,
    D498_TRANSPORT: transport,
    BIFROST_TEST_ALLOW_LOOPBACK: '1',
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
  } });
  const child = fileURLToPath(new URL('../fixtures/d498-active-native-child.mjs', import.meta.url));
  const result = await runOwnedNode(['--experimental-strip-types', child], { cwd: REPO_ROOT, env, timeoutMs: 120_000 });
  assert.equal(result.deadlineExceeded, false, result.stderr);
  assert.equal(result.groupGone, true, 'owned fixture process group must be gone before cleanup');
  assert.equal(result.closeObserved, true, 'fixture child close must be observed');
  cleanupSafe = true;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  if (transport === 'sse') {
    assert.match(result.stdout, /D498_NATIVE_ACTIVE two host-auth bindings, healthy\/pressure\/healthy, denial\/recovery, Retry-After, bounded demand, canonical inspect, no inference probe, observe\/policy dispatch, pin, held-read disable\/re-enable, sparse peers, mixed consumers, native host reload binding, late ABA completion/);
  } else {
    assert.ok(result.stdout.includes('D498_NATIVE_TRANSPORT ' + transport + ' actual WebSocket physical/Auto, independent usage GET, no fallback or settings change'), result.stdout);
  }
  assertNoViolations(violations, 'native active acquisition made blocked external traffic');
  assert.equal(existsSync(violations) ? readFileSync(violations, 'utf8') : '', '');
}

it('D498 native active acquisition and refresh recover through real Pi user turns without probing inference', { timeout: 150_000 }, async t => {
  await verifyNativeJourney(t, 'sse');
});
for (const transport of ['auto', 'websocket', 'websocket-cached']) {
  it('D498 native allowance acquisition with actual ' + transport + ' transport', { timeout: 150_000 }, async t => {
    await verifyNativeJourney(t, transport);
  });
}
