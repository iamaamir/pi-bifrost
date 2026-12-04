// Disposable #498 research witness. Not a production adapter or live provider proof.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { codexSse } from '../fixtures/codex-allowance-host.mjs';

const token = account => 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url') + '.fixture';
const accountA = 'fixture-a', accountB = 'fixture-b';
const maxBytes = 64 * 1024;

function codexWindows(payload, now) {
    const byDuration = new Map([[18000, '5h'], [604800, 'weekly']]);
    const seen = new Set(), windows = [];
    for (const value of [payload?.rate_limit?.primary_window, payload?.rate_limit?.secondary_window]) {
        if (!value) continue;
        const id = byDuration.get(value.limit_window_seconds);
        if (!id) continue;
        if (seen.has(id)) return [];
        seen.add(id);
        const { used_percent: used, reset_at: reset } = value;
        if (!Number.isFinite(used) || used < 0 || used > 100 || !Number.isSafeInteger(reset) || reset * 1000 <= now) continue;
        windows.push({ id, remaining: (100 - used) / 100, resetsAt: reset * 1000 });
    }
    return windows;
}

function kimiWindow(payload, now) {
    // Deliberately qualify only the explicit weekly representation and reject the
    // published contradictory legacy/modern witness; do not infer missing counters.
    const legacy = payload?.usage, modern = payload?.usages?.limit_7d;
    if (!legacy || !modern || !/^\d+$/.test(legacy.limit) || !/^\d+$/.test(legacy.used)) return [];
    const limit = Number(legacy.limit), used = Number(legacy.used);
    const reset = Date.parse(modern.reset_time), legacyReset = Date.parse(legacy.resetTime);
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(used) || limit <= 0 || used > limit) return [];
    if (!Number.isFinite(reset) || reset <= now || !Number.isFinite(legacyReset) || Math.abs(reset - legacyReset) > 2000) return [];
    if (!Number.isFinite(modern.used_ratio) || modern.used_ratio !== used / limit) return [];
    return [{ id: 'weekly', remaining: 1 - modern.used_ratio, resetsAt: Math.min(reset, legacyReset) }];
}

async function readUsage(origin, path, key, signal) {
    // The caller supplies a fixture key; real authority is deliberately absent.
    const response = await fetch(origin + path, { method: 'GET', headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error('usage unavailable');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) throw Error('response exceeds bound');
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally {
        await reader.cancel();
        reader.releaseLock();
    }
}

function usagePayloads(now) {
    const reset = Math.floor(now / 1000) + 3600;
    const codex = { rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 18000, reset_at: reset } } };
    const kimi = { usage: { used: '90', limit: '100', resetTime: new Date(reset * 1000).toISOString() },
        usages: { limit_7d: { used_ratio: 0.9, reset_time: new Date(reset * 1000).toISOString() } } };
    return { codex, kimi, reset };
}

async function serve(req, res, seen, payloads) {
    if (req.method === 'GET') {
        seen.push({ method: req.method, path: req.url, key: req.headers.authorization });
        if (req.url === '/redirect') { res.writeHead(302, { location: '/usages' }); res.end(); return; }
        if (req.url === '/oversize') { res.end('x'.repeat(maxBytes + 1)); return; }
        if (req.url === '/stall') { res.writeHead(200); res.flushHeaders(); return; }
        if (req.url === '/denied') { res.writeHead(401); res.end('{}'); return; }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(req.url === '/wham/usage' ? payloads.codex : payloads.kimi));
        return;
    }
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

async function verifyUsageProtocols(f) {
    const { origin, registry, now, payloads, seen } = f;
    const codex = await registry.getApiKeyAndHeaders(registry.find('openai-codex', 'fixture'));
    const kimi = await registry.getApiKeyAndHeaders(registry.find('kimi-coding', 'fixture-kimi'));
    assert.equal(codex.ok, true);
    assert.equal(kimi.ok, true);
    assert.equal(kimi.apiKey, 'fixture-kimi-key');
    const signal = () => AbortSignal.timeout(5000);
    const before = seen.length;
    const c = await readUsage(origin, '/wham/usage', codex.apiKey, signal());
    const k = await readUsage(origin, '/usages', kimi.apiKey, signal());
    assert.deepEqual(codexWindows(c, now), [{ id: '5h', remaining: 0.1, resetsAt: payloads.reset * 1000 }]);
    assert.deepEqual(kimiWindow(k, now), [{ id: 'weekly', remaining: 1 - 0.9, resetsAt: payloads.reset * 1000 }]);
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
    for (const path of ['/redirect', '/oversize', '/denied']) await assert.rejects(readUsage(origin, path, kimi.apiKey, signal()));
    await assert.rejects(readUsage(origin, '/stall', kimi.apiKey, AbortSignal.timeout(500)));
    assert.deepEqual(seen.slice(before).map(x => x.path), ['/wham/usage', '/usages', '/redirect', '/oversize', '/denied', '/stall']);
    assert.equal(seen.slice(before).every(x => x.method === 'GET'), true);
    console.log('D498_PROTOCOL two simulated formats; contradiction/duplicate/expiry/range/redirect/body/auth/deadline controls');
}

it('D498 disposable qualification: native credential counterexample and controlled usage protocols', { timeout: 45000 }, async t => {
    const f = await fixture(t);
    await verifyNativeAuthority(f);
    await verifyUsageProtocols(f);
});
