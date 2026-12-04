// Disposable D498 lifecycle experiment. No production admission or provider authority.
import assert from 'node:assert/strict';
import { it } from 'node:test';

const maxActive = 2;
const minInterval = 30_000;

// Existing Economics remains responsible for freshness and fact storage. This
// experiment receives demand and a synchronous commit callback, never facts.
function createRefresh(now, providers) {
    const states = new Map(providers.map(provider => [provider, { lastAttempt: -Infinity }]));
    let active = 0;
    function retire(provider) {
        const state = states.get(provider);
        if (!state) return;
        state.slot?.controller.abort();
        state.slot = undefined;
        state.lastAttempt = -Infinity;
    }
    function demand(provider, needed, read, commit) {
        const state = states.get(provider);
        if (!state || !needed || state.slot || active >= maxActive || now() - state.lastAttempt < minInterval) return;
        const slot = { controller: new AbortController(), startedAt: now() };
        state.slot = slot;
        state.lastAttempt = slot.startedAt;
        active++;
        return settle(state, slot, read, commit);
    }
    async function settle(state, slot, read, commit) {
        try {
            const value = await read(slot.controller.signal);
            if (state.slot !== slot || slot.controller.signal.aborted || now() < slot.startedAt || now() - slot.startedAt >= 15_000) return false;
            commit(value, slot.startedAt);
            return true;
        } catch {
            return false;
        } finally {
            if (state.slot === slot) state.slot = undefined;
            active--;
        }
    }
    return { demand, retire, get active() { return active; } };
}

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

it('D498 refresh: coalescence, unrelated provider isolation, retirement and ABA', async () => {
    let time = 1000;
    const owner = createRefresh(() => time, ['codex', 'kimi']);
    const first = deferred(), next = deferred(), other = deferred();
    const commits = [], signals = [];
    const request = task => signal => { signals.push(signal); return task.promise; };
    const commit = (value, startedAt) => commits.push([value, startedAt]);
    const a = owner.demand('codex', true, request(first), commit);
    assert.ok(a);
    assert.equal(owner.demand('codex', true, request(first), commit), undefined);
    assert.equal(owner.demand('unknown', true, request(first), commit), undefined);
    owner.retire('codex');
    assert.equal(signals[0].aborted, true);
    const b = owner.demand('codex', true, request(next), commit);
    assert.ok(b);
    assert.equal(owner.active, 2);
    assert.equal(owner.demand('kimi', true, request(other), commit), undefined, 'retired unresolved work still owns capacity');
    first.resolve('old A');
    assert.equal(await a, false);
    assert.equal(owner.active, 1);
    assert.equal(owner.demand('codex', true, request(next), commit), undefined, 'late result cannot clear replacement slot');
    const c = owner.demand('kimi', true, request(other), commit);
    assert.ok(c);
    next.resolve('new A');
    other.resolve('K');
    assert.equal(await b, true);
    assert.equal(await c, true);
    assert.deepEqual(commits, [['new A', 1000], ['K', 1000]]);
    assert.equal(owner.active, 0);
    assert.equal(signals.length, 3);
});

it('D498 refresh: demand only, failure spacing, elapsed bound and recovery', async () => {
    let time = 1000, requests = 0;
    const owner = createRefresh(() => time, ['codex', 'kimi']);
    const commits = [];
    const commit = (value, observedAt) => commits.push([value, observedAt]);
    const failure = async () => { requests++; throw Error('fixture unavailable'); };
    const read = async () => { requests++; return 'reading'; };
    assert.equal(await owner.demand('codex', true, failure, commit), false);
    for (let i = 0; i < 100; i++) assert.equal(owner.demand('codex', true, read, commit), undefined);
    time += minInterval;
    assert.equal(owner.demand('codex', false, read, commit), undefined);
    assert.equal(requests, 1, 'no polling or refresh while evidence is usable');
    const slow = deferred();
    const late = owner.demand('codex', true, () => { requests++; return slow.promise; }, commit);
    time += 15_000;
    slow.resolve('late');
    assert.equal(await late, false);
    assert.deepEqual(commits, []);
    time += minInterval;
    assert.equal(await owner.demand('codex', true, read, commit), true);
    assert.deepEqual(commits, [['reading', time]]);
    assert.equal(requests, 3);
    assert.equal(owner.active, 0);
});
