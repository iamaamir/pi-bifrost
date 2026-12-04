// Disposable refresh candidate. Economics retains facts, freshness and publication.
const MAX_ACTIVE = 2;
const MIN_INTERVAL = 30_000;
const DEADLINE = 15_000;
const MAX_BACKOFF = 120_000;
const MAX_PROVIDERS = 16;

function retrySpacing(state, result) {
    if (result.kind === 'ok') {
        state.failures = 0;
        return MIN_INTERVAL;
    }
    state.failures = Math.min(3, state.failures + 1);
    const delay = Math.min(MAX_BACKOFF, MIN_INTERVAL * 2 ** (state.failures - 1));
    if (result.kind === 'denied') return MAX_BACKOFF;
    return Math.max(delay, result.retryAfterMs ?? 0);
}

/** At most one operation per provider, including retired unresolved work. */
export function createRefresh(now, providers) {
    const states = new Map(providers.map(provider => [provider, { nextAt: -Infinity, failures: 0 }]));
    if (states.size !== providers.length || states.size > MAX_PROVIDERS) throw Error('invalid provider inventory');
    let active = 0;

    function retire(provider) {
        const state = states.get(provider);
        if (!state) return;
        if (state.slot) {
            state.slot.retired = true;
            clearTimeout(state.slot.timer);
            state.slot.controller.abort();
        }
        state.failures = 0;
        state.nextAt = -Infinity;
    }

    function complete(state, slot, result, commit) {
        if (slot.retired || slot.completed) return false;
        slot.completed = true;
        state.nextAt = now() + retrySpacing(state, result);
        try { commit(result); } catch { return false; }
        return result.kind === 'ok';
    }

    function expire(state, slot, commit) {
        slot.controller.abort();
        complete(state, slot, { kind: 'unavailable' }, commit);
    }

    function demand(provider, needed, read, commit) {
        const state = states.get(provider);
        if (!state || !needed || state.slot || active >= MAX_ACTIVE || now() < state.nextAt) return;
        const slot = { controller: new AbortController(), startedAt: now(), retired: false, completed: false };
        state.slot = slot;
        active++;
        slot.timer = setTimeout(() => expire(state, slot, commit), DEADLINE);
        slot.timer.unref?.();
        return settle(state, slot, read, commit);
    }

    async function settle(state, slot, read, commit) {
        try {
            const result = await read(slot.controller.signal);
            const elapsed = now() - slot.startedAt;
            if (elapsed < 0 || elapsed >= DEADLINE) {
                expire(state, slot, commit);
                return false;
            }
            return complete(state, slot, result, commit);
        } catch {
            complete(state, slot, { kind: 'unavailable' }, commit);
            return false;
        } finally {
            clearTimeout(slot.timer);
            state.slot = undefined;
            active--;
        }
    }

    return { demand, retire, get active() { return active; } };
}
