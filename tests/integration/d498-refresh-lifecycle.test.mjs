// D498 lifecycle controls for the production refresh owner.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createAllowanceRefresh } from '../../modules/allowance-acquisition/refresh.ts';

function deferred() {
    let resolve;
    const promise = new Promise(yes => { resolve = yes; });
    return { promise, resolve };
}
const ok = (value, receivedAt = 1000) => ({ kind: 'ok', payload: value, receivedAt });

it('D498 refresh: retired unresolved work stays bounded and other providers proceed', async () => {
    const owner = createAllowanceRefresh(() => 1000, ['codex', 'kimi', 'other']);
    const first = deferred(), next = deferred(), other = deferred();
    const commits = [], signals = [];
    const read = task => signal => { signals.push(signal); return task.promise; };
    const commit = value => commits.push(value);
    const a = owner.demand('codex', true, read(first), commit);
    assert.ok(a);
    assert.equal(owner.demand('codex', true, read(first), commit), undefined);
    assert.equal(owner.demand('unknown', true, read(first), commit), undefined);
    owner.retire('codex');
    assert.equal(signals[0].aborted, true);
    assert.equal(owner.demand('codex', true, read(next), commit), undefined);
    const b = owner.demand('kimi', true, read(other), commit);
    assert.ok(b);
    assert.equal(owner.active, 2);
    assert.equal(owner.demand('other', true, read(next), commit), undefined);
    first.resolve(ok('obsolete'));
    assert.equal(await a, false, 'retired completion must not publish or succeed');
    const c = owner.demand('codex', true, read(next), commit);
    assert.ok(c);
    other.resolve(ok('K'));
    next.resolve(ok('new A'));
    assert.equal(await b, true);
    assert.equal(await c, true);
    assert.deepEqual(commits, [ok('K'), ok('new A')]);
    assert.equal(owner.active, 0);
    assert.equal(signals.length, 3);
});

it('D498 refresh: demand-only spacing, server backoff, denial and recovery', async () => {
    let now = 1000, requests = 0;
    const owner = createAllowanceRefresh(() => now, ['codex', 'kimi']);
    const commits = [];
    const commit = result => commits.push(result);
    const read = result => async () => { requests++; return result; };
    const demand = result => owner.demand('codex', true, read(result), commit);
    const unavailable = { kind: 'unavailable' };
    assert.equal(await demand(unavailable), false);
    for (let i = 0; i < 100; i++) assert.equal(demand(ok('early')), undefined);
    now += 30000;
    assert.equal(owner.demand('codex', false, read(ok('fresh')), commit), undefined);
    assert.equal(await demand({ kind: 'throttled', retryAfterMs: 180000 }), false);
    now += 179999;
    assert.equal(demand(ok('early')), undefined);
    now++;
    assert.equal(await demand({ kind: 'denied' }), false);
    now += 119999;
    assert.equal(demand(ok('early')), undefined);
    now++;
    assert.equal(await demand(ok('fresh')), true);
    now += 30000;
    assert.equal(await demand(unavailable), false);
    now += 30000;
    assert.equal(await demand(ok('recovered')), true);
    assert.equal(requests, 6);
    assert.equal(commits.length, 6);
    assert.equal(owner.active, 0);
});

it('CR504 retirement preserves provider Retry-After across reload and disable/re-enable', async () => {
    let now = 1000, reads = 0;
    const owner = createAllowanceRefresh(() => now, ['codex', 'kimi']);
    const read = async () => { reads++; return ok('fresh'); };
    await owner.demand('codex', true, async () => ({ kind: 'throttled', retryAfterMs: 180000 }), () => {});
    owner.retire();
    owner.retire('codex');
    assert.equal(owner.demand('codex', true, read, () => {}), undefined, 'retirement must retain provider retry deadline');
    assert.equal(await owner.demand('kimi', true, read, () => {}), true, 'unrelated provider remains eligible');
    now += 179999;
    assert.equal(owner.demand('codex', true, read, () => {}), undefined, 'provider delay remains exclusive until deadline');
    now++;
    assert.equal(await owner.demand('codex', true, read, () => {}), true, 'eligible demand recovers at retry deadline');
    assert.equal(reads, 2);
    owner.retire();
});

it('D498 refresh: actual deadline aborts once; uncancellable auth holds capacity', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let now = 1000, signal;
    const owner = createAllowanceRefresh(() => now, ['codex', 'kimi']);
    const pending = deferred(), commits = [];
    const a = owner.demand('codex', true, abort => { signal = abort; return pending.promise; }, value => commits.push(value));
    now += 15000;
    t.mock.timers.tick(15000);
    assert.equal(signal.aborted, true);
    assert.deepEqual(commits, [{ kind: 'unavailable' }]);
    assert.equal(owner.active, 1);
    assert.equal(owner.demand('codex', true, async () => ok('early'), () => {}), undefined);
    assert.equal(await owner.demand('kimi', true, async () => ok('K'), value => commits.push(value)), true);
    pending.resolve(ok('late'));
    assert.equal(await a, false);
    assert.deepEqual(commits, [{ kind: 'unavailable' }, ok('K')]);
    assert.equal(owner.active, 0);
});

it('D498 refresh: elapsed deadline rejects completion before timer dispatch', async () => {
    let now = 1000;
    const owner = createAllowanceRefresh(() => now, ['codex']);
    const commits = [];
    const result = await owner.demand('codex', true, async signal => {
        assert.equal(signal.aborted, false);
        now += 15000;
        return { kind: 'ok', payload: 'late', receivedAt: now };
    }, value => commits.push(value));
    assert.equal(result, false);
    assert.deepEqual(commits, [{ kind: 'unavailable' }]);
    assert.equal(owner.active, 0);
});
