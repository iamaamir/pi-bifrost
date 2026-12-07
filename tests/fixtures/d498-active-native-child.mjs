import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { codexSse, attachCodexSocketFixture } from './codex-allowance-host.mjs';

const scratch = process.env.D498_SCRATCH;
assert.ok(scratch);
const cwd = join(scratch, 'workspace'), agentDir = join(scratch, 'agent');
mkdirSync(join(scratch, 'home'), { recursive: true });
mkdirSync(join(cwd, '.pi'), { recursive: true });
process.env.HOME = join(scratch, 'home');
process.env.PI_CODING_AGENT_DIR = agentDir;
mkdirSync(agentDir, { recursive: true });
const account = 'fixture-account';
const tokenFor = accountId => 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url') + '.fixture';
const token = tokenFor(account);
const gets = [], posts = [], postModels = [];
const transport = process.env.D498_TRANSPORT ?? 'sse';
let ignoreNextUsageAbort = false;
let heldUsageResponse;
let retiredReaderReleased = false;
// Held until the retirement barrier runs, so a removed barrier is deterministic, not timer-dependent.
let allowRetiredCancel;
const _retiredCancelGate = new Promise(resolve => { allowRetiredCancel = resolve; });
const realNow = Date.now;
const realMonotonic = performance.now.bind(performance);
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
Object.defineProperty(performance, 'now', { configurable: true, value: () => realMonotonic() + clockOffset });
const reset = Math.floor(Date.now() / 1000) + 3600;
const weeklyReset = reset + 604800;
const codexUsage = { account, used: 10, status: 200, resetAt: reset, fault: undefined, hold: false, heldClosed: false, sparse: false };
const codexPath = '/backend-api/wham/usage';
const kimiPath = '/coding/v1/usages';

function codexPayload() {
  return { account_id: codexUsage.account, rate_limit: {
    primary_window: { used_percent: codexUsage.used, limit_window_seconds: 18000, reset_at: codexUsage.resetAt },
    ...(codexUsage.sparse ? {} : { secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: weeklyReset } }),
  } };
}
function holdResponse(res, partialBody = false) {
  heldUsageResponse = res;
  res.once('close', () => { codexUsage.heldClosed = true; });
  if (partialBody) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"rate_limit":');
  }
}

function serveCodexUsage(res) {
  if (codexUsage.hold || codexUsage.fault === 'stall') return holdResponse(res, codexUsage.fault === 'stall');
  const status = codexUsage.status;
  const headers = { 'content-type': 'application/json' };
  if (status === 429) headers['retry-after'] = '180';
  if (status === 302) headers.location = codexPath + '?redirected=1';
  res.writeHead(status, headers);
  if (codexUsage.fault === 'malformed') return res.end('{');
  const payload = codexPayload();
  if (codexUsage.fault === 'foreign-account') payload.account_id = 'fixture-foreign';
  if (codexUsage.fault === 'conflict') payload.rate_limit.secondary_window = payload.rate_limit.primary_window;
  res.end(JSON.stringify(status === 200 ? payload : {}));
}

function serveUsage(req, res) {
  gets.push({ path: req.url, account: req.headers['chatgpt-account-id'], authorization: req.headers.authorization });
  assert.ok([codexPath, kimiPath].includes(req.url), 'only qualified usage endpoints may receive GETs');
  if (req.url === codexPath) return serveCodexUsage(res);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    usage: { limit: '100', used: '90', resetTime: new Date(weeklyReset * 1000).toISOString() },
    usages: { limit_7d: { used_ratio: 0.9, reset_time: new Date(weeklyReset * 1000).toISOString() } },
  }));
}

function serveGeneration(req, res) {
  posts.push(req.url);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (req.url === '/v1/chat/completions') {
    res.end('data: ' + JSON.stringify({
      id: 'fixture-other', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: 'alternative answer' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n');
    return;
  }
  codexSse(res, 'fixture answer', 'active_' + posts.length);
}
const server = createServer((req, res) => {
  if (req.method === 'GET') return serveUsage(req, res);
  const chunks = [];
  req.on('data', chunk => { chunks.push(chunk); });
  req.on('end', () => {
    const bytes = Buffer.concat(chunks);
    const encoding = req.headers['content-encoding'];
    assert.ok(encoding === undefined || encoding === 'identity' || encoding === 'zstd');
    const body = encoding === 'zstd' ? zstdDecompressSync(bytes, { maxOutputLength: 1_048_576 }) : bytes;
    postModels.push(JSON.parse(body.toString('utf8')).model);
    serveGeneration(req, res);
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const localOrigin = `http://127.0.0.1:${server.address().port}`;
process.env.BIFROST_TEST_ALLOWED_ORIGIN = localOrigin;
const websocket = transport === 'sse' ? undefined : attachCodexSocketFixture(server, localOrigin, path => posts.push(path));
process.chdir(cwd);
writeFileSync(join(agentDir, 'auth.json'), '{}');
const settingsPath = join(agentDir, 'settings.json');
const settingsBytes = JSON.stringify({ transport, retry: { enabled: false }, cacheWarming: 'off' });
writeFileSync(settingsPath, settingsBytes);
writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
  'openai-codex': { baseUrl: 'https://chatgpt.com/backend-api', api: 'openai-codex-responses', apiKey: token, models: [{ id: 'gpt-5.1-codex-mini', reasoning: false }, { id: 'gpt-5.1-codex', reasoning: false }] },
  'kimi-coding': { baseUrl: 'https://api.kimi.com/coding/v1', api: 'openai-completions', apiKey: 'fixture-kimi-key', models: [{ id: 'kimi-coding-code', reasoning: false }] },
  other: { baseUrl: localOrigin + '/v1', api: 'openai-completions', apiKey: 'fixture-other', models: [{ id: 'alternative', reasoning: false }] },
} }));
const configPath = join(cwd, '.pi', 'bifrost.json');
writeFileSync(configPath, JSON.stringify({ schemaVersion: 2, enabled: true, default: 'quick', strategy: 'first',
  models: { quick: ['openai-codex/gpt-5.1-codex-mini', 'other/alternative'], deep: ['kimi-coding/kimi-coding-code', 'other/alternative'] },
  rules: [{ pattern: 'route exercise', model: 'quick' }], classifier: { enabled: false }, cache: { enabled: false },
  affinity: { mode: 'off' }, economics: { mode: 'observe', admission: [], scopes: {
    quota: { kind: 'provider', provider: 'openai-codex' }, kimi: { kind: 'provider', provider: 'kimi-coding' } }, sources: [],
    dimout: { tiers: { quick: { scopeRef: 'quota', alternatives: ['other/alternative'] }, deep: { scopeRef: 'kimi', alternatives: ['other/alternative'] } } } } }));

const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const requestUrl = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
  const url = new URL(requestUrl);
  if (url.origin === 'https://chatgpt.com' && url.pathname === codexPath && ignoreNextUsageAbort) {
    ignoreNextUsageAbort = false;
    retiredReaderReleased = false;
    return nativeFetch(new URL(url.pathname + url.search, localOrigin), { ...init, signal: undefined }).then(response => {
      const getReader = response.body.getReader.bind(response.body);
      response.body.getReader = () => {
        const reader = getReader();
        const releaseLock = reader.releaseLock.bind(reader);
        reader.releaseLock = () => { releaseLock(); retiredReaderReleased = true; };
        return reader;
      };
      return response;
    });
  }
  if (url.origin === 'https://chatgpt.com' || url.origin === 'https://api.kimi.com') return nativeFetch(new URL(url.pathname + url.search, localOrigin), init);
  return nativeFetch(input, init);
};

const { createAgentSession, ModelRuntime, DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
const extensionPath = join(process.env.D498_REPO, 'index.ts');
const { default: bifrost } = await import(pathToFileURL(extensionPath).href);
const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), refreshOnCreate: false });
await runtime.refresh({ allowNetwork: false });
let inspect, context;
const extension = (pi) => {
  bifrost({ ...pi, registerCommand(name, definition) {
    if (name === 'bifrost') inspect = definition.handler;
    return pi.registerCommand(name, definition);
  } });
  pi.on('session_start', (_event, ctx) => { context = ctx; });
};
const loader = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [extension], noSkills: true, noPromptTemplates: true, noThemes: true });
await loader.reload();
async function inspectRules() {
  assert.ok(inspect && context);
  const lines = [];
  const oldError = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try { await inspect('inspect --json', { ...context, mode: 'print', hasUI: false }); }
  finally { console.error = oldError; }
  // Callers verify GET counts after settlement, rather than racing an in-flight read.
  const line = lines.find((item) => item.startsWith('[bifrost-json] '));
  assert.ok(line, lines.join('\n'));
  const report = JSON.parse(line.slice('[bifrost-json] '.length));
  return report.economics;
}

async function reloadConfig(update) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  update(config);
  writeFileSync(configPath, JSON.stringify(config));
  await inspect('reload', context);
}
function reloadEconomics(update) {
  return reloadConfig(config => update(config.economics));
}

async function waitUntil(predicate, message) {
  const deadline = realMonotonic() + 5000;
  while (!predicate() && realMonotonic() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(predicate(), message);
}

function ruleState(economics, scopeRef) {
  return economics.dimout.rules.find(rule => rule.scopeRef === scopeRef)?.state;
}

async function waitForRules(expectedCodex, expectedKimi, check = () => true, timeoutMs = 5000) {
  const deadline = realMonotonic() + timeoutMs;
  let economics;
  do {
    economics = await inspectRules();
    if (ruleState(economics, 'quota') === expectedCodex && ruleState(economics, 'kimi') === expectedKimi && check(economics)) return economics;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (realMonotonic() < deadline);
  assert.fail('unexpected native rule state: ' + JSON.stringify(economics.dimout.rules));
}

function countUsage(path) {
  return gets.filter(item => item.path === path).length;
}

function advance(ms) {
  clockOffset += ms;
}

async function turn(session, text) {
  const before = posts.length;
  await session.prompt('route exercise ' + text);
  assert.equal(posts.length, before + 1, 'one inference request per user turn');
}

async function assertRefresh(session, label, codexState, kimiState, expectedCodex, expectedKimi, check, timeoutMs) {
  await turn(session, label);
  const deadline = realMonotonic() + 5000;
  while ((countUsage(codexPath) < expectedCodex || countUsage(kimiPath) < expectedKimi) && realMonotonic() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const economics = await waitForRules(codexState, kimiState, check, timeoutMs);
  assert.equal(countUsage(codexPath), expectedCodex, label + ': Codex request count');
  assert.equal(countUsage(kimiPath), expectedKimi, label + ': Kimi request count');
  return economics;
}

async function verifyRefreshJourney(session) {
  // Advance both clocks at the fixture boundary; no fabricated economic facts.
  // Actual provider responses traverse native auth, HTTP, publication and inspect.
  codexUsage.used = 90;
  advance(121_000);
  await assertRefresh(session, 'cross threshold', 'pressure', 'pressure', 2, 2);
  codexUsage.used = 10;
  advance(121_000);
  await assertRefresh(session, 'recover healthy', 'healthy', 'pressure', 3, 3);
  codexUsage.status = 401;
  advance(121_000);
  const denied = await assertRefresh(session, 'provider rejects credentials', 'inactive', 'pressure', 4, 4,
    economics => !economics.sources.some(source => source.scope === 'quota'));
  assert.equal(denied.sources.some(source => source.scope === 'quota'), false, 'denial must retire source registration');
  await assertRefresh(session, 'no immediate retry', 'inactive', 'pressure', 4, 4);
  codexUsage.status = 200;
  advance(121_000);
  await assertRefresh(session, 'automatic recovery', 'healthy', 'pressure', 5, 5);
  codexUsage.status = 429;
  advance(121_000);
  await assertRefresh(session, 'provider throttles usage', 'inactive', 'pressure', 6, 6,
    economics => economics.dimout.rules.find(rule => rule.scopeRef === 'quota')?.acquisitionReason === 'allowance.refresh_unavailable');
  advance(121_000);
  await assertRefresh(session, 'Retry-After still active', 'inactive', 'pressure', 6, 7);
  codexUsage.status = 200;
  advance(60_000);
  await assertRefresh(session, 'Retry-After elapsed', 'healthy', 'pressure', 7, 7);
}

function codexSource(economics) {
  return economics.sources.find(source => source.scope === 'quota');
}

function codexAcquisitionReason(economics) {
  return economics.dimout.rules.find(rule => rule.scopeRef === 'quota')?.acquisitionReason;
}

async function verifyNativeFault(session, scenario) {
  Object.assign(codexUsage, { status: scenario.status ?? 200, fault: scenario.fault, heldClosed: false });
  advance(121_000);
  const codexReads = countUsage(codexPath) + 1, kimiReads = countUsage(kimiPath) + 1;
  const failed = await assertRefresh(session, scenario.label, 'inactive', 'pressure', codexReads, kimiReads,
    economics => codexAcquisitionReason(economics) === scenario.reason, scenario.timeoutMs);
  if (scenario.reason === 'allowance.authentication_denied') {
    assert.equal(codexSource(failed), undefined, 'denial must retire the provider source');
  } else {
    assert.equal(codexSource(failed)?.freshness, 'expired', 'failure must not renew old evidence');
  }
  if (scenario.fault === 'stall') await waitUntil(() => codexUsage.heldClosed, 'deadline closes the stalled response');
  await assertRefresh(session, scenario.label + ' backoff', 'inactive', 'pressure', codexReads, kimiReads);
  Object.assign(codexUsage, { status: 200, fault: undefined });
  advance(121_000);
  await assertRefresh(session, scenario.label + ' recovery', 'healthy', 'pressure', codexReads + 1, kimiReads + 1);
}

async function verifyFailureAndResetJourney(session) {
  for (const scenario of [
    { label: 'forbidden', status: 403, reason: 'allowance.authentication_denied' },
    { label: 'server error', status: 503, reason: 'allowance.refresh_unavailable' },
    { label: 'redirect refused', status: 302, reason: 'allowance.refresh_unavailable' },
    { label: 'malformed body', fault: 'malformed', reason: 'allowance.metadata_unavailable' },
    { label: 'foreign account echo', fault: 'foreign-account', reason: 'allowance.authentication_denied' },
    { label: 'conflicting windows', fault: 'conflict', reason: 'allowance.metadata_unavailable' },
    { label: 'stalled body deadline', fault: 'stall', reason: 'allowance.refresh_unavailable', timeoutMs: 20_000 },
  ]) await verifyNativeFault(session, scenario);

  const before = codexSource(await inspectRules()).periods.find(period => period.window === '5h');
  advance(Math.max(0, codexUsage.resetAt * 1000 - Date.now() + 1000));
  codexUsage.resetAt += 18000;
  const renewed = await assertRefresh(session, 'new provider period', 'healthy', 'pressure',
    countUsage(codexPath) + 1, countUsage(kimiPath) + 1);
  const after = codexSource(renewed).periods.find(period => period.window === '5h');
  assert.equal(after.applicability, 'current');
  assert.notEqual(after.period, before.period, 'expired period cannot remain authoritative');
}

async function verifyObservePolicyAndLifecycle(session, model) {
  codexUsage.used = 90;
  advance(121_000);
  await assertRefresh(session, 'observe pressure', 'pressure', 'pressure', countUsage(codexPath) + 1, countUsage(kimiPath) + 1);
  const before = gets.length;
  await turn(session, 'observe route unchanged');
  assert.notEqual(posts.at(-1), '/v1/chat/completions', 'observe must retain the primary model');
  await inspectRules();
  assert.equal(gets.length, before, 'fresh inspect and ordinary turn must not read usage');

  await reloadEconomics(economics => { economics.mode = 'policy'; });
  await waitForRules('pressure', 'pressure');
  await turn(session, 'policy prefers eligible alternative');
  assert.equal(posts.at(-1), '/v1/chat/completions', 'policy must actually dispatch the alternative');

  await session.setModel(model);
  const pinnedReads = gets.length;
  await turn(session, 'explicit physical model');
  assert.notEqual(posts.at(-1), '/v1/chat/completions', 'physical selection must not be overridden');
  assert.equal(gets.length, pinnedReads, 'pinned model must not acquire allowance');
  await session.setModel(runtime.getModel('bifrost', 'auto'));
  await turn(session, 'return to Auto');
  await waitForRules('pressure', 'pressure');

  // Hold a real usage request across an actual config reload. Disabling
  // must abort the old GET; no fixture publishes an automatic fact.
  codexUsage.hold = true;
  const heldReads = countUsage(codexPath);
  advance(121_000);
  await turn(session, 'held usage request does not block inference');
  await waitUntil(() => countUsage(codexPath) === heldReads + 1, 'held GET started');
  const held = heldUsageResponse;
  assert.ok(held);
  assert.equal(held.destroyed, false, 'this held GET must be open immediately before reload');
  await reloadEconomics(economics => { economics.dimout.enabled = false; });
  await waitUntil(() => held.destroyed, 'reload must close this specific held GET');
  const disabled = await inspectRules();
  assert.equal(disabled.dimout.enabled, false);
  assert.equal(disabled.sources.length, 0, 'disabled state must retire automatic sources');
  const disabledReads = gets.length;
  await turn(session, 'disabled routing continues');
  assert.equal(gets.length, disabledReads, 'disabled config must not acquire');

  codexUsage.hold = false;
  await reloadEconomics(economics => { economics.dimout.enabled = true; });
  await turn(session, 're-enabled routing');
  await waitForRules('pressure', 'pressure');
  await turn(session, 're-enabled policy prefers alternative');
  assert.equal(posts.at(-1), '/v1/chat/completions');
}


async function verifySparsePeerJourney(session) {
  codexUsage.sparse = true;
  codexUsage.used = 90;
  advance(121_000);
  const codexReads = countUsage(codexPath), kimiReads = countUsage(kimiPath);
  const partial = await assertRefresh(session, 'sparse provider update', 'pressure', 'pressure',
    codexReads + 1, kimiReads + 1);
  const periods = codexSource(partial).periods;
  assert.equal(periods.find(period => period.window === '5h')?.applicability, 'current');
  assert.notEqual(periods.find(period => period.window === 'weekly')?.applicability, 'current',
    'a sparse reply must not refresh the omitted peer');
  codexUsage.sparse = false;
  codexUsage.used = 10;
  advance(31_000);
  const restored = await assertRefresh(session, 'restore missing peer', 'healthy', 'pressure',
    codexReads + 2, kimiReads + 1);
  assert.equal(codexSource(restored).periods.find(period => period.window === 'weekly')?.applicability, 'current');
}

async function verifyRoutingBoundaries(session) {
  const primary = 'gpt-5.1-codex-mini', secondary = 'gpt-5.1-codex';
  await reloadConfig(config => { config.routingScope = { providers: ['openai-codex', 'kimi-coding'] }; });
  await waitForRules('pressure', 'pressure');
  await turn(session, 'hard provider scope excludes alternative');
  assert.equal(postModels.at(-1), primary);
  await reloadConfig(config => { delete config.routingScope; });
  await waitForRules('pressure', 'pressure');
  const before = posts.length;
  await session.prompt('quick route exercise explicit tier');
  assert.equal(posts.length, before + 1);
  assert.equal(postModels.at(-1), primary, 'explicit tier must bypass pressure preference');
  await reloadConfig(config => {
    config.models.quick = ['openai-codex/' + primary, 'openai-codex/' + secondary, 'other/alternative'];
    config.economics.dimout.tiers.quick.alternatives = ['openai-codex/' + secondary];
  });
  await waitForRules('pressure', 'pressure');
  await turn(session, 'same scope not opted in');
  assert.equal(postModels.at(-1), primary);
  await reloadEconomics(economics => { economics.dimout.tiers.quick.allowSameScope = true; });
  await waitForRules('pressure', 'pressure');
  await turn(session, 'same scope explicitly opted in');
  assert.equal(postModels.at(-1), secondary);
  await reloadConfig(config => {
    config.models.quick = ['openai-codex/' + primary, 'other/alternative'];
    config.economics.dimout.tiers.quick.alternatives = ['other/alternative'];
    delete config.economics.dimout.tiers.quick.allowSameScope;
  });
  await waitForRules('pressure', 'pressure');
}
async function verifyMixedConsumerJourney(session) {
  const before = gets.length;
  await reloadEconomics(economics => { economics.preference = { billingClass: 'subscription' }; });
  const report = await inspectRules();
  assert.equal(report.sources.length, 0, 'mixed consumers cannot receive runtime allowance facts');
  assert.equal(codexAcquisitionReason(report), 'allowance.scope_mixed_consumers');
  await turn(session, 'mixed consumer remains neutral');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(gets.length, before, 'known mixed-consumer configuration must not request usage');
  await reloadEconomics(economics => { delete economics.preference; });
  await waitForRules('healthy', 'pressure');
}

async function verifyHostReloadBindingJourney(session) {
  codexUsage.heldClosed = false;
  codexUsage.hold = true;
  const heldReads = countUsage(codexPath);
  advance(121_000);
  await turn(session, 'held read before native host reload');
  await waitUntil(() => countUsage(codexPath) === heldReads + 1, 'old account GET started');
  const nextAccount = 'fixture-replacement';
  const nextToken = tokenFor(nextAccount);
  await runtime.setRuntimeApiKey('openai-codex', nextToken);
  Object.assign(codexUsage, { account: nextAccount, used: 10, hold: false });
  await session.reload();
  await waitUntil(() => codexUsage.heldClosed, 'native host reload closes old account connection');
  await turn(session, 'fresh account after native reload');
  await waitForRules('healthy', 'pressure');
  const last = gets.filter(item => item.path === codexPath).at(-1);
  assert.equal(last.account, nextAccount, 'replacement account must be queried');
  assert.equal(last.authorization === `Bearer ${nextToken}`, true);
  await turn(session, 'healthy replacement account has no old pressure');
  assert.notEqual(posts.at(-1), '/v1/chat/completions');
}

async function verifyLateCompletionAfterAba(session) {
  codexUsage.heldClosed = false;
  codexUsage.hold = true;
  ignoreNextUsageAbort = true;
  const before = countUsage(codexPath);
  advance(121_000);
  await turn(session, 'late response before configuration ABA');
  await waitUntil(() => countUsage(codexPath) === before + 1, 'non-cooperative GET started');
  const oldResponse = heldUsageResponse;
  assert.ok(oldResponse);
  await reloadEconomics(economics => { economics.dimout.enabled = false; });
  await reloadEconomics(economics => { economics.dimout.enabled = true; });
  await waitForRules('inactive', 'pressure');
  assert.equal(countUsage(codexPath), before + 1, 'retired work must retain capacity until settlement');
  assert.equal(codexUsage.heldClosed, false, 'fixture deliberately does not cooperate with abort');

  codexUsage.hold = false;
  codexUsage.used = 90;
  oldResponse.writeHead(200, { 'content-type': 'application/json' });
  oldResponse.end(JSON.stringify(codexPayload()));
  await waitUntil(() => codexUsage.heldClosed, 'old response settled');
  await waitUntil(() => { allowRetiredCancel(); return retiredReaderReleased; }, 'retired client reader must release its lock');
  // The actual reader's cleanup is done; drain its promise chain through refresh.finally.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(codexSource(await inspectRules()), undefined, 'late pressure must not publish into the replacement generation');

  codexUsage.used = 10;
  const kimiReads = countUsage(kimiPath);
  await turn(session, 'fresh demand after retired completion');
  await waitUntil(() => countUsage(codexPath) === before + 2,
    'single demand after retired client settlement must start one fresh GET');
  await waitForRules('healthy', 'pressure');
  assert.equal(countUsage(codexPath), before + 2);
  assert.equal(countUsage(kimiPath), kimiReads);
  await turn(session, 'late pressure cannot change selection');
  assert.notEqual(posts.at(-1), '/v1/chat/completions');
}

function verifySocketAnswer() {
  const messages = context.sessionManager.getBranch().filter(entry => entry.type === 'message');
  const answer = messages.at(-1)?.message;
  assert.equal(answer?.role, 'assistant');
  assert.equal(answer.stopReason, 'stop');
  assert.ok(answer.content.some(part => part.type === 'text' && part.text.includes('fixture websocket answer')));
}

async function verifyWebSocketJourney(session, model) {
  assert.ok(websocket);
  assert.equal(websocket.requests.length, 2, 'initial and subsequent Auto turns use actual WebSocket frames');
  verifySocketAnswer();
  await session.setModel(model);
  const before = gets.length;
  await turn(session, 'explicit physical transport unchanged');
  verifySocketAnswer();
  assert.equal(gets.length, before, 'pinned physical selection cannot trigger usage');
  assert.equal(websocket.requests.length, 3);
  await session.setModel(runtime.getModel('bifrost', 'auto'));
  await turn(session, 'return to automatic routing');
  await waitForRules('healthy', 'pressure');
  verifySocketAnswer();
  assert.equal(websocket.requests.length, 4);
  assert.equal(websocket.requests.length, posts.length, 'no hidden SSE fallback or inference probe');
  assert.equal(websocket.requests.every(item => item.account === account && item.authorization === `Bearer ${token}`), true);
  assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).transport, transport);
  assert.equal(session.settingsManager.getTransport(), transport);
  console.log('D498_NATIVE_TRANSPORT ' + transport + ' actual WebSocket physical/Auto, independent usage GET, no fallback or settings change');
}

async function verifyFullJourney(session, model) {
  await verifyRefreshJourney(session);
  await verifyFailureAndResetJourney(session);
  await verifySparsePeerJourney(session);
  await verifyMixedConsumerJourney(session);
  await verifyObservePolicyAndLifecycle(session, model);
  await verifyRoutingBoundaries(session);
  await verifyHostReloadBindingJourney(session);
  await verifyLateCompletionAfterAba(session);
  const before = gets.length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(gets.length, before, 'no background polling');
  console.log('D498_NATIVE_ACTIVE two host-auth bindings, healthy/pressure/healthy, denial/recovery, Retry-After, bounded demand, canonical inspect, no inference probe, observe/policy dispatch, pin, held-read disable/re-enable, sparse peers, mixed consumers, native host reload binding, late ABA completion');
}

let session;
try {
  const model = runtime.getModel('openai-codex', 'gpt-5.1-codex-mini');
  ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, noTools: 'all', resourceLoader: loader }));
  // Native hosts bind an error listener; Pi uses host bindings to resume reload lifecycle.
  await session.bindExtensions({ mode: 'print', onError(error) { throw new Error(error.error); } });
  await session.setModel(runtime.getModel('bifrost', 'auto'));
  await assertRefresh(session, 'first native turn', 'healthy', 'pressure', 1, 1);
  const codex = gets.find((item) => item.path === codexPath);
  const kimi = gets.find((item) => item.path === kimiPath);
  assert.ok(codex && kimi);
  assert.equal(codex.account === account, true);
  assert.equal(codex.authorization === `Bearer ${token}`, true);
  assert.equal(kimi.account, undefined);
  assert.equal(kimi.authorization === 'Bearer fixture-kimi-key', true);
  const economics = await assertRefresh(session, 'fresh subsequent turn', 'healthy', 'pressure', 1, 1);
  assert.equal(economics.sources.length, 2);
  if (websocket) await verifyWebSocketJourney(session, model);
  else if (process.env.D498_JOURNEY === 'retirement') {
    // Seed an earlier global closure witness; the new held resource must still be open.
    codexUsage.heldClosed = true;
    await verifyObservePolicyAndLifecycle(session, model);
    await verifyLateCompletionAfterAba(session);
    console.log('D498_NATIVE_RETIREMENT owned closure, settled client reader, one fresh demand');
  } else await verifyFullJourney(session, model);
} finally {
  try { await session?.dispose(); } finally {
    await websocket?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
