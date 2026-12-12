import assert from 'node:assert/strict';
import { it } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runControlledFault } from '../fixtures/controlled-source-fault.mjs';
import { REPO_ROOT, assertNoViolations, fixtureChildEnv, runOwnedNode } from '../fixtures/faux-harness.mjs';

const SSE_JOURNEYS = {
  all: /D498_NATIVE_ACTIVE two host-auth bindings, healthy\/pressure\/healthy, denial\/recovery, Retry-After, bounded demand, canonical inspect, no inference probe, observe\/policy dispatch, pin, held-read disable\/re-enable, sparse peers, mixed consumers, native host reload binding, late ABA completion/,
  retirement: /D498_NATIVE_RETIREMENT owned closure, settled client reader, one fresh demand/,
};

async function verifyNativeJourney(t, transport, journey = 'all') {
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
    D498_JOURNEY: journey,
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
    assert.match(result.stdout, SSE_JOURNEYS[journey]);
  } else {
    assert.ok(result.stdout.includes('D498_NATIVE_TRANSPORT ' + transport + ' actual WebSocket physical/Auto, independent usage GET, no fallback or settings change'), result.stdout);
  }
  assertNoViolations(violations, 'native active acquisition made blocked external traffic');
  assert.equal(existsSync(violations) ? readFileSync(violations, 'utf8') : '', '');
}

it('D498 native active acquisition and refresh recover through real Pi user turns without probing inference', { timeout: 150_000 }, async t => {
  await verifyNativeJourney(t, 'sse');
});
it('CR504 native retirement resources close and next demand recovers', { timeout: 150_000 }, async t => {
  await verifyNativeJourney(t, 'sse', 'retirement');
});
for (const transport of ['auto', 'websocket', 'websocket-cached']) {
  it('D498 native allowance acquisition with actual ' + transport + ' transport', { timeout: 150_000 }, async t => {
    await verifyNativeJourney(t, transport);
  });
}

for (const [testFile, targetFile, testName, needle, replacement, expectedRed, label = testName] of [
  ['tests/allowance-acquisition.test.ts', 'modules/allowance-acquisition/pi/providers.ts',
    'AX504-01 held native auth stops before the second model after',
    'const auth = await modelApiKey(ctx, provider, id, signal);',
    'const auth = await modelApiKey(ctx, provider, id, new AbortController().signal);',
    'no second native auth call after cancellation'],
  ['tests/integration/config-agent-acceptance.test.mjs', 'index.ts',
    'AX504-02 signed-in Codex unsupported origin groups notice and supports manual fallback',
    'result.kind === "unsupported" ? "allowance.unsupported_binding" : "allowance.authentication_denied"',
    '"allowance.authentication_denied"',
    'unsupported Codex origin must produce the grouped actionable notice'],
  ['tests/allowance-acquisition.test.ts', 'modules/allowance-acquisition/pi/providers.ts',
    'D498 foreign account response cannot establish allowance evidence',
    'payload["account_id"] !== account) return "denied";', 'payload["account_id"] !== account) return [];',
    'foreign account must revoke binding authority'],
  ['tests/integration/d498-refresh-lifecycle.test.mjs', 'modules/allowance-acquisition/refresh.ts',
    'D498 refresh: retired unresolved work stays bounded and other providers proceed',
    'if (slot.retired || slot.completed) return false;', 'if (slot.completed) return false;',
    'retired completion must not publish or succeed'],
  ['tests/allowance-host-runtime.test.ts', 'index.ts',
    'CR504 host acquisition uses routing pool semantics',
    'models === undefined', '!Array.isArray(models)',
    'accepted scalar and pattern pools must acquire'],
  ['tests/allowance-host-runtime.test.ts', 'index.ts',
    'CR504 host acquisition uses routing pool semantics',
    'list.push(expanded.concat(missing));', 'list.push(Array.isArray(models) ? models : [models]);',
    'every routed physical model must be validated'],
  ['tests/allowance-host-runtime.test.ts', 'index.ts',
    'CR504 host refresh honors the configured max age without inspection reads',
    'now - stamp.observedAt <= (rule.maxAgeMs ?? Infinity)', 'true',
    'eligible demand must renew configured stale evidence'],
  ['modules/allowance-acquisition/tests/codex.test.ts', 'modules/allowance-acquisition/protocols/codex.ts',
    'CR504 Codex decimal ratios retain exact threshold equality',
    'remaining: remainingRatio(used)', 'remaining: (100 - used) / 100',
    'inclusive decimal ratio must preserve exact equality'],
  ['modules/allowance-acquisition/tests/codex.test.ts', 'modules/allowance-acquisition/protocols/codex.ts',
    'CR504 preserves verified peers but rejects ambiguous duplicate identity',
    'if (window) windows.push(window);', 'if (!window) return false; windows.push(window);',
    'malformed independent weekly window must not erase valid five-hour pressure'],
  ['modules/allowance-acquisition/tests/kimi.test.ts', 'modules/allowance-acquisition/protocols/kimi.ts',
    'CR504 Kimi requires explicit reset timezone in both representations',
    '!/(?:Z|[+-]\\d{2}:?\\d{2})$/i.test(value)', 'false',
    'offset-free resets must not inherit the host timezone'],
  ['tests/integration/d498-active-native.test.mjs', 'tests/fixtures/d498-active-native-child.mjs',
    'CR504 native retirement resources close and next demand recovers',
    'const held = heldUsageResponse;', 'const held = { destroyed: codexUsage.heldClosed };',
    'this held GET must be open immediately before reload', 'exact held response closure'],
  ['tests/integration/d498-refresh-lifecycle.test.mjs', 'modules/allowance-acquisition/refresh.ts',
    'CR504 retirement preserves provider Retry-After across reload and disable/re-enable',
    'if (state.failures === 0) state.nextAt = -Infinity;', 'state.nextAt = -Infinity;',
    'retirement must retain provider retry deadline'],
  ['tests/allowance-host-runtime.test.ts', 'index.ts',
    'CR504 host reports a configured model removed from the registry as unsupported',
    'list.push(expanded.concat(missing));', 'list.push(expanded);',
    'a removed configured model must retire facts and report unsupported binding'],
]) {
  it('D498 fault sensitivity: ' + label, { timeout: 150_000 }, async () => {
    await runControlledFault({ root: REPO_ROOT, testFile, targetFile, testName, expectedRed,
      mutation(source) {
        assert.equal(source.split(needle).length, 2);
        return source.replace(needle, replacement);
      },
    });
  });
}

it('CR504 fault sensitivity: suspended startup admission', { timeout: 150_000 }, async () => {
  await runControlledFault({ root: REPO_ROOT, testFile: 'tests/allowance-host-runtime.test.ts', targetFile: 'index.ts',
    testName: 'CR504 retired startup cannot admit work after its asynchronous cleanup',
    expectedRed: 'retired startup must not start native credential work',
    mutation(source) {
      const admission = 'if (allowanceSession !== ctx.sessionManager) return;';
      const activation = 'activateAllowance && activationEpoch === allowanceEpoch';
      assert.equal(source.split(admission).length, 2);
      assert.equal(source.split(activation).length, 2);
      return source.replace(admission, '').replace(activation, 'activateAllowance');
    },
  });
});

it('CR504 fault sensitivity: retired reader settlement barrier', { timeout: 150_000 }, async () => {
  await runControlledFault({ root: REPO_ROOT, testFile: 'tests/integration/d498-active-native.test.mjs', targetFile: 'tests/fixtures/d498-active-native-child.mjs',
    testName: 'CR504 native retirement resources close and next demand recovers',
    expectedRed: 'single demand after retired client settlement must start one fresh GET',
    mutation(source) {
      const release = 'const releaseLock = reader.releaseLock.bind(reader);';
      const barrier = "await waitUntil(() => { allowRetiredCancel(); return retiredReaderReleased; }, 'retired client reader must release its lock');";
      assert.equal(source.split(release).length, 2);
      assert.equal(source.split(barrier).length, 2);
      // Keep cancellation pending until the barrier admits it, then remove that barrier.
      return source.replace(release, `${release}
        const cancel = reader.cancel.bind(reader);
        // Gate resolves only from the retired barrier; remove it and cancellation stays pending.
        reader.cancel = async (...args) => { await _retiredCancelGate; return cancel(...args); };`)
        .replace(barrier, '');
    },
  });
});
