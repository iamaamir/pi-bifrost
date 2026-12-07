// Controlled auth-to-publication composition using production acquisition modules.
// This is not the shipped Pi lifecycle or live provider qualification.
import assert from 'node:assert/strict';
import { createAllowanceRefresh } from '../../modules/allowance-acquisition/refresh.ts';
import { readUsage } from '../../modules/allowance-acquisition/http.ts';
import { decodeCodexUsage } from '../../modules/allowance-acquisition/protocols/codex.ts';
import { decodeKimiUsage } from '../../modules/allowance-acquisition/protocols/kimi.ts';
import { registerDimoutRuntimeSources, publishDimoutRuntimeEvidence, retireDimoutRuntimeSources } from '../../runtime-allowance-composition.ts';
import { emptyEconomicSnapshot, publishEconomicEvidence, publishReportedAllowance } from '../../modules/economics/publication.ts';
import { runtimeAllowanceBinding } from '../../modules/economics/immutability.ts';
import { selectWindowFact } from '../../modules/economics/allowance-window-selection.ts';
import { inspectDimoutConfig } from '../../modules/dimout/configuration.ts';
import { projectDimout } from '../../modules/dimout/projection.ts';

const codexAccount = 'fixture-a';
const codex = { provider: 'openai-codex', model: 'fixture', path: '/wham/usage',
    decode: (payload, observedAt) => decodeCodexUsage(payload, observedAt, codexAccount), expectedWindowIds: ['5h', 'weekly'] };
const kimi = { provider: 'kimi-coding', model: 'fixture-kimi', path: '/usages', decode: decodeKimiUsage };

function createEconomics(now) {
    const base = { mode: 'policy', admission: [],
        scopes: {
            codex: { kind: 'provider', provider: codex.provider },
            alias: { kind: 'provider', provider: codex.provider },
            kimi: { kind: 'provider', provider: kimi.provider },
        },
        sources: [{ id: 'manual', scopeRef: 'alias', authority: 'declared' }],
    };
    const tiers = Object.fromEntries(Object.keys(base.scopes).map(scopeRef => [scopeRef, { scopeRef, alternatives: ['other/alt'] }]));
    const parsed = inspectDimoutConfig({ tiers }, base);
    assert.ok(parsed.valid);
    const manual = publishEconomicEvidence(emptyEconomicSnapshot(), base, {
        sourceId: 'manual', scopeRef: 'alias', billing: 'unknown', observedAt: now,
        expiresAt: now + 3_600_000, revision: 1,
        windows: [{ id: 'weekly', period: { id: 'manual-period', sequence: 1 }, unit: 'ratio', remaining: 0.8 }],
    });
    assert.equal(manual.accepted, true, JSON.stringify(manual.diagnostics));
    return { policy: base, snapshot: manual.snapshot, dimout: parsed.policy };
}

async function readProvider(f, binding, signal) {
    const model = f.registry.find(binding.provider, binding.model);
    assert.ok(model);
    const auth = await f.registry.getApiKeyAndHeaders(model);
    assert.ok(auth.ok && auth.apiKey);
    signal.throwIfAborted();
    const result = await readUsage(f.origin + binding.path, f.origin, { Authorization: 'Bearer ' + auth.apiKey }, signal);
    if (result.kind !== 'ok') return result;
    const windows = binding.decode(result.payload, result.receivedAt);
    return windows.length ? { kind: 'ok', payload: windows, receivedAt: result.receivedAt } : { kind: 'invalid' };
}

function applyResult(state, binding, result) {
    if (result.kind === 'denied') {
        Object.assign(state, retireDimoutRuntimeSources(state.policy, state.snapshot, binding.provider));
        return;
    }
    if (result.kind !== 'ok') return;
    const { provider, expectedWindowIds, model } = binding;
    const policy = registerDimoutRuntimeSources(state.policy, state.dimout, { provider, expectedWindowIds });
    const next = publishDimoutRuntimeEvidence(state.snapshot, policy, { provider, model: provider + '/' + model }, result.payload, result.receivedAt);
    assert.equal(next.accepted, true, JSON.stringify(next.diagnostics));
    Object.assign(state, { policy, snapshot: next.snapshot });
}

function project(state, tier, provider) {
    return projectDimout({ ...state, now: Date.now(), intent: 'automatic_classified_tier', requestedTier: tier, evaluatedTier: tier,
        candidates: [{ provider, model: provider + '/fixture' }, { provider: 'other', model: 'other/alt' }] });
}

function providerSources(state, provider) {
    return state.policy.sources.filter(source => runtimeAllowanceBinding(source)?.provider === provider);
}

function verifyRetirement(state, prior, retired) {
    const ids = new Set(retired.map(source => source.id));
    assert.equal(providerSources(state, codex.provider).length, 0);
    assert.equal(state.policy.sources.includes(prior.policy.sources[0]), true);
    assert.deepEqual(state.snapshot.signals, prior.snapshot.signals.filter(signal => !ids.has(signal.sourceId)));
    assert.deepEqual(state.snapshot.watermarks, prior.snapshot.watermarks.filter(mark => !ids.has(mark.sourceId)));
    assert.equal(project(state, 'codex', codex.provider).status, 'neutral');
    assert.equal(project(state, 'alias', codex.provider).status, 'neutral');
    assert.equal(project(state, 'kimi', kimi.provider).status, 'preferred');
    const manual = selectWindowFact(state.snapshot, state.policy, 'alias', 'weekly', Date.now());
    assert.equal(manual.window.remaining, 0.8);
    for (const source of retired) {
        assert.equal(runtimeAllowanceBinding(source), undefined);
        assert.equal(publishReportedAllowance(state.snapshot, prior.policy, source,
            [{ id: '5h', remaining: 0.1, resetsAt: Date.now() + 60_000 }], Date.now()).accepted, false);
    }
}

export async function verifyComposedAcquisition(f) {
    let monotonic = 0;
    const state = createEconomics(Date.now());
    const refresh = createAllowanceRefresh(() => monotonic, [codex.provider, kimi.provider]);
    const demand = (binding, needed = true) => refresh.demand(binding.provider, needed,
        signal => readProvider(f, binding, signal), result => applyResult(state, binding, result));
    const before = f.seen.length;
    const c = demand(codex), k = demand(kimi);
    assert.equal(demand(codex), undefined);
    assert.deepEqual(await Promise.all([c, k]), [true, true]);
    for (const [tier, provider] of [['codex', codex.provider], ['alias', codex.provider], ['kimi', kimi.provider]]) {
        assert.equal(project(state, tier, provider).status, 'preferred');
    }
    const old = providerSources(state, codex.provider);
    assert.equal(old.length, 2);
    const prior = { policy: state.policy, snapshot: state.snapshot };
    monotonic += 30_000;
    assert.equal(demand(kimi, false), undefined);
    f.payloads.codexDenied = true;
    assert.equal(await demand(codex), false);
    verifyRetirement(state, prior, old);
    assert.equal(demand(codex), undefined);
    monotonic += 120_000;
    f.payloads.codexDenied = false;
    assert.equal(await demand(codex), true);
    assert.equal(providerSources(state, codex.provider).length, 2);
    assert.equal(project(state, 'codex', codex.provider).status, 'preferred');
    assert.equal(project(state, 'alias', codex.provider).status, 'preferred');
    const calls = f.seen.slice(before);
    assert.deepEqual(calls.map(call => call.path).sort(), ['/usages', '/wham/usage', '/wham/usage', '/wham/usage']);
    assert.ok(calls.every(call => call.method === 'GET'));
    assert.equal(refresh.active, 0);
    console.log('D498_COMPOSITION native auth, two GET protocols, refresh, canonical publication, alias retirement, peer/manual preservation and recovery');
}
