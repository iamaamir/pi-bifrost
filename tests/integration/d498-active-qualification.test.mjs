// Controlled candidate integration; exercises production readers, decoders and Economics composition, not live provider qualification.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { codexSse } from '../fixtures/codex-allowance-host.mjs';
import { readUsage } from '../../modules/allowance-acquisition/http.ts';
import { decodeCodexUsage } from '../../modules/allowance-acquisition/protocols/codex.ts';
import { decodeKimiUsage as kimiWindow } from '../../modules/allowance-acquisition/protocols/kimi.ts';
import { registerDimoutRuntimeSources, publishDimoutRuntimeEvidence } from '../../runtime-allowance-composition.ts';
import { emptyEconomicSnapshot } from '../../modules/economics/publication.ts';
import { inspectDimoutConfig } from '../../modules/dimout/configuration.ts';
import { assessDimoutRule } from '../../modules/dimout/projection.ts';
import { verifyComposedAcquisition } from '../fixtures/d498-composed-acquisition.mjs';

const token = account => 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url') + '.fixture';
const accountA = 'fixture-a', accountB = 'fixture-b';
const maxBytes = 64 * 1024;

const codexWindows = (payload, observedAt) => decodeCodexUsage(payload, observedAt, accountA);

function usagePayloads(now) {
    const reset = Math.floor(now / 1000) + 3600;
    const codex = { account_id: accountA, rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 18000, reset_at: reset } } };
    const kimi = { usage: { used: '90', limit: '100', resetTime: new Date(reset * 1000).toISOString() },
        usages: { limit_7d: { used_ratio: 0.9, reset_time: new Date(reset * 1000).toISOString() } } };
    return { codex, kimi, reset };
}

function serveUsage(req, res, seen, payloads) {
    seen.push({ method: req.method, path: req.url, key: req.headers.authorization });
    if (req.url === '/wham/usage' && payloads.codexDenied) {
        res.writeHead(401); res.end('{}'); return;
    }
    switch (req.url) {
        case '/redirect': res.writeHead(302, { location: '/usages' }); res.end(); return;
        case '/oversize': res.end('x'.repeat(maxBytes + 1)); return;
        case '/stall': res.writeHead(200); res.flushHeaders(); return;
        case '/denied': res.writeHead(401); res.end('{}'); return;
        case '/forbidden': res.writeHead(403); res.end('{}'); return;
        case '/limited': res.writeHead(429, { 'retry-after': '180' }); res.end('{}'); return;
        case '/unavailable': res.writeHead(503); res.end('{}'); return;
        case '/malformed': res.end('{'); return;
        default:
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify(req.url === '/wham/usage' ? payloads.codex : payloads.kimi));
    }
}

async function serve(req, res, seen, payloads) {
    if (req.method === 'GET') return serveUsage(req, res, seen, payloads);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse((req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw).toString());
    seen.push({ method: req.method, account: req.headers['chatgpt-account-id'], key: req.headers.authorization, model: body.model });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    codexSse(res, 'fixture answer', 'resp_' + seen.length);
}

async function fixture(t) {
    const scratch = mkdtempSync(join(tmpdir(), 'd498-'));
    const oldEnv = process.env;
    const agentDir = join(scratch, 'agent');
    mkdirSync(agentDir);
    process.env = { PATH: oldEnv.PATH, HOME: scratch, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' };
    const seen = [], now = Date.now(), payloads = usagePayloads(now);
    const server = createServer((req, res) => {
        serve(req, res, seen, payloads).catch(error => res.destroy(error));
    });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        process.env = oldEnv;
        const violations = existsSync(join(scratch, 'violations')) ? readFileSync(join(scratch, 'violations'), 'utf8') : '';
        rmSync(scratch, { recursive: true, force: true });
        assert.equal(violations, '', 'no outbound traffic');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    process.env.BIFROST_TEST_ALLOWED_ORIGIN = origin;
    process.env.BIFROST_TEST_NETWORK_VIOLATIONS = join(scratch, 'violations');
    await import('../../scripts/test-outbound-guard.cjs');
    const { ModelRuntime, ModelRegistry } = await import('@earendil-works/pi-coding-agent');
    const modelsPath = join(agentDir, 'models.json'), authPath = join(agentDir, 'auth.json');
    writeFileSync(authPath, '{}');
    writeFileSync(modelsPath, JSON.stringify({ providers: {
        'openai-codex': { baseUrl: origin, api: 'openai-codex-responses', apiKey: token(accountA), models: [{ id: 'fixture', reasoning: false }] },
        'kimi-coding': { baseUrl: origin, api: 'openai-completions', apiKey: 'fixture-kimi-key', models: [{ id: 'fixture-kimi', reasoning: false }] }
    } }));
    const runtime = await ModelRuntime.create({ authPath, modelsPath, refreshOnCreate: false });
    await runtime.refresh({ allowNetwork: false });
    return { runtime, registry: new ModelRegistry(runtime), origin, seen, now, payloads };
}

async function verifyNativeAuthority(f) {
    const { runtime, registry, seen } = f;
    const provider = 'openai-codex';
    const context = { messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] };
    const options = { transport: 'sse', signal: AbortSignal.timeout(10000) };
    await runtime.setRuntimeApiKey(provider, token(accountA));
    const model = registry.find(provider, 'fixture');
    assert.ok(model);
    const authA = await registry.getApiKeyAndHeaders(model);
    assert.equal(authA.ok, true);
    assert.equal(authA.apiKey, token(accountA));
    const statusA = registry.getProviderAuthStatus(provider);
    assert.equal((await runtime.completeSimple(model, context, options)).stopReason, 'stop');
    assert.equal(seen.at(-1).account, accountA);
    await runtime.setRuntimeApiKey(provider, token(accountB));
    assert.deepEqual(registry.getProviderAuthStatus(provider), statusA);
    assert.equal((await runtime.completeSimple(model, context, options)).stopReason, 'stop');
    assert.equal(seen.at(-1).account, accountB);
    assert.equal(seen.at(-1).key, 'Bearer ' + token(accountB));
    await runtime.setRuntimeApiKey(provider, token(accountA));
    let routeAuth, rotateDuringRoute = false;
    runtime.registerVirtualModel({ provider: 'research-router', id: 'auto', name: 'Research Auto', thinkingLevels: ['off'],
        async route() {
            const physical = registry.find(provider, 'fixture');
            routeAuth = await registry.getApiKeyAndHeaders(physical);
            if (rotateDuringRoute) await runtime.setRuntimeApiKey(provider, token(accountB));
            return { model: physical, thinkingLevel: 'off' };
        } });
    await runtime.refresh({ allowNetwork: false });
    const auto = registry.find('research-router', 'auto');
    assert.ok(auto);
    assert.equal((await runtime.completeSimple(auto, context, options)).stopReason, 'stop');
    assert.equal(routeAuth?.apiKey, token(accountA));
    assert.equal(seen.at(-1).account, accountA);
    await runtime.setRuntimeApiKey(provider, token(accountB));
    assert.equal((await runtime.completeSimple(auto, context, options)).stopReason, 'stop');
    assert.equal(routeAuth?.apiKey, token(accountB));
    assert.equal(seen.at(-1).account, accountB);
    await runtime.setRuntimeApiKey(provider, token(accountA));
    rotateDuringRoute = true;
    const result = await runtime.completeSimple(auto, context, options);
    assert.equal(result.stopReason, 'stop');
    assert.equal(routeAuth?.apiKey, token(accountA));
    assert.equal(seen.at(-1).account, accountB);
    assert.equal(seen.at(-1).key, 'Bearer ' + token(accountB));
    assert.equal(seen.filter(x => x.method === 'POST').length, 5);
    console.log('D498_NATIVE_AUTH ordinary physical and virtual binding; between-turn change detected; injected race retained');
}

function verifyEconomicPublication(codex, kimi, now) {
    const base = { mode: 'policy', admission: [], sources: [], scopes: {
        codex: { kind: 'provider', provider: 'openai-codex' },
        kimi: { kind: 'provider', provider: 'kimi-coding' },
    } };
    const parsed = inspectDimoutConfig({ tiers: {
        codex: { scopeRef: 'codex', alternatives: ['other/alt'] },
        kimi: { scopeRef: 'kimi', alternatives: ['other/alt'] },
    } }, base);
    assert.ok(parsed.valid);
    const dimout = parsed.policy;
    const first = registerDimoutRuntimeSources(base, dimout, { provider: 'openai-codex', expectedWindowIds: ['5h', 'weekly'] });
    const policy = registerDimoutRuntimeSources(first, dimout, { provider: 'kimi-coding' });
    const codexResult = publishDimoutRuntimeEvidence(emptyEconomicSnapshot(), policy,
        { provider: 'openai-codex', model: 'openai-codex/fixture' }, codexWindows(codex, now), now);
    assert.equal(codexResult.accepted, true);
    assert.equal(assessDimoutRule({ policy, snapshot: codexResult.snapshot, now }, dimout.tiers.codex).state, 'pressure');
    assert.equal(assessDimoutRule({ policy, snapshot: codexResult.snapshot, now }, dimout.tiers.kimi).state, 'inactive');
    const both = publishDimoutRuntimeEvidence(codexResult.snapshot, policy,
        { provider: 'kimi-coding', model: 'kimi-coding/fixture-kimi' }, kimiWindow(kimi, now), now);
    assert.equal(both.accepted, true);
    for (const tier of ['codex', 'kimi']) assert.equal(assessDimoutRule({ policy, snapshot: both.snapshot, now }, dimout.tiers[tier]).state, 'pressure');
    assert.equal(assessDimoutRule({ policy, snapshot: both.snapshot, now: now + 120000 }, dimout.tiers.codex).state, 'inactive');
}

async function verifyUsageProtocols(f) {
    const { origin, registry, now, payloads, seen } = f;
    const codex = await registry.getApiKeyAndHeaders(registry.find('openai-codex', 'fixture'));
    const kimi = await registry.getApiKeyAndHeaders(registry.find('kimi-coding', 'fixture-kimi'));
    assert.equal(codex.ok, true);
    assert.equal(kimi.ok, true);
    assert.equal(kimi.apiKey, 'fixture-kimi-key');
    const signal = () => AbortSignal.timeout(5000);
    const before = seen.length;
    const get = (path, key, abort = signal(), base = origin) => readUsage(origin + path, base, { Authorization: 'Bearer ' + key }, abort);
    const codexResult = await get('/wham/usage', codex.apiKey);
    const kimiResult = await get('/usages', kimi.apiKey);
    assert.equal(codexResult.kind, 'ok');
    assert.equal(kimiResult.kind, 'ok');
    const c = codexResult.payload, k = kimiResult.payload;
    assert.deepEqual(codexWindows(c, codexResult.receivedAt), [{ id: '5h', remaining: 0.1, resetsAt: payloads.reset * 1000 }]);
    assert.deepEqual(kimiWindow(k, kimiResult.receivedAt), [{ id: 'weekly', remaining: 0.1, resetsAt: payloads.reset * 1000 }]);
    const conflict = structuredClone(k);
    conflict.usages.limit_7d.used_ratio = 0;
    assert.deepEqual(kimiWindow(conflict, now), []);
    const duplicate = structuredClone(c);
    duplicate.rate_limit.secondary_window = duplicate.rate_limit.primary_window;
    assert.deepEqual(codexWindows(duplicate, now), []);
    assert.deepEqual(codexWindows(c, payloads.reset * 1000), []);
    const invalid = structuredClone(c);
    invalid.rate_limit.primary_window.used_percent = 101;
    assert.deepEqual(codexWindows(invalid, now), []);
    verifyEconomicPublication(c, k, now);
    const mismatch = structuredClone(k);
    mismatch.usage.remaining = '99';
    assert.deepEqual(kimiWindow(mismatch, now), []);
    const inconsistent = structuredClone(k);
    inconsistent.usages.limit_7d.reset_time = new Date(payloads.reset * 1000 + 1).toISOString();
    assert.deepEqual(kimiWindow(inconsistent, now), []);
    for (const path of ['/redirect', '/unavailable']) assert.equal((await get(path, kimi.apiKey)).kind, 'unavailable');
    for (const path of ['/oversize', '/malformed']) assert.equal((await get(path, kimi.apiKey)).kind, 'invalid');
    for (const path of ['/denied', '/forbidden']) assert.equal((await get(path, kimi.apiKey)).kind, 'denied');
    assert.deepEqual(await get('/limited', kimi.apiKey), { kind: 'throttled', retryAfterMs: 180000 });
    assert.equal((await get('/stall', kimi.apiKey, AbortSignal.timeout(500))).kind, 'unavailable');
    assert.equal((await get('/usages', kimi.apiKey, signal(), 'http://127.0.0.1:1')).kind, 'unavailable');
    assert.deepEqual(seen.slice(before).map(x => x.path), ['/wham/usage', '/usages', '/redirect', '/unavailable', '/oversize', '/malformed', '/denied', '/forbidden', '/limited', '/stall']);
    assert.equal(seen.slice(before).every(x => x.method === 'GET'), true);
    console.log('D498_PROTOCOL two simulated formats; contradiction/duplicate/expiry/range/redirect/body/auth/deadline controls');
}

it('D498 disposable qualification: native credential counterexample and controlled usage protocols', { timeout: 45000 }, async t => {
    const f = await fixture(t);
    await verifyNativeAuthority(f);
    await verifyUsageProtocols(f);
    await verifyComposedAcquisition(f);
});
