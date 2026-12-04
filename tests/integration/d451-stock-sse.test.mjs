import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createServer } from 'node:http';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import * as pinnedHost from '@earendil-works/pi-coding-agent';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOwnedRunner } from '../fixtures/owned-process.mjs';
import { prepareCodexAllowanceHost, codexSse } from '../fixtures/codex-allowance-host.mjs';
const token = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url')}.fixture`;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate) => { for (let i = 0; i < 500; i++) {
    if (predicate())
        return;
    await delay(10);
} throw Error('fixture condition timed out'); };
async function respond(res, behavior, kind, index, resetAt) {
    if (behavior.status) {
        res.writeHead(behavior.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temporary failure' } }));
        return;
    }
    if (behavior.noHeaders) {
        await new Promise(r => res.once('close', r));
        return;
    }
    if (behavior.headerGate)
        await behavior.headerGate;
    if (res.destroyed)
        return;
    res.writeHead(200, { 'content-type': 'text/event-stream', ...(behavior.omitDefault ? {} : { 'x-codex-primary-used-percent': behavior.foreign ? '91' : '70', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': resetAt }), 'x-fixture-origin': behavior.foreign ? 'foreign' : 'target', ...behavior.headers });
    res.flushHeaders();
    if (behavior.bodyGate)
        await behavior.bodyGate;
    if (!res.destroyed)
        codexSse(res, kind === 'classifier' ? 'quick' : 'fixture answer', `resp_${index}`);
}
async function executingHost(scratch) {
    if (!process.env.D451_DISTINCT_HOST && !process.env.D451_HOST_MODULE) return pinnedHost;
    let entry = process.env.D451_HOST_MODULE;
    if (!entry) {
        const packageRoot = fileURLToPath(new URL('../', import.meta.resolve('@earendil-works/pi-coding-agent')));
        const copy = join(scratch, 'executing-host');
        mkdirSync(copy);
        cpSync(join(packageRoot, 'dist'), join(copy, 'dist'), { recursive: true });
        cpSync(join(packageRoot, 'package.json'), join(copy, 'package.json'));
        entry = pathToFileURL(join(copy, 'dist', 'index.js')).href;
    }
    const host = await import(entry);
    assert.notEqual(host.ModelRegistry, pinnedHost.ModelRegistry, 'fixture must execute a distinct native host, not alter a version string');
    const executingVersion = JSON.parse(readFileSync(new URL('../package.json', entry), 'utf8')).version;
    const extensionVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve('@earendil-works/pi-coding-agent')), 'utf8')).version;
    console.log('EXECUTING_HOST', JSON.stringify({ executingVersion, extensionVersion, sameRegistryClass: false }));
    return host;
}

async function fixture(t, settings = {}) {
    const scratch = mkdtempSync(join(tmpdir(), 'd451-sse-'));
    const cwd = join(scratch, 'work'), agentDir = join(scratch, 'agent');
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const oldCwd = process.cwd(), oldEnv = process.env;
    // Native auth lookup must see only fixture credentials, never developer environment.
    process.env = { PATH: oldEnv.PATH, HOME: join(scratch, 'home'), PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
        ...Object.fromEntries(['D451_UNSUPPORTED_ORIGIN', 'D451_DISTINCT_HOST', 'D451_HOST_MODULE', 'D451_SCOPE', 'D451_DUPLICATE_CAPABILITY', 'D451_ABSENT_CAPABILITY'].filter(key => oldEnv[key]).map(key => [key, oldEnv[key]])) };
    process.chdir(cwd);
    const requests = [], hooks = [], operations = [];
    const cliRunner = createOwnedRunner({ defaultTimeoutMs: 30_000 });
    let policy = () => ({}), session, runtime, command, context, responseFault = false;
    const resetAt = String(Math.floor(Date.now() / 1000) + 300);
    const server = createServer(async (req, res) => {
        if (req.method !== 'POST') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [] }));
            return;
        }
        const chunks = [];
        try {
            for await (const chunk of req) chunks.push(chunk);
        } catch (error) {
            if (req.destroyed && !req.complete) return;
            res.destroy(error);
            return;
        }
        const raw = Buffer.concat(chunks);
        const body = JSON.parse((req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw).toString());
        const kind = body.model === 'classifier' ? 'classifier' : body.input.some(x => JSON.stringify(x).includes('Summarize')) ? 'summary' : 'generation';
        const entry = { kind, body, index: requests.length + 1, closed: false };
        requests.push(entry);
        res.on('close', () => entry.closed = true);
        const behavior = policy(entry) || {};
        await respond(res, behavior, kind, entry.index, resetAt);
    });
    t.after(async () => {
        let violations = '';
        try {
            await session?.abort();
            session?.dispose();
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
            violations = existsSync(join(scratch, 'violations')) ? readFileSync(join(scratch, 'violations'), 'utf8') : '';
            process.chdir(oldCwd);
            process.env = oldEnv;
            if (cliRunner.state.cleanupSafeForCaller) rmSync(scratch, { recursive: true, force: true });
        }
        assert.equal(cliRunner.state.cleanupSafeForCaller, true, 'CLI child must be reclaimed before scratch deletion');
        assert.equal(violations, '', 'native SSE fixture made no external requests');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    process.env.BIFROST_TEST_ALLOWED_ORIGIN = origin;
    process.env.BIFROST_TEST_NETWORK_VIOLATIONS = join(scratch, 'violations');
    const copiedHost = prepareCodexAllowanceHost(scratch, origin, {
        unsupportedOrigin: process.env.D451_UNSUPPORTED_ORIGIN,
        duplicateCapability: process.env.D451_DUPLICATE_CAPABILITY,
    });
    // Existing socket/fetch fence; model calls use real native fetch, not fake responses.
    await import('../../scripts/test-outbound-guard.cjs');
    const { default: bifrost, d451Evidence } = await import(pathToFileURL(copiedHost).href);
    // One fixture per process: existing fence retains this exact loopback origin.
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { 'openai-codex': { baseUrl: origin, api: 'openai-codex-responses', apiKey: token, models: [{ id: 'gpt-5.1-codex-mini', reasoning: false, promptCache: { short: 11 }, cost: { input: 10000, output: 0, cacheRead: 0, cacheWrite: 0 } }, { id: 'classifier', reasoning: false }, { id: 'same-scope-alternative', reasoning: false }] }, other: { baseUrl: origin, api: 'openai-codex-responses', apiKey: token, models: [{ id: 'alternative', reasoning: false }] } } }));
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ transport: 'sse', retry: { enabled: false, provider: { maxRetries: 1 } }, cacheWarming: 'off', compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 100 }, ...settings }));
    const scope = process.env.D451_SCOPE === 'model' ? { kind: 'model', model: 'openai-codex/gpt-5.1-codex-mini' } : process.env.D451_SCOPE === 'account' ? { kind: 'account', provider: 'openai-codex', accountRef: 'fixture', epoch: 'fixture' } : { kind: 'provider', provider: 'openai-codex' };
    writeFileSync(join(cwd, '.pi', 'bifrost.json'), JSON.stringify({ schemaVersion: 2, enabled: true, default: 'quick', models: { quick: ['openai-codex/gpt-5.1-codex-mini', 'other/alternative'] }, classifier: { enabled: true, backend: 'prompt', model: 'openai-codex/classifier', fallback: 'regex' }, cache: { enabled: false }, affinity: { mode: 'off' }, economics: { mode: 'observe', admission: [], scopes: { quota: scope }, sources: [], dimout: { tiers: { quick: { scopeRef: 'quota', alternatives: ['other/alternative'] } } } } }));
    writeFileSync(join(agentDir, 'auth.json'), '{}');
    const observer = pi => {
        pi.on('after_provider_response', e => { if (responseFault)
            Object.defineProperty(e.headers, 'x-codex-primary-used-percent', { get() { throw Error('injected observer metadata fault'); } }); });
        bifrost({ ...pi, ...(process.env.D451_ABSENT_CAPABILITY ? { getSettings: undefined } : {}), registerCommand(name, definition) { if (name === 'bifrost')
                command = definition; return pi.registerCommand(name, definition); } });
        pi.on('session_start', (_e, ctx) => { context = ctx; });
        pi.on('turn_start', (_e, ctx) => { context = ctx; });
        pi.on('after_provider_response', e => hooks.push({ type: e.type, status: e.status, headers: e.headers, receivedAt: Date.now() }));
        pi.on('provider_stream_event', e => hooks.push({ type: e.type, provider: e.provider, model: e.model, api: e.api, dataType: e.data.type }));
        pi.on('turn_start', () => { operations.push({ start: hooks.length, transport: pi.getSettings().transport }); });
        pi.on('turn_end', (e, ctx) => { const op = operations.at(-1); op.end = hooks.length; op.message = e.message; op.persisted = ctx.sessionManager.getBranch().some(x => x.id === e.messageEntryId && x.message === e.message); });
    };
    const host = await executingHost(scratch);
    const { createAgentSession, ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager } = host;
    runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), refreshOnCreate: false });
    await runtime.refresh({ allowNetwork: false });
    const loader = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [observer], noSkills: true, noPromptTemplates: true, noThemes: true });
    await loader.reload();
    const manager = SessionManager.inMemory(cwd);
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: runtime.getModel('openai-codex', 'gpt-5.1-codex-mini'), noTools: 'all', resourceLoader: loader, sessionManager: manager, settingsManager: SettingsManager.create(cwd, agentDir) }));
    await session.bindExtensions({ mode: 'print' });
    return { requests, hooks, operations, runtime, session, manager, get windows() { return d451Evidence().signals.flatMap(signal => signal.windows); }, get snapshot() { return d451Evidence(); }, configPath: join(cwd, ".pi", "bifrost.json"),
        async cliPublication() {
            const observerPath = join(scratch, 'cli-observer.mjs');
            writeFileSync(observerPath, `import bifrost, { d451Evidence } from ${JSON.stringify(pathToFileURL(copiedHost).href)};
export default function(pi) { bifrost(pi); pi.on('agent_settled', () => console.log('D451_CLI_FACTS', d451Evidence()?.signals.length ?? 0)); }`);
            const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')));
            const guard = fileURLToPath(new URL('../../scripts/test-outbound-guard.cjs', import.meta.url));
            const result = await cliRunner.runNode(['--require', guard, cli, '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files',
                '--no-prompt-templates', '--no-tools', '--no-session', '--approve', '-e', observerPath,
                '--model', 'openai-codex/gpt-5.1-codex-mini', '-p', 'installed CLI publication fixture'], {
                cwd, env: { ...process.env },
            });
            assert.equal(result.status, 0, result.stdout + result.stderr);
            assert.match(result.stdout + result.stderr, /D451_CLI_FACTS 1/, 'actual CLI extension loader publishes qualified evidence: ' + result.stderr);
            console.log('INSTALLED_CLI qualified native publication');
        },
        setResponseFault(value) { responseFault = value; },
        async command(args) { assert.ok(command && context); return command.handler(args, context); },
        async inspect(ui) { const lines = []; const old = console.error; console.error = (...args) => lines.push(args.join(' ')); try {
            assert.ok(command && context);
            await command.handler('inspect --json', ui ? { ...context, mode: 'tui', hasUI: true, ui } : context);
        }
        finally {
            console.error = old;
        } const line = lines.find(x => x.startsWith('[bifrost-json] ')); assert.ok(line, lines.join('\n')); return JSON.parse(line.slice('[bifrost-json] '.length)); },
        settings: session.settingsManager, setPolicy(fn) { policy = fn; }, async select(m) { await session.setModel(m === 'bifrost/auto' ? runtime.getModel('bifrost', 'auto') : runtime.getModel('openai-codex', 'gpt-5.1-codex-mini')); }, async secondSession() { await session.abort(); session.dispose(); const loader2 = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [observer], noSkills: true, noPromptTemplates: true, noThemes: true }); await loader2.reload(); ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: runtime.getModel('openai-codex', 'gpt-5.1-codex-mini'), noTools: 'all', resourceLoader: loader2, sessionManager: SessionManager.inMemory(cwd), settingsManager: SettingsManager.create(cwd, agentDir) })); await session.bindExtensions({ mode: 'print' }); this.session = session; } };
}
if (!unsupportedCase()) {
    it('contains duplicate capability registration at actual extension construction', () => {
        const result = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--test-name-pattern=^D451 stock', fileURLToPath(import.meta.url)], {
            env: { PATH: process.env.PATH, HOME: '/tmp/451-empty', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', D451_DUPLICATE_CAPABILITY: '1' },
            encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024,
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /D451_CONSTRUCTION_FAULT physical Auto manual/);
    });
    it('rejects an otherwise qualified provider when the host capability is absent', () => {
        const result = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--test-name-pattern=^D451 stock', fileURLToPath(import.meta.url)], {
            env: { PATH: process.env.PATH, HOME: '/tmp/451-empty', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', D451_ABSENT_CAPABILITY: '1' },
            encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024,
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /D451_ABSENT_CAPABILITY qualified scope/);
    });
    it('rejects a separately executing native host even while extension dependencies remain pinned', () => {
        const result = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--test-name-pattern=^D451 stock', fileURLToPath(import.meta.url)], {
            env: { PATH: process.env.PATH, HOME: '/tmp/451-empty', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', D451_DISTINCT_HOST: '1' },
            encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024,
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /"sameRegistryClass":false/);
    });
}

function unsupportedCase() {
    return ['D451_UNSUPPORTED_ORIGIN', 'D451_DISTINCT_HOST', 'D451_HOST_MODULE', 'D451_SCOPE', 'D451_DUPLICATE_CAPABILITY', 'D451_ABSENT_CAPABILITY'].some(name => Boolean(process.env[name]));
}

async function assertConstructionFault(f) {
    for (const model of ['physical', 'bifrost/auto']) {
        if (model !== 'physical') await f.select(model);
        const before = f.requests.length;
        await f.session.prompt('construction fault ' + model);
        assert.deepEqual(f.requests.slice(before).map(x => x.body.model), ['classifier', 'gpt-5.1-codex-mini']);
        assert.equal(evidence(f, f.operations.at(-1)).success, true);
        const report = await f.inspect();
        assert.equal(report.economics.sources.length, 0);
        assert.equal(report.economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.observer_fault');
        assert.equal(f.snapshot, undefined, 'no automatic publication');
    }
    const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
    const now = Date.now();
    config.economics.sources = [{ id: 'manual', scopeRef: 'quota', authority: 'declared' }];
    config.economics.observations = [{ sourceId: 'manual', scopeRef: 'quota', billing: 'subscription',
        observedAt: now - 10, expiresAt: now + 60000, revision: 1,
        windows: [{ id: '5h', period: { id: 'manual-period', sequence: 1 }, unit: 'ratio', remaining: 0.2 }] }];
    writeFileSync(f.configPath, JSON.stringify(config));
    await f.command('reload');
    const before = f.requests.length;
    await f.session.prompt('manual fallback after construction fault');
    const report = await f.inspect();
    assert.deepEqual(f.requests.slice(before).map(x => x.body.model), ['classifier', 'gpt-5.1-codex-mini']);
    assert.equal(report.economics.sources.length, 1);
    assert.deepEqual(report.economics.dimout.rules[0].triggeringWindowIds, ['5h']);
    assert.equal(report.economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.observer_fault');
    assert.equal(f.snapshot, undefined, 'manual fallback does not install automatic publication');
    console.log('D451_CONSTRUCTION_FAULT physical Auto manual');
}

async function assertUnsupported(f) {
    if (process.env.D451_DUPLICATE_CAPABILITY) {
        await assertConstructionFault(f);
        return;
    }
    await f.session.prompt('unsupported automatic acquisition');
    if (process.env.D451_SCOPE === 'account') {
        assert.equal(f.requests.length, 0, 'unsupported account scope is rejected by Pi config');
        console.log('R2_UNSUPPORTED account');
        return;
    }
    const report = await f.inspect();
    assert.equal(report.economics.sources.length, 0, 'unsupported binding or scope cannot acquire');
    if (process.env.D451_UNSUPPORTED_ORIGIN)
        assert.equal(report.economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.unsupported_binding');
    if (process.env.D451_DISTINCT_HOST || process.env.D451_HOST_MODULE) {
        assert.equal(f.requests.filter(x => x.kind === 'generation').length, 1, 'distinct host actually executes foreground generation');
        assert.equal(evidence(f, f.operations.at(-1)).success, true, 'distinct host foreground succeeds without automatic publication');
        assert.equal(report.economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.unsupported_host');
        assert.equal(report.economics.diagnostics.find(x => x.code === 'allowance.unsupported_host')?.scope, 'quota');
    }
    if (process.env.D451_ABSENT_CAPABILITY) {
        assert.equal(f.requests.filter(x => x.kind === 'generation').length, 1);
        assert.equal(accepts(evidence(f, f.operations.at(-1))), true, 'native foreground succeeds with valid allowance headers');
        assert.equal(report.economics.diagnostics.find(x => x.code === 'allowance.unsupported_host')?.scope, 'quota');
        console.log('D451_ABSENT_CAPABILITY qualified scope');
    }
    console.log('R2_UNSUPPORTED', process.env.D451_SCOPE || (process.env.D451_UNSUPPORTED_ORIGIN ? 'origin' : 'version'));
}

function evidence(f, op) { const hooks = f.hooks.slice(op.start, op.end); return { responses: hooks.filter(e => e.type === 'after_provider_response'), streams: hooks.filter(e => e.type === 'provider_stream_event'), sse: op.transport === 'sse', success: op.message.stopReason === 'stop' && op.persisted && op.message.api === 'openai-codex-responses' && op.message.provider === 'openai-codex' && op.message.model === 'gpt-5.1-codex-mini' }; }
function accepts(e) { return e.sse && e.success && e.responses.length === 1 && e.responses[0].status === 200 && e.streams.length > 0 && e.streams.every(x => x.api === 'openai-codex-responses' && x.provider === 'openai-codex' && x.model === 'gpt-5.1-codex-mini'); }
async function verifyMetadataMatrix(f, unchangedConfig) {
    for (const [name, headers] of [
        ['explicit-default-active', { 'x-codex-active-limit': 'codex' }],
        ['same-duration-foreign-bucket', { 'x-codex-active-limit': 'codex_other', 'x-codex-other-primary-used-percent': '99', 'x-codex-other-primary-window-minutes': '300', 'x-codex-other-primary-reset-at': String(Math.floor(Date.now() / 1000) + 400) }],
        ['unknown-active', { 'x-codex-active-limit': 'unknown-limit' }],
        ['swapped-slots', { 'x-codex-primary-window-minutes': '10080', 'x-codex-secondary-used-percent': '80', 'x-codex-secondary-window-minutes': '300', 'x-codex-secondary-reset-at': String(Math.floor(Date.now() / 1000) + 400) }],
        ['malformed-reset-valid-peer', { 'x-codex-primary-reset-at': 'invalid', 'x-codex-secondary-used-percent': '80', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': String(Math.floor(Date.now() / 1000) + 500) }],
    ]) {
        await f.command('reload');
        assert.equal((await f.inspect()).economics.sources.length, 0, 'metadata case starts without prior evidence');
        const before = f.requests.length;
        f.setPolicy(() => ({ headers }));
        await f.session.prompt('metadata case ' + name);
        const report = await f.inspect();
        assert.equal(report.economics.sources.length, 1, 'valid default family registers source: ' + name);
        const expected = name === 'malformed-reset-valid-peer' ? [['weekly', 20]]
            : name === 'swapped-slots' ? [['5h', 20], ['weekly', 30]] : [['5h', 30]];
        assert.deepEqual(f.windows.map(window => [window.id, Math.round(window.remaining * 100)]).sort(), expected, name);
        assert.deepEqual(f.requests.slice(before).map(x => x.body.model), ['classifier', 'gpt-5.1-codex-mini'], 'metadata adds no inference or routing effect');
        assert.equal(readFileSync(f.configPath, 'utf8'), unchangedConfig, 'observation never rewrites configuration');
        console.log('DEFAULT_FAMILY', name);
    }
}

async function verifySameScopePreference(f, policyConfig) {
    await f.select('bifrost/auto');
    policyConfig.categoryStrategies = { ...policyConfig.categoryStrategies, quick: 'first' };
    policyConfig.models.quick = ['openai-codex/gpt-5.1-codex-mini', 'openai-codex/same-scope-alternative'];
    const sameScopeRule = policyConfig.economics.dimout.tiers.quick;
    sameScopeRule.alternatives = ['openai-codex/same-scope-alternative'];
    for (const [mode, optIn, expected] of [
        ['policy', undefined, 'gpt-5.1-codex-mini'],
        ['policy', false, 'gpt-5.1-codex-mini'],
        ['observe', true, 'gpt-5.1-codex-mini'],
        ['policy', true, 'same-scope-alternative'],
    ]) {
        policyConfig.economics.mode = mode;
        if (optIn === undefined) delete sameScopeRule.allowSameScope;
        else sameScopeRule.allowSameScope = optIn;
        writeFileSync(f.configPath, JSON.stringify(policyConfig));
        await f.command('reload');
        await f.session.prompt('seed same scope pressure ' + mode + ' ' + optIn);
        assert.deepEqual((await f.inspect()).economics.dimout.rules[0].triggeringWindowIds, ['5h']);
        const beforeSameScope = f.requests.length;
        await f.session.prompt('route same scope ' + mode + ' ' + optIn);
        assert.deepEqual(f.requests.slice(beforeSameScope).filter(x => x.kind === 'generation').map(x => x.body.model),
            [expected], 'same-scope dispatch: ' + mode + ' opt-in=' + optIn);
    }
}

it('D451 stock Codex SSE registered SDK: classifier, summary, substitution and late operation', { timeout: 90000 }, async (t) => {
    const f = await fixture(t);
    if (unsupportedCase()) {
        await assertUnsupported(f);
        return;
    }
    await f.cliPublication();
    const inspectionEffects = [];
    const inspectionUI = { setEditorText() {}, notify(...args) { inspectionEffects.push(['notify', ...args]); }, setWidget(...args) { inspectionEffects.push(['widget', ...args]); } };
    const initialBytes = readFileSync(f.configPath, 'utf8');
    const initialRequests = f.requests.length;
    for (let i = 0; i < 2; i++) {
        const report = await f.inspect(inspectionUI);
        assert.equal(report.economics.dimout.rules[0].state, 'inactive');
    }
    assert.deepEqual(inspectionEffects, [], 'AX477-03 registered inspect must not notify or mutate widgets');
    assert.equal(f.requests.length, initialRequests, 'inspection sends no request');
    assert.equal(readFileSync(f.configPath, 'utf8'), initialBytes, 'inspection does not write config');
    for (const model of ['physical', 'bifrost/auto']) {
        if (model !== 'physical')
            await f.select(model);
        const before = f.requests.length;
        const used = model === 'physical' ? 70 : 60;
        f.setPolicy(() => ({ headers: { 'x-codex-primary-used-percent': String(used) } }));
        await f.session.prompt('fixture prompt ' + model);
        const e = evidence(f, f.operations.at(-1));
        console.log('POSITIVE', model, JSON.stringify({ requests: f.requests.slice(before).map(x => ({ model: x.body.model, kind: x.kind })), responses: e.responses.length, streams: e.streams.length, success: e.success, accepted: accepts(e) }));
        assert.equal(accepts(e), true);
        const report = await f.inspect();
        assert.equal(report.economics.sources.length, 1, 'qualified default family publishes through real host');
        assert.equal(report.economics.sources[0].periods[0].window, '5h', 'canonical Economics contains default family evidence');
        assert.equal(Math.round(f.windows.find(x => x.id === '5h').remaining * 100), 100 - used, 'each dispatch publishes its own balance');
        assert.ok(f.snapshot.signals[0].observedAt <= e.responses[0].receivedAt, 'canonical freshness starts at response receipt, not settlement');
        assert.equal(report.economics.dimout.rules[0].triggeringWindowIds.length, 0, 'observe remains neutral above threshold');
        assert.equal(f.requests.slice(before).filter(x => x.body.model === 'classifier').length, 1, 'normal classifier succeeds once');
    }
    // Hold the actual native SSE body after receipt. Advance only Date, not timers.
    const realNow = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: realNow });
    try {
        for (const age of [1000, 120000]) {
            await f.command('reload');
            let release;
            const bodyGate = new Promise(resolve => release = resolve);
            const start = f.hooks.length;
            f.setPolicy(entry => entry.kind === 'generation' ? { bodyGate } : {});
            const pending = f.session.prompt('receipt freshness ' + age);
            try {
                await until(() => { const operation = f.operations.at(-1); return operation?.start >= start && f.hooks.slice(operation.start).some(h => h.type === 'after_provider_response' && h.headers['x-fixture-origin'] === 'target'); });
                t.mock.timers.tick(age);
            } finally { release(); }
            await pending;
            const report = await f.inspect(inspectionUI);
            assert.deepEqual(inspectionEffects, [], 'AX477-03 inspection after temporal boundary is read-only');
            assert.equal(report.economics.sources.length, age === 1000 ? 1 : 0, 'receipt age controls automatic publication');
            if (age === 120000) assert.equal(report.economics.dimout.rules[0].acquisitionReason, 'allowance.sample_expired');
        }
    } finally { t.mock.timers.reset(); f.setPolicy(() => ({})); }
    await f.command('reload');
    const unchangedConfig = readFileSync(f.configPath, 'utf8');
    f.setPolicy(() => ({ headers: { 'x-codex-primary-used-percent': '80' } }));
    await f.session.prompt('observe pressure seed');
    assert.deepEqual((await f.inspect()).economics.dimout.rules[0].triggeringWindowIds, ['5h']);
    const beforeObserve = f.requests.length;
    await f.session.prompt('observe pressure leaves routing unchanged');
    assert.equal(f.requests.slice(beforeObserve).at(-1).body.model, 'gpt-5.1-codex-mini', 'observe mode preserves selection under pressure');
    const policyConfig = JSON.parse(unchangedConfig);
    policyConfig.economics.mode = 'policy';
    writeFileSync(f.configPath, JSON.stringify(policyConfig));
    await f.command('reload');
    f.setPolicy(() => ({ headers: { 'x-codex-primary-used-percent': '80' } }));
    await f.session.prompt('seed pressure on default allowance');
    const pressure = await f.inspect();
    assert.deepEqual(pressure.economics.dimout.rules[0].triggeringWindowIds, ['5h'], 'native default allowance reaches Dimout');
    const beforePreference = f.requests.length;
    await f.session.prompt('next decision prefers alternative');
    assert.equal(f.requests.slice(beforePreference).at(-1).body.model, 'alternative', 'Auto policy prefers outside provider on next decision');
    await f.select('physical');
    await f.command('unpin');
    await f.command('reload');
    await f.session.prompt('physical seed pressure');
    const beforePhysicalPreference = f.requests.length;
    await f.session.prompt('physical next decision prefers alternative');
    assert.equal(f.requests.slice(beforePhysicalPreference).at(-1).body.model, 'alternative', 'physical policy prefers outside provider on next decision');
    await verifySameScopePreference(f, policyConfig);
    writeFileSync(f.configPath, unchangedConfig);
    await f.command('reload');
    f.setPolicy(() => ({}));
    await f.select('bifrost/auto');
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    const foreign = { 'x-codex-other-primary-window-minutes': '300', 'x-codex-other-primary-reset-at': reset };
    for (const [name, behavior, expected] of [
        ['named-only', { omitDefault: true, headers: { ...foreign, 'x-codex-other-primary-used-percent': '90' } }, []],
        ['named-pressure-default-healthy', { headers: { ...foreign, 'x-codex-other-primary-used-percent': '90', 'x-codex-primary-used-percent': '10', 'x-codex-active-limit': 'codex_other' } }, []],
        ['default-pressure-named-healthy', { headers: { ...foreign, 'x-codex-other-primary-used-percent': '10', 'x-codex-primary-used-percent': '90', 'x-codex-active-limit': 'codex_other' } }, ['5h']],
        ['exact-threshold', { headers: { 'x-codex-primary-used-percent': '75' } }, ['5h']],
        ['weekly-pressure', { headers: { 'x-codex-secondary-used-percent': '80', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': reset } }, ['weekly']],
        ['swapped-pressure', { headers: { 'x-codex-primary-window-minutes': '10080', 'x-codex-secondary-used-percent': '80', 'x-codex-secondary-window-minutes': '300', 'x-codex-secondary-reset-at': reset } }, ['5h']],
        ['duplicate-duration', { headers: { 'x-codex-secondary-used-percent': '80', 'x-codex-secondary-window-minutes': '300', 'x-codex-secondary-reset-at': reset } }, []],
    ]) {
        await f.command('reload');
        f.setPolicy(() => behavior);
        await f.session.prompt('default family ' + name);
        const report = await f.inspect();
        assert.deepEqual(report.economics.dimout.rules[0].triggeringWindowIds, expected, name);
        assert.equal(report.economics.sources.length, name === 'named-only' || name === 'duplicate-duration' ? 0 : 1, name);
        console.log('R2_CASE', name, JSON.stringify(expected));
    }
    await f.command('reload');
    const sparseHeaders = { 'x-codex-secondary-used-percent': '80', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': reset };
    f.setPolicy(() => ({ headers: sparseHeaders }));
    await f.session.prompt('sparse initial');
    const weeklyStamp = f.snapshot.signals[0].windows.find(x => x.id === 'weekly').stamp;
    await delay(20);
    f.setPolicy(() => ({ headers: { 'x-codex-secondary-used-percent': 'bad', 'x-codex-secondary-window-minutes': '10080' } }));
    await f.session.prompt('sparse malformed peer');
    const sparseWindows = f.snapshot.signals[0].windows;
    assert.deepEqual(sparseWindows.find(x => x.id === 'weekly').stamp, weeklyStamp, 'malformed peer must not re-age retained weekly evidence');
    assert.ok(sparseWindows.find(x => x.id === '5h').stamp.observedAt > weeklyStamp.observedAt, 'valid peer refreshes independently');
    await f.command('reload');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
        const oldReset = Math.floor(Date.now() / 1000) + 5;
        const weekly = { 'x-codex-secondary-used-percent': '80', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': reset };
        f.setPolicy(() => ({ headers: { ...weekly, 'x-codex-primary-used-percent': '80', 'x-codex-primary-reset-at': String(oldReset) } }));
        await f.session.prompt('reset initial');
        assert.equal(f.windows.find(x => x.id === '5h').period.sequence, 1, 'local first sequence');
        assert.deepEqual((await f.inspect()).economics.dimout.rules[0].triggeringWindowIds, ['5h', 'weekly']);
        f.setPolicy(() => ({ headers: { ...weekly, 'x-codex-primary-used-percent': '80', 'x-codex-primary-reset-at': String(oldReset + 200) } }));
        await f.session.prompt('reset conflict');
        assert.equal(f.snapshot.watermarks.find(x => x.windowId === '5h').periodSequence, 1, 'conflict does not advance local sequence');
        assert.deepEqual((await f.inspect()).economics.dimout.rules[0].triggeringWindowIds, ['weekly'], 'conflict withdraws only 5h');
        f.setPolicy(() => ({ headers: { ...weekly, 'x-codex-primary-used-percent': '80', 'x-codex-primary-reset-at': String(oldReset) } }));
        await f.session.prompt('reset no early recovery');
        assert.deepEqual((await f.inspect()).economics.dimout.rules[0].triggeringWindowIds, ['weekly'], 'original marker cannot clear conflict');
        t.mock.timers.tick(oldReset * 1000 - Date.now() + 20);
        assert.deepEqual((await f.inspect()).economics.dimout.rules[0].triggeringWindowIds, ['weekly'], 'clock alone cannot recover');
        f.setPolicy(() => ({ headers: { ...weekly, 'x-codex-primary-used-percent': '80', 'x-codex-primary-reset-at': String(oldReset + 60) } }));
        await f.session.prompt('fresh after reset');
        assert.equal(f.windows.find(x => x.id === '5h').period.sequence, 2, 'fresh sample advances local sequence exactly once');
        assert.deepEqual((await f.inspect()).economics.dimout.rules[0].triggeringWindowIds, ['5h', 'weekly'], 'fresh future marker recovers despite earlier than conflicting marker');
        console.log('R2_RESET continuity conflict and fresh recovery');
    } finally { t.mock.timers.reset(); }
    await f.command('reload');
    await verifyMetadataMatrix(f, unchangedConfig);
    f.setPolicy(() => ({}));
    const beforeHooks = f.hooks.length, beforeRequests = f.requests.length;
    await f.session.compact();
    assert.ok(f.requests.length > beforeRequests, 'native summary inference reached server');
    assert.equal(f.hooks.length, beforeHooks, 'summary supplies no session hooks');
    console.log('SUMMARY', f.requests.length - beforeRequests, 'requests; 0 session callbacks');
    // Real provider retry, not a replay scheduled by this observer.
    let failed = false;
    f.setPolicy(entry => { if (entry.body.model !== 'classifier' && !failed) {
        failed = true;
        return { status: 503 };
    } return {}; });
    await f.session.prompt('provider retry fixture');
    const retry = evidence(f, f.operations.at(-1));
    assert.equal((await f.inspect()).economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.attribution_unavailable', 'actual owner rejects native retry multiplicity');
    assert.equal(retry.success, true);
    assert.equal(retry.responses.length, 2);
    assert.equal(accepts(retry), false);
    console.log('RETRY', JSON.stringify({ responses: retry.responses.map(x => x.status), success: retry.success, accepted: accepts(retry) }));
    // Supported native cache warming supplies foreign response while target never receives headers.
    await f.select('physical');
    await f.session.prompt('/bifrost unpin');
    f.session.setCacheWarmingMode('streaming');
    let target;
    f.setPolicy(entry => { if (entry.body.model === 'classifier')
        return {}; if (!target) {
        target = entry;
        return { noHeaders: true };
    } return { foreign: true }; });
    const missing = f.session.prompt('missing target response with cache warming');
    await until(() => target && f.hooks.slice(f.operations.at(-1).start).some(x => x.type === 'provider_stream_event'));
    await f.session.abort();
    await missing;
    const substitute = evidence(f, f.operations.at(-1));
    assert.equal(substitute.responses.length, 1);
    assert.equal(substitute.responses[0].headers['x-fixture-origin'], 'foreign');
    assert.equal(substitute.streams.length, 6);
    assert.equal(f.operations.at(-1).persisted, true);
    assert.equal(f.operations.at(-1).message.provider, 'openai-codex');
    assert.equal(f.operations.at(-1).message.model, 'gpt-5.1-codex-mini');
    assert.equal((await f.inspect()).economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.attribution_unavailable', 'actual owner rejects aborted foreign substitute');
    assert.equal(substitute.success, false);
    assert.equal(accepts(substitute), false, 'aborted target must not borrow warmer success');
    console.log('SAME_COUNT_FOREIGN', JSON.stringify({ responses: 1, streams: substitute.streams.length, settledIdentityMatches: true, stopReason: f.operations.at(-1).message.stopReason, accepted: accepts(substitute) }));
    // A native warming request pending headers is retired by next generation, not stamped as B.
    f.session.setCacheWarmingMode('off');
    f.setPolicy(() => ({}));
    await f.session.prompt('healthy seed before late callback control');
    f.session.setCacheWarmingMode('streaming');
    let warm, seed, releaseOld, releaseSeed;
    const oldHeaders = new Promise(r => releaseOld = r), seedBody = new Promise(r => releaseSeed = r);
    f.setPolicy(entry => { if (entry.body.model === 'classifier')
        return {}; if (!seed) {
        seed = entry;
        return { bodyGate: seedBody };
    } warm = entry; return { headerGate: oldHeaders, foreign: true }; });
    const operationA = f.session.prompt('operation A has pending native warm response');
    await until(() => warm);
    await f.session.abort();
    await operationA;
    releaseSeed();
    let releaseB;
    const bodyB = new Promise(r => releaseB = r);
    let next;
    f.setPolicy(entry => entry.body.model === 'classifier' ? {} : (next = entry, { bodyGate: bodyB }));
    const operationB = f.session.prompt('new operation B retires old warm A');
    await until(() => next);
    await until(() => warm.closed);
    releaseOld();
    await delay(30);
    releaseB();
    await operationB;
    const late = evidence(f, f.operations.at(-1));
    assert.equal(warm.closed, true);
    assert.equal(late.responses.length, 1);
    assert.equal(late.responses[0].headers['x-fixture-origin'], 'target');
    assert.equal(accepts(late), true);
    console.log('LATE_A_DURING_B', JSON.stringify({ oldRequestClosed: warm.closed, responses: late.responses.length, foreignCallbacks: late.responses.filter(x => x.headers['x-fixture-origin'] === 'foreign').length, accepted: accepts(late) }));
    // Real late callback: in-flight idle warmer survives A settlement, arrives during Auto B classification.
    f.session.setCacheWarmingMode('off');
    f.setPolicy(() => ({}));
    await f.session.prompt('healthy seed before idle overlap');
    f.session.setCacheWarmingMode('idle');
    let aRequest, lateWarm, finishA, finishWarm;
    const bodyA = new Promise(r => finishA = r), headerWarm = new Promise(r => finishWarm = r);
    f.setPolicy(entry => { if (entry.body.model === 'classifier')
        return {}; if (!aRequest) {
        aRequest = entry;
        return { bodyGate: bodyA };
    } lateWarm = entry; return { headerGate: headerWarm, foreign: true }; });
    const a = f.session.prompt('A permits already running native warm at settlement');
    await until(() => lateWarm);
    finishA();
    await a;
    assert.equal(lateWarm.closed, false, 'idle warmer remains pending after A settles');
    await f.select('bifrost/auto');
    let classifierB, finishClassifier;
    const classifierBody = new Promise(r => finishClassifier = r);
    f.setPolicy(entry => entry.body.model === 'classifier' ? (classifierB = entry, { bodyGate: classifierBody }) : {});
    const b = f.session.prompt('B has late native A callback during classifier');
    await until(() => classifierB);
    finishWarm();
    await until(() => f.hooks.slice(f.operations.at(-1).start).filter(x => x.type === 'provider_stream_event').length === 6);
    const pending = f.hooks.slice(f.operations.at(-1).start).filter(x => x.type === 'after_provider_response');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].headers['x-fixture-origin'], 'foreign');
    finishClassifier();
    await b;
    const overlap = evidence(f, f.operations.at(-1));
    assert.equal((await f.inspect()).economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.attribution_unavailable', 'actual owner rejects late foreign callback overlap');
    assert.equal(overlap.success, true);
    assert.equal(overlap.responses.length, 2);
    assert.equal(accepts(overlap), false, 'late foreign response makes successful SSE operation ambiguous');
    console.log('ACTUAL_LATE_CALLBACK', JSON.stringify({ duringBClassifier: pending.length, finalResponses: overlap.responses.map(x => x.headers['x-fixture-origin']), success: overlap.success, accepted: accepts(overlap) }));
    f.session.setCacheWarmingMode('off');
    f.setPolicy(() => ({}));
    // The actual registered collector catches a metadata read fault; Pi can still persist success.
    f.setResponseFault(true);
    await f.session.prompt('successful native turn with collector fault');
    assert.equal(f.operations.at(-1).message.stopReason, 'stop');
    assert.equal((await f.inspect()).economics.diagnostics.find(x => x.code.startsWith('allowance.'))?.code, 'allowance.observer_fault', 'actual observer fault must fail neutral');
    f.setResponseFault(false);
    f.setPolicy(() => ({ headers: { 'x-codex-primary-used-percent': '65' } }));
    await f.session.prompt('fresh seed after observer fault');
    assert.equal((await f.inspect()).economics.sources.length, 1, 'fresh successful turn reestablishes source after observer fault');
    assert.equal(Math.round(f.windows.find(x => x.id === '5h').remaining * 100), 35, 'first clean turn publishes a distinct fact');
    // Rejected installation preserves the old binding and does not manufacture a new epoch.
    const configBytes = readFileSync(f.configPath, 'utf8');
    let failedReloadRequest, releaseFailedReload;
    const failedReloadBody = new Promise(r => releaseFailedReload = r);
    const seedRemaining = f.windows.find(x => x.id === '5h').remaining;
    f.setPolicy(entry => entry.body.model === 'classifier' ? {} : (failedReloadRequest = entry, { bodyGate: failedReloadBody, headers: { 'x-codex-primary-used-percent': '83' } }));
    const oldBinding = f.session.prompt('native operation survives rejected config installation');
    await until(() => failedReloadRequest);
    const beforeRejectedReload = (await f.inspect()).economics.sources.length;
    assert.equal(beforeRejectedReload, 1, 'retained source exists before rejected reload');
    writeFileSync(f.configPath, '{invalid json');
    await f.command('reload');
    assert.equal((await f.inspect()).economics.sources.length, beforeRejectedReload, 'failed install preserves automatic source state');
    assert.equal(f.windows.find(x => x.id === '5h').remaining, seedRemaining, 'held response does not publish before settlement');
    writeFileSync(f.configPath, configBytes);
    releaseFailedReload();
    await oldBinding;
    assert.equal((await f.inspect()).economics.sources.length, 1, 'old operation survives rejected installation');
    assert.ok(Math.abs(f.windows.find(x => x.id === '5h').remaining - 0.17) < 1e-9, 'held operation publishes its distinct balance after rejected installation');
    // Explicit manual authority retires outstanding collector before successful native settlement.
    let manualRequest, releaseManual;
    const manualBody = new Promise(r => releaseManual = r);
    f.setPolicy(entry => entry.body.model === 'classifier' ? {} : (manualRequest = entry, { bodyGate: manualBody }));
    const manualStart = f.hooks.length;
    const manuallyRetired = f.session.prompt('native operation loses authority to manual pin');
    await until(() => manualRequest && f.hooks.slice(manualStart).some(h => h.type === 'after_provider_response' && h.headers['x-fixture-origin'] === 'target'));
    await f.command('pin');
    releaseManual();
    await manuallyRetired;
    assert.equal((await f.inspect()).economics.sources.length, 0, 'manual control cannot create an unqualified source');
    assert.equal((await f.inspect()).economics.diagnostics.some(x => x.code.startsWith('allowance.')), false, 'stale manual completion cannot commit');
    await f.command('unpin');
    // Config installation retires the in-flight operation before its terminal callback.
    let releaseRetired, retiring;
    const retiredBody = new Promise(r => releaseRetired = r);
    f.setPolicy(entry => entry.body.model === 'classifier' ? {} : (retiring = entry, { bodyGate: retiredBody }));
    const retireStart = f.hooks.length;
    const retired = f.session.prompt('native operation retired by successful reload');
    await until(() => retiring && f.hooks.slice(retireStart).some(h => h.type === 'after_provider_response' && h.headers['x-fixture-origin'] === 'target'));
    await f.command('reload');
    releaseRetired();
    await retired;
    const afterRetirement = await f.inspect();
    assert.equal(afterRetirement.economics.sources.length, 0, 'unqualified bucket must never register runtime source');
    assert.equal(afterRetirement.economics.diagnostics.some(x => x.code.startsWith('allowance.')), false, 'retired completion cannot repopulate diagnostic or facts');
    f.setPolicy(() => ({}));
    await f.session.prompt('next authorized turn remains usable after retirement');
    assert.equal((await f.inspect()).economics.sources.length, 1, 'next authorized turn publishes');
    await f.secondSession();
    assert.equal((await f.inspect()).economics.sources.length, 0, 'replacement session starts without prior automatic evidence');
    f.setPolicy(() => ({ headers: { 'x-codex-primary-used-percent': '87' } }));
    await f.session.prompt('replacement session stays independent');
    assert.equal((await f.inspect()).economics.sources.length, 1, 'replacement session registers its own automatic source');
    assert.ok(Math.abs(f.windows.find(x => x.id === '5h').remaining - 0.13) < 1e-9, 'replacement session publishes its own balance');
    const replacement = evidence(f, f.operations.at(-1));
    assert.equal(accepts(replacement), true);
    console.log('SECOND_SDK_SESSION', JSON.stringify({ responses: replacement.responses.length, accepted: accepts(replacement) }));
});
